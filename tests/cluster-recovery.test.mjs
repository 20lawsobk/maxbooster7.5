import assert from "node:assert/strict";
import { fork } from "node:child_process";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/cluster-recovery-app.mjs");
const freePort = () => new Promise((resolve) => {
  const server = net.createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
});
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function start(t, extra = {}) {
  const port = await freePort();
  const child = fork(app, [], { env: { ...process.env, TEST_PORT: String(port), ...extra }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => new Promise((resolve) => { child.once("exit", resolve); child.kill("SIGTERM"); }));
  await new Promise((resolve) => child.once("message", resolve));
  const ask = async (action = "", ms = 1000) => (await fetch(`http://127.0.0.1:${port}/${action}`, { signal: AbortSignal.timeout(ms) })).text();
  /** Visits without a break until `done`, never longer than `silence` ms without an answer. */
  const visitUntil = async (done, { silence = 0 } = {}) => {
    const answers = [];
    let last = Date.now();
    for (const end = Date.now() + 15_000; Date.now() < end; await pause(15)) {
      try { answers.push(await ask("", 1000)); last = Date.now(); } catch (error) { if (Date.now() - last > silence) throw error; }
      if (done(answers.at(-1))) return answers;
    }
    throw new Error(`gave up after: ${[...new Set(answers)].join(", ")}`);
  };
  await visitUntil((answer) => /^\d+$/.test(answer));
  await pause(400);
  return { ask, visitUntil };
}

test("visitors always get an answer while a crashed worker is replaced", async (t) => {
  const { ask, visitUntil } = await start(t);
  const first = await ask("crash");
  // The operating system needs a moment to report the crash to the primary.
  const answers = await visitUntil((answer) => /^\d+$/.test(answer ?? "") && answer !== first, { silence: 750 });
  assert.ok(answers.includes("primary"), "the primary covers the gap");
});

for (const [action, title] of [["fault", "a faulty worker"], ["roll", "old code"]]) {
  test(`visitors never see the change when ${title} is replaced`, async (t) => {
    const { ask, visitUntil } = await start(t);
    const first = await ask(action);
    const answers = await visitUntil((answer) => answer !== first);
    assert.ok(answers.every((answer) => /^\d+$/.test(answer)), "no visit fell back to the starting page");
    await pause(300);
    assert.notEqual(await ask(), first);
  });
}

test("a frozen worker is ended and replaced without anybody's help", async (t) => {
  const { ask, visitUntil } = await start(t, { TEST_FROZEN: "1" });
  const first = await ask("freeze");
  await visitUntil((answer) => /^\d+$/.test(answer ?? "") && answer !== first, { silence: 10_000 });
});
