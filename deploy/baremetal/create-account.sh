#!/usr/bin/env bash
# Create (or reset) the OutcomeGo owner account via the server bundle's
# owner-credentials subcommand - the same entry point the official CLI uses.
set -euo pipefail

ETC=/etc/outcomego
ENV_FILE="$ETC/outcomego.env"

[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo outcomego-create-account)" >&2; exit 1; }
[ -f "$ENV_FILE" ] || { echo "not provisioned yet; run: systemctl start outcomego-firstboot" >&2; exit 1; }
set -a; . "$ENV_FILE"; set +a

OPERATION=setup
[ -f "$ETC/.account-created" ] && OPERATION=reset

printf 'OutcomeGo username: '
read -r OWNER_USERNAME
printf 'OutcomeGo password (8-128 chars): '
read -rs OWNER_PASSWORD; echo
printf 'Confirm password: '
read -rs OWNER_PASSWORD2; echo
[ "$OWNER_PASSWORD" = "$OWNER_PASSWORD2" ] || { echo "passwords do not match" >&2; exit 1; }

python3 -c 'import json,sys; print(json.dumps({"operation":sys.argv[1],"username":sys.argv[2],"password":sys.argv[3]}))' \
  "$OPERATION" "$OWNER_USERNAME" "$OWNER_PASSWORD" | \
runuser -u box -- env DATABASE_URL="$DATABASE_URL" \
  OUTCOMEGO_AUTH_SECRET="$OUTCOMEGO_AUTH_SECRET" OUTCOMEGO_AUTH_URL="$OUTCOMEGO_AUTH_URL" \
  HOME=/home/box PATH="/usr/lib/outcomego/bin:/usr/bin:/bin" \
  bun /opt/outcomego/current/server/main.js owner-credentials
unset OWNER_PASSWORD OWNER_PASSWORD2

touch "$ETC/.account-created"
rm -f /etc/motd
echo "Owner account ready. Connect the app to: $OUTCOMEGO_PUBLIC_URL"
