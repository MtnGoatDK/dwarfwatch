<#
.SYNOPSIS
  Swaps a freshly published overlay (overlay\app-next) into overlay\app and starts it again.

.DESCRIPTION
  For trying out a change in the overlay you have running. Publish to overlay\app-next (the running exe
  can't be overwritten):

    dotnet publish overlay -c Release -o overlay\app-next

  The running overlay notices the new build, starts this script and closes; run it by hand only when the
  overlay is not running or is older than the build-watching. A session that Dwarfwatch drives can't start
  it itself: anything it starts ends with the overlay's server.

  It logs to %LOCALAPPDATA%\Dwarfwatch\refresh.log.
#>

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$next = Join-Path $root 'overlay\app-next'
$app = Join-Path $root 'overlay\app'
$log = Join-Path $env:LOCALAPPDATA 'Dwarfwatch\refresh.log'
New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null
function Log($text) { Add-Content $log "$(Get-Date -Format s) $text" }

try {
  if (-not (Test-Path (Join-Path $next 'Dwarfwatch.exe'))) { throw "nothing published in $next" }
  Start-Sleep -Seconds 2 # let the session that started this finish its reply
  # Close it like the ✕ would (it saves its spot); the overlay has no taskbar window, so that may not
  # reach it, and then it is ended (its spot is saved on every move anyway).
  foreach ($p in Get-Process Dwarfwatch -ErrorAction SilentlyContinue) {
    $null = $p.CloseMainWindow()
    if (-not $p.WaitForExit(5000)) { $p.Kill(); $p.WaitForExit(5000) | Out-Null }
    Log "closed Dwarfwatch $($p.Id)"
  }
  robocopy $next $app /E /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy failed ($LASTEXITCODE)" }
  Start-Process (Join-Path $app 'Dwarfwatch.exe')
  Log 'started the new build'
} catch {
  Log "failed: $_"
  exit 1
}
