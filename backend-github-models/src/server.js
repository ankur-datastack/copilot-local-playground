import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { runAgent, KNOWN_TOOL_NAMES } from './agent.js';
import { READ_ONLY_TOOLS } from './tools.js';

const PORT = Number(process.env.PORT || 3133);
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const ENDPOINT = process.env.MODELS_ENDPOINT || 'https://models.inference.ai.azure.com';
const DEFAULT_MODEL = process.env.DEFAULT_MODEL || 'gpt-4o-mini';
const ENV_TOKEN = process.env.GITHUB_TOKEN && process.env.GITHUB_TOKEN !== 'ghp_replace_me'
  ? process.env.GITHUB_TOKEN
  : null;

if (!ENV_TOKEN) {
  console.warn('[warn] GITHUB_TOKEN is not set in .env. Clients must provide Authorization: Bearer <token>.');
}

// Pull the bearer token from the request if the client supplied one,
// otherwise fall back to the env-configured token. Browser UI sends a PAT
// from localStorage so users on shared / company laptops don't need .env edits.
function tokenFor(req) {
  const h = req.headers['authorization'] || req.headers['Authorization'];
  if (typeof h === 'string' && /^Bearer\s+\S+/i.test(h)) {
    return h.replace(/^Bearer\s+/i, '').trim();
  }
  return ENV_TOKEN;
}

function requireToken(req, res) {
  const t = tokenFor(req);
  if (!t) {
    res.status(401).json({
      error: 'no_token',
      message:
        'No GitHub token available. Either set GITHUB_TOKEN in .env or sign in via the browser UI (Authorization: Bearer <PAT>).',
    });
    return null;
  }
  return t;
}

const STATIC_CATALOG = [
  { id: 'gpt-4o', name: 'OpenAI GPT-4o', publisher: 'OpenAI' },
  { id: 'gpt-4o-mini', name: 'OpenAI GPT-4o mini', publisher: 'OpenAI' },
  { id: 'o1-mini', name: 'OpenAI o1-mini', publisher: 'OpenAI' },
  { id: 'Phi-3.5-mini-instruct', name: 'Phi-3.5 mini', publisher: 'Microsoft' },
  { id: 'Meta-Llama-3.1-70B-Instruct', name: 'Llama 3.1 70B', publisher: 'Meta' },
  { id: 'Mistral-large', name: 'Mistral Large', publisher: 'Mistral' },
];

const app = express();
app.use(express.json({ limit: '1mb' }));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    backend: 'github-models',
    port: PORT,
    endpoint: ENDPOINT,
    hasEnvToken: !!ENV_TOKEN,
    clientTokenAccepted: !!tokenFor(req),
    capabilities: { chat: true, agent: true, tools: KNOWN_TOOL_NAMES },
  });
});

// Validate a token by calling GitHub's user API. Returns {login, name, avatar}
// so the UI can render a "Signed in as …" badge. If the token is also used
// for GitHub Models, this is a cheap way to prove it's valid.
app.get('/auth/whoami', async (req, res) => {
  const token = tokenFor(req);
  if (!token) return res.status(401).json({ error: 'no_token' });
  try {
    const up = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (!up.ok) {
      const body = await up.text().catch(() => '');
      return res.status(up.status).json({ error: 'github_rejected', status: up.status, body: safeJson(body) });
    }
    const u = await up.json();
    res.json({
      login: u.login,
      id: u.id,
      name: u.name,
      avatar_url: u.avatar_url,
      html_url: u.html_url,
    });
  } catch (err) {
    res.status(502).json({ error: 'github_unreachable', message: String(err.message || err) });
  }
});

// ---- OAuth Device Flow (optional) ----
// Only active when GITHUB_OAUTH_CLIENT_ID is set in the environment. Register
// a GitHub OAuth App with "Enable Device Flow" and put the client_id in .env.
const OAUTH_CLIENT_ID = process.env.GITHUB_OAUTH_CLIENT_ID || '';
const OAUTH_DEFAULT_SCOPE = process.env.GITHUB_OAUTH_SCOPE || 'read:user';

app.post('/auth/device/start', async (_req, res) => {
  if (!OAUTH_CLIENT_ID) {
    return res.status(501).json({
      error: 'device_flow_disabled',
      message: 'Set GITHUB_OAUTH_CLIENT_ID in .env to enable Sign-in with GitHub. Use PAT sign-in instead.',
    });
  }
  try {
    const up = await fetch('https://github.com/login/device/code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ client_id: OAUTH_CLIENT_ID, scope: OAUTH_DEFAULT_SCOPE }),
    });
    if (!up.ok) {
      const body = await up.text().catch(() => '');
      return res.status(up.status).json({ error: 'device_start_failed', body: safeJson(body) });
    }
    res.json(await up.json());
  } catch (err) {
    res.status(502).json({ error: 'github_unreachable', message: String(err.message || err) });
  }
});

app.post('/auth/device/poll', async (req, res) => {
  if (!OAUTH_CLIENT_ID) return res.status(501).json({ error: 'device_flow_disabled' });
  const { device_code } = req.body || {};
  if (!device_code) return res.status(400).json({ error: 'missing_device_code' });
  try {
    const up = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: OAUTH_CLIENT_ID,
        device_code,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }),
    });
    const json = await up.json().catch(() => ({}));
    res.status(up.ok ? 200 : up.status).json(json);
  } catch (err) {
    res.status(502).json({ error: 'github_unreachable', message: String(err.message || err) });
  }
});

app.get('/agent/tools', (_req, res) => {
  res.json({ tools: KNOWN_TOOL_NAMES, readOnly: READ_ONLY_TOOLS });
});

app.post('/agent', async (req, res) => {
  const token = requireToken(req, res);
  if (!token) return;
  const {
    messages,
    model,
    workspace,
    allowedTools,
    maxSteps,
  } = req.body || {};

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
  // res.on('close') fires when the client actually disconnects.
  // req.on('close') would fire as soon as express.json() finishes consuming
  // the request body, which would abort the run immediately.
  res.on('close', () => controller.abort());

  const emit = (event) => {
    try {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    } catch {
      /* client gone */
    }
  };

  emit({ type: 'run_start', workspace: wsAbs, allowedTools: allowed, model: model || DEFAULT_MODEL });

  try {
    await runAgent({
      endpoint: ENDPOINT,
      token,
      model: model || DEFAULT_MODEL,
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

app.get('/models', async (req, res) => {
  const token = tokenFor(req);
  if (!token) {
    // No token available — surface the static fallback list so the UI works.
    return res.json({ models: STATIC_CATALOG, note: 'no_token_static_fallback' });
  }
  try {
    const up = await fetch('https://models.github.ai/catalog/models', {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });
    if (up.ok) {
      const json = await up.json();
      // The catalog returns namespaced IDs like "openai/gpt-4o-mini" but the
      // inference endpoint expects the short name ("gpt-4o-mini"). Strip the
      // publisher prefix so the UI sends IDs the inference endpoint accepts.
      const models = Array.isArray(json)
        ? json.map((m) => {
            const rawId = m.id || m.name;
            const shortId = typeof rawId === 'string' && rawId.includes('/') ? rawId.split('/').pop() : rawId;
            return {
              id: shortId,
              name: m.friendly_name || m.name || shortId,
              publisher: m.publisher || 'unknown',
            };
          })
        : STATIC_CATALOG;
      return res.json({ models });
    }
  } catch (err) {
    console.warn('[models] catalog fetch failed, using static list:', err.message);
  }
  res.json({ models: STATIC_CATALOG });
});

app.post('/chat', async (req, res) => {
  const token = requireToken(req, res);
  if (!token) return;
  const { messages, model, temperature = 0.7, top_p = 1, max_tokens } = req.body || {};
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'missing_messages' });
  }
  const chosenModel = model || DEFAULT_MODEL;
  const startedAt = Date.now();

  let upstream;
  try {
    upstream = await fetch(`${ENDPOINT}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        model: chosenModel,
        messages,
        temperature,
        top_p,
        max_tokens,
        stream: true,
      }),
    });
  } catch (err) {
    console.error('[chat] fetch error', err);
    return res.status(502).json({ error: 'upstream_unreachable', message: String(err.message || err) });
  }

  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '');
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
  let modelName = chosenModel;
  let finishReason;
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
        for (const line of event.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          if (payload === '[DONE]') {
            res.write(
              `data: ${JSON.stringify({ done: true, model: modelName, finishReason, usage, latencyMs: Date.now() - startedAt, chars: assembledChars })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          try {
            const json = JSON.parse(payload);
            modelName = json.model || modelName;
            usage = json.usage || usage;
            const choice = json.choices?.[0];
            if (choice?.finish_reason) finishReason = choice.finish_reason;
            const delta = choice?.delta?.content;
            if (typeof delta === 'string' && delta.length) {
              assembledChars += delta.length;
              res.write(`data: ${JSON.stringify({ delta })}\n\n`);
            }
          } catch {
            /* skip malformed */
          }
        }
      }
    }
    res.write(
      `data: ${JSON.stringify({ done: true, model: modelName, finishReason, usage, latencyMs: Date.now() - startedAt, chars: assembledChars })}\n\n`,
    );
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
  console.log(`[github-models] listening on http://127.0.0.1:${PORT} → ${ENDPOINT}`);
});
