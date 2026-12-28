// A tiny application run by the real supervisor of server/cluster.ts, so its
// behaviour can be seen on real processes and a real port.
import cluster from "node:cluster";
import http from "node:http";

const port = Number(process.env.TEST_PORT);
if (cluster.isPrimary) {
  const { superviseWorkers } = await import("../../server/clusterWorkerPool.ts");
  const { releasePrimaryPortWhenWorkersListen } = await import("../../server/clusterPortHandoff.ts");
  const cover = http.createServer((_req, res) => { res.end("primary"); });
  const open = (done) => cover.listen({ port, host: "127.0.0.1", reusePort: true }, done);
  await new Promise(open);
  // A minute of silence counts as frozen; the test's clock runs 100 times faster.
  const start = Date.now();
  const fast = () => start + (Date.now() - start) * 100;
  const pool = superviseWorkers(cluster, { workerCount: 1, log: { log() {}, warn() {}, error() {} }, now: () => (process.env.TEST_FROZEN ? fast() : Date.now()) });
  pool.start();
  if (process.env.TEST_FROZEN) setInterval(() => pool.check(), 150);
  releasePrimaryPortWhenWorkersListen(cluster, cover, 1, port, () => {}, () => open());
  cluster.on("message", (_worker, message) => { if (message?.type === "roll") void pool.roll("test"); });
  process.on("SIGTERM", () => { pool.stop(); for (const worker of pool.workers()) worker.process.kill("SIGKILL"); process.exit(0); });
  process.send?.("up");
} else {
  const alive = () => process.send({ type: "worker:alive" });
  alive(); setInterval(alive, 200);
  const server = http.createServer((req, res) => {
    const act = req.url.slice(1);
    res.setHeader("connection", "close");
    res.end(String(process.pid), () => {
      if (act === "crash") process.exit(1);
      if (act === "freeze") for (;;); // answers nothing any more
      if (act === "fault") process.send({ type: "worker:fault", reason: "test" });
      if (act === "roll") process.send({ type: "roll" });
    });
  });
  const listen = () => new Promise((resolve) => server.listen({ port, host: "127.0.0.1", reusePort: true }, () => {
    process.send({ type: "worker:listening", port }); resolve();
  }));
  const late = process.env.WORKER_LISTEN_WHEN_READY === "1";
  if (!late) await listen();
  await new Promise((resolve) => setTimeout(resolve, 300)); // starting up
  if (late) await listen();
  process.send({ type: "worker:ready" });
  process.on("SIGTERM", () => { process.send({ type: "worker:closing" }); server.close(() => process.exit(0)); });
}
