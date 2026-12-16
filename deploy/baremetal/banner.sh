#!/usr/bin/env bash
# OutcomeGo console banner, regenerated every boot by
# outcomego-banner.service (before the server starts) and after account
# changes by the operator scripts.
#
# Writes /etc/issue.d/outcomego.issue, shown by agetty above the console
# login prompt: the web UI address (agetty expands \4 to this machine's
# IPv4 address), the console account, and - only while no owner account
# exists - the one-time first-boot setup code. The code is generated here
# if first boot did not leave one (e.g. upgrades from older images), kept
# in the 0600 env file for the server, and removed from both env and
# banner once an owner exists. Anyone who can see the console can read
# the code; that physical-access trust is the point of the flow.
set -euo pipefail

# shellcheck source=/dev/null
. /usr/lib/outcomego/bin/outcomego-common.sh

og_require_root outcomego-banner
install -d -m 0755 "$OG_ETC" /etc/issue.d

state=$(og_owner_state)
token=$(og_get_env OUTCOMEGO_SETUP_TOKEN)

if [ "$state" = exists ]; then
  # Setup is permanently closed; spend any leftover code before the
  # server starts so the endpoint does not even exist this boot.
  touch "$OG_ETC/.account-created"
  og_unset_env OUTCOMEGO_SETUP_TOKEN
  token=""
elif [ "$state" = none ] && [ -f "$OG_ENV_FILE" ] && [ -z "$token" ]; then
  token=$(og_gen_setup_token)
  og_set_env OUTCOMEGO_SETUP_TOKEN "$token"
fi

tmp=$(mktemp /etc/issue.d/.outcomego.XXXXXX)
{
  printf '\nOutcomeGo\n'
  printf '  Open in your browser:  http://\\4:8787\n'
  printf '  Console login:         outcomego / outcomego  (default password, change it with: passwd)\n'
  if [ -n "$token" ] && [ "$state" != exists ]; then
    printf '  First-time setup code: %s\n' "$token"
    printf '  Create the owner account in the browser with this code.\n'
    printf '  Lost it? Log in here and run: sudo outcomego-setup-token\n'
  fi
  printf '\n'
} > "$tmp"
chmod 0644 "$tmp"
mv "$tmp" /etc/issue.d/outcomego.issue

# Post-login greeting without the setup code.
{
  printf '\nOutcomeGo web UI: http://%s:8787\n' "$(hostname -I | awk '{print $1}')"
  if [ -n "$token" ] && [ "$state" != exists ]; then
    printf 'No owner account yet: create it in the browser with the setup code\n'
    printf 'on the console banner, or run: sudo outcomego-create-account\n'
  else
    printf 'Reset the owner password with: sudo outcomego-reset-password\n'
  fi
  printf '\n'
} > /etc/motd

# A getty already sitting at the login prompt still shows the old banner;
# respawn it when nobody is logged in on tty1 so the fresh banner (and
# setup code) is what the operator sees. If getty has not started yet it
# reads the new file when it does.
if ! who 2>/dev/null | grep -q 'tty1'; then
  systemctl try-restart getty@tty1.service >/dev/null 2>&1 || true
fi
