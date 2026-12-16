# Shared helpers for the OutcomeGo bare-metal operator scripts.
# Installed as /usr/lib/outcomego/bin/outcomego-common.sh and sourced by
# outcomego-firstboot, outcomego-banner, outcomego-create-account,
# outcomego-reset-password and outcomego-setup-token. Not executed directly.
# shellcheck shell=bash

OG_ETC=/etc/outcomego
OG_ENV_FILE="$OG_ETC/outcomego.env"

og_require_root() {
  [ "$(id -u)" -eq 0 ] || { echo "run as root (sudo $1)" >&2; exit 1; }
}

og_require_env() {
  [ -f "$OG_ENV_FILE" ] || {
    echo "not provisioned yet; run: systemctl start outcomego-firstboot" >&2
    exit 1
  }
}

og_get_env() {
  [ -f "$OG_ENV_FILE" ] && sed -n "s/^$1=//p" "$OG_ENV_FILE" | head -1 || true
}

# Rewrite one key in the 0600 env file atomically. Values are never echoed,
# so secrets stay out of the journal.
og_set_env() {
  _og_tmp=$(mktemp "$OG_ETC/.env.XXXXXX")
  chmod 0600 "$_og_tmp"
  grep -v "^$1=" "$OG_ENV_FILE" > "$_og_tmp" 2>/dev/null || true
  printf '%s=%s\n' "$1" "$2" >> "$_og_tmp"
  mv "$_og_tmp" "$OG_ENV_FILE"
  chmod 0600 "$OG_ENV_FILE"
}

og_unset_env() {
  [ -f "$OG_ENV_FILE" ] || return 0
  grep -q "^$1=" "$OG_ENV_FILE" || return 0
  _og_tmp=$(mktemp "$OG_ETC/.env.XXXXXX")
  chmod 0600 "$_og_tmp"
  grep -v "^$1=" "$OG_ENV_FILE" > "$_og_tmp" || true
  mv "$_og_tmp" "$OG_ENV_FILE"
  chmod 0600 "$OG_ENV_FILE"
}

# One-time first-boot setup code, grouped for reading off a console and
# typing into a browser. Unambiguous alphabet (no 0/O/1/I/L), 16 chars.
og_gen_setup_token() {
  python3 -c '
import secrets
alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
raw = "".join(secrets.choice(alphabet) for _ in range(16))
print("-".join(raw[i:i + 4] for i in range(0, 16, 4)))
'
}

# Prints: exists | none | unknown (database/schema not reachable yet).
og_owner_state() {
  _og_count=$(runuser -u postgres -- psql -d outcomego -tAc \
    'SELECT count(*) FROM outcomego_user' 2>/dev/null | tr -d '[:space:]') || _og_count=""
  case "$_og_count" in
    ''|*[!0-9]*) echo unknown ;;
    0) echo none ;;
    *) echo exists ;;
  esac
}

# Prints the current owner username, or nothing when there is none.
og_owner_username() {
  runuser -u postgres -- psql -d outcomego -tAc \
    'SELECT username FROM outcomego_user ORDER BY "createdAt" LIMIT 1' 2>/dev/null \
    | head -1 | tr -d '[:space:]'
}

# Run the server bundle's owner-credentials subcommand. Operation, username
# and password arrive on stdin (one per line) so the password never appears
# in a process argument list.
og_run_owner_credentials() {
  python3 -c '
import json, sys
operation, username, password = (line.rstrip("\n") for line in sys.stdin)
payload = {"operation": operation}
if username:
    payload["username"] = username
if password:
    payload["password"] = password
print(json.dumps(payload))
' | runuser -u box -- env \
    DATABASE_URL="$(og_get_env DATABASE_URL)" \
    OUTCOMEGO_AUTH_SECRET="$(og_get_env OUTCOMEGO_AUTH_SECRET)" \
    OUTCOMEGO_AUTH_URL="$(og_get_env OUTCOMEGO_AUTH_URL)" \
    HOME=/home/box PATH="/usr/lib/outcomego/bin:/usr/bin:/bin" \
    bun /opt/outcomego/current/server/main.js owner-credentials
}

# Interactive username/password prompt shared by create-account and
# reset-password. $1 = operation (setup|reset), $2 = current username
# (reset only; pressing Enter keeps it).
og_prompt_owner_credentials() {
  _og_operation=$1
  _og_current=${2:-}
  if [ -n "$_og_current" ]; then
    printf 'OutcomeGo username [%s]: ' "$_og_current"
  else
    printf 'OutcomeGo username: '
  fi
  read -r _og_username
  [ -n "$_og_username" ] || _og_username=$_og_current
  [ -n "$_og_username" ] || { echo "username is required" >&2; exit 1; }
  printf 'OutcomeGo password (8-128 chars): '
  read -rs _og_password; echo
  printf 'Confirm password: '
  read -rs _og_password2; echo
  [ "$_og_password" = "$_og_password2" ] || { echo "passwords do not match" >&2; exit 1; }
  printf '%s\n%s\n%s\n' "$_og_operation" "$_og_username" "$_og_password" \
    | og_run_owner_credentials
  unset _og_password _og_password2
}

# After an owner exists the setup code is spent: drop it from the env file
# (the server also refuses setup with 409 once a user exists, and the next
# boot's banner service clears any leftover), refresh the console banner,
# and restart the server if it still holds the token in memory.
og_mark_account_created() {
  _og_had_token=$(og_get_env OUTCOMEGO_SETUP_TOKEN)
  touch "$OG_ETC/.account-created"
  og_unset_env OUTCOMEGO_SETUP_TOKEN
  og_refresh_banner
  if [ -n "$_og_had_token" ]; then
    systemctl try-restart outcomego-server.service >/dev/null 2>&1 || true
  fi
}

og_refresh_banner() {
  if [ -x /usr/lib/outcomego/bin/outcomego-banner ]; then
    /usr/lib/outcomego/bin/outcomego-banner >/dev/null 2>&1 || true
  fi
}

og_public_url() {
  _og_url=$(og_get_env OUTCOMEGO_PUBLIC_URL)
  [ -n "$_og_url" ] || _og_url="http://$(hostname -I | awk '{print $1}'):8787"
  printf '%s' "$_og_url"
}
