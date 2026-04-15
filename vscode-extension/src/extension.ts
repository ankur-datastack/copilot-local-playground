import * as vscode from 'vscode';
import * as http from 'http';
import { AddressInfo } from 'net';
import { runVSCodeAgent, KNOWN_TOOL_NAMES, READ_ONLY_TOOLS } from './agent';

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface ChatRequest {
  messages: ChatMessage[];
  model?: string;
  stream?: boolean;
}

let server: http.Server | undefined;
let statusBar: vscode.StatusBarItem | undefined;
const output = vscode.window.createOutputChannel('Copilot Local Bridge');

function log(msg: string): void {
  const ts = new Date().toISOString();
  output.appendLine(`[${ts}] ${msg}`);
}

function setStatus(running: boolean, port?: number): void {
  if (!statusBar) {
    return;
  }
  if (running && port) {
    statusBar.text = `$(radio-tower) Copilot Bridge :${port}`;
    statusBar.tooltip = `Copilot Local Bridge listening on http://127.0.0.1:${port}`;
    statusBar.command = 'copilotLocalBridge.status';
  } else {
    statusBar.text = '$(circle-slash) Copilot Bridge off';
    statusBar.tooltip = 'Copilot Local Bridge is stopped. Click to start.';
    statusBar.command = 'copilotLocalBridge.start';
  }
  statusBar.show();
}

function getConfig() {
  const cfg = vscode.workspace.getConfiguration('copilotLocalBridge');
  return {
    port: cfg.get<number>('port', 3131),
    allowedOrigin: cfg.get<string>('allowedOrigin', '*'),
    defaultModel: cfg.get<string>('defaultModel', 'gpt-4o'),
  };
}

function writeCors(res: http.ServerResponse, allowedOrigin: string): void {
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? (JSON.parse(raw) as T) : ({} as T));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function selectModel(preferred?: string): Promise<vscode.LanguageModelChat | undefined> {
  try {
    if (preferred) {
      const match = await vscode.lm.selectChatModels({ family: preferred });
      if (match.length > 0) {
        return match[0];
      }
    }
    const copilot = await vscode.lm.selectChatModels({ vendor: 'copilot' });
    if (copilot.length > 0) {
      return copilot[0];
    }
    const any = await vscode.lm.selectChatModels();
    return any[0];
  } catch (err) {
    log(`selectChatModels failed: ${String(err)}`);
    return undefined;
  }
}

function toLmMessages(messages: ChatMessage[]): vscode.LanguageModelChatMessage[] {
  return messages.map((m) => {
    if (m.role === 'assistant') {
      return vscode.LanguageModelChatMessage.Assistant(m.content);
    }
    // vscode.lm treats system/user similarly; collapse system into user with a prefix
    if (m.role === 'system') {
      return vscode.LanguageModelChatMessage.User(`[system]\n${m.content}`);
    }
    return vscode.LanguageModelChatMessage.User(m.content);
  });
}

async function handleChat(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  allowedOrigin: string,
  defaultModel: string,
): Promise<void> {
  writeCors(res, allowedOrigin);

  let body: ChatRequest;
  try {
    body = await readJsonBody<ChatRequest>(req);
  } catch (err) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'invalid_json', message: String(err) }));
    return;
  }

  if (!body || !Array.isArray(body.messages) || body.messages.length === 0) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'missing_messages' }));
    return;
  }

  const model = await selectModel(body.model ?? defaultModel);
  if (!model) {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        error: 'no_model_available',
        message:
          'vscode.lm.selectChatModels returned no models. Install and sign in to GitHub Copilot Chat, then reload VS Code.',
      }),
    );
    return;
  }

  const streaming = body.stream !== false;
  const startedAt = Date.now();
  const cts = new vscode.CancellationTokenSource();
  req.on('close', () => cts.cancel());

  try {
    const response = await model.sendRequest(toLmMessages(body.messages), {}, cts.token);

    if (streaming) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      let assembled = '';
      for await (const chunk of response.text) {
        assembled += chunk;
        res.write(`data: ${JSON.stringify({ delta: chunk })}\n\n`);
      }
      const meta = {
        done: true,
        model: { id: model.id, family: model.family, vendor: model.vendor },
        latencyMs: Date.now() - startedAt,
        chars: assembled.length,
      };
      res.write(`data: ${JSON.stringify(meta)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    } else {
      let assembled = '';
      for await (const chunk of response.text) {
        assembled += chunk;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          content: assembled,
          model: { id: model.id, family: model.family, vendor: model.vendor },
          latencyMs: Date.now() - startedAt,
        }),
      );
    }
  } catch (err) {
    log(`chat error: ${String(err)}`);
    const msg = err instanceof vscode.LanguageModelError ? `${err.code}: ${err.message}` : String(err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'lm_request_failed', message: msg }));
    } else {
      res.write(`data: ${JSON.stringify({ error: msg })}\n\n`);
      res.end();
    }
  }
}

interface AgentRequest {
  messages: ChatMessage[];
  model?: string;
  workspace?: string;
  allowedTools?: string[];
  maxSteps?: number;
}

async function handleAgent(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  allowedOrigin: string,
  defaultModel: string,
): Promise<void> {
  writeCors(res, allowedOrigin);

  let body: AgentRequest;
  try {
    body = await readJsonBody<AgentRequest>(req);
  } catch (err) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'invalid_json', message: String(err) }));
    return;
  }
  if (!body || !Array.isArray(body.messages) || body.messages.length === 0) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'missing_messages' }));
    return;
  }
  if (typeof body.workspace !== 'string' || !body.workspace) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'missing_workspace' }));
    return;
  }

  const model = await selectModel(body.model ?? defaultModel);
  if (!model) {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      error: 'no_model_available',
      message: 'vscode.lm.selectChatModels returned no models. Install Copilot Chat and sign in.',
    }));
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const cts = new vscode.CancellationTokenSource();
  req.on('close', () => cts.cancel());
  const emit = (event: Record<string, unknown>) => {
    try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch { /* client gone */ }
  };

  const allowed = Array.isArray(body.allowedTools) && body.allowedTools.length
    ? body.allowedTools.filter((t) => KNOWN_TOOL_NAMES.includes(t))
    : READ_ONLY_TOOLS;

  emit({
    type: 'run_start',
    workspace: body.workspace,
    allowedTools: allowed,
    model: { id: model.id, family: model.family, vendor: model.vendor },
  });

  try {
    await runVSCodeAgent({
      model,
      messages: body.messages,
      workspace: body.workspace,
      allowedTools: allowed,
      maxSteps: body.maxSteps ?? 8,
      emit,
      token: cts.token,
    });
  } catch (err) {
    emit({ type: 'error', message: String(err instanceof Error ? err.message : err) });
  } finally {
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

async function handleModels(res: http.ServerResponse, allowedOrigin: string): Promise<void> {
  writeCors(res, allowedOrigin);
  try {
    const models = await vscode.lm.selectChatModels();
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        models: models.map((m) => ({
          id: m.id,
          name: m.name,
          family: m.family,
          vendor: m.vendor,
          maxInputTokens: m.maxInputTokens,
        })),
      }),
    );
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'models_unavailable', message: String(err) }));
  }
}

function startServer(context: vscode.ExtensionContext): Promise<void> {
  return new Promise((resolve, reject) => {
    if (server) {
      resolve();
      return;
    }
    const { port, allowedOrigin, defaultModel } = getConfig();

    const srv = http.createServer(async (req, res) => {
      try {
        if (req.method === 'OPTIONS') {
          writeCors(res, allowedOrigin);
          res.statusCode = 204;
          res.end();
          return;
        }
        const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
        if (url.pathname === '/health' && req.method === 'GET') {
          writeCors(res, allowedOrigin);
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true, backend: 'vscode-lm', port }));
          return;
        }
        if (url.pathname === '/models' && req.method === 'GET') {
          await handleModels(res, allowedOrigin);
          return;
        }
        if (url.pathname === '/chat' && req.method === 'POST') {
          await handleChat(req, res, allowedOrigin, defaultModel);
          return;
        }
        if (url.pathname === '/agent/tools' && req.method === 'GET') {
          writeCors(res, allowedOrigin);
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ tools: KNOWN_TOOL_NAMES, readOnly: READ_ONLY_TOOLS }));
          return;
        }
        if (url.pathname === '/agent' && req.method === 'POST') {
          await handleAgent(req, res, allowedOrigin, defaultModel);
          return;
        }
        writeCors(res, allowedOrigin);
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'not_found', path: url.pathname }));
      } catch (err) {
        log(`handler error: ${String(err)}`);
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: 'internal', message: String(err) }));
        }
      }
    });

    srv.on('error', (err) => {
      log(`server error: ${String(err)}`);
      reject(err);
    });

    srv.listen(port, '127.0.0.1', () => {
      const addr = srv.address() as AddressInfo | null;
      const actualPort = addr?.port ?? port;
      server = srv;
      setStatus(true, actualPort);
      log(`listening on http://127.0.0.1:${actualPort}`);
      context.subscriptions.push({
        dispose: () => {
          srv.close();
        },
      });
      resolve();
    });
  });
}

function stopServer(): void {
  if (!server) {
    return;
  }
  server.close();
  server = undefined;
  setStatus(false);
  log('server stopped');
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  log('activating');

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  context.subscriptions.push(statusBar);
  setStatus(false);

  context.subscriptions.push(
    vscode.commands.registerCommand('copilotLocalBridge.start', async () => {
      try {
        await startServer(context);
        vscode.window.showInformationMessage(`Copilot Local Bridge started on port ${getConfig().port}`);
      } catch (err) {
        vscode.window.showErrorMessage(`Failed to start bridge: ${String(err)}`);
      }
    }),
    vscode.commands.registerCommand('copilotLocalBridge.stop', () => {
      stopServer();
      vscode.window.showInformationMessage('Copilot Local Bridge stopped');
    }),
    vscode.commands.registerCommand('copilotLocalBridge.status', async () => {
      const { port } = getConfig();
      const running = !!server;
      let modelInfo = 'unknown';
      try {
        const models = await vscode.lm.selectChatModels();
        modelInfo = models.length
          ? models.map((m) => `${m.vendor}/${m.family}`).join(', ')
          : 'none (install Copilot Chat and sign in)';
      } catch (err) {
        modelInfo = `error: ${String(err)}`;
      }
      vscode.window.showInformationMessage(
        `Bridge: ${running ? 'running' : 'stopped'} on :${port} — Models: ${modelInfo}`,
      );
    }),
  );

  // Auto-start on activation.
  try {
    await startServer(context);
  } catch (err) {
    log(`autostart failed: ${String(err)}`);
  }
}

export function deactivate(): void {
  stopServer();
}
