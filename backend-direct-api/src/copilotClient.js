import { randomUUID } from 'node:crypto';

/**
 * Minimal Copilot client.
 *
 * - Exchanges a GitHub PAT for a short-lived Copilot session token via
 *   GET https://api.github.com/copilot_internal/v2/token
 * - Caches the token until ~60 s before expiry, then refreshes.
 * - Forwards chat completions to the Copilot chat endpoint with headers the
 *   upstream service expects.
 *
 * This uses undocumented endpoints and may break at any time. GitHub's TOS
 * restrict automated access outside of first-party clients — use this for
 * local experimentation only, with your own account.
 */
export class CopilotClient {
  constructor(config) {
    this.pat = config.pat;
    this.tokenUrl = config.tokenUrl;
    this.chatUrl = config.chatUrl;
    this.editorVersion = config.editorVersion;
    this.pluginVersion = config.pluginVersion;
    this.userAgent = config.userAgent;
    this.cached = null; // { token, expiresAt }
    this.machineId = randomUUID();
    this.sessionId = randomUUID();
  }

  async getSessionToken() {
    const now = Math.floor(Date.now() / 1000);
    if (this.cached && this.cached.expiresAt - 60 > now) {
      return this.cached.token;
    }
    const res = await fetch(this.tokenUrl, {
      method: 'GET',
      headers: {
        Authorization: `token ${this.pat}`,
        'User-Agent': this.userAgent,
        'Editor-Version': this.editorVersion,
        'Editor-Plugin-Version': this.pluginVersion,
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      const body = await res.text();
      const err = new Error(`token_exchange_failed: ${res.status} ${body}`);
      err.status = res.status;
      err.body = body;
      throw err;
    }
    const json = await res.json();
    if (!json.token || typeof json.expires_at !== 'number') {
      throw new Error(`token_exchange_malformed: ${JSON.stringify(json)}`);
    }
    this.cached = { token: json.token, expiresAt: json.expires_at };
    return json.token;
  }

  /**
   * Start a streaming chat completion. Returns the upstream fetch Response;
   * caller is responsible for consuming `response.body` as SSE.
   */
  async streamChat({ messages, model = 'gpt-4o', temperature = 0.2, top_p = 1 }) {
    const token = await this.getSessionToken();
    const body = {
      model,
      messages,
      temperature,
      top_p,
      n: 1,
      stream: true,
    };
    const res = await fetch(this.chatUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'User-Agent': this.userAgent,
        'Editor-Version': this.editorVersion,
        'Editor-Plugin-Version': this.pluginVersion,
        'Openai-Intent': 'conversation-panel',
        'X-Request-Id': randomUUID(),
        'VScode-SessionId': this.sessionId,
        'VScode-MachineId': this.machineId,
        'Copilot-Integration-Id': 'vscode-chat',
      },
      body: JSON.stringify(body),
    });
    return res;
  }
}
