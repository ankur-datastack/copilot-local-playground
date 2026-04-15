# Copilot Local Bridge (VS Code Extension)

Starts a loopback HTTP server inside the VS Code extension host that proxies
requests to the VS Code Language Model API (GitHub Copilot). Lets a local
browser-based UI call Copilot without using any private HTTP endpoints.

## Endpoints

All on `http://127.0.0.1:3131` by default.

| Method | Path     | Purpose                                               |
|--------|----------|-------------------------------------------------------|
| GET    | /health  | Liveness probe.                                       |
| GET    | /models  | Lists models returned by `vscode.lm.selectChatModels`.|
| POST   | /chat    | Send `{ messages, model?, stream? }`, receive SSE.    |

### /chat request body

```json
{
  "messages": [
    { "role": "system", "content": "You are a helpful coding assistant." },
    { "role": "user", "content": "Write a haiku about streams." }
  ],
  "model": "gpt-4o",
  "stream": true
}
```

### /chat streaming response (SSE)

```
data: {"delta":"Over stdin's edge"}
data: {"delta":"\nbytes..."}
data: {"done":true,"model":{"id":"...","family":"gpt-4o"},"latencyMs":812}
data: [DONE]
```

## Install (dev)

```bash
cd vscode-extension
npm install
npm run compile
# Package into a .vsix
npm run package
# Install the resulting .vsix in VS Code:
code --install-extension copilot-local-bridge-0.1.0.vsix
```

Then reload VS Code. The extension auto-starts on activation; a status bar
item `Copilot Bridge :3131` confirms it's live.

## Commands

- `Copilot Local Bridge: Start Server`
- `Copilot Local Bridge: Stop Server`
- `Copilot Local Bridge: Show Status`

## Prerequisites

- VS Code 1.90+
- GitHub Copilot Chat extension installed and signed in
  (otherwise `vscode.lm.selectChatModels` returns an empty list and `/chat`
  responds `503 no_model_available`).

## First-call consent

The first `/chat` call triggers VS Code's Language Model consent dialog. Accept
it once per extension identity; subsequent calls are silent.
