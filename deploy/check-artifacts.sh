#!/usr/bin/env bash
# Fail unless every path in deploy/required-artifacts.txt exists and is non-empty.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

missing=0
while IFS= read -r artifact; do
  [[ -z $artifact || $artifact == \#* ]] && continue
  if [[ ! -s $artifact ]]; then
    echo "missing or empty build artifact: $artifact" >&2
    missing=1
  fi
done < deploy/required-artifacts.txt

exit "$missing"
