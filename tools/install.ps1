# Builds House 3D and copies it into Home Assistant's /config/www/house3d (served as /local/house3d/).
#
#   .\tools\install.ps1 \\homeassistant.local\config\www\house3d           # Samba share add-on
#   .\tools\install.ps1 root@homeassistant.local:/config/www/house3d       # SSH add-on (needs ssh/scp)
#
# Then create or refresh the dashboard (and its cache-busting version):
#   $env:HASS_URL='http://homeassistant.local:8123'; $env:HASS_TOKEN='<token>'; python tools\setup_dashboard.py
param([Parameter(Mandatory = $true)][string]$Target)
$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..\web')
try {
    npm ci --no-audit --no-fund
    npm run build
    if ($Target -match '^[^\\/]+@[^:]+:') {
        $hostPart, $dir = $Target -split ':', 2
        ssh $hostPart "rm -rf '$dir.new' && mkdir -p '$dir.new'"
        scp -rq dist/. "${hostPart}:$dir.new/"
        ssh $hostPart "rm -rf '$dir' && mv '$dir.new' '$dir'"
    } else {
        if (Test-Path $Target) { Remove-Item -Recurse -Force $Target }
        New-Item -ItemType Directory -Force $Target | Out-Null
        Copy-Item -Recurse -Force dist\* $Target
    }
    "Installed into $Target. Now run tools\setup_dashboard.py to create or refresh the dashboard."
} finally { Pop-Location }
