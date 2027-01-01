#!/usr/bin/env bash
#
# Fabric - server preparation, ONCE, as root (safe to re-run).
# The site has its own Unix user, without sudo (OPERATIONS.md §3.31):
#   /srv/fabric/Fabric  code and venv, fabric:fabric 750 - unreadable for the other sites
# nginx (www-data) only reads the other folders below.
set -euo pipefail
umask 027
ROOT=/srv/fabric
APP=$ROOT/Fabric
id fabric >/dev/null 2>&1 || useradd --system --user-group --home-dir "$ROOT" --no-create-home --shell /usr/sbin/nologin fabric
install -d -m 755 -o root -g root "$ROOT"
install -d -m 750 -o fabric -g fabric "$APP"
install -d -m 2750 -o fabric -g www-data "$ROOT/static"
install -d -m 2750 -o fabric -g www-data "$ROOT/www"
[ -d "$APP/.git" ] || sudo -u fabric bash -c "umask 027; git clone --quiet https://github.com/Foxugly/Fabric.git $APP"
if [ ! -x "$APP/backend/.venv/bin/python" ]; then
  sudo -u fabric bash -c "umask 027; cd $APP/backend && /usr/bin/python3.14 -m venv .venv \
    && .venv/bin/pip install --quiet --no-cache-dir --require-hashes --no-deps -r requirements.txt && .venv/bin/pip install --quiet --no-deps -e . && .venv/bin/pip check"
fi
echo "[box-setup] $(id fabric) ; $ROOT ready"
