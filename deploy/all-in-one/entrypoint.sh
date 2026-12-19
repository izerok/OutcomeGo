#!/bin/bash
# OutcomeGo all-in-one entrypoint: first-boot provisioning, then supervisord.
#
# Everything durable lives in the single /data volume. Secrets are generated
# on first boot into /data/etc/outcomego.env (0600) and never baked into the
# image. Re-running on an existing /data is the upgrade path: PostgreSQL is
# started, a pre-upgrade dump is taken when the image version changed, the
# schema deploy runs (idempotent), then supervisord takes over.
set -euo pipefail

DATA=/data
ETC="$DATA/etc"
ENV_FILE="$ETC/outcomego.env"
PGDATA="$DATA/postgres"
PGBIN=/usr/lib/postgresql/17/bin
export PATH=/usr/lib/outcomego/bin:/usr/sbin:/usr/bin:/sbin:/bin

[ "$(id -u)" -eq 0 ] || { echo "all-in-one entrypoint must run as root" >&2; exit 1; }
# The image WORKDIR is /workspace, which is about to become a bind mount
# of /data/workspace; do not sit in a directory we replace.
cd /

# --- /data layout + hard-coded path bind mounts ------------------------------
# The application hard-codes /workspace, /home/box, /asset-store, /box-store
# and /usr/local, and its path containment checks are lexical: they resolve
# ".." textually but do not follow symlinks, then re-check the realpath of a
# provisioned directory against the lexical root. With /workspace as a
# symlink into /data, realpath(/workspace/bots/<id>) is
# /data/workspace/bots/<id>, which fails that check ("Path escapes the
# shared workspace root") and bot workspace provisioning breaks. Upstream's
# compose form mounts real volumes at the canonical paths, so realpath and
# lexical path agree. Replicate that here with bind mounts instead of
# symlinks: same /data layout (existing volumes upgrade in place, no data
# moves), but every canonical path is a real directory.
mkdir -p "$ETC" "$DATA/home" "$DATA/workspace" "$DATA/asset-store" \
  "$DATA/box-store" "$DATA/local" "$DATA/backups" "$PGDATA"
chown box:box "$DATA/home" "$DATA/workspace" "$DATA/asset-store" "$DATA/box-store" "$DATA/local"
chmod 0700 "$DATA/home" "$DATA/asset-store" "$DATA/box-store"
chmod 0755 "$DATA/workspace"
is_mounted() { awk -v p="$1" '$2 == p { f = 1 } END { exit !f }' /proc/mounts; }
bind_into_data() { # bind_into_data <path> <target>
  if is_mounted "$1"; then
    return 0
  fi
  if [ -L "$1" ]; then
    rm "$1"
    mkdir -p "$1"
  elif [ -d "$1" ]; then
    # Seed the volume from image content on first boot; the bind mount then
    # covers the image directory.
    if [ -z "$(ls -A "$2" 2>/dev/null)" ] && [ -n "$(ls -A "$1" 2>/dev/null)" ]; then
      cp -a "$1"/. "$2"/
    fi
  elif [ -e "$1" ]; then
    echo "refusing to replace non-directory $1" >&2; exit 1
  else
    mkdir -p "$1"
  fi
  if mount_err="$(mount --bind "$2" "$1" 2>&1)"; then
    mount --make-private "$1" 2>/dev/null || true
  else
    echo "[aio] WARNING: mount --bind $2 $1 failed: $mount_err" >&2
    # No CAP_SYS_ADMIN (compose grants cap_add ALL, which includes it).
    # Fall back to the old symlink so the container still starts, but say
    # plainly that workspace provisioning will hit the containment check.
    echo "[aio] WARNING: bind mount $2 -> $1 failed (missing CAP_SYS_ADMIN?);" >&2
    echo "[aio] WARNING: falling back to a symlink; bot workspace provisioning" >&2
    echo "[aio] WARNING: may fail with 'Path escapes the shared workspace root'." >&2
    echo "[aio] WARNING: run with cap_add ALL as in deploy/all-in-one/compose.yaml." >&2
    rmdir "$1" 2>/dev/null || rm -rf "$1"
    ln -s "$2" "$1"
  fi
}
bind_into_data /home/box "$DATA/home"
bind_into_data /workspace "$DATA/workspace"
bind_into_data /asset-store "$DATA/asset-store"
bind_into_data /box-store "$DATA/box-store"
bind_into_data /usr/local "$DATA/local"
# Re-apply ownership/modes through the canonical paths: first-boot seeding
# (cp -a) can reset the target root's attributes to the image directory's.
chown box:box /home/box /workspace /asset-store /box-store /usr/local
chmod 0700 /home/box /asset-store /box-store
chmod 0755 /workspace
chown postgres:postgres "$PGDATA"
chmod 0700 "$PGDATA"
mkdir -p /var/run/postgresql
chown postgres:postgres /var/run/postgresql

# --- secrets / environment ---------------------------------------------------
gen_secret() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
get_env() { [ -f "$ENV_FILE" ] && sed -n "s/^$1=//p" "$ENV_FILE" | head -1 || true; }

if [ ! -f "$ENV_FILE" ]; then
  PG_PASSWORD="$(gen_secret)"
  umask 077
  cat > "$ENV_FILE" <<EOF
OUTCOMEGO_POSTGRES_PASSWORD=$PG_PASSWORD
DATABASE_URL=postgresql://outcomego:$PG_PASSWORD@127.0.0.1:5432/outcomego
OUTCOMEGO_CONTROL_TOKEN=$(gen_secret)
OUTCOMEGO_AUTH_SECRET=$(gen_secret)
OUTCOMEGO_PROXY_SECRET=$(gen_secret)
OUTCOMEGO_SETUP_TOKEN=$(gen_secret)
EOF
  chmod 0600 "$ENV_FILE"
  umask 022
  echo "[aio] generated fresh secrets in $ENV_FILE"
fi
set -a; . "$ENV_FILE"; set +a

# Non-secret runtime configuration. Operator overrides arrive as container
# environment variables and win over these defaults.
export OUTCOMEGO_VERSION="${OUTCOMEGO_VERSION:-0.1.9}"
export OUTCOMEGO_UPDATE_CHANNEL="${OUTCOMEGO_UPDATE_CHANNEL:-stable}"
export OUTCOMEGO_AUTH_MODE="${OUTCOMEGO_AUTH_MODE:-required}"
export OUTCOMEGO_ACCESS_MODE="${OUTCOMEGO_ACCESS_MODE:-local}"
export OUTCOMEGO_PORT=8787
export OUTCOMEGO_SERVER_HOST=0.0.0.0
export OUTCOMEGO_SERVER_URL=http://127.0.0.1:8787
export OUTCOMEGO_COMPUTER_URL=http://127.0.0.1:8790
export OUTCOMEGO_COMPUTER_PORT=8790
export OUTCOMEGO_AUTH_URL="${OUTCOMEGO_AUTH_URL:-http://127.0.0.1:8787}"
export OUTCOMEGO_PUBLIC_URL="${OUTCOMEGO_PUBLIC_URL:-http://127.0.0.1:8787}"
export OUTCOMEGO_SCREEN_VIEWER_HOST="${OUTCOMEGO_SCREEN_VIEWER_HOST:-127.0.0.1}"
export OUTCOMEGO_WEB_ROOT=/opt/outcomego/server/web
export OUTCOMEGO_WORKSPACE_ROOT=/workspace
export OUTCOMEGO_AGENT_DATA_ROOT=/home/box/agent-data
export OUTCOMEGO_AGENT_DATA_CANONICAL_ROOT=/home/box/sand-data
export OUTCOMEGO_ASSET_ROOT=/asset-store
export OUTCOMEGO_BOX_STORE_ROOT=/box-store
export OUTCOMEGO_PI_AGENT_DIR=/home/box/.pi/agent
export OUTCOMEGO_WORKER_CONCURRENCY="${OUTCOMEGO_WORKER_CONCURRENCY:-8}"
export OUTCOMEGO_OUTCOMES_ENABLED="${OUTCOMEGO_OUTCOMES_ENABLED:-true}"
export HOME=/home/box
export LANG="${LANG:-C.UTF-8}"
# The bots' network isolation must never proxy loopback service traffic.
export NO_PROXY="${NO_PROXY:-127.0.0.1,localhost}"
export no_proxy="$NO_PROXY"

# --- PostgreSQL first boot ---------------------------------------------------
if [ ! -s "$PGDATA/PG_VERSION" ]; then
  echo "[aio] initialising PostgreSQL cluster in $PGDATA"
  runuser -u postgres -- "$PGBIN/initdb" -D "$PGDATA" -E UTF8 --auth-local=trust --auth-host=scram-sha-256 >/dev/null
  cat >> "$PGDATA/postgresql.conf" <<EOF
listen_addresses = '127.0.0.1'
unix_socket_directories = '/var/run/postgresql'
EOF
fi

# Start PostgreSQL directly for provisioning/migration; supervisord owns it
# for the container's lifetime afterwards.
touch "$DATA/postgres.log"; chown postgres:postgres "$DATA/postgres.log"
runuser -u postgres -- "$PGBIN/pg_ctl" -D "$PGDATA" -w -t 60 -l "$DATA/postgres.log" start
for _ in $(seq 1 60); do
  runuser -u postgres -- "$PGBIN/pg_isready" -h 127.0.0.1 -q && break
  sleep 1
done
runuser -u postgres -- "$PGBIN/pg_isready" -h 127.0.0.1

psql_super() { runuser -u postgres -- "$PGBIN/psql" -h /var/run/postgresql -v ON_ERROR_STOP=1 -tAc "$1"; }
if ! psql_super "SELECT 1 FROM pg_roles WHERE rolname='outcomego'" | grep -q 1; then
  psql_super "CREATE ROLE outcomego LOGIN PASSWORD '$OUTCOMEGO_POSTGRES_PASSWORD'" >/dev/null
else
  psql_super "ALTER ROLE outcomego PASSWORD '$OUTCOMEGO_POSTGRES_PASSWORD'" >/dev/null
fi
if ! psql_super "SELECT 1 FROM pg_database WHERE datname='outcomego'" | grep -q 1; then
  runuser -u postgres -- "$PGBIN/createdb" -h /var/run/postgresql -O outcomego outcomego
fi

# --- pre-upgrade backup + schema deploy --------------------------------------
VERSION_FILE="$ETC/image-version"
PREV_VERSION="$(cat "$VERSION_FILE" 2>/dev/null || true)"
if [ -n "$PREV_VERSION" ] && [ "$PREV_VERSION" != "$OUTCOMEGO_VERSION" ]; then
  STAMP="$(date +%Y%m%d-%H%M%S)"
  echo "[aio] image version $PREV_VERSION -> $OUTCOMEGO_VERSION; dumping pre-upgrade backup"
  PGPASSWORD="$OUTCOMEGO_POSTGRES_PASSWORD" "$PGBIN/pg_dump" \
    -h 127.0.0.1 -U outcomego -Fc outcomego \
    > "$DATA/backups/pre-upgrade-$PREV_VERSION-to-$OUTCOMEGO_VERSION-$STAMP.dump" \
    || echo "[aio] WARNING: pre-upgrade dump failed; continuing" >&2
fi

echo "[aio] running schema deploy"
runuser -u box -- env DATABASE_URL="$DATABASE_URL" HOME=/home/box \
  PATH=/usr/lib/outcomego/bin:/usr/bin:/bin CHECKPOINT_DISABLE=1 \
  sh -c 'cd /opt/outcomego/db && bun --filter @outcomego/db db:deploy'
echo "$OUTCOMEGO_VERSION" > "$VERSION_FILE"

# --- owner account -------------------------------------------------------------
# Optional headless provisioning. The password stays visible in
# `docker inspect` while the variable is set; remove it and recreate the
# container after first boot (see README).
if [ ! -f "$ETC/.account-created" ] && [ -n "${OUTCOMEGO_OWNER_USERNAME:-}" ] && [ -n "${OUTCOMEGO_OWNER_PASSWORD:-}" ]; then
  echo "[aio] creating owner account from environment"
  python3 -c 'import json,sys; print(json.dumps({"operation":"setup","username":sys.argv[1],"password":sys.argv[2]}))' \
    "$OUTCOMEGO_OWNER_USERNAME" "$OUTCOMEGO_OWNER_PASSWORD" | \
  runuser -u box -- env DATABASE_URL="$DATABASE_URL" OUTCOMEGO_AUTH_SECRET="$OUTCOMEGO_AUTH_SECRET" \
    HOME=/home/box PATH=/usr/lib/outcomego/bin:/usr/bin:/bin \
    bun /opt/outcomego/server/main.js owner-credentials
  touch "$ETC/.account-created"
fi
unset OUTCOMEGO_OWNER_PASSWORD || true

if [ ! -f "$ETC/.account-created" ]; then
  cat <<EOF
[aio] ============================================================
[aio] No owner account yet.
[aio] One-time setup code: ${OUTCOMEGO_SETUP_TOKEN:-<none>}
[aio] (browser setup uses this code once the server supports it;
[aio]  until then create the account with:)
[aio]   docker exec -it <container> outcomego-create-account
[aio] Then connect the app to port 8787 on this host.
[aio] ============================================================
EOF
fi

# Hand PostgreSQL to supervisord.
runuser -u postgres -- "$PGBIN/pg_ctl" -D "$PGDATA" -w -t 60 -m fast stop >/dev/null

echo "[aio] starting supervisord (postgres, computer, server, worker)"
exec /usr/bin/supervisord -c /etc/supervisor/supervisord.conf
