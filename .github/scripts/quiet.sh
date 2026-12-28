#!/usr/bin/env bash
# Runs one step of the build with its output kept in a file on the runner, not in the log: this repository and its
# Actions logs are public, while the source it builds is private. The log only says whether the step passed, and when
# it didn't, which test files failed (their names, nothing from inside them) and what kind of fault it was.
# Usage: quiet.sh <name> <command> [args...]
set -uo pipefail
name="$1"; shift
log="${RUNNER_TEMP:-/tmp}/${name// /-}.log"
if "$@" > "$log" 2>&1; then
  echo "$name: passed"
else
  code=$?
  echo "$name: failed with exit code $code (the details stay off this public log)"
  sed 's/\x1b\[[0-9;]*m//g' "$log" | grep -oE 'FAIL +[A-Za-z0-9_./-]+\.test\.tsx?' | sort | uniq -c || true
  echo "type errors: $(grep -cE 'error TS[0-9]+' "$log"), errors outside a test: $(grep -cE 'Unhandled (Rejection|Error)|Vitest caught' "$log"), timeouts: $(grep -cE 'timed out|Timeout calling' "$log"), out of memory: $(grep -cE 'heap out of memory|ERR_WORKER_OUT_OF_MEMORY' "$log")"
  exit "$code"
fi
