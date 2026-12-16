#!/bin/bash
# Dump the OutcomeGo database into /data/backups/<timestamp>/.
#   docker exec outcomego outcomego-backup
# For a full backup also copy the whole /data volume while the container is
# stopped (home, workspace, assets and bot installs live there).
set -euo pipefail

ENV_FILE=/data/etc/outcomego.env
[ -f "$ENV_FILE" ] || { echo "not provisioned yet (no $ENV_FILE)" >&2; exit 1; }
set -a; . "$ENV_FILE"; set +a

STAMP="$(date +%Y%m%d-%H%M%S)"
DEST="/data/backups/$STAMP"
mkdir -p "$DEST"
PGPASSWORD="$OUTCOMEGO_POSTGRES_PASSWORD" /usr/lib/postgresql/17/bin/pg_dump \
  -h 127.0.0.1 -U outcomego -Fc outcomego > "$DEST/outcomego.dump"
# Record which image version produced this dump; secrets stay out of it.
cat /data/etc/image-version > "$DEST/image-version" 2>/dev/null || true
echo "Backup written to $DEST/outcomego.dump"
echo "Restore: pg_restore -h 127.0.0.1 -U outcomego -d outcomego --clean $DEST/outcomego.dump"
