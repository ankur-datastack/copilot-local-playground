import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { CopilotClient } from './copilotClient.js';
import { runCopilotAgent, KNOWN_TOOL_NAMES } from './agent.js';
import { READ_ONLY_TOOLS } from './tools.js';

const PORT = Number(process.env.PORT || 3132);
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';

function requireEnv(name) {
  const v = process.env[name];
  if (!v || v === 'ghp_replace_me') {
    console.error(`[fatal] missing env var ${name} — copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return v;
}

const client = new CopilotClient({
  pat: requireEnv('GITHUB_PAT'),
  tokenUrl: process.env.COPILOT_TOKEN_URL || 'https://api.github.com/copilot_internal/v2/token',
  chatUrl: process.env.COPILOT_CHAT_URL || 'https://proxy.individual.githubcopilot.com/chat/completions',
  editorVersion: process.env.COPILOT_EDITOR_VERSION || 'vscode/1.92.0',
  pluginVersion: process.env.COPILOT_PLUGIN_VERSION || 'copilot-chat/0.18.0',
  userAgent: process.env.COPILOT_USER_AGENT || 'GitHubCopilotChat/0.18.0',
});

const app = express();
app.use(express.json({ limit: '1mb' }));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.get('/health', async (_req, res) => {
  let tokenOk = false;
  let tokenError;
  try {
    await client.getSessionToken();
    tokenOk = true;
  } catch (err) {
    tokenError = String(err.message || err);
  }
  res.json({
    ok: tokenOk,
    backend: 'copilot-direct',
    port: PORT,
    tokenError,
    capabilities: { chat: true, agent: true, tools: KNOWN_TOOL_NAMES },
  });
});

app.get('/agent/tools', (_req, res) => {
  res.json({ tools: KNOWN_TOOL_NAMES, readOnly: READ_ONLY_TOOLS });
});

app.post('/agent', async (req, res) => {
  const { messages, model, workspace, allowedTools, maxSteps } = req.body || {};
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'missing_messages' });
  }
  if (typeof workspace !== 'string' || !workspace) {
    return res.status(400).json({ error: 'missing_workspace' });
  }
  const wsAbs = path.resolve(workspace);
  const allowed = Array.isArray(allowedTools) && allowedTools.length
    ? allowedTools.filter((t) => KNOWN_TOOL_NAMES.includes(t))
    : READ_ONLY_TOOLS;

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const controller = new AbortController();
  res.on('close', () => controller.abort());
  const emit = (event) => { try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch { /* gone */ } };

  emit({ type: 'run_start', workspace: wsAbs, allowedTools: allowed, model: model || 'gpt-4o' });

  try {
    await runCopilotAgent({
      client,
      model: model || 'gpt-4o',
      messages,
      workspace: wsAbs,
      allowedTools: allowed,
      maxSteps: Number.isFinite(maxSteps) ? Math.min(maxSteps, 20) : 8,
      emit,
      signal: controller.signal,
    });
  } catch (err) {
    emit({ type: 'error', message: String(err.message || err) });
  } finally {
    res.write('data: [DONE]\n\n');
    res.end();
  }
});

app.post('/chat', async (req, res) => {
  const { messages, model, temperature, top_p } = req.body || {};
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'missing_messages' });
  }

  const startedAt = Date.now();
  let upstream;
  try {
    upstream = await client.streamChat({ messages, model, temperature, top_p });
  } catch (err) {
    console.error('[chat] token/exchange error', err);
    return res.status(502).json({ error: 'upstream_unreachable', message: String(err.message || err) });
  }

  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '');
    console.error(`[chat] upstream ${upstream.status}: ${text}`);
    return res.status(upstream.status).json({
      error: 'upstream_error',
      status: upstream.status,
      body: safeJson(text),
    });
  }

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  let assembledChars = 0;
  let finishReason;
  let modelName;
  let usage;

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  req.on('close', () => {
    try {
      reader.cancel();
    } catch {
      /* ignore */
    }
  });

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const events = buffer.split('\n\n');
      buffer = events.pop() ?? '';

      for (const event of events) {
        const lines = event.split('\n').filter((l) => l.startsWith('data:'));
        for (const line of lines) {
          const payload = line.slice(5).trim();
          if (!payload) continue;
          if (payload === '[DONE]') {
            res.write(`data: ${JSON.stringify({ done: true, model: modelName, finishReason, usage, latencyMs: Date.now() - startedAt, chars: assembledChars })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          try {
            const json = JSON.parse(payload);
            modelName = json.model || modelName;
            usage = json.usage || usage;
            const choice = json.choices?.[0];
            const delta = choice?.delta?.content;
            if (choice?.finish_reason) finishReason = choice.finish_reason;
            if (typeof delta === 'string' && delta.length) {
              assembledChars += delta.length;
              res.write(`data: ${JSON.stringify({ delta })}\n\n`);
            }
          } catch (err) {
            console.warn('[chat] malformed SSE chunk', payload);
          }
        }
      }
    }
    // Stream ended without [DONE]
    res.write(`data: ${JSON.stringify({ done: true, model: modelName, finishReason, usage, latencyMs: Date.now() - startedAt, chars: assembledChars })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  } catch (err) {
    console.error('[chat] streaming error', err);
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ error: String(err.message || err) })}\n\n`);
      res.end();
    }
  }
});

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

app.listen(PORT, '127.0.0.1', () => {
  console.log(`[copilot-direct] listening on http://127.0.0.1:${PORT}`);
});
