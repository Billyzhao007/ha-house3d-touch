# Starts the House 3D scan worker (Windows). It polls Home Assistant for scan jobs queued from the
# dashboard's "Scan a room" page, runs the photo pipeline on this PC's GPU and writes the plan
# proposal back for review in the editor.
#   $env:HASS_TOKEN = '<long-lived access token>'
#   .\tools\pipeline\worker.ps1 [-Url http://homeassistant.local:8123] [-Once]
param([switch]$Once, [string]$Url = $(if ($env:HASS_URL) { $env:HASS_URL } else { 'http://homeassistant.local:8123' }))
if (-not $env:HASS_TOKEN) { throw 'Set $env:HASS_TOKEN to a Home Assistant long-lived access token first.' }
$env:HASS_URL = $Url
$env:PYTHONIOENCODING = 'utf-8'
$root = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$py = Join-Path $root '.venv\Scripts\python.exe'
if (-not (Test-Path $py)) { $py = 'python' }
$argv = @("$PSScriptRoot\worker.py")
if ($Once) { $argv += '--once' }
& $py @argv
