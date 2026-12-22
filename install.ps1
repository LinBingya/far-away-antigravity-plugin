# Install the Far Away Antigravity plugin on Windows (PowerShell)
$ErrorActionPreference = 'Stop'
$src = Split-Path -Parent $MyInvocation.MyCommand.Path
$dst = Join-Path $env:USERPROFILE '.gemini\config\plugins\far-away'

New-Item -ItemType Directory -Path $dst -Force | Out-Null
foreach ($item in @('plugin.json', 'README.md', 'LICENSE', 'assets', 'themes', 'sidecars')) {
  $from = Join-Path $src $item
  if (Test-Path $from) {
    $target = Join-Path $dst $item
    if (Test-Path $target) { Remove-Item $target -Recurse -Force }
    Copy-Item -Path $from -Destination $target -Recurse -Force
  }
}

Write-Host ""
Write-Host "Installed Far Away plugin to: $dst" -ForegroundColor Green
Write-Host "Next steps:" -ForegroundColor Cyan
Write-Host "  1. Restart or refresh Antigravity."
Write-Host "  2. Open Settings -> Appearance -> Preset to select any '海沙风云' theme."
Write-Host "  3. Click '+' in the top-right side pane and pick '上下文档案' for live context telemetry."
