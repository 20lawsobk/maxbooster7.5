#!/usr/bin/env node
/**
 * How many requests a minute one machine really answers, and what happens beyond that.
 *
 *   npm run build && node scripts/testing/capacity.mjs [--steps=1000,10000] [--seconds=15] [--workers=2] [--ai] [--without-maxcore] [--profile] [--silences]
 *
 * Starts the published app (scripts/lib/published-app.mjs) and sends requests at a
 * fixed rate, whether or not earlier ones were answered, as real visitors do. The
 * rate rises step by step until two steps in a row no longer pass. Too much traffic
 * may be refused politely (503 or 429 with Retry-After). It may never end the app,
 * and the app must work normally again as soon as the wave is over.
 *
 * With --ai the requests are post texts and viral scores, each different, so that
 * MaxCore really works on every one of them.
 *
 * With --silences it finally tells when the app answered nobody for a moment, and what
 * it was busy with (one worker only).
 *
 * With --k6=<program> it finally runs the package for "Distributed Load Testing on
 * AWS" (aws-load-test.mjs) once at low speed, exactly as an AWS task would.
 *
 * Everything is on this one machine, the visitors included, so the numbers are what
 * the machine did, not an estimate. Nothing is ever sent to a published address.
 */
import { fork, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packageFiles, zip } from "./aws-load-test.mjs";
import { AI_MIX, MIX, signedIn, spread, stranger } from "./aws/lib/request-mix.js";

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), "../..");
const withAi = process.argv.includes("--ai");
const LATEST = withAi ? 60_000 : 15_000; // a visitor gives up after this many ms
const SOON = withAi ? 10_000 : 1_000; // 95 % have to be answered by then
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── The visitors: a process of its own that sends `rate` requests per second ──
function visitors() {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 2_000, scheduling: "fifo" });
  process.on("message", async ({ port, rate, seconds, plan }) => {
    const weights = spread(plan);
    const waits = new Int32Array(LATEST + 1);
    const kinds = plan.map(({ name }) => ({ name, sent: 0, good: 0, refused: 0, wrong: 0 }));
    const faults = {};
    let open = 0, unsent = 0, sent = 0;
    const send = (due, index) => {
      const item = plan[weights[index % weights.length]], kind = kinds[weights[index % weights.length]];
      const visitor = item.visitors[index % item.visitors.length];
      const body = item.body && JSON.stringify(item.body).replaceAll("{n}", `${process.pid}-${index}`);
      kind.sent++; sent++; open++;
      let over = false;
      const finish = (result, fault) => {
        if (over) return;
        over = true; open--; kind[result]++;
        if (fault) faults[`${item.name}: ${fault}`] = (faults[`${item.name}: ${fault}`] ?? 0) + 1;
        if (result === "good") waits[Math.min(LATEST, Math.max(0, Math.round(performance.now() - due)))]++;
      };
      const request = http.request({ agent, host: "127.0.0.1", port, method: item.method, path: item.address, timeout: LATEST,
        headers: { ...visitor, ...(body ? { "content-length": Buffer.byteLength(body) } : {}) } }, (reply) => {
        reply.resume();
        reply.once("end", () => {
          if (reply.statusCode < 400) finish("good");
          else if ([429, 503].includes(reply.statusCode) && reply.headers["retry-after"]) finish("refused");
          else finish("wrong", `HTTP ${reply.statusCode}`);
        });
        reply.once("error", () => finish("wrong", "the answer broke off"));
      });
      request.once("timeout", () => { finish("wrong", `no answer in ${LATEST / 1000} s`); request.destroy(); });
      request.once("error", (error) => finish("wrong", error.code ?? "connection failed"));
      request.end(body || undefined);
    };
    const start = performance.now(), total = Math.round(rate * seconds);
    for (let next = 0; next < total;) {
      const due = Math.min(total, Math.floor((performance.now() - start) / 1000 * rate) + 1);
      for (; next < due; next++) open < 6_000 ? send(start + next / rate * 1000, next) : unsent++;
      await pause(2);
    }
    const took = (performance.now() - start) / 1000;
    for (const limit = performance.now() + LATEST + 1_000; open && performance.now() < limit;) await pause(20);
    process.send({ waits: [...waits.entries()].filter(([, count]) => count), kinds, faults, unsent, sent, took, unanswered: open });
  });
}

/** CPU seconds and memory of every process below the app, by what it does. */
function usage(family, app) {
  const totals = {};
  for (const { pid, command, folder, parent } of [{ pid: app.pid, command: "primary", folder: "" }, ...family(app.pid)]) {
    const what = pid === app.pid ? "primary and storage" : /server\.py/.test(command) ? "MaxCore model" : folder.endsWith("/api-server") ? "MaxCore front"
      : /index\.mjs/.test(command) && parent === app.pid ? "app worker" : "other helpers";
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8"), fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      totals[what] ??= { cpu: 0, memory: 0 };
      totals[what].cpu += (Number(fields[11]) + Number(fields[12])) / 100;
      totals[what].memory += Number(fields[21]) * 4096 / 2 ** 20;
    } catch { /* it ended */ }
  }
  return totals;
}

/**
 * Where the app worker spends its time, read through Node's own inspector.
 * `until` keeps it recording until that promise settles. With `origin` it also
 * looks for moments in which the app answered nobody, and what it did then.
 */
async function profile(pid, seconds, { origin, until } = {}) {
  process.kill(pid, "SIGUSR1");
  let target;
  for (let tries = 0; !target && tries < 20; tries++) {
    await pause(250);
    try { [target] = await (await fetch("http://127.0.0.1:9229/json")).json(); } catch { /* not open yet */ }
  }
  if (!target) return ["the profiler did not open"];
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const answers = new Map();
  socket.onmessage = ({ data }) => { const { id, result } = JSON.parse(data); answers.get(id)?.(result); };
  let count = 0;
  const call = (method, params = {}) => new Promise((resolve) => { answers.set(++count, resolve); socket.send(JSON.stringify({ id: count, method, params })); });
  await call("Profiler.enable");
  await call("Profiler.setSamplingInterval", { interval: 1000 });
  await call("Profiler.start");
  const began = performance.now(), silences = [];
  let recording = true;
  if (origin) void (async () => {
    for (; recording; await pause(20)) {
      const asked = performance.now();
      try { await (await fetch(`${origin}/api/csrf-token`, { headers: { connection: "close" }, signal: AbortSignal.timeout(20_000) })).text(); } catch { /* counts as silence */ }
      const waited = performance.now() - asked;
      if (waited > 250) silences.push({ from: asked - began, to: asked - began + waited });
    }
  })();
  await (until ?? pause(seconds * 1000));
  recording = false;
  const { profile: recorded } = await call("Profiler.stop");
  socket.close();
  const own = new Map();
  let whole = recorded.samples.length;
  const nodes = new Map(recorded.nodes.map((node) => [node.id, node]));
  const parents = new Map(recorded.nodes.flatMap((node) => (node.children ?? []).map((child) => [child, node.id])));
  const label = ({ callFrame }) => `${callFrame.functionName || "(anonymous)"} ${callFrame.url.split("/").slice(-3).join("/")}:${callFrame.lineNumber + 1}`;
  const within = new Map();
  const top = (map, size) => [...map].sort((a, b) => b[1] - a[1]).slice(0, size).map(([name, samples]) => `${(samples / (whole || 1) * 100).toFixed(1).padStart(5)}%  ${name}`);
  if (origin) {
    const times = [];
    let at = 0;
    for (const delta of recorded.timeDeltas) times.push((at += delta) / 1000);
    const report = [`Moments without an answer: ${silences.length}`];
    for (const { from, to } of silences.sort((a, b) => (b.to - b.from) - (a.to - a.from)).slice(0, 6)) {
      own.clear(); within.clear(); whole = 0;
      recorded.samples.forEach((id, index) => {
        if (times[index] < from || times[index] > to) return;
        whole++;
        own.set(label(nodes.get(id)), (own.get(label(nodes.get(id))) ?? 0) + 1);
        const seen = new Set();
        for (let node = id; node !== undefined; node = parents.get(node)) seen.add(label(nodes.get(node)));
        for (const name of seen) within.set(name, (within.get(name) ?? 0) + 1);
      });
      report.push(`── ${(from / 1000).toFixed(1)} s after the start, for ${Math.round(to - from)} ms (${whole} samples)`, " Own time:", ...top(own, 10), " Including what it calls:", ...top(within, 22));
    }
    return report;
  }
  for (const id of recorded.samples) {
    own.set(label(nodes.get(id)), (own.get(label(nodes.get(id))) ?? 0) + 1);
    const seen = new Set();
    for (let at = id; at !== undefined; at = parents.get(at)) seen.add(label(nodes.get(at)));
    for (const name of seen) within.set(name, (within.get(name) ?? 0) + 1);
  }
  return ["Own time:", ...top(own, 45), "Including what it calls:", ...top(within, 90)];
}

/** Runs the AWS package with the command line of DLT 4.3 (source/load-tester/src/k6/k6-args.ts) and checks what came back. */
function tryAwsPackage({ k6, address, customers, temp, say }) {
  const folder = path.join(temp, "aws-package"), archive = path.join(temp, "aws-package.zip"), samples = path.join(temp, "kpi.json");
  fs.writeFileSync(archive, zip(packageFiles({ address, customers, perMinute: withAi ? 120 : 6_000, rise: 5, hold: 20, ai: withAi })));
  const unpacked = spawnSync("python3", ["-I", "-m", "zipfile", "-e", archive, folder], { encoding: "utf8" });
  if (unpacked.status !== 0) throw new Error(`the package cannot be unpacked: ${unpacked.stderr}`);
  const run = spawnSync(k6, ["run", "--no-usage-report", "--out", `csv=${path.join(temp, "kpi.csv")}`, "--out", `json=${samples}`, "max-booster.js"], { cwd: folder, encoding: "utf8", maxBuffer: 2 ** 27 });
  if (run.status !== 0) throw new Error(`the AWS package did not pass (${run.status ?? run.error?.message}):\n${`${run.stdout}${run.stderr}`.slice(-3000)}`);
  const counts = {};
  for (const line of fs.readFileSync(samples, "utf8").split("\n")) {
    if (!line.includes('"metric":"http_reqs"') || !line.includes('"type":"Point"')) continue;
    const { data: { tags } } = JSON.parse(line);
    counts[tags.name] ??= {};
    counts[tags.name][tags.status] = (counts[tags.name][tags.status] ?? 0) + 1;
  }
  const missing = (withAi ? AI_MIX : MIX).filter(({ name }) => !counts[name]).map(({ name }) => name);
  if (missing.length) throw new Error(`the AWS package never sent: ${missing.join(", ")}`);
  say(`✓ the AWS package works: ${Object.entries(counts).map(([name, codes]) => `${name} ${Object.entries(codes).map(([code, count]) => `${code}×${count}`).join(" ")}`).join(", ")}`);
}

async function main() {
  const { startPublishedApp, family } = await import("../lib/published-app.mjs");
  const option = (name, fallback) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
  const say = (text) => console.log(text);
  const steps = option("steps", withAi ? "60,300,600,1200,2400,4800" : "1000,10000,25000,50000,100000,200000,400000,800000,1500000").split(",").map(Number);
  const seconds = Number(option("seconds", withAi ? 30 : 15));
  const withMaxcore = !process.argv.includes("--without-maxcore");
  const mustHold = Number(option("must-hold", 0));
  const published = await startPublishedApp({ root, name: "capacity", withMaxcore, appWorkers: Number(option("workers", 1)), say });
  const { app, origin, ports, ask, until, working, worker, workers, manyCustomers, exited } = published;
  let failed = false;
  const children = [];
  let stopWatching = () => {};
  const silences = process.argv.includes("--silences") ? profile(worker(), 0, { origin, until: new Promise((resolve) => { stopWatching = resolve; }) }) : null;
  try {
    const customers = await manyCustomers(4_000);
    const page = (await ask("/")).text;
    const script = page.match(/\/assets\/[^"']+\.js/)?.[0];
    if (!script) throw new Error("the start page names no script");
    const strangers = Array.from({ length: 4_000 }, (_, index) => stranger(index));
    const plan = (withAi ? AI_MIX : MIX).map((item) => ({ ...item, address: item.address.replace("{script}", script),
      visitors: item.who === "stranger" ? strangers : customers.map((customer) => signedIn(customer, item.method)) }));
    for (const { name, method, address, visitors: people, body } of plan) {
      const reply = await fetch(origin + address, { method, headers: people[0], ...(body ? { body: JSON.stringify(body) } : {}) });
      try {
        const text = await reply.text();
        if (reply.status >= 400) throw new Error(`HTTP ${reply.status}: ${text.slice(0, 200)}`);
      } catch (error) {
        throw new Error(`"${name}" (${address}) has no good answer even without load, ${JSON.stringify(Object.fromEntries(reply.headers))}`, { cause: error });
      }
    }
    const clients = Math.max(1, Math.min(2, os.availableParallelism() - 2));
    for (let index = 0; index < clients; index++) children.push(fork(self, ["--visitors", ...(withAi ? ["--ai"] : [])], { execArgv: [] }));

    say(`\n${os.availableParallelism()} processor cores, ${(os.totalmem() / 2 ** 30).toFixed(1)} GB memory, visitors included`);
    say("requests/min  answered/min  good      refused   failed    half in   95% in    99% in    app cores  memory MB");
    const results = [];
    let misses = 0, first = String(workers());
    for (const [number, perMinute] of steps.entries()) {
      const before = usage(family, app), began = performance.now();
      const watching = process.argv.includes("--profile") && perMinute >= Number(option("profile-at", 25_000)) && !results.some((item) => item.profiled)
        ? profile(worker(), Math.max(3, seconds - 6)) : null;
      const parts = await Promise.all(children.map((child) => new Promise((resolve) => {
        child.once("message", resolve);
        child.send({ port: ports[0], rate: perMinute / 60 / clients, seconds, plan });
      })));
      const wall = (performance.now() - began) / 1000, after = usage(family, app);
      const sum = (pick) => parts.reduce((total, part) => total + pick(part), 0);
      const of = (key) => sum((part) => part.kinds.reduce((total, kind) => total + kind[key], 0));
      const waits = new Map();
      for (const part of parts) for (const [ms, count] of part.waits) waits.set(ms, (waits.get(ms) ?? 0) + count);
      const ordered = [...waits].sort((a, b) => a[0] - b[0]), good = of("good");
      const at = (share) => { let seen = 0; for (const [ms, count] of ordered) if ((seen += count) >= good * share) return ms; return LATEST; };
      const unsent = sum((part) => part.unsent), asked = of("sent") + unsent, refused = of("refused");
      const lost = asked - good - refused;
      const faults = {};
      for (const part of parts) for (const [what, count] of Object.entries(part.faults)) faults[what] = (faults[what] ?? 0) + count;
      const cores = (what) => ((after[what]?.cpu ?? 0) - (before[what]?.cpu ?? 0)) / wall;
      const result = { perMinute, answeredPerMinute: Math.round(good / Math.max(seconds, wall - 1) * 60), asked, good, refused, failed: lost, unsent,
        half: at(0.5), p95: at(0.95), p99: at(0.99), cores: Object.fromEntries(Object.keys(after).map((what) => [what, Number(cores(what).toFixed(2))])),
        memory: Object.fromEntries(Object.entries(after).map(([what, { memory }]) => [what, Math.round(memory)])), faults };
      const passed = good / asked >= 0.995 && result.p95 <= SOON;
      if (watching) { result.profiled = true; say((await watching).join("\n")); }
      results.push({ ...result, passed });
      const share = (count) => `${(count / asked * 100).toFixed(count && count < asked ? 2 : 0)}%`.padEnd(10);
      const all = Object.values(result.cores).reduce((a, b) => a + b, 0), memory = Object.values(result.memory).reduce((a, b) => a + b, 0);
      say(`${perMinute.toLocaleString("en-US").padEnd(14)}${result.answeredPerMinute.toLocaleString("en-US").padEnd(14)}${share(good)}${share(refused)}${share(lost)}` +
        `${`${result.half} ms`.padEnd(10)}${`${result.p95} ms`.padEnd(10)}${`${result.p99} ms`.padEnd(10)}${all.toFixed(1).padEnd(11)}${memory}  ${passed ? "✓" : "✗"}`);
      say(`   cores: ${Object.entries(result.cores).map(([what, value]) => `${what} ${value}`).join(", ")}`);
      const worst = Object.entries(faults).sort((a, b) => b[1] - a[1]).slice(0, 4);
      if (unsent) worst.push(["not even sent, 6,000 were waiting", unsent]);
      if (worst.length) say(`   failed: ${worst.map(([what, count]) => `${what} ×${count}`).join("; ")}`);

      if (exited()) throw new Error(`the app ended at ${perMinute.toLocaleString("en-US")} requests a minute`);
      const calm = await until("the app works normally after the wave", 60, async () => { const from = Date.now(); return await working() && Date.now() - from < 1_000; });
      if (String(workers()) !== first) { say(`   ! an app worker was replaced during this step`); results.at(-1).replaced = true; first = String(workers()); }
      if (calm > 2) say(`   back to normal after ${calm} s`);
      misses = passed ? 0 : misses + 1;
      if (misses === 2 && !process.argv.includes("--all") && number < steps.length) break;
    }
    stopWatching();
    if (silences) say((await silences).join("\n"));
    fs.mkdirSync(path.join(root, "reports"), { recursive: true });
    fs.writeFileSync(path.join(root, "reports/capacity.json"), `${JSON.stringify({ at: new Date().toISOString(), cores: os.availableParallelism(), seconds, results }, null, 1)}\n`);
    const held = Math.max(0, ...results.filter(({ passed }) => passed).map(({ perMinute }) => perMinute));
    const most = Math.max(...results.map(({ answeredPerMinute }) => answeredPerMinute));
    say(`\nThis machine holds ${held.toLocaleString("en-US")} requests a minute. The most it answered was ${most.toLocaleString("en-US")} a minute.`);
    say(`150,000,000 a minute would take about ${Math.ceil(150_000_000 / Math.max(1, held)).toLocaleString("en-US")} machines like this one, if nothing were answered by a content network.`);
    if (held < mustHold) throw new Error(`it must hold at least ${mustHold.toLocaleString("en-US")} requests a minute`);
    if (results.some(({ replaced }) => replaced)) throw new Error("the app worker did not survive the load");
    if (option("k6")) tryAwsPackage({ k6: option("k6"), address: origin, customers, temp: published.temp, say });
  } catch (error) {
    failed = true;
    console.error(published.lastWords());
    for (let at = error; at; at = at.cause) console.error(`✗ ${at.message} ${at.code ?? ""} ${at === error ? "" : at.stack?.split("\n")[1]?.trim() ?? ""}`);
  } finally {
    for (const child of children) child.kill("SIGKILL");
    published.stop(true);
  }
  process.exit(failed ? 1 : 0);
}

if (process.argv.includes("--visitors")) visitors();
else await main();
