# Copilot Local Playground

A local-only application that lets a browser UI call **GitHub Copilot** (or the
nearest callable equivalent) through three independent, swappable backends:

| # | Backend | Port | How it reaches Copilot |
|---|---|---|---|
| 1 | **VS Code Extension Bridge** | 3131 | In-process `vscode.lm.selectChatModels` inside the VS Code extension host. This is the only *supported* path to Copilot outside VS Code. |
| 2 | **Direct Copilot API Proxy** | 3132 | Exchanges a GitHub PAT for a Copilot session token via `api.github.com/copilot_internal/v2/token`, then calls `proxy.individual.githubcopilot.com`. Undocumented — use only for personal experimentation. |
| 3 | **GitHub Models** | 3133 | OpenAI-compatible public API at `models.inference.ai.azure.com`, authenticated with a PAT that has `models:read`. This is *not* Copilot, but it serves the same OpenAI / Anthropic / Meta models via a first-party GitHub endpoint. |

Everything runs on `127.0.0.1`. No cloud, no Docker, no bundler.

## Repository layout

```
copilot-local/
├── vscode-extension/         # Component 1 — TypeScript + http module
├── backend-direct-api/       # Component 2 — Node/Express
├── backend-github-models/    # Component 3 — Node/Express
├── frontend/                 # Component 4 — static HTML/CSS/JS + tiny server
├── scripts/run-all.sh        # Launches 2+3+4 (VS Code runs 1)
├── setup.sh / setup.ps1      # Component 5 — one-shot installer
└── README.md                 # You are here
```

## Prerequisites

- **Node.js 18+** and npm
- **VS Code 1.90+**
- **GitHub Copilot Chat** extension installed and signed in (for Component 1)
- A **GitHub account with Copilot access** (for Component 2)
- A **GitHub PAT with `models:read`** scope (for Component 3)

### Getting the tokens

**Classic PAT for the Direct API proxy (Component 2):**

1. Visit <https://github.com/settings/tokens> → "Generate new token (classic)".
2. Tick the `read:user` scope (sufficient for the token exchange).
3. The account you generate it from **must** have an active Copilot subscription.

**Fine-grained PAT for GitHub Models (Component 3):**

1. Visit <https://github.com/settings/personal-access-tokens/new>.
2. Under *Account permissions* enable **Models: read-only**.
3. No repositories need to be selected.

## Quickstart (no `.env` editing required)

This is the recommended path on a **company laptop** or any machine where you
don't want to leave your PAT lying on disk. The PAT lives only in your
browser's `localStorage`, sandboxed to `127.0.0.1`.

```bash
git clone <your-fork-url> copilot-local
cd copilot-local
./setup.sh                 # macOS/Linux  — or  powershell -f setup.ps1
./scripts/run-all.sh
open http://127.0.0.1:3000
```

Then in the browser:

1. Click **Sign in** in the top-right.
2. Paste a GitHub PAT with `models:read` (fine-grained) — get one at
   <https://github.com/settings/personal-access-tokens/new>.
3. The UI calls `/auth/whoami`, validates the token against `api.github.com`,
   shows your `@username` if it works, and stores the token only in
   `localStorage`. No file on disk.
4. Use the **+ New chat** button (left sidebar) any time. Conversations are
   saved automatically — refresh the page and they reappear.

## Conversations sidebar

- All chats persist in `localStorage` under `copilot-local:v1:conversations`.
- The sidebar shows them ordered by most recently updated, with mode + age.
- Click one to load it. Hover and click ✕ to delete.
- Each conversation remembers its own backend, model, and (for agent mode)
  workspace path.
- To wipe everything: open DevTools → Application → Local Storage → clear keys
  starting with `copilot-local:v1:`.

## Install (full setup script)

```bash
./setup.sh            # macOS/Linux
# or
powershell -f setup.ps1   # Windows
```

`setup.sh` will:

1. Install npm deps for every component.
2. Compile the VS Code extension and package it into a `.vsix`.
3. If the `code` CLI is on `PATH`, install the extension into VS Code.
4. Seed `.env` files from `.env.example`. **You can leave them with the
   placeholder values** if you plan to sign in via the browser — the backends
   only fall back to the env token when no `Authorization` header is present.

## Run

```bash
# 1. (Optional) Reload VS Code — the extension auto-starts and shows
#    "Copilot Bridge :3131" in the status bar. Skip this step if you only want
#    the GitHub Models backend (which does not require Copilot or VS Code).
#
# 2. Start backends 2+3 + the static frontend:
./scripts/run-all.sh

# 3. Open the UI:
open http://127.0.0.1:3000
```

Pick **Mode** (Chat or Agent), pick a **Backend**, pick a **Model**, type a
prompt, hit Enter. Responses stream in token-by-token, with markdown +
code-block rendering. Conversations are auto-saved.

## Optional: GitHub Device Flow ("Sign in with GitHub" button)

If you want a browser button instead of pasting a PAT, register a GitHub
OAuth App with **Device Flow** enabled:

1. Visit <https://github.com/settings/applications/new>.
2. Application name: anything. Homepage URL: `http://127.0.0.1:3000`.
3. After creating it, open the app's settings and tick
   **Enable Device Flow**.
4. Copy the **Client ID** into `backend-github-models/.env`:
   ```
   GITHUB_OAUTH_CLIENT_ID=Iv1.xxxxxxxxxxxx
   GITHUB_OAUTH_SCOPE=read:user
   ```
5. Restart `backend-github-models`. The "Sign in via Device Flow" button in
   the modal will activate.

The OAuth token from device flow only has the scopes you grant. For GitHub
Models you typically don't need anything beyond `read:user`, but verify in
the GitHub Models docs for your account tier.

## Manual test steps

Each component is independently verifiable.

### Component 1 — VS Code bridge

```bash
curl http://127.0.0.1:3131/health
# → {"ok":true,"backend":"vscode-lm","port":3131}

curl http://127.0.0.1:3131/models
# → {"models":[{"id":"...","family":"gpt-4o","vendor":"copilot",...}]}

curl -N -X POST http://127.0.0.1:3131/chat \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"haiku about streams"}]}'
# → SSE stream of {"delta":"..."} events, terminated by [DONE]
```

The first `/chat` triggers VS Code's Language Model consent dialog. Accept it
once.

### Component 2 — Direct API proxy

```bash
curl http://127.0.0.1:3132/health
# → {"ok":true,...}   if tokenError is populated, your PAT is rejected

curl -N -X POST http://127.0.0.1:3132/chat \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"hi"}],"model":"gpt-4o"}'
```

### Component 3 — GitHub Models

```bash
curl http://127.0.0.1:3133/models
curl -N -X POST http://127.0.0.1:3133/chat \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"hi"}],"model":"gpt-4o-mini"}'
```

## Troubleshooting

### `503 no_model_available` from the VS Code bridge

`vscode.lm.selectChatModels` returned an empty list. Causes:

- GitHub Copilot Chat extension is not installed.
- You are not signed into Copilot inside VS Code.
- First-call consent dialog was dismissed — run the `Copilot Local Bridge: Show Status` command to retry.

### Direct API proxy: `401` / `403` on `/health`

The GitHub PAT is missing, wrong, or the account has no Copilot seat. Regenerate
a **classic** PAT from an account with Copilot Individual / Pro / Business.
Fine-grained PATs are not accepted by `copilot_internal/v2/token`.

### Direct API proxy: `403 access denied` on `/chat`

Token exchange worked but Copilot's upstream rejected the chat call. This
usually means the editor identity headers are out of date. Update
`COPILOT_EDITOR_VERSION` / `COPILOT_PLUGIN_VERSION` in `.env` to match the
currently-shipping VS Code + Copilot Chat versions.

### GitHub Models: `401 unauthorized`

Token is missing the `models:read` permission. Regenerate with *Account
permissions → Models → Read-only*.

### CORS error in the browser

The three backends default `Access-Control-Allow-Origin` to `*`. If you change
`ALLOWED_ORIGIN` to a specific host, make sure it matches the frontend origin
exactly (`http://127.0.0.1:3000` ≠ `http://localhost:3000`).

### Port already in use

Change the port in the component's `.env` (or the extension's VS Code settings)
and in `frontend/app.js` → `BACKENDS`.

### `vsce: command not found` during setup

`setup.sh` uses `npx --yes @vscode/vsce`. If packaging still fails, run the
extension in development mode instead: open `vscode-extension/` in VS Code and
press `F5` to launch an Extension Development Host.

## Security notes

- All servers bind to `127.0.0.1` only; nothing is exposed on the LAN.
- Tokens live in `.env` files which are git-ignored. Never commit them.
- The Direct API proxy uses an **undocumented** Copilot endpoint. GitHub can
  revoke, rate-limit, or change it at any time, and doing so at scale violates
  Copilot's terms. Component 1 or Component 3 are the safe long-term options.

## Which backend should I use?

- **Local development, best Copilot parity, supported API** → Component 1
- **You want Copilot from a shell script with no VS Code running** → Component 2 (accepting the risk)
- **You want a production-safe OpenAI-compatible endpoint tied to your GitHub identity** → Component 3
