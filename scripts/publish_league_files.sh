#!/usr/bin/env bash
set -euo pipefail

sport=$1
phase=$2
if [[ "$sport" == mlb ]]; then
  files=(schedule.json auto-mlb-picks.json)
else
  files=("$sport-schedule.json" "auto-$sport-picks.json" "$sport-picks.json")
fi
files+=("publication-status-$sport.json" "snapshot-$sport.json")

git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
git add -- "${files[@]}"
if git diff --cached --quiet; then
  exit 0
fi
git commit -m "Publish $sport $phase"

for attempt in 1 2 3 4 5; do
  if ! git pull --rebase origin main; then
    echo 'Publication needs conflict resolution. No history was overwritten.' >&2
    exit 1
  fi
  if git push origin HEAD:main; then
    exit 0
  fi
  sleep "$((attempt * 4))"
done
echo 'Could not publish after retries.' >&2
exit 1
