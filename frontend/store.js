// localStorage-backed store for conversations and the user's PAT.
// Schema:
//   copilot-local:v1:conversations = [{id, title, mode, backend, model, workspace, messages, createdAt, updatedAt}]
//   copilot-local:v1:active-id     = string
//   copilot-local:v1:token         = string (PAT)
//   copilot-local:v1:user          = {login, avatar_url, ...}

const K = {
  conversations: 'copilot-local:v1:conversations',
  active: 'copilot-local:v1:active-id',
  token: 'copilot-local:v1:token',
  user: 'copilot-local:v1:user',
};

export const store = {
  // ---- conversations ----
  listConversations() {
    try {
      const raw = localStorage.getItem(K.conversations);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  },

  saveAll(list) {
    localStorage.setItem(K.conversations, JSON.stringify(list));
  },

  getActiveId() {
    return localStorage.getItem(K.active);
  },
  setActiveId(id) {
    if (id == null) localStorage.removeItem(K.active);
    else localStorage.setItem(K.active, id);
  },

  getConversation(id) {
    return this.listConversations().find((c) => c.id === id) || null;
  },

  upsertConversation(conv) {
    const list = this.listConversations();
    const idx = list.findIndex((c) => c.id === conv.id);
    conv.updatedAt = Date.now();
    if (idx === -1) {
      conv.createdAt = conv.createdAt || Date.now();
      list.unshift(conv);
    } else {
      list[idx] = { ...list[idx], ...conv };
      // bubble the edited item to the top
      const [hit] = list.splice(idx, 1);
      list.unshift(hit);
    }
    this.saveAll(list);
    return conv;
  },

  deleteConversation(id) {
    this.saveAll(this.listConversations().filter((c) => c.id !== id));
    if (this.getActiveId() === id) this.setActiveId(null);
  },

  renameConversation(id, title) {
    const list = this.listConversations();
    const c = list.find((x) => x.id === id);
    if (!c) return;
    c.title = title;
    c.updatedAt = Date.now();
    this.saveAll(list);
  },

  // ---- auth ----
  getToken() {
    return localStorage.getItem(K.token) || '';
  },
  setToken(tok) {
    if (!tok) localStorage.removeItem(K.token);
    else localStorage.setItem(K.token, tok);
  },
  getUser() {
    try {
      const raw = localStorage.getItem(K.user);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },
  setUser(u) {
    if (!u) localStorage.removeItem(K.user);
    else localStorage.setItem(K.user, JSON.stringify(u));
  },
  clearAuth() {
    localStorage.removeItem(K.token);
    localStorage.removeItem(K.user);
  },
};

export function newConversationId() {
  // Avoids depending on crypto.randomUUID for old browsers, but uses it when available.
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return 'c_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export function titleFromFirstUserMessage(messages, fallback = 'New chat') {
  const first = messages.find((m) => m.role === 'user');
  if (!first) return fallback;
  const text = String(first.content || '').trim().replace(/\s+/g, ' ');
  return text.length > 48 ? text.slice(0, 45) + '…' : text || fallback;
}

export function formatRelativeTime(ts) {
  const diff = Date.now() - ts;
  const m = Math.round(diff / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(ts).toLocaleDateString();
}
