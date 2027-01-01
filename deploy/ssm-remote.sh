# Fabric — root-side deploy, executed by AWS SSM (AWS-RunShellScript).
#
# ⚠️ Runs as ROOT under /bin/sh (dash) with a minimal env and no $HOME.
# Hence `set -eu` (dash rejects `-o pipefail`) and an explicit HOME.
# See OPERATIONS.md §3.11 "git-blob-install gotchas".
#
# __SHA__ and __BUNDLE__ are substituted by the deploy workflow. Keep this file
# POSIX sh and LF-only (.gitattributes enforces the latter).
set -eu

export HOME=/root

# Force the EC2 instance role over root's static certbot-route53 keys in
# /root/.aws, which would otherwise shadow it — that IAM user has no S3 or SSM
# access, so `aws s3 cp` fails with a bare 403 (OPERATIONS.md §3.5). Every aws
# call in an SSM-run script needs this, exactly like the env-fetch unit does.
export AWS_SHARED_CREDENTIALS_FILE=/dev/null
export AWS_CONFIG_FILE=/dev/null
export AWS_REGION=eu-west-1

APP_DIR=/srv/fabric/Fabric
BRANCH=main
BUNDLE=__BUNDLE__
WWW=/srv/fabric/www
VHOST=/etc/nginx/sites-available/fabric.foxugly.com
SHA=__SHA__
# Root's OWN bare mirror (root:root 700): every root-installed blob is read
# here, fetched from GitHub at the exact deployed SHA — never from the
# app-owned checkout, whose .git (refs, config, hooks) the app could rewrite
# to make root install or run attacker content (§3.10).
MIRROR=/var/lib/fleet-deploy/Fabric.git

echo "== deploying __SHA__ =="

echo "== fetch root mirror =="
install -d -m 700 -o root -g root /var/lib/fleet-deploy
[ -d "$MIRROR" ] || git init --quiet --bare "$MIRROR"
REMOTE=https://github.com/Foxugly/Fabric.git
if git --git-dir="$MIRROR" rev-parse --is-shallow-repository | grep -qx true; then
    git --git-dir="$MIRROR" fetch --quiet --unshallow "$REMOTE" "refs/heads/$BRANCH"
fi
git --git-dir="$MIRROR" fetch --quiet "$REMOTE" "refs/heads/$BRANCH"
git --git-dir="$MIRROR" cat-file -e "$SHA^{commit}"
git --git-dir="$MIRROR" merge-base --is-ancestor "$SHA" FETCH_HEAD || {
    echo "refused: $SHA is not on $BRANCH" >&2
    exit 1
}

echo "== sync code =="
chown -R -h fabric:fabric "$APP_DIR"
sudo -u fabric sh -c "umask 027; cd $APP_DIR && git fetch --quiet --prune origin $BRANCH && git reset --hard --quiet $SHA"

# Root-loaded artifacts come from the committed git blob in root's mirror,
# never from the app-writable working tree or its .git (§3.10).
echo "== install env-fetch script =="
git --git-dir="$MIRROR" show "$SHA:deploy/fetch-env-from-ssm.sh" > /usr/local/sbin/fabric-env-fetch.sh
chown root:root /usr/local/sbin/fabric-env-fetch.sh
chmod 0755 /usr/local/sbin/fabric-env-fetch.sh
# Rewrites /run/fabric/.env now, readable by the site's own user only.
/usr/local/sbin/fabric-env-fetch.sh

echo "== install systemd units =="
for u in fabric-env-fetch.service fabric-asgi.service fabric-purge.service fabric-purge.timer; do
    git --git-dir="$MIRROR" show "$SHA:deploy/systemd/$u" > "/etc/systemd/system/$u"
done
systemctl daemon-reload

echo "== unpack the SPA =="
# Root only downloads (instance role) into its private mktemp -d (700); the site's
# user extracts, reading the bundle on stdin (redirection opened by root). Root never
# writes into an app-owned tree, where a planted symlink could redirect it (§3.10).
# The new site is prepared beside the live one, then swapped. $WWW is setgid
# (group www-data = nginx): cp, never rsync, which loses it (OPERATIONS.md §3.31).
TMP=$(mktemp -d)
aws s3 cp "$BUNDLE" "$TMP/spa.tar.gz"
sudo -u fabric sh -c "umask 027; cd $WWW && rm -rf .bundle-new site.new && mkdir .bundle-new && tar -xzf - -C .bundle-new --no-same-owner --no-overwrite-dir" < "$TMP/spa.tar.gz"
rm -rf "$TMP"

# Frontend Sentry config, substituted into index.html from the SSM-fetched env.
# The fleet normally injects SPA config with an nginx sub_filter, which needs a
# CSP nonce; a single-origin vhost has no sub_filter, so this is done once at
# deploy time instead. Same variable names as §3.8. Placeholders left as-is when
# unset, and the SPA treats a leftover placeholder as "Sentry off".
if [ -r /run/fabric/.env ]; then
    DSN=$(sed -n 's/^SENTRY_FRONTEND_DSN=//p' /run/fabric/.env | head -1)
    ENVN=$(sed -n 's/^SENTRY_FRONTEND_ENV=//p' /run/fabric/.env | head -1)
    if [ -n "$DSN" ]; then
        echo "== inject frontend Sentry config =="
        # `|` as the sed delimiter: a DSN is full of slashes. Run as the app: the
        # file sits in the app's tree (sed -i as root could follow a planted link).
        sudo -u fabric sed -i \
            -e "s|__FABRIC_SENTRY_FRONTEND_DSN__|${DSN}|g" \
            -e "s|__FABRIC_SENTRY_FRONTEND_ENV__|${ENVN:-PROD}|g" \
            -e "s|__FABRIC_SENTRY_FRONTEND_RELEASE__|__SHA__|g" \
            "$WWW/.bundle-new/index.html"
    else
        echo "== frontend Sentry not configured (SENTRY_FRONTEND_DSN unset) =="
    fi
fi

echo "== swap the SPA =="
# Files of the previous build stay one generation, for tabs opened before the deploy.
sudo -u fabric sh -c "umask 027; cd $WWW && mkdir site.new && cp -r .bundle-new/. site.new/ && { [ ! -d .bundle-current ] || cp -r --update=none .bundle-current/. site.new/; }"
sudo -u fabric sh -c "cd $WWW && rm -rf site.old .bundle-current && mv .bundle-new .bundle-current && { [ ! -d site ] || mv site site.old; } && mv site.new site && rm -rf site.old"

echo "== install nginx vhost =="
if [ -f "$VHOST" ]; then cp -a "$VHOST" "$VHOST.deploybak"; fi
git --git-dir="$MIRROR" show "$SHA:deploy/nginx/fabric.foxugly.com.conf" > "$VHOST"
ln -sfn "$VHOST" /etc/nginx/sites-enabled/fabric.foxugly.com
if nginx -t; then
    systemctl reload nginx
else
    echo "nginx -t failed, rolling the vhost back" >&2
    if [ -f "$VHOST.deploybak" ]; then
        mv -f "$VHOST.deploybak" "$VHOST"
    else
        rm -f "$VHOST" /etc/nginx/sites-enabled/fabric.foxugly.com
    fi
    nginx -t && systemctl reload nginx
    exit 1
fi

echo "== backend deploy (as fabric) =="
sudo -u fabric bash "$APP_DIR/deploy/ssm-deploy.sh"

echo "== restart =="
# enable: the unit was disabled while Fabric was stopped (2026-10-09 → 2026-10-20);
# idempotent, and keeps it up after a reboot.
systemctl enable --quiet fabric-asgi
systemctl restart fabric-asgi
# Daily retention purge (I4): idempotent, and keeps it scheduled after a reboot.
systemctl enable --now fabric-purge.timer

echo "== health =="
sleep 5
curl -fsS -o /dev/null -w 'health %{http_code}\n' https://fabric.foxugly.com/health/
echo "== done =="
