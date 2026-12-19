#!/bin/sh
# managed-by: review-kit-hooks
# Portable fail-open hook dispatcher committed with the repository.
set -eu
AGENT="${1:-}"
EVENT="${2:-}"
if [ -z "$AGENT" ] || [ -z "$EVENT" ]; then
  printf '{}\n'
  exit 0
fi
BIN=""
if [ -n "${REVIEW_KIT_BIN:-}" ] && [ -x "${REVIEW_KIT_BIN}" ]; then
  BIN="${REVIEW_KIT_BIN}"
elif command -v review-kit >/dev/null 2>&1; then
  BIN="$(command -v review-kit)"
elif [ -x "${HOME:-}/.local/bin/review-kit" ]; then
  BIN="${HOME}/.local/bin/review-kit"
elif [ -x "${HOME:-}/vibecoding/review-kit/bin/review-kit" ]; then
  BIN="${HOME}/vibecoding/review-kit/bin/review-kit"
fi
if [ -n "$BIN" ]; then
  exec "$BIN" hook --agent "$AGENT" --event "$EVENT"
fi
printf '{}\n'
exit 0
