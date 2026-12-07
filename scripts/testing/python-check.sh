#!/bin/sh
# Run a Python security check with the interpreter that owns the deployed
# environment. The portable runtime provisions the pinned dependencies these
# checks inspect (fsspec, urllib3); the host interpreter usually has neither,
# which previously made the advisory check fail on an otherwise healthy host.
#
# Fallback to the host interpreter keeps source-only checkouts working before
# `script/lib/provisionPortablePython.mjs` has run.
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
runtime=${PORTABLE_PYTHON_RUNTIME:-$root/python_runtime/bin/python3}

if [ -x "$runtime" ]; then
  interpreter=$runtime
else
  interpreter=${PYTHON:-python3}
fi

cd "$root"
exec timeout 45 "$interpreter" -I "$@"
