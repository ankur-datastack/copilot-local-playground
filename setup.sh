#!/usr/bin/env bash
# Copilot Local Playground — one-shot setup.
# - Installs deps for each component
# - Seeds .env files from .env.example (prompting for secrets)
# - Compiles the VS Code extension and packages a .vsix
# Tested on macOS zsh/bash; works on Linux; Windows users: see setup.ps1

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

bold() { printf "\033[1m%s\033[0m\n" "$*"; }
warn() { printf "\033[33m%s\033[0m\n" "$*" >&2; }
die()  { printf "\033[31m%s\033[0m\n" "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "node is required (install via https://nodejs.org or brew)"
command -v npm >/dev/null 2>&1 || die "npm is required"

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 18 ]; then
  die "Node.js 18+ required (found $(node -v))"
fi

seed_env() {
  local dir="$1"
  local hint="$2"
  if [ -f "$dir/.env.example" ] && [ ! -f "$dir/.env" ]; then
    cp "$dir/.env.example" "$dir/.env"
    warn "Seeded $dir/.env — edit it and set $hint"
  fi
}

bold "=> Installing VS Code extension deps"
( cd "$ROOT/vscode-extension" && npm install --silent )

bold "=> Compiling VS Code extension"
( cd "$ROOT/vscode-extension" && npm run compile --silent )

bold "=> Packaging VS Code extension (.vsix)"
if ( cd "$ROOT/vscode-extension" && npx --yes @vscode/vsce package --allow-missing-repository --no-dependencies --out dist/ ) ; then
  VSIX=$(ls "$ROOT"/vscode-extension/dist/*.vsix 2>/dev/null | tail -n1 || true)
  if [ -n "${VSIX:-}" ]; then
    bold "   Built: $VSIX"
    if command -v code >/dev/null 2>&1; then
      bold "=> Installing extension into VS Code"
      code --install-extension "$VSIX" || warn "   Could not auto-install; run: code --install-extension $VSIX"
    else
      warn "   VS Code 'code' CLI not on PATH — install .vsix manually:"
      warn "   code --install-extension $VSIX"
    fi
  fi
else
  warn "vsce package failed; you can still run the extension via 'F5' in VS Code."
fi

bold "=> Installing Direct Copilot API proxy deps"
( cd "$ROOT/backend-direct-api" && npm install --silent )
seed_env "$ROOT/backend-direct-api" "GITHUB_PAT (classic token, Copilot-enabled account)"

bold "=> Installing GitHub Models backend deps"
( cd "$ROOT/backend-github-models" && npm install --silent )
seed_env "$ROOT/backend-github-models" "GITHUB_TOKEN (PAT with models:read scope)"

cat <<'EOF'

────────────────────────────────────────────────────────────
Next steps:
  1. Edit backend-direct-api/.env and backend-github-models/.env
     with your tokens (see their .env.example for details).
  2. Reload VS Code so the bridge extension activates. The status
     bar should show "Copilot Bridge :3131".
  3. Start backends + frontend with:    ./scripts/run-all.sh
  4. Open http://127.0.0.1:3000 in your browser.
────────────────────────────────────────────────────────────
EOF
