#!/usr/bin/env bash
# Personal fork: push `personal`, keep upstream workflows off, and start fork-release.yml.
# Upstream workflows register as active when they first reach this fork (release.yml would
# fire on the v*-link.* tags), so every run disables any that are active. fork-release.yml
# calls release-desktop.yml, which only has a workflow_call trigger, so that one stays on.
set -euo pipefail

repo="Link2Link/t3code"

if [[ "$(git branch --show-current)" != "personal" ]]; then
  echo "Run this on the personal branch." >&2
  exit 1
fi
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "Commit or stash your changes first." >&2
  exit 1
fi

"$(dirname "$0")/fork-check-compat.sh"

git push origin personal

gh workflow list -R "$repo" --all --json id,path,state \
  -q '.[] | (.path | endswith("/fork-release.yml") or endswith("/release-desktop.yml")) as $kept
    | select((.state == "active") != $kept) | "\(.id) \($kept) \(.path)"' |
  while read -r id kept path; do
    if [[ "$kept" == "true" ]]; then
      gh workflow enable "$id" -R "$repo"
      echo "Enabled $path"
    else
      gh workflow disable "$id" -R "$repo"
      echo "Disabled $path"
    fi
  done

gh workflow run fork-release.yml -R "$repo" --ref personal
echo "Started. Follow it with: gh run watch -R $repo \$(gh run list -R $repo --workflow fork-release.yml -L 1 --json databaseId -q '.[0].databaseId')"
