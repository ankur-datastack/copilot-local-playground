import { store, newConversationId, titleFromFirstUserMessage, formatRelativeTime } from './store.js';

const BACKENDS = {
  vscode: { label: 'VS Code Extension', base: 'http://127.0.0.1:3131', supportsModels: true,  supportsAuthHeader: false, supportsAgent: true  },
  direct: { label: 'Direct Copilot API', base: 'http://127.0.0.1:3132', supportsModels: false, supportsAuthHeader: false, supportsAgent: true  },
  models: { label: 'GitHub Models',      base: 'http://127.0.0.1:3133', supportsModels: true,  supportsAuthHeader: true,  supportsAgent: true  },
};

const DEFAULT_MODELS = {
  vscode: [{ id: 'gpt-4o', name: 'GPT-4o' }],
  direct: [{ id: 'gpt-4o', name: 'GPT-4o' }, { id: 'gpt-4o-mini', name: 'GPT-4o mini' }],
  models: [{ id: 'gpt-4o', name: 'GPT-4o' }, { id: 'gpt-4o-mini', name: 'GPT-4o mini' }],
};

const PREFERRED_DEFAULTS = ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1'];

const SYSTEM_PROMPT_CHAT =
  'You are a helpful coding assistant. Answer in GitHub-flavored markdown. Use fenced code blocks with language tags.';

// ---- DOM ----
const els = {
  mode: document.getElementById('mode'),
  backend: document.getElementById('backend'),
  model: document.getElementById('model'),
  refresh: document.getElementById('refresh-models'),
  health: document.getElementById('health'),
  signin: document.getElementById('signin'),
  toggleSidebar: document.getElementById('toggle-sidebar'),
  sidebar: document.getElementById('sidebar'),
  newChat: document.getElementById('new-chat'),
  convList: document.getElementById('conv-list'),
  userFoot: document.getElementById('user-foot'),
  agentBar: document.getElementById('agent-bar'),
  workspace: document.getElementById('workspace'),
  maxSteps: document.getElementById('max-steps'),
  toolBoxes: document.querySelectorAll('.agent-bar .tools input[type=checkbox]'),
  chat: document.getElementById('chat'),
  input: document.getElementById('input'),
  send: document.getElementById('send'),
  clear: document.getElementById('clear'),
  status: document.getElementById('status'),
  // modal
  modal: document.getElementById('auth-modal'),
  patInput: document.getElementById('pat-input'),
  authError: document.getElementById('auth-error'),
  authSave: document.getElementById('auth-save'),
  authCancel: document.getElementById('auth-cancel'),
  deviceStart: document.getElementById('device-start'),
  deviceStatus: document.getElementById('device-status'),
};

// ---- State ----
const state = {
  mode: 'chat',
  backend: 'models',
  model: 'gpt-4o-mini',
  workspace: '/Users/ankurchopra/repo_projects/copilot-local',
  maxSteps: 8,
  conversation: null, // current Conversation object (loaded from store)
  inFlight: null,
};

// ---- Conversation helpers ----
function newConversation() {
  const conv = {
    id: newConversationId(),
    title: 'New chat',
    mode: state.mode,
    backend: state.backend,
    model: state.model,
    workspace: state.workspace,
    messages: [{ role: 'system', content: SYSTEM_PROMPT_CHAT }],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  store.upsertConversation(conv);
  store.setActiveId(conv.id);
  state.conversation = conv;
  renderSidebar();
  renderConversation();
  return conv;
}

function loadConversation(id) {
  const conv = store.getConversation(id);
  if (!conv) return;
  state.conversation = conv;
  state.mode = conv.mode || 'chat';
  state.backend = conv.backend || 'models';
  state.model = conv.model || 'gpt-4o-mini';
  state.workspace = conv.workspace || state.workspace;
  els.mode.value = state.mode;
  els.backend.value = state.backend;
  els.workspace.value = state.workspace;
  store.setActiveId(id);
  applyMode();
  loadModels().then(() => {
    if ([...els.model.options].some((o) => o.value === state.model)) {
      els.model.value = state.model;
    }
  });
  renderSidebar();
  renderConversation();
}

function persistCurrent() {
  if (!state.conversation) return;
  const c = state.conversation;
  c.mode = state.mode;
  c.backend = state.backend;
  c.model = state.model;
  c.workspace = state.workspace;
  c.title = titleFromFirstUserMessage(c.messages, c.title);
  store.upsertConversation(c);
  renderSidebar();
}

function deleteConversation(id) {
  store.deleteConversation(id);
  if (state.conversation?.id === id) {
    state.conversation = null;
    const remaining = store.listConversations();
    if (remaining.length) loadConversation(remaining[0].id);
    else newConversation();
  } else {
    renderSidebar();
  }
}

// ---- Sidebar UI ----
function renderSidebar() {
  const list = store.listConversations();
  const activeId = store.getActiveId();
  els.convList.innerHTML = '';
  for (const c of list) {
    const li = document.createElement('li');
    if (c.id === activeId) li.classList.add('active');
    li.innerHTML = `
      <div class="conv-title">${escapeHtml(c.title || 'New chat')}</div>
      <div class="conv-meta">${c.mode} · ${formatRelativeTime(c.updatedAt)}</div>
      <button class="conv-del" title="Delete">×</button>`;
    li.addEventListener('click', (e) => {
      if (e.target.classList.contains('conv-del')) return;
      loadConversation(c.id);
    });
    li.querySelector('.conv-del').addEventListener('click', (e) => {
      e.stopPropagation();
      if (confirm(`Delete "${c.title}"?`)) deleteConversation(c.id);
    });
    els.convList.appendChild(li);
  }
  if (list.length === 0) {
    els.convList.innerHTML = '<li style="cursor:default;color:var(--muted);font-size:12px;">No conversations yet.</li>';
  }
}

function renderConversation() {
  els.chat.innerHTML = '';
  if (!state.conversation) return;
  for (const m of state.conversation.messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      // Render saved tool messages as collapsed cards.
      const card = document.createElement('details');
      card.className = 'tool-card';
      card.innerHTML = `
        <summary>
          <span class="badge ok">tool</span>
          <strong>${escapeHtml(m.name || 'tool')}</strong>
          <span class="args">(saved result)</span>
        </summary>
        <pre>${escapeHtml(typeof m.content === 'string' ? m.content : JSON.stringify(m.content, null, 2))}</pre>`;
      els.chat.appendChild(card);
      continue;
    }
    appendMessage(m.role, m.content || '');
  }
  els.chat.scrollTop = els.chat.scrollHeight;
}

// ---- Render helpers ----
function render(text) {
  if (window.marked) return window.marked.parse(text || '', { breaks: true, gfm: true });
  return escapeHtml(text || '');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function appendMessage(role, initialText = '') {
  const div = document.createElement('div');
  div.className = `message ${role}`;
  div.innerHTML = `<div class="role">${role}</div><div class="body"></div><div class="meta"></div>`;
  const body = div.querySelector('.body');
  body.innerHTML = render(initialText);
  els.chat.appendChild(div);
  els.chat.scrollTop = els.chat.scrollHeight;
  return {
    el: div,
    body,
    setText(t) { body.innerHTML = render(t); els.chat.scrollTop = els.chat.scrollHeight; },
    setMeta(t) { div.querySelector('.meta').textContent = t; },
    markStreaming(on) { body.classList.toggle('cursor-blink', on); },
  };
}

// ---- Auth ----
function authHeader() {
  const tok = store.getToken();
  return tok ? { Authorization: `Bearer ${tok}` } : {};
}

async function refreshUser() {
  const cfg = BACKENDS[state.backend];
  if (!cfg.supportsAuthHeader) {
    renderSigninButton(null);
    return;
  }
  try {
    const r = await fetch(`${cfg.base}/auth/whoami`, { headers: authHeader() });
    if (r.ok) {
      const u = await r.json();
      store.setUser(u);
      renderSigninButton(u);
      return;
    }
  } catch { /* ignore */ }
  store.setUser(null);
  renderSigninButton(null);
}

function renderSigninButton(user) {
  if (user?.login) {
    els.signin.textContent = `@${user.login}`;
    els.signin.classList.add('signed-in');
    els.userFoot.innerHTML = `
      ${user.avatar_url ? `<img src="${user.avatar_url}" alt="" />` : ''}
      <span>@${escapeHtml(user.login)}</span>
      <button class="signout" id="btn-signout">Sign out</button>`;
    document.getElementById('btn-signout')?.addEventListener('click', () => {
      store.clearAuth();
      refreshUser();
      healthCheck();
    });
  } else {
    els.signin.textContent = 'Sign in';
    els.signin.classList.remove('signed-in');
    els.userFoot.textContent = 'Not signed in';
  }
}

function openAuthModal() {
  els.modal.hidden = false;
  els.patInput.value = '';
  els.authError.hidden = true;
  setTimeout(() => els.patInput.focus(), 50);
}
function closeAuthModal() { els.modal.hidden = true; }

async function saveTokenFromModal() {
  const tok = els.patInput.value.trim();
  if (!tok) {
    els.authError.textContent = 'Paste a token first.';
    els.authError.hidden = false;
    return;
  }
  els.authError.hidden = true;
  els.authSave.disabled = true;
  try {
    const r = await fetch(`${BACKENDS.models.base}/auth/whoami`, {
      headers: { Authorization: `Bearer ${tok}` },
    });
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      els.authError.textContent = `GitHub rejected the token: ${body.body?.message || body.message || `HTTP ${r.status}`}`;
      els.authError.hidden = false;
      return;
    }
    const user = await r.json();
    store.setToken(tok);
    store.setUser(user);
    renderSigninButton(user);
    closeAuthModal();
    healthCheck();
    loadModels();
  } catch (err) {
    els.authError.textContent = `Could not reach the local backend on :3133. Is it running? (${err.message})`;
    els.authError.hidden = false;
  } finally {
    els.authSave.disabled = false;
  }
}

// ---- Device flow (optional) ----
let devicePollTimer = null;
async function startDeviceFlow() {
  els.deviceStatus.textContent = 'Asking GitHub for a device code…';
  try {
    const r = await fetch(`${BACKENDS.models.base}/auth/device/start`, { method: 'POST' });
    const json = await r.json();
    if (!r.ok) {
      els.deviceStatus.innerHTML = `Device flow not configured. ${escapeHtml(json.message || '')}`;
      return;
    }
    els.deviceStatus.innerHTML = `
      Open <a href="${json.verification_uri}" target="_blank">${json.verification_uri}</a>
      and enter <code>${escapeHtml(json.user_code)}</code>.<br />
      Waiting for confirmation…`;
    if (devicePollTimer) clearInterval(devicePollTimer);
    devicePollTimer = setInterval(async () => {
      try {
        const pr = await fetch(`${BACKENDS.models.base}/auth/device/poll`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ device_code: json.device_code }),
        });
        const pj = await pr.json();
        if (pj.access_token) {
          clearInterval(devicePollTimer);
          devicePollTimer = null;
          store.setToken(pj.access_token);
          await refreshUser();
          closeAuthModal();
          healthCheck();
        } else if (pj.error && pj.error !== 'authorization_pending' && pj.error !== 'slow_down') {
          clearInterval(devicePollTimer);
          devicePollTimer = null;
          els.deviceStatus.textContent = `Device flow failed: ${pj.error}`;
        }
      } catch { /* keep polling */ }
    }, (json.interval || 5) * 1000);
  } catch (err) {
    els.deviceStatus.textContent = `Could not start device flow: ${err.message}`;
  }
}

// ---- Health & models ----
async function healthCheck() {
  els.health.textContent = 'checking…';
  els.health.className = 'pill';
  const cfg = BACKENDS[state.backend];
  try {
    const r = await fetch(`${cfg.base}/health`, { headers: authHeader(), cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const json = await r.json();
    if (json.ok) {
      els.health.textContent = `${cfg.label} · online`;
      els.health.className = 'pill ok';
    } else {
      els.health.textContent = json.tokenError ? 'auth error' : 'unhealthy';
      els.health.className = 'pill bad';
    }
  } catch {
    els.health.textContent = 'unreachable';
    els.health.className = 'pill bad';
  }
}

function pickDefault(models) {
  for (const id of PREFERRED_DEFAULTS) {
    const hit = models.find((m) => m.id === id);
    if (hit) return hit.id;
  }
  return models[0]?.id;
}

async function loadModels() {
  const cfg = BACKENDS[state.backend];
  els.model.innerHTML = '';
  const add = (m) => {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.name || m.id;
    els.model.appendChild(opt);
  };
  let models = null;
  if (cfg.supportsModels) {
    try {
      const r = await fetch(`${cfg.base}/models`, { headers: authHeader(), cache: 'no-store' });
      if (r.ok) {
        const { models: list } = await r.json();
        if (Array.isArray(list) && list.length) models = list;
      }
    } catch { /* ignore */ }
  }
  if (!models) models = DEFAULT_MODELS[state.backend];
  models.forEach(add);
  state.model = pickDefault(models);
  els.model.value = state.model;
}

// ---- Send (chat mode) ----
async function send() {
  const text = els.input.value.trim();
  if (!text || state.inFlight) return;
  if (!state.conversation) newConversation();

  state.conversation.messages.push({ role: 'user', content: text });
  appendMessage('user', text);
  els.input.value = '';
  els.status.textContent = '';
  persistCurrent();

  const cfg = BACKENDS[state.backend];
  const assistant = appendMessage('assistant', '');
  assistant.markStreaming(true);
  let assembled = '';
  const startedAt = performance.now();

  const controller = new AbortController();
  state.inFlight = controller;
  els.send.textContent = 'Stop';

  try {
    const r = await fetch(`${cfg.base}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...authHeader() },
      body: JSON.stringify({
        messages: state.conversation.messages,
        model: state.model,
        stream: true,
      }),
      signal: controller.signal,
    });
    if (!r.ok) throw new Error(humanizeError(r.status, await r.text(), cfg, state.model));

    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let meta = {};
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split('\n\n');
      buffer = events.pop() ?? '';
      for (const ev of events) {
        for (const line of ev.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const json = JSON.parse(payload);
            if (json.delta) { assembled += json.delta; assistant.setText(assembled); }
            if (json.done) meta = json;
            if (json.error) throw new Error(json.error);
          } catch { /* ignore */ }
        }
      }
    }
    assistant.markStreaming(false);
    state.conversation.messages.push({ role: 'assistant', content: assembled });
    persistCurrent();
    const ms = Math.round(performance.now() - startedAt);
    const bits = [`${ms} ms`, `backend: ${cfg.label}`];
    if (meta.model) bits.push(`model: ${typeof meta.model === 'string' ? meta.model : meta.model.family || meta.model.id}`);
    if (meta.usage?.total_tokens) bits.push(`tokens: ${meta.usage.total_tokens}`);
    assistant.setMeta(bits.join(' · '));
  } catch (err) {
    assistant.markStreaming(false);
    if (err.name === 'AbortError') assistant.setMeta('cancelled');
    else { assistant.setText(`**Error:** ${err.message || String(err)}`); assistant.setMeta('failed'); }
  } finally {
    state.inFlight = null;
    els.send.textContent = 'Send';
  }
}

function humanizeError(status, body, cfg, model) {
  let parsed;
  try { parsed = JSON.parse(body); } catch { /* keep as string */ }
  const code = parsed?.body?.error?.code || parsed?.error;
  const upstream = parsed?.body?.error?.message || parsed?.message || body;

  if (cfg.base.endsWith(':3132') && /token_exchange_failed/.test(body)) {
    return 'The Direct Copilot API account has no active Copilot subscription (404 from copilot_internal/v2/token). Switch the Backend dropdown to GitHub Models.';
  }
  if (code === 'no_token') {
    return 'No GitHub token available. Click "Sign in" in the top-right and paste a PAT.';
  }
  if (code === 'unavailable_model' || /unavailable_model/.test(body)) {
    return `Model **${model}** is gated for this account tier. Try \`gpt-4o-mini\` or \`gpt-4o\`.`;
  }
  if (code === 'unknown_model') return `Unknown model id ${model}. Refresh the model list (↻).`;
  if (status === 401) return 'HTTP 401 — token missing, wrong, or out of scope.';
  if (status === 403) return 'HTTP 403 — authenticated but not authorized.';
  return `HTTP ${status}: ${upstream}`;
}

// ---- Send (agent mode) ----
function addToolCard(step, id, name, args) {
  const details = document.createElement('details');
  details.className = 'tool-card';
  details.id = `tool-${id}`;
  const argSummary = typeof args === 'object' ? JSON.stringify(args) : String(args);
  details.innerHTML = `
    <summary>
      <span class="badge">step ${step}</span>
      <strong>${escapeHtml(name)}</strong>
      <span class="args">${escapeHtml(argSummary).slice(0, 200)}</span>
      <span class="badge pending">…running</span>
    </summary>
    <pre class="result">running…</pre>`;
  els.chat.appendChild(details);
  els.chat.scrollTop = els.chat.scrollHeight;
  return details;
}
function finishToolCard(id, ok, result) {
  const el = document.getElementById(`tool-${id}`);
  if (!el) return;
  const status = el.querySelector('.pending');
  if (status) {
    status.classList.remove('pending');
    status.classList.add(ok ? 'ok' : 'err');
    status.textContent = ok ? 'ok' : 'error';
  }
  const pre = el.querySelector('pre.result');
  if (pre) pre.textContent = JSON.stringify(result, null, 2);
}

async function sendAgent() {
  const text = els.input.value.trim();
  if (!text || state.inFlight) return;
  const workspace = els.workspace.value.trim();
  if (!workspace) { els.status.textContent = 'Agent mode requires a workspace path.'; return; }
  const allowedTools = Array.from(els.toolBoxes).filter((b) => b.checked).map((b) => b.value);
  if (allowedTools.length === 0) { els.status.textContent = 'Enable at least one tool.'; return; }
  if (!state.conversation) newConversation();

  state.workspace = workspace;
  state.conversation.messages.push({ role: 'user', content: text });
  appendMessage('user', text);
  els.input.value = '';
  els.status.textContent = `Agent running in ${workspace} with tools: ${allowedTools.join(', ')}`;
  persistCurrent();

  const controller = new AbortController();
  state.inFlight = controller;
  els.send.textContent = 'Stop';

  let finalAssistantText = '';
  let lastStep = 0;
  let meta = {};
  const startedAt = performance.now();

  const cfg = BACKENDS[state.backend];
  if (!cfg.supportsAgent) {
    els.status.textContent = `${cfg.label} does not support agent mode.`;
    state.inFlight = null;
    els.send.textContent = 'Send';
    return;
  }

  try {
    const r = await fetch(`${cfg.base}/agent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...authHeader() },
      body: JSON.stringify({
        messages: state.conversation.messages,
        model: state.model,
        workspace,
        allowedTools,
        maxSteps: Number(els.maxSteps.value) || 8,
      }),
      signal: controller.signal,
    });
    if (!r.ok) throw new Error(humanizeError(r.status, await r.text(), cfg, state.model));

    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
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
          if (!payload || payload === '[DONE]') continue;
          let json;
          try { json = JSON.parse(payload); } catch { continue; }
          handleAgentEvent(json,
            (t) => { finalAssistantText = t; },
            (m) => { meta = m; lastStep = m.steps; });
        }
      }
    }
    if (finalAssistantText) {
      state.conversation.messages.push({ role: 'assistant', content: finalAssistantText });
    }
    persistCurrent();
    const ms = Math.round(performance.now() - startedAt);
    els.status.textContent = `done — ${lastStep || '?'} step(s), ${ms} ms${meta.usage ? `, ${meta.usage.total_tokens} tokens` : ''}`;
  } catch (err) {
    if (err.name === 'AbortError') els.status.textContent = 'aborted';
    else {
      appendMessage('assistant', `**Agent error:** ${err.message || String(err)}`);
      els.status.textContent = 'failed';
    }
  } finally {
    state.inFlight = null;
    els.send.textContent = 'Send';
  }
}

function handleAgentEvent(ev, setAssistantText, setMeta) {
  switch (ev.type) {
    case 'tool_call':
      addToolCard(ev.step, ev.id, ev.name, ev.args);
      // Persist the tool call so refresh shows it.
      state.conversation.messages.push({
        role: 'tool',
        tool_call_id: ev.id,
        name: ev.name,
        content: JSON.stringify({ args: ev.args }),
      });
      return;
    case 'tool_result':
      finishToolCard(ev.id, ev.ok, ev.result);
      // Replace the placeholder tool message with the actual result.
      const msg = state.conversation.messages.findLast?.((m) => m.role === 'tool' && m.tool_call_id === ev.id);
      if (msg) msg.content = JSON.stringify(ev.result).slice(0, 16000);
      return;
    case 'assistant_text': {
      const m = appendMessage('assistant', ev.content);
      m.setMeta(`step ${ev.step}`);
      setAssistantText(ev.content);
      return;
    }
    case 'done': setMeta(ev); return;
    case 'error': appendMessage('assistant', `**Agent error:** ${ev.body ? JSON.stringify(ev.body) : ev.message || ''}`); return;
    default: return;
  }
}

// ---- Mode + UI wiring ----
function dispatchSend() {
  if (state.inFlight) return state.inFlight.abort();
  return state.mode === 'agent' ? sendAgent() : send();
}

function applyMode() {
  state.mode = els.mode.value;
  els.agentBar.hidden = state.mode !== 'agent';
}

function clearChat() {
  if (!state.conversation) return;
  state.conversation.messages = [{ role: 'system', content: SYSTEM_PROMPT_CHAT }];
  persistCurrent();
  renderConversation();
}

els.mode.addEventListener('change', () => { applyMode(); persistCurrent(); });
els.backend.addEventListener('change', async () => {
  state.backend = els.backend.value;
  persistCurrent();
  await loadModels();
  await refreshUser();
  healthCheck();
});
els.model.addEventListener('change', () => { state.model = els.model.value; persistCurrent(); });
els.refresh.addEventListener('click', async () => { await loadModels(); healthCheck(); });
els.send.addEventListener('click', dispatchSend);
els.clear.addEventListener('click', clearChat);
els.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); dispatchSend(); }
});
els.workspace.addEventListener('change', () => { state.workspace = els.workspace.value; persistCurrent(); });
els.toggleSidebar.addEventListener('click', () => els.sidebar.classList.toggle('collapsed'));
els.newChat.addEventListener('click', () => newConversation());
els.signin.addEventListener('click', openAuthModal);
els.authSave.addEventListener('click', saveTokenFromModal);
els.authCancel.addEventListener('click', closeAuthModal);
els.deviceStart.addEventListener('click', startDeviceFlow);
els.modal.addEventListener('click', (e) => { if (e.target === els.modal) closeAuthModal(); });

// ---- Boot ----
(async function boot() {
  els.workspace.value = state.workspace;
  // Load existing conversations
  const list = store.listConversations();
  const activeId = store.getActiveId();
  if (list.length && activeId && list.find((c) => c.id === activeId)) {
    loadConversation(activeId);
  } else if (list.length) {
    loadConversation(list[0].id);
  } else {
    newConversation();
  }
  await loadModels();
  await refreshUser();
  healthCheck();
  setInterval(healthCheck, 15000);

  // First-visit UX: if there's no stored token AND the currently selected
  // backend actually needs one, auto-open the sign-in modal so the user
  // doesn't have to hunt for the button.
  const needsAuth = BACKENDS[state.backend].supportsAuthHeader && !store.getToken();
  if (needsAuth) {
    // If the backend has a Device Flow client_id configured, try to start it
    // automatically; otherwise, just reveal the PAT modal.
    openAuthModal();
    try {
      const probe = await fetch(`${BACKENDS.models.base}/auth/device/start`, { method: 'POST' });
      if (probe.ok) {
        // Device Flow is configured — the probe already consumed one attempt,
        // so render the response and resume polling with it.
        const json = await probe.json();
        els.deviceStatus.innerHTML = `
          Open <a href="${json.verification_uri}" target="_blank" rel="noreferrer">${json.verification_uri}</a>
          and enter <code>${escapeHtml(json.user_code)}</code>.<br />
          Waiting for GitHub…`;
        els.deviceStart.textContent = 'Retry device flow';
        // Hand off to the existing polling helper using the same device_code.
        resumeDevicePolling(json);
      }
    } catch { /* backend not up yet — modal is still open for manual PAT */ }
  }
})();

function resumeDevicePolling(json) {
  if (devicePollTimer) clearInterval(devicePollTimer);
  devicePollTimer = setInterval(async () => {
    try {
      const pr = await fetch(`${BACKENDS.models.base}/auth/device/poll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_code: json.device_code }),
      });
      const pj = await pr.json();
      if (pj.access_token) {
        clearInterval(devicePollTimer);
        devicePollTimer = null;
        store.setToken(pj.access_token);
        await refreshUser();
        closeAuthModal();
        healthCheck();
        loadModels();
      } else if (pj.error && pj.error !== 'authorization_pending' && pj.error !== 'slow_down') {
        clearInterval(devicePollTimer);
        devicePollTimer = null;
        els.deviceStatus.textContent = `Device flow failed: ${pj.error}`;
      }
    } catch { /* keep polling */ }
  }, (json.interval || 5) * 1000);
}
