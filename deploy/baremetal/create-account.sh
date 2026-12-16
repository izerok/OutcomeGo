#!/usr/bin/env bash
# Create the OutcomeGo owner account from the console (alternative to the
# browser first-boot flow), or reset it if one already exists. Goes through
# the server bundle's owner-credentials subcommand - the same entry point
# the official CLI uses. Whether an owner exists is read from the database,
# not from a marker file, so a lost marker cannot turn setup into a reset.
set -euo pipefail

# shellcheck source=/dev/null
. /usr/lib/outcomego/bin/outcomego-common.sh

og_require_root outcomego-create-account
og_require_env

if [ "$(og_owner_state)" = exists ]; then
  current=$(og_owner_username)
  echo "Owner account already exists (username: ${current:-unknown}); resetting it."
  og_prompt_owner_credentials reset "$current"
else
  og_prompt_owner_credentials setup ""
fi
og_mark_account_created
echo "Owner account ready. Open: $(og_public_url)"
