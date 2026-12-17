#!/usr/bin/env bash
# Sourced by build.sh. Finds a working Node and the npm/pnpm versions pinned in
# package.json, then puts launchers for them in "$tools" (a directory outside
# the payload that build.sh removes on exit). Later build steps use only these.
#
# Requires: DEPLOY_PROJECT_ROOT (the build root) and tools (an existing, owned
# temporary directory). Exits the build with a message when no compatible
# toolchain exists.

prepare_toolchain() {
cd -- "$DEPLOY_PROJECT_ROOT"

node_bin=''
for candidate in .node_bin/node "$(command -v node || true)"; do
  [[ -x "$candidate" ]] || continue
  echo "[toolchain] Probing Node: $candidate"

  if timeout --kill-after=2s 10 "$candidate" --version >/dev/null 2>&1; then
    node_bin=$(timeout --kill-after=2s 10 "$candidate" -p 'process.execPath')
    break
  fi
done

[[ -n "$node_bin" ]] || {
  echo 'No working Node executable' >&2
  exit 1
}

node_bin=$(readlink -f -- "$node_bin")
case "$node_bin" in
  /nix/store/*)
    ln -s -- "$node_bin" "$tools/node"
    ;;
  *)
    timeout --kill-after=5s 120 cp -L -- "$node_bin" "$tools/node"
    chmod +x "$tools/node"
    ;;
esac

export PATH="$tools:$PATH"
export DEPLOY_BOOTSTRAP_DIR="$tools"

# Recover dependency inputs before package-manager discovery.
"$tools/node" script/lib/deploymentPackRecovery.mjs \
  --recover "$DEPLOY_PROJECT_ROOT"

manager_pin=$(timeout --kill-after=2s 10 "$tools/node" - <<'NODE'
const fs = require("node:fs");
const value = JSON.parse(fs.readFileSync("package.json", "utf8")).packageManager;

if (value !== undefined && typeof value !== "string") {
  throw Error("Invalid packageManager");
}

const match = value?.match(
  /^(npm|pnpm)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+[^\s]+)?$/,
);

if (value && /^(npm|pnpm)@/.test(value) && !match) {
  throw Error("Expected an exact packageManager version");
}

if (match) process.stdout.write(`${match[1]} ${match[2]}`);
NODE
)

pinned_manager=${manager_pin%% *}
pinned_version=${manager_pin#* }

for manager in npm pnpm; do
  echo "[toolchain] Resolving compatible $manager"
  expected=''
  if [[ "$manager" == "$pinned_manager" ]]; then
    expected=$pinned_version
  fi

  if [[ "$manager" == npm ]]; then
    cli=npm-cli.js
    mapfile -t candidates < <(
      timeout --kill-after=2s 10 bash -c \
        'printf "%s\n" /nix/store/*nodejs*/lib/node_modules/npm/bin/npm-cli.js' ||
        true
    )
  else
    cli=pnpm.cjs
    mapfile -t candidates < <(
      timeout --kill-after=2s 10 bash -c \
        'printf "%s\n" /nix/store/*pnpm*/libexec/pnpm/bin/pnpm.cjs /nix/store/*pnpm*/lib/node_modules/pnpm/bin/pnpm.cjs' ||
        true
    )
  fi

  preferred=$(
    readlink -f -- "$(command -v "$manager" || true)" 2>/dev/null || true
  )

  found=$(timeout --kill-after=5s 15 "$tools/node" - \
    "$expected" "$preferred" "$manager" "${candidates[@]}" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const [expected, preferred, manager, ...candidates] = process.argv.slice(2);

if (preferred) candidates.unshift(preferred);

try {
  const manifest = require.resolve(`${manager}/package.json`, {
    paths: [process.cwd(), path.dirname(preferred || process.cwd())],
  });

  candidates.unshift(path.join(
    path.dirname(manifest),
    "bin",
    manager === "npm" ? "npm-cli.js" : "pnpm.cjs",
  ));
} catch (error) {
  if (!["MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED"].includes(error.code)) {
    throw error;
  }
}

const seen = new Set();
const matches = [];

for (let file of candidates) {
  if (!file) continue;

  try {
    for (let hop = 0; hop < 4; hop++) {
      file = fs.realpathSync(file);
      if (!file.startsWith("/nix/store/")) break;

      const fd = fs.openSync(file, "r");
      let text;

      try {
        const buffer = Buffer.alloc(65536);
        const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
        text = buffer.subarray(0, bytes).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }

      const target = text.match(
        /^exec\s+"(\/nix\/store\/[^"\n]+)"\s+"\$@"\s*$/m,
      )?.[1];

      if (!target) break;
      file = target;
    }

    if (seen.has(file)) continue;
    seen.add(file);
    if (!fs.statSync(file).isFile()) continue;

    const pkg = JSON.parse(fs.readFileSync(
      path.join(path.dirname(path.dirname(file)), "package.json"),
      "utf8",
    ));

    if (
      pkg.name !== manager ||
      typeof pkg.version !== "string" ||
      (expected && pkg.version !== expected)
    ) continue;

    matches.push({file, version: pkg.version});
  } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
  }
}

matches.sort((a, b) =>
  Number(b.file === preferred) - Number(a.file === preferred) ||
  b.version.localeCompare(a.version, "en", {numeric: true}),
);

if (matches.length) process.stdout.write(matches[0].file);
NODE
  )

  [[ -n "$found" ]] || {
    echo "No compatible durable $manager installation found" >&2
    exit 1
  }

  package_dir=$(readlink -f -- "$(dirname -- "$(dirname -- "$found")")")

  case "$package_dir" in
    /nix/store/*)
      ln -s -- "$package_dir" "$tools/$manager-package"
      ;;
    *)
      timeout --kill-after=5s 120 cp -aL --no-preserve=mode -- \
        "$package_dir" "$tools/$manager-package"
      timeout --kill-after=5s 30 chmod -R u+w "$tools/$manager-package"
      ;;
  esac

  cat > "$tools/$manager" <<LAUNCHER
#!/bin/sh
exec "$tools/node" "$tools/$manager-package/bin/$cli" "\$@"
LAUNCHER

  chmod +x "$tools/$manager"
  actual=$(cd /tmp && timeout --kill-after=5s 15 "$tools/$manager" --version)

  [[ -z "$expected" || "$actual" == "$expected" ]] || {
    echo "$manager version mismatch" >&2
    exit 1
  }

  echo "[toolchain] Preserved $manager $actual"
done
}
