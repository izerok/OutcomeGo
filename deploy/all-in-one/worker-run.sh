#!/bin/sh
# The worker reconciles agent stores against the computer service at startup
# and exits if it is not listening yet. In the four-container form Compose
# gates this with depends_on: computer healthy; here we wait for the same
# health endpoint before exec'ing the worker bundle.
set -eu
for _ in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:8790/health/live >/dev/null 2>&1 || \
     curl -fsS http://127.0.0.1:8790/health >/dev/null 2>&1; then
    break
  fi
  sleep 2
done
exec /opt/outcomego/bin/node /opt/outcomego/worker/main.js
