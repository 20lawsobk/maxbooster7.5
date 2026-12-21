import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parseMarketplaceAudioRange } from "../server/services/marketplaceAudioDelivery.ts";

function makeWavFixture() {
  const sampleRate = 22_050;
  const sampleCount = sampleRate;
  const dataSize = sampleCount * 2;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataSize, 40);
  for (let index = 0; index < sampleCount; index++) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * 440 * index) / sampleRate) * 8_000,
    );
    wav.writeInt16LE(sample, 44 + index * 2);
  }
  return wav;
}

const audioFixture = makeWavFixture();
const browserPath = process.env.CHROMIUM_PATH || "/repl/tools/bin/chromium";
const howlerScript = await readFile(
  new URL("../node_modules/howler/dist/howler.js", import.meta.url),
);

test("Chromium decodes, plays, pauses, and range-fetches an isolated WAV preview", async (t) => {
  const server = createServer((request, response) => {
    if (request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(`<!doctype html>
        <meta charset="utf-8">
        <title>Marketplace audio fixture</title>
        <output id="result" data-state="loading">loading</output>
        <script src="/howler.js"></script>
        <script>
          const result = document.querySelector("#result");
          const howl = new Howl({
            src: ["/preview.wav"],
            format: ["wav"],
            html5: true,
            onloaderror: (_id, error) => {
              result.dataset.state = "load-error";
              result.textContent = String(error);
            },
            onplayerror: (_id, error) => {
              result.dataset.state = "play-error";
              result.textContent = String(error);
            },
            onload: async () => {
              try {
                const playing = new Promise((resolve) => {
                  howl.once("play", resolve);
                });
                howl.play();
                await playing;
                howl.pause();
                const range = await fetch("/preview.wav", {
                  headers: { Range: "bytes=0-3" }
                });
                result.dataset.state =
                  !howl.playing() && howl.duration() > 0 && range.status === 206
                    ? "played-paused"
                    : "failed";
                result.dataset.duration = String(howl.duration());
                result.dataset.range = String(range.status);
                result.textContent = result.dataset.state;
              } catch (error) {
                result.dataset.state = "play-error";
                result.textContent = String(error);
              }
            }
          });
        </script>`);
      return;
    }
    if (request.url === "/howler.js") {
      response.writeHead(200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Content-Length": howlerScript.length,
      });
      response.end(howlerScript);
      return;
    }
    if (request.url === "/preview.wav") {
      const range = request.headers.range;
      if (range) {
        const parsed = parseMarketplaceAudioRange(range, audioFixture.length);
        if (!parsed.valid) {
          response.writeHead(416, {
            "Content-Range": `bytes */${audioFixture.length}`,
          });
          response.end();
          return;
        }
        const body = audioFixture.subarray(parsed.start, parsed.end + 1);
        response.writeHead(206, {
          "Content-Type": "audio/wav",
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${parsed.start}-${parsed.end}/${audioFixture.length}`,
          "Content-Length": body.length,
        });
        response.end(body);
        return;
      }
      response.writeHead(200, {
        "Content-Type": "audio/wav",
        "Accept-Ranges": "bytes",
        "Content-Length": audioFixture.length,
      });
      response.end(audioFixture);
      return;
    }
    response.writeHead(404);
    response.end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = await new Promise((resolve, reject) => {
    const process = spawn(browserPath, [
      "--headless",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--autoplay-policy=no-user-gesture-required",
      "--virtual-time-budget=10000",
      "--dump-dom",
      url,
    ]);
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      process.kill("SIGKILL");
      reject(new Error("Chromium timed out while loading the audio fixture"));
    }, 30_000);
    process.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    process.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    process.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    process.once("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  }).catch((error) => {
    if (error.code === "ENOENT") return { missing: true };
    throw error;
  });
  if (browser.missing) {
    t.skip(`Chromium was not found at ${browserPath}`);
    return;
  }
  assert.equal(browser.status, 0, browser.stderr);
  assert.match(browser.stdout, /data-state="played-paused"/, browser.stdout);
  assert.match(browser.stdout, /data-range="206"/, browser.stdout);
  assert.match(browser.stdout, /data-duration="1"/, browser.stdout);
});
