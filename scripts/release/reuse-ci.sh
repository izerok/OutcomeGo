#!/usr/bin/env bash
# The tag still validates its version, builds its own artifacts and signs them independently.
set -euo pipefail
api="repos/$GITHUB_REPOSITORY/actions"
fallback() {
  echo "Running full validation in this release: $1"
  exit 0
}

# A retry should run the checks again instead of waiting for the same failed attempt.
[[ "$GITHUB_RUN_ATTEMPT" == 1 ]] || fallback "release retry"
runs=$(gh api "$api/workflows/ci.yml/runs?event=push&branch=OutcomeGo&head_sha=$GITHUB_SHA&per_page=1") ||
  fallback "CI lookup unavailable"
id=$(jq -er --arg sha "$GITHUB_SHA" --arg repo "$GITHUB_REPOSITORY" '
  .workflow_runs[0] | select(.event == "push" and .head_branch == "OutcomeGo" and
    .head_sha == $sha and .head_repository.full_name == $repo and
    .path == ".github/workflows/ci.yml" and .run_attempt == 1 and
    (.status == "in_progress" or .conclusion == "success")) | .id | numbers
' <<< "$runs") || fallback "no matching product branch push"

url="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$id"
echo "Checking $url"
# Read only the matching attempt. Never reuse a PR merge, a partial rerun or skipped checks.
required='["static","tests (server)","tests (worker)","tests (clients)","tests (remaining)","checks","database-fresh-schema"]'
for ((i=0; i<60; i++)); do
  jobs=$(gh api "$api/runs/$id/attempts/1/jobs?per_page=100") || fallback "job lookup unavailable"
  state=$(jq -er --argjson required "$required" --arg sha "$GITHUB_SHA" '
    [.jobs[] | select(.head_sha == $sha and (.name as $n | $required | index($n)))] |
    if any(.conclusion == "failure" or .conclusion == "timed_out") then "failed"
    elif any(.conclusion == "skipped" or .conclusion == "cancelled") then "fallback"
    elif any(.conclusion == null) then "waiting"
    elif (map(.name) | sort) != ($required | sort) then "fallback"
    elif all(.conclusion == "success") then "success"
    else "fallback" end
  ' <<< "$jobs") || fallback "invalid job response"
  case "$state" in
    success)
      echo "Reused [validated OutcomeGo push]($url) for $GITHUB_SHA" >> "$GITHUB_STEP_SUMMARY"
      echo "reused=true" >> "$GITHUB_OUTPUT"
      exit 0 ;;
    failed)
      echo "::error::Required validation failed in $url"
      exit 1 ;;
    fallback) fallback "incomplete job set" ;;
  esac
  sleep 15
done
fallback "validation wait limit reached"
