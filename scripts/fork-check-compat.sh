#!/usr/bin/env bash
# Personal fork: the upstream phone app must keep talking to this fork's server, so this fork's
# own changes to packages/contracts are additive only and apps/mobile* stay as upstream ships
# them (see FORK.md). Diffs against the last merged upstream commit, so upstream's own changes
# never count. Includes uncommitted edits to tracked files.
set -euo pipefail

base="$(git merge-base upstream/main HEAD)"
status=0

changed="$(git diff --no-renames -U0 "$base" -- packages/contracts ':(exclude)*.test.ts' | grep -E '^-' | grep -v -E '^--- ' || true)"
if [[ -n "$changed" ]]; then
  echo "packages/contracts: existing lines were changed or removed; only additions are allowed:" >&2
  git diff --no-renames --stat "$base" -- packages/contracts ':(exclude)*.test.ts' >&2
  echo "$changed" >&2
  status=1
fi

mobile="$(git diff --no-renames --name-only "$base" -- apps/mobile apps/mobile-nitro)"
if [[ -n "$mobile" ]]; then
  echo "apps/mobile*: the phone app tracks upstream, so revert these files:" >&2
  echo "$mobile" >&2
  status=1
fi

if [[ $status -eq 0 ]]; then
  echo "Fork compatibility check passed against upstream $(git rev-parse --short "$base")."
fi
exit "$status"
