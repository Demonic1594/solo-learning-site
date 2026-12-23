#!/usr/bin/env bash
# Runs one step of the build with its output kept in a file on the runner, not in the log: this repository and its
# Actions logs are public, while the source it builds is private. The log only says whether the step passed.
# Usage: quiet.sh <name> <command> [args...]
set -uo pipefail
name="$1"; shift
log="${RUNNER_TEMP:-/tmp}/${name// /-}.log"
if "$@" > "$log" 2>&1; then
  echo "$name: passed"
else
  code=$?
  echo "$name: failed with exit code $code (the details stay off this public log)"
  exit "$code"
fi
