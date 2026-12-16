#!/usr/bin/env bash
# Reset the OutcomeGo owner password from the console. Shows the current
# username; pressing Enter keeps it. All existing sessions are invalidated
# by the credential change.
set -euo pipefail

# shellcheck source=/dev/null
. /usr/lib/outcomego/bin/outcomego-common.sh

og_require_root outcomego-reset-password
og_require_env

if [ "$(og_owner_state)" != exists ]; then
  echo "no owner account yet: open $(og_public_url) and create it with the" >&2
  echo "setup code on the console banner, or run: sudo outcomego-create-account" >&2
  exit 1
fi

current=$(og_owner_username)
echo "Current OutcomeGo username: ${current:-unknown}"
og_prompt_owner_credentials reset "$current"
og_mark_account_created
echo "Owner password reset. Sign in at: $(og_public_url)"
