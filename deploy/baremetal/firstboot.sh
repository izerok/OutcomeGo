#!/usr/bin/env bash
# OutcomeGo first-boot provisioning for preinstalled images.
# Runs once (outcomego-firstboot.service, gated on /etc/outcomego/.provisioned):
# generates this machine's secrets, creates the PostgreSQL role/database,
# runs schema deploy, and leaves account creation to the operator in the
# browser (one-time setup code on the console banner, see banner.sh) or via
# outcomego-create-account. Nothing here is baked into the image; every
# install gets fresh secrets. Idempotent: safe to re-run by hand.
set -euo pipefail

# shellcheck source=/dev/null
. /usr/lib/outcomego/bin/outcomego-common.sh

ETC=$OG_ETC
ENV_FILE=$OG_ENV_FILE
VERSION=$(basename "$(readlink -f /opt/outcomego/current)")

[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
install -d -m 0755 "$ETC"

# SSH host keys / machine-id are stripped from the image; regenerate if the
# platform (cloud-init) has not already done so.
ls /etc/ssh/ssh_host_*_key >/dev/null 2>&1 || ssh-keygen -A >/dev/null 2>&1 || true
[ -s /etc/machine-id ] || systemd-machine-id-setup >/dev/null 2>&1 || true

get_env() { [ -f "$ENV_FILE" ] && sed -n "s/^$1=//p" "$ENV_FILE" | head -1 || true; }
gen_secret() { openssl rand -hex 32; }

if [ ! -f "$ENV_FILE" ]; then
  PUBLIC_HOST=$(hostname -I | awk '{print $1}')
  [ -n "$PUBLIC_HOST" ] || PUBLIC_HOST=127.0.0.1
  PG_PASSWORD=$(gen_secret)
  umask 077
  # Keep in sync with the env template in install.sh.
  cat > "$ENV_FILE" <<EOF
OUTCOMEGO_VERSION=$VERSION
OUTCOMEGO_POSTGRES_PASSWORD=$PG_PASSWORD
DATABASE_URL=postgresql://outcomego:$PG_PASSWORD@127.0.0.1:5432/outcomego
OUTCOMEGO_CONTROL_TOKEN=$(gen_secret)
OUTCOMEGO_AUTH_SECRET=$(gen_secret)
OUTCOMEGO_PROXY_SECRET=$(gen_secret)
OUTCOMEGO_AUTH_MODE=required
OUTCOMEGO_SETUP_TOKEN=$(og_gen_setup_token)
OUTCOMEGO_ACCESS_MODE=local
OUTCOMEGO_PUBLIC_HOST=$PUBLIC_HOST
OUTCOMEGO_PUBLIC_URL=http://$PUBLIC_HOST:8787
OUTCOMEGO_AUTH_URL=http://$PUBLIC_HOST:8787
OUTCOMEGO_PORT=8787
OUTCOMEGO_WEB_ROOT=/opt/outcomego/current/server/web
OUTCOMEGO_SCREEN_VIEWER_HOST=$PUBLIC_HOST
OUTCOMEGO_SERVER_HOST=0.0.0.0
OUTCOMEGO_SERVER_URL=http://127.0.0.1:8787
OUTCOMEGO_COMPUTER_URL=http://127.0.0.1:8790
OUTCOMEGO_COMPUTER_PORT=8790
OUTCOMEGO_WORKSPACE_ROOT=/workspace
OUTCOMEGO_AGENT_DATA_ROOT=/home/box/agent-data
OUTCOMEGO_AGENT_DATA_CANONICAL_ROOT=/home/box/sand-data
OUTCOMEGO_ASSET_ROOT=/asset-store
OUTCOMEGO_BOX_STORE_ROOT=/box-store
OUTCOMEGO_PI_AGENT_DIR=/home/box/.pi/agent
OUTCOMEGO_WORKER_CONCURRENCY=8
OUTCOMEGO_OUTCOMES_ENABLED=true
HOME=/home/box
LANG=C.UTF-8
PATH=/usr/lib/outcomego/bin:/usr/sbin:/usr/bin:/sbin:/bin
EOF
  chmod 0600 "$ENV_FILE"
  umask 022
fi

set -a; . "$ENV_FILE"; set +a

# The image ships without a PostgreSQL cluster (dropped at sysprep).
if ! pg_lsclusters -h 2>/dev/null | grep -q .; then
  pg_createcluster 17 main >/dev/null
fi
systemctl start postgresql

if ! runuser -u postgres -- psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='outcomego'" | grep -q 1; then
  runuser -u postgres -- psql -c "CREATE ROLE outcomego LOGIN PASSWORD '$OUTCOMEGO_POSTGRES_PASSWORD'"
else
  runuser -u postgres -- psql -c "ALTER ROLE outcomego PASSWORD '$OUTCOMEGO_POSTGRES_PASSWORD'"
fi
if ! runuser -u postgres -- psql -tAc "SELECT 1 FROM pg_database WHERE datname='outcomego'" | grep -q 1; then
  runuser -u postgres -- createdb -O outcomego outcomego
fi

runuser -u box -- env DATABASE_URL="$DATABASE_URL" HOME=/home/box \
  PATH="/usr/lib/outcomego/bin:/usr/bin:/bin" \
  sh -c 'cd /opt/outcomego/current/db && bun --filter @outcomego/db db:deploy'

touch "$ETC/.provisioned"

# Console banner with the web UI address and (while no owner exists) the
# one-time setup code. The code itself is never printed here, so it stays
# out of the journal; the banner file on the console is its only display.
og_refresh_banner
if [ "$(og_owner_state)" != exists ]; then
  echo "OutcomeGo $VERSION provisioned. Open http://$OUTCOMEGO_PUBLIC_HOST:8787" \
    "and create the owner account with the setup code on the console banner." \
    | tee /dev/console >/dev/null 2>&1 || true
fi
