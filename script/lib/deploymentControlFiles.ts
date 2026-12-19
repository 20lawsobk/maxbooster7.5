/**
 * Build, recovery, and startup controls must remain available outside the
 * application remainder. A later publishing build needs the recovery entry
 * before npm can load dependencies; startup needs its shell and Node helpers
 * before the application capsule is restored.
 */
export const DEPLOYMENT_CONTROL_FILES = [
  "build.sh",
  "start.sh",
  "deploy/build.sh",
  "deploy/compile.mjs",
  "deploy/start.sh",
  "deploy/restore-runtime.sh",
  "deploy/check-artifacts.sh",
  "deploy/required-artifacts.txt",
  "deploy/required-restored-artifacts.txt",
  "script/lib/deploymentPackRecovery.mjs",
  "scripts/boot-stub-server.mjs",
  "scripts/port-contract.sh",
  "scripts/check-port-contract.ts",
  "dist/pdim-restore.mjs",
  "dist/.db-indexes-ok",
  ".replit",
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "pyproject.toml",
  "uv.lock",
  "poetry.lock",
  "requirements.txt",
];
/** Directories that app-remainder packing must never consume. */
export const DEPLOYMENT_CONTROL_DIRECTORIES = [
  ".node_bin",
  "dist/deployment",
  ".deployment-capsule-cache",
];
/** Files needed before any runtime/application capsule can be extracted. */
export const DEPLOYMENT_BOOTSTRAP_FILES = [
  "dist/deployment/capacity.mjs", "dist/deployment/restore-one.mjs",
  "dist/deployment/port-contract.sh", "dist/deployment/check-port-contract.mjs",
  "dist/deployment/boot-stub-server.mjs", "dist/deployment/ports.replit",
];
