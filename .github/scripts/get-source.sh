#!/usr/bin/env bash
# Fetches the private source at one exact commit into ./src, printing nothing from it (actions/checkout would print
# the commit's message in this public log). The token comes from the environment, is masked, and is never written
# to disk: it goes to git as a one-off header.
# Usage: SOURCE_TOKEN=... REF=<40-character commit id> get-source.sh
set -euo pipefail
[[ "${REF:-}" =~ ^[0-9a-f]{40}$ ]] || { echo "The commit must be a full 40-character id."; exit 1; }
[ -n "${SOURCE_TOKEN:-}" ] || { echo "The SOURCE_TOKEN secret is not set."; exit 1; }
auth="$(printf 'x-access-token:%s' "$SOURCE_TOKEN" | base64 -w0)"
echo "::add-mask::$auth"
git init -q src
if ! git -C src -c http.extraheader="AUTHORIZATION: basic $auth" \
    fetch -q --no-tags --depth 1 https://github.com/Demonic1594/solo-learning.git "$REF" 2>/dev/null; then
  echo "Couldn't fetch that commit: check that SOURCE_TOKEN can read solo-learning and has not expired, and that the commit exists."
  exit 1
fi
git -C src -c advice.detachedHead=false checkout -q FETCH_HEAD
echo "Got the source at $REF."
