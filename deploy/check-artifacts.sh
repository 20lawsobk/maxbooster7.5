#!/usr/bin/env bash
# Fail unless every path required by the selected deployment phase exists.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

case "${1:-image}" in
  image) list=deploy/required-artifacts.txt ;;
  restored) list=deploy/required-restored-artifacts.txt ;;
  *) echo "usage: $0 [image|restored]" >&2; exit 2 ;;
esac

missing=0
while IFS= read -r artifact; do
  [[ -z $artifact || $artifact == \#* ]] && continue
  if [[ ! -s $artifact ]]; then
    echo "missing or empty build artifact: $artifact" >&2
    missing=1
  fi
done < "$list"

if [[ ${1:-image} == restored ]]; then
  if [[ ! -d dist/public/assets ]]; then
    echo "missing or empty precompressed public asset directory: dist/public/assets" >&2
    missing=1
  else
    for suffix in br gz; do
      variant=$(find dist/public/assets -type f -name "*.$suffix" -size +0c -print -quit)
      if [[ -z $variant ]]; then
        echo "missing or empty precompressed public asset variant (*.$suffix)" >&2
        missing=1
      fi
    done
  fi
fi

exit "$missing"
