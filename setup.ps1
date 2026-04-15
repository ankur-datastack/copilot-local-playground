# Copilot Local Playground — Windows PowerShell setup.
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path

function Seed-Env($Dir, $Hint) {
  if ((Test-Path "$Dir\.env.example") -and -not (Test-Path "$Dir\.env")) {
    Copy-Item "$Dir\.env.example" "$Dir\.env"
    Write-Host "Seeded $Dir\.env — set $Hint" -ForegroundColor Yellow
  }
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'node not found' }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { throw 'npm not found' }

Write-Host '=> Installing VS Code extension deps' -ForegroundColor Cyan
Push-Location "$Root\vscode-extension"; npm install --silent; npm run compile --silent
try { npx --yes @vscode/vsce package --allow-missing-repository --no-dependencies --out dist\ } catch { Write-Warning 'vsce package failed' }
$vsix = Get-ChildItem "dist\*.vsix" -ErrorAction SilentlyContinue | Select-Object -Last 1
if ($vsix -and (Get-Command code -ErrorAction SilentlyContinue)) { code --install-extension $vsix.FullName }
Pop-Location

Write-Host '=> Installing Direct Copilot API proxy' -ForegroundColor Cyan
Push-Location "$Root\backend-direct-api"; npm install --silent; Pop-Location
Seed-Env "$Root\backend-direct-api" 'GITHUB_PAT'

Write-Host '=> Installing GitHub Models backend' -ForegroundColor Cyan
Push-Location "$Root\backend-github-models"; npm install --silent; Pop-Location
Seed-Env "$Root\backend-github-models" 'GITHUB_TOKEN (models:read)'

Write-Host "`nSetup complete. Edit .env files, reload VS Code, then run:" -ForegroundColor Green
Write-Host "  .\scripts\run-all.ps1" -ForegroundColor Green
