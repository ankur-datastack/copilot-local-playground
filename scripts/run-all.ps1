$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$Logs = "$Root\.logs"; New-Item -ItemType Directory -Force -Path $Logs | Out-Null

function Start-Service-Node($Name, $Dir, $Args) {
  Start-Process -WorkingDirectory $Dir -FilePath 'node' -ArgumentList $Args -NoNewWindow -PassThru -RedirectStandardOutput "$Logs\$Name.out.log" -RedirectStandardError "$Logs\$Name.err.log"
}

$p1 = Start-Service-Node 'direct-api'    "$Root\backend-direct-api"    'src\server.js'
$p2 = Start-Service-Node 'github-models' "$Root\backend-github-models" 'src\server.js'
$p3 = Start-Service-Node 'frontend'      "$Root\frontend"              'server.js 3000'

Write-Host "`nAll started. Logs in $Logs`n"
Write-Host "  Frontend:         http://127.0.0.1:3000"
Write-Host "  VS Code Bridge:   http://127.0.0.1:3131 (must be running in VS Code)"
Write-Host "  Direct Copilot:   http://127.0.0.1:3132"
Write-Host "  GitHub Models:    http://127.0.0.1:3133"
Write-Host "`nPress Ctrl+C to stop (then kill processes manually)."

Wait-Process -Id $p1.Id,$p2.Id,$p3.Id
