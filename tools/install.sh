#!/bin/sh
# Builds House 3D and copies it into Home Assistant's /config/www/house3d (served as /local/house3d/).
#
#   tools/install.sh <target>
#     a mounted folder (Samba share add-on):  tools/install.sh /Volumes/config/www/house3d
#     an SSH destination (SSH add-on):        tools/install.sh root@homeassistant.local:/config/www/house3d
#
# Then create or refresh the dashboard (and its cache-busting version):
#   HASS_URL=http://homeassistant.local:8123 HASS_TOKEN=<token> python3 tools/setup_dashboard.py
set -eu
TARGET="${1:?usage: tools/install.sh <folder or user@host:/config/www/house3d>}"
cd "$(dirname "$0")/../web"
npm ci --no-audit --no-fund
npm run build
case "$TARGET" in
  *:*)
    HOST="${TARGET%%:*}"; DIR="${TARGET#*:}"
    ssh "$HOST" "rm -rf '$DIR.new' && mkdir -p '$DIR.new'"
    scp -rq dist/. "$HOST:$DIR.new/"
    ssh "$HOST" "rm -rf '$DIR' && mv '$DIR.new' '$DIR'"
    ;;
  *)
    rm -rf "$TARGET"
    mkdir -p "$TARGET"
    cp -R dist/. "$TARGET/"
    ;;
esac
echo "Installed into $TARGET. Now run tools/setup_dashboard.py to create or refresh the dashboard."
