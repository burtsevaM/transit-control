param(
  [switch]$NoBrowser,
  [ValidateRange(0, 3600)][int]$RunSeconds = 0
)

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

function Invoke-Checked($program, $arguments) {
  & $program @arguments
  if ($LASTEXITCODE -ne 0) { throw "$program exited with code $LASTEXITCODE" }
}

function Test-Port([int]$port) {
  $client = New-Object System.Net.Sockets.TcpClient
  try { $client.Connect('127.0.0.1', $port); return $true }
  catch { return $false }
  finally { $client.Dispose() }
}

function Wait-ForHttp($process, $url, $log) {
  for ($attempt = 0; $attempt -lt 80; $attempt++) {
    if ($process.HasExited) { throw "Server stopped. See $log" }
    try {
      $response = Invoke-WebRequest -Uri $url -TimeoutSec 2 -UseBasicParsing
      if ($response.StatusCode -eq 200) { return }
    } catch {}
    Start-Sleep -Milliseconds 250
  }
  throw "Server did not respond at $url. See $log"
}

if ((Test-Port 8081) -or (Test-Port 3000)) {
  throw 'Port 8081 or 3000 is already in use. Stop the previous stand first.'
}

$node = (Get-Command node.exe).Source
$npm = (Get-Command npm.cmd).Source
Invoke-Checked $node @('-e', 'if (parseInt(process.versions.node, 10) < 24) process.exit(1)')

$python = $env:TRANSIT_SIM_PYTHON
$uv = Get-Command uv.exe -ErrorAction SilentlyContinue
if (-not $python) {
  $python = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
  if (-not (Test-Path -LiteralPath $python)) {
    $py = Get-Command py.exe -ErrorAction SilentlyContinue
    if ($uv) {
      Invoke-Checked $uv.Source @('venv', '--python', '3.12', '.venv')
    } elseif ($py) {
      Invoke-Checked $py.Source @('-3.12', '-m', 'venv', '.venv')
    } else {
      Invoke-Checked 'python.exe' @('-m', 'venv', '.venv')
    }
  }
}
Invoke-Checked $python @('-c', 'import sys; assert sys.version_info[:2] == (3, 12), sys.version')
& $python -c 'import jsonschema, pyproj'
if ($LASTEXITCODE -ne 0) {
  if ($uv) { Invoke-Checked $uv.Source @('pip', 'install', '--python', $python, '-r', 'requirements-dev.txt') }
  else { Invoke-Checked $python @('-m', 'pip', 'install', '-r', 'requirements-dev.txt') }
}

$env:NEXT_TELEMETRY_DISABLED = '1'
foreach ($component in @(
  @{ path = 'backend/app'; command = 'tsc.cmd' },
  @{ path = 'frontend/marshrut'; command = 'next.cmd' }
)) {
  $lock = Get-FileHash -LiteralPath (Join-Path $component.path 'package-lock.json')
  $stamp = Join-Path $component.path 'node_modules/.transit-package-lock'
  $binary = Join-Path $component.path ('node_modules/.bin/' + $component.command)
  if (-not (Test-Path -LiteralPath $binary) -or -not (Test-Path -LiteralPath $stamp) -or
      (Get-Content -LiteralPath $stamp -Raw).Trim() -ne $lock.Hash) {
    Invoke-Checked $npm @('--prefix', $component.path, 'ci', '--prefer-offline', '--no-audit', '--no-fund')
    Set-Content -LiteralPath $stamp -Value $lock.Hash -Encoding ascii
  }
  Invoke-Checked $npm @('--prefix', $component.path, 'run', 'build')
}

$env:TRANSIT_SIM_PYTHON = $python
if (-not $env:TRANSIT_MATH_PYTHON) { $env:TRANSIT_MATH_PYTHON = $python }
$env:TRANSIT_BACK_URL = 'http://127.0.0.1:8081'
$logs = Join-Path $PSScriptRoot 'backend/app/.data/launcher'
New-Item -ItemType Directory -Path $logs -Force | Out-Null
$backendError = Join-Path $logs 'back.stderr.log'
$webError = Join-Path $logs 'web.stderr.log'
$back = $null
$web = $null
$url = 'http://127.0.0.1:3000/monitoring'
try {
  $backOptions = @{
    FilePath = $node; ArgumentList = 'backend/app/dist/main.js'; WorkingDirectory = $PSScriptRoot
    RedirectStandardOutput = (Join-Path $logs 'back.stdout.log'); RedirectStandardError = $backendError
    WindowStyle = 'Hidden'; PassThru = $true
  }
  $back = Start-Process @backOptions
  Wait-ForHttp $back 'http://127.0.0.1:8081/api/v1/health' $backendError
  $webOptions = @{
    FilePath = $node; ArgumentList = 'node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3000'
    WorkingDirectory = (Join-Path $PSScriptRoot 'frontend/marshrut')
    RedirectStandardOutput = (Join-Path $logs 'web.stdout.log'); RedirectStandardError = $webError
    WindowStyle = 'Hidden'; PassThru = $true
  }
  $web = Start-Process @webOptions
  Wait-ForHttp $web $url $webError
  Wait-ForHttp $web 'http://127.0.0.1:3000/api/sim/catalog' $backendError
  Write-Host "Marshrut is ready at $url"
  Write-Host "Logs: $logs"
  if (-not $NoBrowser) { Start-Process $url }
  if ($RunSeconds) { Start-Sleep -Seconds $RunSeconds }
  else {
    Write-Host 'Press Ctrl+C to stop the stand.'
    while (-not $back.HasExited -and -not $web.HasExited) { Start-Sleep -Seconds 1 }
    throw 'A server stopped. See the launcher logs.'
  }
} finally {
  if ($web -and -not $web.HasExited) { Stop-Process -Id $web.Id }
  if ($back -and -not $back.HasExited) { Stop-Process -Id $back.Id }
}
