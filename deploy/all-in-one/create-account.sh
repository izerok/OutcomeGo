#!/bin/bash
# Create (or reset) the OutcomeGo owner account inside the all-in-one
# container:  docker exec -it outcomego outcomego-create-account
# Uses the server bundle's owner-credentials subcommand, the same entry
# point the official CLI and the bare-metal image use.
set -euo pipefail

ENV_FILE=/data/etc/outcomego.env
[ -f "$ENV_FILE" ] || { echo "not provisioned yet (no $ENV_FILE)" >&2; exit 1; }
set -a; . "$ENV_FILE"; set +a

OPERATION=setup
[ -f /data/etc/.account-created ] && OPERATION=reset

printf 'OutcomeGo username: '
read -r OWNER_USERNAME
printf 'OutcomeGo password (8-128 chars): '
read -rs OWNER_PASSWORD; echo
printf 'Confirm password: '
read -rs OWNER_PASSWORD2; echo
[ "$OWNER_PASSWORD" = "$OWNER_PASSWORD2" ] || { echo "passwords do not match" >&2; exit 1; }

python3 -c 'import json,sys; print(json.dumps({"operation":sys.argv[1],"username":sys.argv[2],"password":sys.argv[3]}))' \
  "$OPERATION" "$OWNER_USERNAME" "$OWNER_PASSWORD" | \
runuser -u box -- env DATABASE_URL="$DATABASE_URL" OUTCOMEGO_AUTH_SECRET="$OUTCOMEGO_AUTH_SECRET" \
  HOME=/home/box PATH=/usr/lib/outcomego/bin:/usr/bin:/bin \
  bun /opt/outcomego/server/main.js owner-credentials
unset OWNER_PASSWORD OWNER_PASSWORD2

touch /data/etc/.account-created
echo "Owner account ready. Connect the app to port 8787 on this host."
