#!/usr/bin/env bash
# Sourced by build.sh, never by npm run build.

# Claim the build root and export the authorization the nested build expects.
# Returns 73 when another publishing pipeline already holds the root lock; the
# lock is released when the owning process exits.
prepare_publishing_context() {
  local root
  root=$(pwd -P)
  if [[ "${DEPLOY_PACK-1}" != 1 || "${PUBLISH_PAYLOAD_CLEANUP-1}" != 1 ||
        "${PUBLISH_BUILD_ROOT-$root}" != "$root" ]]; then
    echo "Conflicting inherited publishing authorization. build.sh owns DEPLOY_PACK=1, PUBLISH_PAYLOAD_CLEANUP=1 and PUBLISH_BUILD_ROOT=current root; remove conflicting configuration." >&2
    return 1
  fi
  export DEPLOY_PACK=1 PUBLISH_PAYLOAD_CLEANUP=1 PUBLISH_BUILD_ROOT="$root"
  # build.sh owns capsule packing; the nested npm build only compiles.
  export PUBLISH_SHELL_PACKS_CAPSULES=1
  local identity
  identity=$(printf '%s' "$root" | sha256sum)
  identity=${identity%% *}
  exec 9>"/tmp/maxbooster-publishing-$identity.lock"
  if ! flock -n 9; then
    echo "Another publishing pipeline owns this root; refusing overlapping recovery/build/packing." >&2
    return 73
  fi
}

# Point every package-manager and compiler cache at "$tools", an owned
# temporary directory outside the payload that build.sh removes on exit.
isolate_publishing_caches() {
  export XDG_CACHE_HOME="$tools/cache/xdg"
  export npm_config_cache="$tools/cache/npm" NPM_CONFIG_CACHE="$tools/cache/npm"
  export NODE_COMPILE_CACHE="$tools/cache/node"
  export BOOSTERSTATE_CARGO_HOME="$tools/cache/cargo"
  export BOOSTERSTATE_PORTABLE_RUST_DIR="$tools/cache/rust-toolchain"
  export PIP_CACHE_DIR="$tools/cache/pip" UV_CACHE_DIR="$tools/cache/uv"
}
