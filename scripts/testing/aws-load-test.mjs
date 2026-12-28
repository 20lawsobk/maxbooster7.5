#!/usr/bin/env node
/**
 * Packs Max Booster's load test for "Distributed Load Testing on AWS" (DLT):
 *
 *   node scripts/testing/aws-load-test.mjs --target=http://10.0.1.20:5000 --customers=practice-customers.json \
 *     [--steps=100000,250000] [--per-task=60000] [--region=us-east-1] [--rise=60] [--hold=180] [--ai] [--out=.local/load-test]
 *
 * One package and one description per step, smallest first. Start the next step only
 * when the one before it held:  dlt scenarios create --from-file step-….json --save-only
 *
 * It creates files and nothing else. Without --target and --customers it only shows the plan.
 * docs/LOAD_TEST_AWS.md has the whole way, from the practice site to deleting everything.
 */
import fs from "node:fs";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isPracticeAddress } from "./aws/lib/request-mix.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const STEPS = [100_000, 250_000, 500_000, 1_000_000, 2_500_000, 5_000_000, 10_000_000, 25_000_000, 50_000_000, 100_000_000, 150_000_000];
/** DLT's standard task (2 processors, 4 GB) in its own cost example, us-east-1: $29.62 for 300 task hours. */
const TASK_HOUR = 29.62 / 300;

/** A plain zip file of { name: content }. */
export function zip(files) {
  const parts = [], index = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content), packed = deflateRawSync(data), title = Buffer.from(name);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); common.writeUInt16LE(0x800, 2); common.writeUInt16LE(8, 4); common.writeUInt32LE(0x5a210000, 6); // 1 January 2025
    common.writeUInt32LE(crc32(data), 10); common.writeUInt32LE(packed.length, 14); common.writeUInt32LE(data.length, 18); common.writeUInt16LE(title.length, 22);
    parts.push(Buffer.from("PK\x03\x04", "latin1"), common, title, packed);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(0o100644 * 65536, 6); tail.writeUInt32LE(at, 10);
    index.push(Buffer.from("PK\x01\x02\x14\x03", "latin1"), common, tail, title);
    at += 30 + title.length + packed.length;
  }
  const list = Buffer.concat(index), end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(list.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, list, end]);
}

/** How a step is divided: at most `perTask` requests a minute for each AWS task. */
export function plan(step, { perTask = 60_000, rise = 60, hold = 180 } = {}) {
  const tasks = Math.max(1, Math.ceil(step / perTask)), minutes = Math.ceil((rise + hold) / 60);
  return { step, tasks, perMinute: Math.round(step / tasks), processors: tasks * 2, minutes, dollars: Math.ceil(tasks * (minutes + 5) / 60 * TASK_HOUR * 100) / 100 };
}

/** The files of one package. Everything k6 needs is inside. */
export function packageFiles({ address, customers, perMinute, rise, hold, ai = false }) {
  if (!isPracticeAddress(address)) throw new Error(`${address} is not a practice address (this machine, a private network or an internal AWS load balancer)`);
  if (!customers.length) throw new Error("the practice site has no test customers");
  return {
    "max-booster.js": fs.readFileSync(path.join(here, "aws/max-booster.js")),
    "lib/request-mix.js": fs.readFileSync(path.join(here, "aws/lib/request-mix.js")),
    "settings.json": JSON.stringify({ address, perMinute, rise, hold, ai }),
    "customers.json": JSON.stringify(customers),
  };
}

function main() {
  const option = (name, fallback) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
  const steps = option("steps")?.split(",").map(Number) ?? STEPS;
  const rise = Number(option("rise", 60)), hold = Number(option("hold", 180)), perTask = Number(option("per-task", 60_000)), ai = process.argv.includes("--ai");
  const address = option("target")?.replace(/\/$/, ""), from = option("customers"), out = path.resolve(option("out", ".local/load-test"));
  const customers = from ? JSON.parse(fs.readFileSync(from, "utf8")) : null;
  if (address && customers) fs.mkdirSync(out, { recursive: true });
  console.log("requests/min   AWS tasks   processors   about");
  for (const step of steps) {
    const { tasks, perMinute, processors, minutes, dollars } = plan(step, { perTask, rise, hold });
    console.log(`${step.toLocaleString("en-US").padEnd(15)}${String(tasks).padEnd(12)}${String(processors).padEnd(13)}$${dollars.toFixed(2)} for the senders`);
    if (!address || !customers) continue;
    const name = `step-${String(step).padStart(9, "0")}${ai ? "-ai" : ""}`;
    fs.writeFileSync(path.join(out, `${name}.zip`), zip(packageFiles({ address, customers, perMinute, rise, hold, ai })));
    fs.writeFileSync(path.join(out, `${name}.json`), `${JSON.stringify({
      testName: `Max Booster ${step.toLocaleString("en-US")} a minute${ai ? " AI" : ""}`,
      testDescription: `${tasks} tasks with ${perMinute.toLocaleString("en-US")} requests a minute each against the practice site`,
      testType: "k6", file: path.join(out, `${name}.zip`), regions: [option("region", "us-east-1")], taskCount: tasks,
      nativeMode: true, maxTestDuration: `${minutes + 5}m`, tags: ["max-booster", "practice"], healthyThreshold: 100,
    }, null, 2)}\n`);
  }
  console.log(address && customers ? `\nPackages are in ${out}. Start with the smallest.` : "\nOnly the plan. With --target and --customers it writes the packages.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
