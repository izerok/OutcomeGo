#!/usr/bin/env bash
# Re-issue the one-time first-boot setup code (e.g. the console banner was
# missed). Only valid while no owner account exists; afterwards setup is
# permanently closed and this refuses. The old code stops working as soon
# as the server restarts with the new one.
set -euo pipefail

# shellcheck source=/dev/null
. /usr/lib/outcomego/bin/outcomego-common.sh

og_require_root outcomego-setup-token
og_require_env

if [ "$(og_owner_state)" = exists ]; then
  echo "owner account already exists; first-boot setup is closed." >&2
  echo "Reset the password instead: sudo outcomego-reset-password" >&2
  exit 1
fi

token=$(og_gen_setup_token)
og_set_env OUTCOMEGO_SETUP_TOKEN "$token"
og_refresh_banner
# The running server holds the previous code in memory; restart it so the
# new code is the only one accepted. If it is not running yet, it picks
# the code up from the env file at next start.
systemctl try-restart outcomego-server.service >/dev/null 2>&1 || true

echo "New one-time setup code: $token"
echo "Create the owner account at: $(og_public_url)"
