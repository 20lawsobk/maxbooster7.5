#!/usr/bin/env node
/**
 * A practice Max Booster for load tests from other machines of the same private network:
 *
 *   npm run build && node scripts/testing/practice-site.mjs [--port=5000] [--customers=4000] [--workers=4] [--hours=2] [--without-maxcore]
 *
 * It is the published app on a throwaway database, without a single key, so it can
 * reach no real account and knows no real customer. It writes the sign-ins of its
 * invented customers to practice-customers.json for scripts/testing/aws-load-test.mjs,
 * and closes and deletes everything after `--hours`, on Ctrl+C or when the app ends.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startPublishedApp, pause } from "../lib/published-app.mjs";
import { isPracticeAddress } from "./aws/lib/request-mix.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const option = (name, fallback) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const port = Number(option("port", 5_000)), hours = Number(option("hours", 2)), file = path.join(root, "practice-customers.json");

const own = Object.values(os.networkInterfaces()).flat().filter(({ family }) => family === "IPv4").map(({ address }) => `http://${address}:${port}`);
if (own.some((address) => !isPracticeAddress(address))) throw new Error("This machine has a public address of its own. Use one that is only reachable inside a private network.");

const site = await startPublishedApp({ root, name: "practice-site", port, appWorkers: Number(option("workers", 1)), withMaxcore: !process.argv.includes("--without-maxcore") });
try {
  fs.writeFileSync(file, JSON.stringify(await site.manyCustomers(Number(option("customers", 4_000)))), { mode: 0o600 });
  console.log(`\nThe practice site is open for ${hours} hours at ${own.filter((address) => !address.includes("//127.")).join(" or ") || own[0]}\nIts test customers are in ${file}. Ctrl+C closes and deletes it.`);
  for (const end = Date.now() + hours * 3_600_000; Date.now() < end && !site.exited(); await pause(1_000));
  if (site.exited()) throw new Error(`the app ended by itself\n${site.lastWords()}`);
} finally {
  fs.rmSync(file, { force: true });
  site.stop(true);
}
console.log("The practice site is closed and deleted.");
process.exit(0);
