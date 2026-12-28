import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

const root = process.cwd();
const localEnvPath = path.join(root, ".env.local");

if (!existsSync(localEnvPath)) {
  throw new Error("Neon development requires .env.local; run `neon env pull` first.");
}

const neonEnv = dotenv.parse(readFileSync(localEnvPath));
const required = [
  "DATABASE_URL",
  "NEON_REALTIME_URL",
  "NEON_REALTIME_SECRET",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_ENDPOINT_URL_S3",
  "AWS_REGION",
];
const missing = required.filter((name) => !neonEnv[name]?.trim());

if (missing.length) {
  throw new Error(`Neon development configuration is incomplete: ${missing.join(", ")}`);
}

let database;
try {
  database = new URL(neonEnv.DATABASE_URL);
} catch {
  throw new Error("The Neon development database URL is invalid.");
}

if (database.protocol !== "postgresql:" || !database.hostname.endsWith(".neon.tech")) {
  throw new Error("The development database must be the linked Neon branch.");
}

const childEnv = {
  ...process.env,
  MAXBOOSTER_NEON_LINKED: "1", // tells start-dev.sh that this step is done
  DATABASE_URL: neonEnv.DATABASE_URL,
  // start-dev.sh replaces the primary target with NEON_DATABASE_URL. Leave it
  // empty here so its production-data warning is not triggered when both
  // variables intentionally point to this isolated test branch.
  NEON_PRIMARY_URL: "",
  NEON_DATABASE_URL: neonEnv.DATABASE_URL,
  NEON_REALTIME_URL: neonEnv.NEON_REALTIME_URL,
  NEON_REALTIME_SECRET: neonEnv.NEON_REALTIME_SECRET,
  AWS_ACCESS_KEY_ID: neonEnv.AWS_ACCESS_KEY_ID,
  AWS_SECRET_ACCESS_KEY: neonEnv.AWS_SECRET_ACCESS_KEY,
  AWS_ENDPOINT_URL_S3: neonEnv.AWS_ENDPOINT_URL_S3,
  AWS_REGION: neonEnv.AWS_REGION,
};

for (const name of ["NEON_AUTH_BASE_URL", "NEON_AUTH_JWKS_URL"]) {
  if (neonEnv[name]) childEnv[name] = neonEnv[name];
  else delete childEnv[name];
}

const child = spawn("bash", ["scripts/start-dev.sh"], {
  cwd: root,
  env: childEnv,
  stdio: "inherit",
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => child.kill(signal));
}

child.once("error", (error) => {
  console.error(`Could not start the Neon development process: ${error.message}`);
  process.exitCode = 1;
});

child.once("exit", (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
