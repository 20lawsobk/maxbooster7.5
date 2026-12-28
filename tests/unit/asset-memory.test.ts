import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assetMemory } from "../../server/lib/assetMemory.js";

const SCRIPT = "console.log('the app');".repeat(200);
let root: string, server: http.Server, port: number, passed = 0;

const get = (address: string, headers: Record<string, string> = {}, method = "GET") =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    http.request({ port, path: address, method, headers }, (reply) => {
      const parts: Buffer[] = [];
      reply.on("data", (part) => parts.push(part)).on("end", () =>
        resolve({ status: reply.statusCode!, headers: reply.headers, body: Buffer.concat(parts) }));
    }).on("error", reject).end();
  });

beforeAll(async () => {
  // The folder sits below a dot folder, where Express's own file sender refuses to look.
  root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "assets-")), ".hidden", "public");
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.writeFileSync(path.join(root, "assets/index-AbCd1234.js"), SCRIPT);
  fs.writeFileSync(path.join(root, "assets/index-AbCd1234.js.br"), zlib.brotliCompressSync(SCRIPT));
  fs.writeFileSync(path.join(root, "assets/plain.css"), "body{}");
  fs.writeFileSync(path.join(root, "logo.png"), Buffer.from([1, 2, 3]));
  fs.writeFileSync(path.join(root, "gone.txt"), "soon gone");
  fs.writeFileSync(path.join(root, ".secret.txt"), "no");
  fs.writeFileSync(path.join(root, "../outside.txt"), "no");
  const handle = assetMemory(root);
  server = http.createServer((req, res) => {
    const request = Object.assign(req, { path: decodeURIComponent(req.url!.split("?")[0]) });
    const answer = Object.assign(res, { status(code: number) { res.statusCode = code; return res; } });
    void handle(request as never, answer as never, () => { passed++; res.statusCode = 418; res.end("ordinary handler"); });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => { server.close(); fs.rmSync(path.resolve(root, "../.."), { recursive: true, force: true }); });

describe("files of the built pages", () => {
  it("arrive readable and compressed, and stay in the browser for good when their name is unique", async () => {
    const reply = await get("/assets/index-AbCd1234.js?v=1", { "accept-encoding": "gzip, deflate, br" });
    expect(reply.headers).toMatchObject({ "content-encoding": "br", "content-type": "application/javascript; charset=utf-8", "cache-control": "public, max-age=31536000, immutable", vary: "Accept-Encoding" });
    expect(zlib.brotliDecompressSync(reply.body).toString()).toBe(SCRIPT);
    expect((await get("/assets/index-AbCd1234.js")).body.toString()).toBe(SCRIPT);
  });

  it("are not sent again when the browser has them", async () => {
    const { headers } = await get("/logo.png");
    const again = await get("/logo.png", { "if-none-match": headers.etag! });
    expect([again.status, again.body.length]).toEqual([304, 0]);
    const head = await get("/logo.png", {}, "HEAD");
    expect([head.status, head.headers["content-length"], head.body.length]).toEqual([200, "3", 0]);
  });

  it("answer from memory: a disk that fails later does not matter", async () => {
    expect((await get("/gone.txt")).body.toString()).toBe("soon gone");
    fs.rmSync(path.join(root, "gone.txt"));
    expect((await get("/gone.txt")).body.toString()).toBe("soon gone");
  });

  it("leave everything else to the ordinary handler, without marking the answer as compressed", async () => {
    passed = 0;
    for (const [address, headers] of [
      ["/", {}], ["/nothing.js", {}], ["/.secret.txt", {}], ["/../outside.txt", {}], ["/%2e%2e/outside.txt", {}],
      ["/assets/index-AbCd1234.js", { range: "bytes=0-3" }], ["/assets/plain.css", { "accept-encoding": "br" }],
    ] as const) {
      const reply = await get(address, headers);
      expect([address, reply.status, reply.headers["content-encoding"]]).toEqual([address, 418, undefined]);
    }
    expect((await get("/logo.png", {}, "POST")).status).toBe(418);
    expect(passed).toBe(8);
  });
});
