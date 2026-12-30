// Run ONLY via:
// Legacy filename retained: this suite now exercises all 82 registered routes.
// env -i PATH="$PATH" HOME=/tmp node scripts/testing/page80-acceptance.mjs
// Explicit HTTP-load-only mode (the only mode that skips Chromium):
// env -i PATH="$PATH" HOME=/tmp node scripts/testing/page80-acceptance.mjs --http-load
import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  createWriteStream,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import http from "node:http";
import net from "node:net";
import {generateSync} from "otplib";
import pg from "pg";
import WebSocket from "ws";
import { isExpectedIsolatedReadiness } from "../lib/isolated-acceptance-readiness.mjs";

const httpLoadOnly = process.argv.length === 3 && process.argv[2] === "--http-load";
if (process.argv.length !== (httpLoadOnly ? 3 : 2)) {
  throw new Error("Only the optional --http-load argument is supported");
}
const forbidden = Object.keys(process.env).filter((key) =>
  /DATABASE|PGHOST|PGPORT|PGUSER|PGPASSWORD|NEON|REDIS|STRIPE|RESEND|SENDGRID|TWILIO|AWS|SENTRY|TOKEN|SECRET|KEY|NODE_OPTIONS/i.test(key),
);
if (forbidden.length) {
  throw new Error(`Refusing inherited sensitive/runtime configuration: ${forbidden.sort().join(", ")}`);
}

const root = resolve(".");
const temp = mkdtempSync("/tmp/readiness-assembled-");
async function reserveEphemeralPort() {
  return await new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolvePort(port));
    });
  });
}
const pgPort = await reserveEphemeralPort();
const appPort = await reserveEphemeralPort();
const pdimPort = await reserveEphemeralPort();
const startedAt = new Date().toISOString();
const reportStem = "page80-extended-isolated-acceptance";
const reportDirectory = resolve(process.env.MAXBOOSTER_TEST_REPORT_DIR || "reports/test-verification/integration-browser/page80");
mkdirSync(reportDirectory, { recursive: true });
const reportJson = join(reportDirectory, "page80.json");
const reportMd = join(reportDirectory, "page80.md");
const evidence = {
  capacityAdmission: "not_run",
  schemaGeneration: "not_run",
  postgres: "not_run",
  appProcess: "not_run",
  health: "not_run",
  readiness: "not_run",
  frontend: "not_run",
  authHttp: "not_run",
  httpLoad: httpLoadOnly ? "not_run" : "not_requested",
  browser: "not_run",
  egressGuard: "not_run",
  cleanup: "not_run",
};
const failures = [];
const observations = [];
let postgresStarted = false;
let app;
let client;
let appLogPath;
let appLogTail = "";
const loadClientIps = new WeakMap();
let loadClientSequence = 0;

function sanitizedLogTail() {
  if (!appLogPath && !appLogTail) return "";
  try {
    const persisted = appLogPath ? readFileSync(appLogPath, "utf8") : "";
    const source = appLogTail.length >= persisted.length ? appLogTail : persisted;
    return source
      .slice(-16_000)
      .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgresql://[redacted]")
      .replace(/(authorization|token|secret|password)["' :=]+[^\s,"'}]+/gi, "$1=[redacted]")
      .slice(-12_000);
  } catch {
    return appLogTail
      .slice(-16_000)
      .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgresql://[redacted]")
      .replace(/(authorization|token|secret|password)["' :=]+[^\s,"'}]+/gi, "$1=[redacted]")
      .slice(-12_000);
  }
}

function run(command, args, env, timeout = 120_000) {
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    encoding: "utf8",
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status !== 0) {
    const message = `${result.error?.message ?? ""}\n${result.stderr ?? ""}`
      .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgresql://[redacted]")
      .trim()
      .slice(0, 1200);
    throw new Error(`${command} exited ${result.status}: ${message}`);
  }
  return result.stdout;
}

function request(path, timeout = 10_000, options = {}) {
  return new Promise((resolveRequest, reject) => {
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    if (httpLoadOnly && body && Buffer.byteLength(body) > 1024) {
      reject(new Error("HTTP load request body exceeds the 1024-byte bound"));
      return;
    }
    const headers = {
      Accept: "application/json,text/html",
      "X-Forwarded-Proto": "https",
      ...(options.clientIp ? { "X-Forwarded-For": options.clientIp } : {}),
      ...(body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}),
      ...(options.cookie ? { Cookie: options.cookie } : {}),
      ...(options.csrf ? { "x-csrf-token": options.csrf } : {}),
    };
    const req = http.request(
      { host: "127.0.0.1", port: appPort, path, method: options.method ?? "GET", headers },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on("data", (chunk) => {
          bytes += chunk.length;
          if (bytes <= 256 * 1024) chunks.push(chunk);
        });
        res.on("end", () =>
          resolveRequest({
            status: res.statusCode,
            contentType: String(res.headers["content-type"] ?? ""),
            body: Buffer.concat(chunks).toString("utf8"),
            bytes,
            setCookie: res.headers["set-cookie"] ?? [],
            retryAfter: res.headers["retry-after"],
          }),
        );
      },
    );
    req.setTimeout(timeout, () => req.destroy(new Error("request timeout")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function updateCookieJar(jar, setCookies) {
  for (const value of setCookies) {
    const pair = value.split(";", 1)[0];
    const equals = pair.indexOf("=");
    if (equals < 1) continue;
    const name = pair.slice(0, equals);
    const cookieValue = pair.slice(equals + 1);
    if (!cookieValue) jar.delete(name);
    else jar.set(name, cookieValue);
  }
}

function cookieHeader(jar) {
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

function jsonBody(response) {
  try {
    return JSON.parse(response.body);
  } catch {
    throw new Error(`expected JSON response, received ${response.contentType || "unknown content type"}`);
  }
}

async function authRequest(jar, path, options = {}) {
  const response = await request(path, 15_000, {
    ...options,
    cookie: cookieHeader(jar),
    clientIp: loadClientIps.get(jar),
  });
  updateCookieJar(jar, response.setCookie);
  return response;
}

/** The server's own short reason for a refusal, without addresses or tokens. */
function refusalReason(response) {
  let parsed;
  try {
    parsed = JSON.parse(response.body);
  } catch {
    return response.contentType ? `(${response.contentType.split(";")[0]})` : "";
  }
  const parts = [parsed?.code, parsed?.error, parsed?.message]
    .filter((part) => typeof part === "string" && part)
    .map((part) => part.replace(/[\w.+-]+@[\w.-]+/g, "<email>").replace(/\b[A-Za-z0-9_-]{32,}\b/g, "<token>"));
  const retry = response.retryAfter;
  return [...new Set(parts)].join(" / ").slice(0, 200) + (retry ? ` (Retry-After ${retry})` : "");
}

async function runHttpAuthJourney(email, username, password) {
  const jar = new Map();
  let response = await authRequest(jar, "/api/csrf-token");
  if (response.status !== 200) throw new Error(`CSRF bootstrap returned HTTP ${response.status}`);
  let csrf = jsonBody(response).csrfToken;
  if (typeof csrf !== "string" || jar.get("csrf-token") !== csrf) {
    throw new Error("CSRF body/cookie binding failed");
  }

  response = await authRequest(jar, "/api/auth/register", {
    method: "POST",
    csrf,
    body: { email, username, password, confirmPassword: password, firstName: "Acceptance", lastName: "User", birthdate: "1990-01-01" },
  });
  const registered = jsonBody(response);
  if (response.status !== 200 || typeof registered.id !== "string" || "password" in registered) {
    throw new Error(`registration contract failed with HTTP ${response.status}${response.status === 200 ? "" : `: ${refusalReason(response)}`}`);
  }

  await client.query("UPDATE users SET subscription_tier='pro', subscription_status='active', onboarding_completed=true WHERE id=$1", [registered.id]);
  evidence.syntheticEntitlement = "paid entitlement provisioned only in disposable local database; no provider or payment bypass in application";
  response = await authRequest(jar, "/api/auth/me");
  if (response.status !== 200 || jsonBody(response)?.id !== registered.id) {
    throw new Error("registration session was not persisted");
  }
  response = await authRequest(jar, "/api/auth/me");
  if (jsonBody(response)?.id !== registered.id) {
    throw new Error("session did not persist across a second request");
  }

  response = await authRequest(jar, "/api/auth/logout", { method: "POST", csrf });
  if (response.status !== 200) throw new Error(`post-registration logout returned HTTP ${response.status}`);
  response = await authRequest(jar, "/api/auth/me");
  if (jsonBody(response) !== null) throw new Error("logout did not clear the registration session");

  response = await authRequest(jar, "/api/csrf-token");
  csrf = jsonBody(response).csrfToken;
  response = await authRequest(jar, "/api/auth/login", {
    method: "POST",
    csrf,
    body: { email, password },
  });
  const login = jsonBody(response);
  if (response.status !== 200 || login.id !== registered.id) {
    throw new Error(`normal login returned HTTP ${response.status}`);
  }
  response = await authRequest(jar, "/api/auth/me");
  if (jsonBody(response)?.id !== registered.id) throw new Error("login session was not persisted");
  evidence.projectCrud = await runProjectCrud(jar, csrf, registered.id);
  response = await authRequest(jar, "/api/auth/logout", { method: "POST", csrf });
  if (response.status !== 200) throw new Error(`final logout returned HTTP ${response.status}`);
  response = await authRequest(jar, "/api/auth/me");
  if (jsonBody(response) !== null) throw new Error("final logout did not invalidate the session");

  return { userId: registered.id };
}

async function runProjectCrud(jar, csrf, ownerId) {
  const createdResponse = await authRequest(jar, "/api/projects", { method: "POST", csrf,
    body: { title: "Disposable CRUD project", description: "sealed acceptance" } });
  const created = jsonBody(createdResponse);
  if (createdResponse.status !== 200 || !created.id) throw new Error(`project create failed HTTP ${createdResponse.status}: ${createdResponse.body.slice(0,200)}`);
  const path = `/api/studio/projects/${encodeURIComponent(created.id)}`;
  const get = await authRequest(jar, path);
  if (get.status !== 200 || jsonBody(get).userId !== ownerId) throw new Error("owned project read failed");
  const originalVersion = jsonBody(get).updatedAt;
  const missing = await authRequest(jar, path, { method: "PATCH", csrf, body: { title: "unsafe" } });
  if (missing.status !== 428) throw new Error("project missing-version mutation was not rejected");
  const updated = await authRequest(jar, path, { method: "PATCH", csrf,
    body: { title: "Updated acceptance project", expectedUpdatedAt: originalVersion } });
  if (updated.status !== 200 || jsonBody(updated).title !== "Updated acceptance project") throw new Error(`project update failed HTTP ${updated.status}: ${updated.body.slice(0,500)} originalVersion=${originalVersion}`);
  const stale = await authRequest(jar, path, { method: "PATCH", csrf,
    body: { title: "stale overwrite", expectedUpdatedAt: originalVersion } });
  if (stale.status !== 409) throw new Error("stale project write was not rejected");
  const second = await createLoadSession(`owner-${randomBytes(8).toString("hex")}@example.invalid`, `owner_${randomBytes(8).toString("hex")}`, `Owner!${randomBytes(12).toString("hex")}9a`, true);
  for (const method of ["GET", "PATCH", "DELETE"]) {
    const denied = await authRequest(second.jar, path, { method, csrf: second.csrf,
      ...(method === "GET" ? {} : {body: { title: "cross-owner mutation", expectedUpdatedAt: jsonBody(updated).updatedAt }}) });
    if (denied.status !== 404) throw new Error(`cross-owner ${method} returned ${denied.status}, expected404`);
  }
  const deleted = await authRequest(jar, path, { method: "DELETE", csrf, body: { expectedUpdatedAt: jsonBody(updated).updatedAt } });
  if (deleted.status !== 200) throw new Error(`project delete failed HTTP ${deleted.status}`);
  const gone = await authRequest(jar, path);
  if (gone.status !== 404) throw new Error("deleted project still readable");
  return { create: true, read: true, update: true, delete: true, missingVersion428: true, staleVersion409: true, crossOwnerReadUpdateDelete404: true, deletedRead404: true };
}

async function fetchJsonFromPort(port, path) {
  return await new Promise((resolveFetch, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        try { resolveFetch(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch (error) { reject(error); }
      });
    });
    req.setTimeout(3_000, () => req.destroy(new Error("browser debugger timeout")));
    req.on("error", reject);
  });
}

async function runBrowserJourney(email, password, expectedUserId, browserEnv) {
  const configuredChromium = process.env.MAXBOOSTER_TEST_CHROMIUM;
  const candidates = configuredChromium ? [resolve(configuredChromium)] : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/repl/tools/bin/chromium",
    ...String(browserEnv.PATH ?? "").split(":").map(directory => join(directory, "chromium"))];
  const chromium = candidates.find(candidate => {
    try { accessSync(candidate, constants.X_OK); return true; } catch { return false; }
  });
  if (!chromium) throw new Error("Install Chromium or add its executable to PATH before browser acceptance");
  const debuggerPort = await reserveEphemeralPort();
  const profile = join(temp, "chromium-profile");
  const browser = spawn(chromium, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-sync",
    "--metrics-recording-only",
    "--no-first-run",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
    `--remote-debugging-port=${debuggerPort}`,
    `--user-data-dir=${profile}`,
    "about:blank",
  ], { cwd: temp, env: browserEnv, stdio: "ignore" });
  let ws;
  try {
    let targets;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (browser.exitCode !== null) throw new Error(`Chromium exited ${browser.exitCode}`);
      try {
        targets = await fetchJsonFromPort(debuggerPort, "/json/list");
        if (Array.isArray(targets) && targets.some((target) =>
          target.type === "page" &&
          !String(target.url ?? "").startsWith("chrome-extension://") &&
          target.webSocketDebuggerUrl
        )) break;
      } catch {}
      await new Promise((resolveWait) => setTimeout(resolveWait, 250));
    }
    const pageTarget = targets?.find((target) =>
      target.type === "page" &&
      !String(target.url ?? "").startsWith("chrome-extension://") &&
      target.webSocketDebuggerUrl
    );
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error("Chromium page CDP endpoint did not become ready");
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolveOpen, reject) => {
      ws.once("open", resolveOpen);
      ws.once("error", reject);
    });
    let id = 0;
    const pending = new Map();
    const networkStatuses = [];
    const networkFailures = [];
    let loginRequestId;
    let loginCsrfHeaderLength = 0;
    let mainFrameId;
    let mainLoaderId;
    let documentGeneration = 0;
    let contextTransitionsRecovered = 0;
    let transportFailure;
    let inspectedRoute = "/login";
    const browserErrors = [];
    const apiResponses = [];
    const apiRequestRoutes = new Map();
    ws.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if(message.method === "Network.requestWillBeSent") {
        try {const parsed=new URL(message.params?.request?.url); if(parsed.pathname.startsWith("/api/"))apiRequestRoutes.set(message.params.requestId,{route:inspectedRoute,path:parsed.pathname});}catch{}
      }
      if(message.method === "Network.responseReceived" && apiRequestRoutes.has(message.params?.requestId)) {
        apiResponses.push({...apiRequestRoutes.get(message.params.requestId),status:message.params.response.status,retryAfter:message.params.response.headers["Retry-After"]??message.params.response.headers["retry-after"]});
      }
      if (message.method === "Network.loadingFailed") { const request=apiRequestRoutes.get(message.params.requestId); if(request)networkFailures.push({path:request.path,error:message.params.errorText,canceled:message.params.canceled}); }
      if (message.method === "Runtime.exceptionThrown") {
        browserErrors.push({ path: inspectedRoute, message: String(message.params?.exceptionDetails?.exception?.description ?? message.params?.exceptionDetails?.text ?? "runtime exception").slice(0, 1600) });
      }
      if (message.method === "Runtime.consoleAPICalled" && message.params?.type === "error") {
        browserErrors.push({ path: inspectedRoute, message: (message.params.args ?? []).map(value => value.description ?? value.value ?? "").join(" ").slice(0,1600) });
      }
      if (message.method === "Page.frameNavigated" && !message.params?.frame?.parentId) {
        mainFrameId = message.params.frame.id;
        mainLoaderId = message.params.frame.loaderId;
        documentGeneration++;
      }
      if (message.method === "Network.responseReceived" &&
          String(message.params?.response?.url ?? "").includes("/api/auth/login")) {
        networkStatuses.push(message.params.response.status);
        loginRequestId = message.params.requestId;
      }
      if (message.method === "Network.requestWillBeSent" &&
          String(message.params?.request?.url ?? "").includes("/api/auth/login")) {
        loginRequestId = message.params.requestId;
        const headers = message.params.request.headers ?? {};
        const csrfHeader = headers["x-csrf-token"] ?? headers["X-CSRF-Token"] ?? "";
        loginCsrfHeaderLength = String(csrfHeader).length;
      }
      if (message.method === "Network.requestWillBeSentExtraInfo" &&
          message.params?.requestId === loginRequestId) {
        const headers = message.params.headers ?? {};
        const csrfHeader = headers["x-csrf-token"] ?? headers["X-CSRF-Token"] ?? "";
        loginCsrfHeaderLength = Math.max(loginCsrfHeaderLength, String(csrfHeader).length);
      }
      if (!message.id || !pending.has(message.id)) return;
      const { resolveCommand, rejectCommand } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) rejectCommand(new Error(message.error.message));
      else resolveCommand(message.result);
    });
    const rejectPending = (error) => {
      transportFailure = error;
      for (const { rejectCommand } of pending.values()) rejectCommand(error);
      pending.clear();
    };
    ws.once("close", () => rejectPending(new Error("Chromium CDP target closed")));
    ws.once("error", (error) => rejectPending(new Error(`Chromium CDP transport failed: ${error.message}`)));
    // A navigation only answers once the app has sent the page's first bytes,
    // so it gets the same 20 s that each page has to show its content; every
    // other browser command answers from the browser alone.
    const command = (method, params = {}, timeoutMs = method === "Page.navigate" ? 20_000 : 5_000) => new Promise((resolveCommand, rejectCommand) => {
      if (transportFailure) {
        rejectCommand(transportFailure);
        return;
      }
      if (ws.readyState !== WebSocket.OPEN) {
        rejectCommand(new Error("Chromium CDP target is not open"));
        return;
      }
      const commandId = ++id;
      const timer = setTimeout(() => {
        pending.delete(commandId);
        const where = typeof params.url === "string" ? ` ${params.url.replace(/^https?:\/\/[^/]+/, "")}` : "";
        rejectCommand(new Error(`Chromium CDP command timed out after ${timeoutMs / 1000}s: ${method}${where}`));
      }, timeoutMs);
      pending.set(commandId, {
        resolveCommand: (value) => { clearTimeout(timer); resolveCommand(value); },
        rejectCommand: (error) => { clearTimeout(timer); rejectCommand(error); },
      });
      ws.send(JSON.stringify({ id: commandId, method, params }));
    });
    const isContextTransition = (error) =>
      /Inspected target navigated|Execution context was destroyed|Cannot find context with specified id/i
        .test(String(error?.message ?? error));
    const evaluate = async (expression, timeoutMs = 5_000) => {
      const deadline = Date.now() + timeoutMs;
      let lastError;
      do {
        try {
          const result = await command("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true,
          });
          if (result.exceptionDetails) {
            const detail = String(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "unknown exception")
              .replaceAll(password, "[redacted]").replaceAll(email, "[redacted]").slice(0, 1000);
            throw new Error(`browser evaluation failed: ${detail}`);
          }
          return result.result?.value;
        } catch (error) {
          if (!isContextTransition(error)) throw error;
          if (browser.exitCode !== null || transportFailure || ws.readyState !== WebSocket.OPEN) {
            throw new Error(`Chromium target closed during a document transition: ${error.message}`);
          }
          lastError = error;
          contextTransitionsRecovered++;
          await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        }
      } while (Date.now() < deadline);
      throw new Error(`Chromium execution context did not stabilize: ${lastError?.message ?? "unknown transition"}`);
    };
    await command("Page.enable");
    await command("Runtime.enable");
    await command("Network.enable");
    await command("Network.setExtraHTTPHeaders", {
      headers: { "X-Forwarded-Proto": "https" },
    });
    const loginUrl = `http://localhost:${appPort}/login`;
    const navigation = await command("Page.navigate", { url: loginUrl });
    if (navigation.errorText) throw new Error(`Chromium login navigation failed: ${navigation.errorText}`);
    mainFrameId = navigation.frameId;
    const navigationLoaderId = navigation.loaderId;
    const hydrationDeadline = Date.now() + 30_000;
    while (Date.now() < hydrationDeadline) {
      const pageState = await evaluate(`({
        href: location.href,
        ready: document.readyState,
        hydrated: Boolean(document.querySelector('[data-testid="button-login-submit"]'))
      })`, 5_000);
      const expectedDocument = pageState?.href === loginUrl &&
        (pageState.ready === "interactive" || pageState.ready === "complete") &&
        (!navigationLoaderId || !mainLoaderId || mainLoaderId === navigationLoaderId);
      if (expectedDocument && pageState.hydrated) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 250));
    }
    const hydrated = await evaluate(`Boolean(document.querySelector('[data-testid="button-login-submit"]'))`);
    await command("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    let screenshotEvidence;
    try {
      const screenshot = await command("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
      }, 15_000);
      writeFileSync(join(reportDirectory, "login-before-credentials.png"), Buffer.from(screenshot.data, "base64"));
      screenshotEvidence = join(reportDirectory, "login-before-credentials.png");
    } catch (error) {
      screenshotEvidence = `unavailable: ${error.message}`;
    }
    evidence.browser = { engine: "Chromium CDP", hydrated, screenshot: screenshotEvidence };
    if (!hydrated) {
      const diagnosis = await evaluate(`({href:location.href,title:document.title,text:(document.body?.innerText||'').slice(0,160),scripts:[...document.scripts].map(s=>s.src).slice(0,4)})`);
      throw new Error(`login page did not hydrate: ${JSON.stringify({ ...diagnosis, browserErrors: browserErrors.slice(0, 8) })}`);
    }

    await new Promise(resolveWait => setTimeout(resolveWait, 500));
    await evaluate(`document.querySelector('#username').focus()`);
    await command("Input.insertText", { text: email });
    await evaluate(`document.querySelector('#password').focus()`);
    await command("Input.insertText", { text: password });
    const enteredLengths = await evaluate(`({username:document.querySelector("#username")?.value.length,password:document.querySelector("#password")?.value.length})`);
    if(enteredLengths.username!==email.length||enteredLengths.password!==password.length)throw new Error("Browser inputs were replaced before form submission: "+JSON.stringify(enteredLengths));
    await evaluate(`document.querySelector('[data-testid="button-login-submit"]').click()`);
    const loginDeadline = Date.now() + 30_000;
    let authenticated = false;
    while (Date.now() < loginDeadline) {
      authenticated = await evaluate(`fetch('/api/auth/me?acceptance-login='+crypto.randomUUID(),{credentials:'include',cache:'no-store'}).then(r=>r.json()).then(u=>u?.id===${JSON.stringify(expectedUserId)}).catch(()=>false)`);
      if (authenticated) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 300));
    }
    if (!authenticated) {
      const diagnosis = await evaluate(`({
        href: location.pathname,
        button: document.querySelector('[data-testid="button-login-submit"]')?.innerText,
        usernameLength: document.querySelector('#username')?.value?.length,
        passwordLength: document.querySelector('#password')?.value?.length,
        csrfCookieLength: document.cookie.split('; ').find(x=>x.startsWith('csrf-token='))?.split('=').slice(1).join('=').length,
        cookieNames: document.cookie.split('; ').filter(Boolean).map(x=>x.split('=')[0]),
        visibleError: [...document.querySelectorAll('[role="alert"],[data-state="open"],#username-error,#password-error')].map(x=>x.innerText).filter(Boolean).join(' | ').slice(0,240)
      })`);
      let responseMessage = "";
      if (loginRequestId) {
        try {
          const responseBody = await command("Network.getResponseBody", { requestId: loginRequestId });
          const parsed = JSON.parse(responseBody.body);
          responseMessage = String(parsed.message ?? parsed.error ?? "").slice(0, 180);
        } catch (error) {
          responseMessage = `response body unavailable (${error.message})`;
        }
      }
      const authLog = sanitizedLogTail()
        .split("\n")
        .filter((line) => /CSRF validation failed|Origin blocked|POST \/api\/auth\/login/.test(line))
        .slice(-3)
        .join(" | ")
        .slice(0, 600);
      throw new Error(`browser form login did not establish the expected session: HTTP ${networkStatuses.join(",") || "not sent"} ${responseMessage}; csrfHeaderLength=${loginCsrfHeaderLength}; ${JSON.stringify(diagnosis)}; networkFailures=${JSON.stringify(networkFailures.slice(-8))}; browserErrors=${JSON.stringify(browserErrors.slice(-5))}${authLog ? `; server=${authLog}` : ""}`);
    }
    const persisted = await evaluate(`fetch('/api/auth/me?acceptance-persist='+crypto.randomUUID(),{credentials:'include',cache:'no-store'}).then(r=>r.json()).then(u=>u?.id===${JSON.stringify(expectedUserId)})`);
    if (!persisted) throw new Error("browser session did not persist");
    evidence.browser.formLogin = "pass";
    async function browserApi(path, method = "GET", body, anonymous = false) {
      for(let attempt=0;attempt<3;attempt++) {
        const result = await evaluate(`(async()=>{const csrf=decodeURIComponent(document.cookie.split('; ').find(x=>x.startsWith('csrf-token='))?.slice(11)??'');const r=await fetch(${JSON.stringify(path)},{method:${JSON.stringify(method)},credentials:${JSON.stringify(anonymous ? "omit" : "include")},cache:'no-store',headers:{'content-type':'application/json',...(csrf?{'x-csrf-token':csrf}:{})},${body === undefined ? "" : `body:JSON.stringify(${JSON.stringify(body)}),`}});const text=await r.text();let value;try{value=JSON.parse(text)}catch{value=text.slice(0,400)}return {status:r.status,value,retryAfter:r.headers.get("retry-after")}})()`);
        if(result.status!==429)return result;
        const delay=Number(result.retryAfter);
        if(!Number.isFinite(delay)||delay<1||delay>300)throw Error('Invalid server Retry-After');
        evidence.page80ThrottleWaits??=[];evidence.page80ThrottleWaits.push({path,seconds:delay});
        await new Promise(resolveWait=>setTimeout(resolveWait,delay*1000+100));
      }
      throw Error('Browser API remained rate limited after bounded waits: '+path);
    }
    async function navigateUntil(path, expression) {
      await command("Page.navigate", { url: `http://localhost:${appPort}${path}` });
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        try { if (await evaluate(expression)) return; } catch {}
        await new Promise(resolveWait => setTimeout(resolveWait, 200));
      }
      throw new Error(`saved-data page did not rehydrate: ${path}`);
    }
    const preferenceValue = `acceptance-${randomBytes(5).toString("hex")}`;
    const savedPreference = await browserApi("/api/user/preferences", "POST", { acceptanceJourney: preferenceValue });
    const readPreference = await browserApi("/api/user/preferences");
    if (savedPreference.status !== 200 || readPreference.value.acceptanceJourney !== preferenceValue) throw new Error("browser preferences save/re-read failed");
    evidence.savedDataJourneys = { preferences: { browserSessionWrite: true, independentReadPersisted: true } };

    const workspaceName = `Acceptance workspace ${randomBytes(4).toString("hex")}`;
    const workspace = await browserApi("/api/workspace/create", "POST", { name: workspaceName, type: "artist", description: "Disposable browser acceptance" });
    const workspaceId = workspace.value?.workspace?.id;
    if (workspace.status !== 201 || !workspaceId) throw new Error(`browser workspace create failed: ${JSON.stringify(workspace)}`);
    const ownedWorkspace = await browserApi(`/api/workspace/${workspaceId}`);
    const workspaceMembers = await browserApi(`/api/workspace/${workspaceId}/members`);
    if (ownedWorkspace.status !== 200 || ownedWorkspace.value.workspace?.name !== workspaceName || workspaceMembers.status !== 200 || !workspaceMembers.value.members?.some(member => member.userId === expectedUserId && member.role === "owner")) throw new Error(`workspace persisted ownership/member check failed: ${JSON.stringify(workspaceMembers)}`);
    const outsideWorkspace = await createLoadSession(`workspace-${randomBytes(8).toString("hex")}@example.invalid`, `workspace_${randomBytes(8).toString("hex")}`, `Workspace!${randomBytes(12).toString("hex")}9a`, true);
    for (const method of ["GET", "PUT", "DELETE"]) {
      const denied = await authRequest(outsideWorkspace.jar, `/api/workspace/${workspaceId}`, { method, csrf: outsideWorkspace.csrf,
        ...(method === "PUT" ? { body: { name: "Unowned workspace mutation" } } : {}) });
      if (denied.status !== 403) throw new Error(`nonmember workspace ${method} returned ${denied.status}, expected403`);
    }
    await navigateUntil("/workspaces", `document.querySelector('#root')?.innerText.includes(${JSON.stringify(workspaceName)})`);
    evidence.savedDataJourneys.workspace = { browserSessionCreate: true, independentReadPersisted: true, ownerMembership: true, nonmemberReadUpdateDelete403: true, savedNameRendered: true };

    const artistName = `Acceptance artist ${randomBytes(4).toString("hex")}`;
    const bio = "Disposable artist biography saved through the actual browser form.";
    const pressKitValues = {
      artistName, bio, shortBio: "A saved browser press kit", genres: "Electronic",
      contactEmail: "artist@example.test", bookingEmail: "booking@example.test",
      website: "https://example.test",
    };
    // Wait for and submit from the same document evaluation. Separating the
    // readiness query from the form action allowed a React route transition to
    // replace the form between two CDP commands.
    await navigateUntil("/press-kit", `(()=> {
      const form=document.querySelector('form');
      const values=${JSON.stringify(pressKitValues)};
      if(!form)return false;
      const missing=Object.keys(values).filter(id=>!form.querySelector('#'+CSS.escape(id)));
      if(missing.length)return false;
      for(const [id,value] of Object.entries(values)){
        const input=form.querySelector('#'+CSS.escape(id));
        const proto=input instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto,'value').set.call(input,value);
        input.dispatchEvent(new Event('input',{bubbles:true}));
      }
      form.requestSubmit();
      return true;
    })()`, "Press Kit form did not expose every required field before the browser acceptance deadline");
    let savedKit;
    const saveDeadline = Date.now() + 15_000;
    while (Date.now() < saveDeadline) {
      savedKit = await browserApi("/api/press-kit");
      if (savedKit.status === 200 && savedKit.value?.artistName === artistName && savedKit.value?.bio === bio) break;
      await new Promise(resolveWait => setTimeout(resolveWait, 200));
    }
    if (savedKit?.value?.artistName !== artistName || savedKit.value.bio !== bio) throw new Error(`press kit browser form save failed: ${JSON.stringify(savedKit)}`);
    await navigateUntil("/press-kit", `document.getElementById('artistName')?.value===${JSON.stringify(artistName)}&&document.getElementById('bio')?.value===${JSON.stringify(bio)}`);
    const slug = `acceptance-${randomBytes(8).toString("hex")}`;
    const published = await browserApi("/api/press-kit/publish", "POST", { slug, isPublic: true });
    const publicKit = await browserApi(`/api/press-kit/public/${slug}`, "GET", undefined, true);
    if (published.status !== 200 || publicKit.status !== 200 || publicKit.value.artistName !== artistName || "userId" in publicKit.value || "id" in publicKit.value) throw new Error("public press kit projection/publish failed");
    const updatedBio = `${bio} Updated after the anonymous cache was populated.`;
    const editedKit = await browserApi("/api/press-kit", "PUT", { artistName, bio: updatedBio, isPublic: true });
    const refreshedPublic = await browserApi(`/api/press-kit/public/${slug}`, "GET", undefined, true);
    if (editedKit.status !== 200 || refreshedPublic.value.bio !== updatedBio) throw new Error("public press kit cache did not reflect saved update");
    const unpublished = await browserApi("/api/press-kit/publish", "POST", { slug, isPublic: false });
    const hiddenPublic = await browserApi(`/api/press-kit/public/${slug}`, "GET", undefined, true);
    if (unpublished.status !== 200 || hiddenPublic.status !== 404) throw new Error("unpublished press kit remained publicly readable");
    evidence.savedDataJourneys.pressKit = { actualFormSubmit: true, savedFieldsRehydrated: true, publicProjection: true, cacheInvalidatedAfterEdit: true, unpublishRevokesAnonymousRead: true };
    const seededProject = await browserApi("/api/projects", "POST", {title:"Page80 studio fixture", description:"Disposable owned project"});
    if (seededProject.status !== 200 || !seededProject.value?.id) throw new Error("Page80 owned studio project seed failed");
    const page80ProjectId = seededProject.value.id;
    const page80NotificationId = randomUUID();
    const page80TicketId = randomUUID();
    await client.query("INSERT INTO notifications(id,user_id,type,title,message) VALUES($1,$2,'system','Page80 owned notification','Disposable local notification')",[page80NotificationId,expectedUserId]);
    await client.query("INSERT INTO support_tickets(id,user_id,subject,description) VALUES($1,$2,'Page80 owned support ticket','Disposable local support fixture')",[page80TicketId,expectedUserId]);
    await browserApi("/api/press-kit/publish", "POST", {slug,isPublic:true});
    const page80StorefrontSlug = `page80-store-${randomBytes(6).toString("hex")}`;
    await client.query("INSERT INTO storefronts(user_id,name,slug,customization,seo,is_active,is_public) VALUES($1,'Page80 public storefront',$2,'{}'::jsonb,'{}'::jsonb,true,true)",[expectedUserId,page80StorefrontSlug]);
    evidence.page80Seeds={ownedProject:true,ownedNotification:true,ownedSupportTicket:true,publicPressKit:true,scope:"disposable PostgreSQL only"};
    async function sweepRoutes(paths, authenticated) {
      const results = [];
      for (const test of paths) {
        const path = typeof test === "string" ? test : test.path;
        const canonicalRoute = typeof test === "string" ? test : test.route;
        const scenario = typeof test === "string" ? "route-render" : test.scenario;
        const expectedFixture = typeof test === "object" && test.expectedFixture
          ? test.expectedFixture
          : scenario?.startsWith("seeded-public-storefront") ? "Page80 public storefront" : canonicalRoute === "/epk/:slug" ? artistName : canonicalRoute === "/studio/:projectId" ? "Page80 studio fixture" : canonicalRoute === "/notifications/:id" ? "Page80 owned notification" : canonicalRoute.includes("support/tickets/:ticketId") ? "Page80 owned support ticket" : null;
        if(canonicalRoute==="/onboarding"){const setup=await browserApi("/api/auth/update-onboarding","POST",{hasCompletedOnboarding:false});if(setup.status!==200)throw new Error("Onboarding fixture setup failed");}
        inspectedRoute = path;
        const errorStart = browserErrors.length;
        // Desktop downloads require an account; anonymous access must reach login.
        const expectedPath = typeof test === "object" && test.expectedPath ? test.expectedPath : !authenticated && path === "/desktop-app" ? "/login" : path;
        await command("Page.navigate", { url: `http://localhost:${appPort}${path}` });
        const earliestCheck = Date.now() + 750;
        let deadline = Date.now() + 20_000;
        let rateLimitWaitUntil = 0;
        let state;
        while (Date.now() < deadline) {
          const throttled = apiResponses.filter(row=>row.route===path && row.path==="/api/auth/me" && row.status===429).at(-1);
          if(throttled && !rateLimitWaitUntil){
            const seconds=Number(throttled.retryAfter);
            rateLimitWaitUntil=Date.now()+Math.min(300000,Math.max(2000,Number.isFinite(seconds)?seconds*1000:60000));
            deadline=rateLimitWaitUntil+20000;
          }
          try {
            state = await evaluate(`({path:location.pathname,ready:document.readyState,text:(document.querySelector('main') ?? document.querySelector('[role=main]') ?? document.querySelector('#root') ?? document.querySelector('.swagger-ui'))?.innerText ?? '',children:(document.querySelector('#root') ?? document.querySelector('.swagger-ui'))?.childElementCount ?? 0})`);
            if (Date.now() >= earliestCheck && (state?.path?.replace(/\/$/, "") || "/") === (expectedPath.replace(/\/$/, "") || "/") && state?.children && state.text.trim().length > 30 && !/^Loading[.\\s]*$/.test(state.text.trim()) && (!expectedFixture || state.text.includes(expectedFixture))) break;
          } catch {}
          await new Promise(resolveWait => setTimeout(resolveWait, 250));
        }
        const crashed = /something went wrong|application error|failed to load module|unexpected application error/i.test(state?.text ?? "");
        const hydrated = Boolean(state?.children && state.text.trim().length > 30);
        const permissionState = /upgrade|subscription|premium|not found|404|not available|unavailable|connect.*account|no .*yet/i.test(state?.text ?? "");
        const pass = hydrated && !crashed && (!expectedFixture || state.text.includes(expectedFixture)) && (state.path.replace(/\/$/, "") || "/") === (expectedPath.replace(/\/$/, "") || "/");
        results.push({ canonicalRoute, scenario, businessJourney:"NOT_PROVEN_BY_ROUTE_RENDER", expectedFixtureContentRendered:expectedFixture ? state?.text?.includes(expectedFixture) : null, textSample:state?.text?.slice(0,600), requestedPath:path, expectedPath, finalPath:state?.path, hydrated, crashed, permissionOrEmptyState:permissionState, pass, ...(!pass ? { visibleText: state?.text?.slice(0,1600), errors:browserErrors.slice(errorStart) } : {}) });
        if(canonicalRoute==="/onboarding"){const onboardingState=await client.query("SELECT onboarding_completed FROM users WHERE id=$1",[expectedUserId]);if(!onboardingState.rows[0]?.onboarding_completed)await client.query("UPDATE users SET onboarding_completed=true WHERE id=$1",[expectedUserId]);}
      }
      return results;
    }
    // Every declared canonical route is checked; data/error/role scenarios remain distinct.
    await client.query("UPDATE users SET onboarding_completed=true WHERE id=$1",[expectedUserId]);
    const authenticatedPages = await sweepRoutes([{"route":"/dashboard","path":"/dashboard","scenario":"normal-route-render"},{"route":"/simplified-dashboard","path":"/simplified-dashboard","scenario":"normal-route-render"},{"route":"/projects","path":"/projects","scenario":"normal-route-render"},{"route":"/analytics/ai","path":"/analytics/ai","scenario":"normal-route-render"},{"route":"/analytics","path":"/analytics","scenario":"normal-route-render"},{"route":"/developer-api","path":"/developer-api","scenario":"normal-route-render"},{"route":"/social-media","path":"/social-media","scenario":"normal-route-render"},{"route":"/advertising","path":"/advertising","scenario":"normal-route-render"},{"route":"/video-generator","path":"/video-generator","scenario":"owned-entitlement-route-render","expectedFixture":"AI Video Studio"},{"route":"/marketplace","path":"/marketplace","scenario":"normal-route-render"},{"route":"/royalties","path":"/royalties","scenario":"normal-route-render"},{"route":"/studio/:projectId","path":`/studio/${page80ProjectId}`,"scenario":"owned-record-render"},{"route":"/studio","path":"/studio","scenario":"normal-route-render"},{"route":"/show","path":"/show","scenario":"normal-route-render"},{"route":"/distribution","path":"/distribution","scenario":"normal-route-render"},{"route":"/subscribe/:tier","path":"/subscribe/monthly","scenario":"provider-configuration-state"},{"route":"/support/tickets/:ticketId","path":`/support/tickets/${page80TicketId}`,"scenario":"owned-record-render"},{"route":"/settings","path":"/settings","scenario":"normal-route-render"},{"route":"/live-demo","path":"/live-demo","scenario":"authenticated-live-demo-redirect","expectedPath":"/dashboard"},{"route":"/onboarding","path":"/onboarding","scenario":"normal-route-render"},{"route":"/storefront","path":"/storefront","scenario":"normal-route-render"},{"route":"/verification","path":"/verification","scenario":"normal-route-render"},{"route":"/contracts","path":"/contracts","scenario":"normal-route-render"},{"route":"/workspaces","path":"/workspaces","scenario":"normal-route-render"},{"route":"/collaborations","path":"/collaborations","scenario":"normal-route-render"},{"route":"/career-coach","path":"/career-coach","scenario":"normal-route-render"},{"route":"/assistant","path":"/assistant","scenario":"normal-route-render"},{"route":"/release-countdown","path":"/release-countdown","scenario":"normal-route-render"},{"route":"/invoices","path":"/invoices","scenario":"normal-route-render"},{"route":"/handle-link","path":"/handle-link","scenario":"normal-route-render"},{"route":"/notifications/:id","path":`/notifications/${page80NotificationId}`,"scenario":"owned-record-render"},{"route":"/notifications","path":"/notifications","scenario":"normal-route-render"},{"route":"/workflow-automations","path":"/workflow-automations","scenario":"normal-route-render"},{"route":"/shows","path":"/shows","scenario":"normal-route-render"},{"route":"/fan-hub","path":"/fan-hub","scenario":"normal-route-render"},{"route":"/fan-memberships","path":"/fan-memberships","scenario":"normal-route-render"},{"route":"/ar-intelligence","path":"/ar-intelligence","scenario":"normal-route-render"},{"route":"/outreach","path":"/outreach","scenario":"normal-route-render"},{"route":"/merch","path":"/merch","scenario":"normal-route-render"},{"route":"/press-kit","path":"/press-kit","scenario":"normal-route-render"},{"route":"/playlist-pitching","path":"/playlist-pitching","scenario":"normal-route-render"},{"route":"/publishing","path":"/publishing","scenario":"normal-route-render"},{"route":"/sync-licensing","path":"/sync-licensing","scenario":"normal-route-render"},{"route":"*","path":"/page80-unmatched","scenario":"catchall-not-found"}], true);
    await client.query("UPDATE users SET onboarding_completed=true WHERE id=$1",[expectedUserId]);
    const page80Relogin = await browserApi("/api/auth/login","POST",{email,password});
    if(page80Relogin.status!==200)throw new Error("Page80 fresh admin login failed");
    const page80FactorSetup = await browserApi("/api/auth/2fa/setup","POST",{});
    if(page80FactorSetup.status!==200||!page80FactorSetup.value?.secret)throw new Error("Page80 admin authenticator setup failed");
    const page80FactorVerify = await browserApi("/api/auth/2fa/verify","POST",{code:generateSync({secret:page80FactorSetup.value.secret})});
    if(page80FactorVerify.status!==200)throw new Error("Page80 actual authenticator verification failed");
    const page80VerifiedSession = await browserApi("/api/auth/me");
    if(page80VerifiedSession.status!==200||page80VerifiedSession.value?.id!==expectedUserId) {
      throw new Error(`Verified 2FA session was not retained: HTTP ${page80VerifiedSession.status}, user ${String(page80VerifiedSession.value?.id??"null")}`);
    }
    evidence.page80AdminAssurance={realPasswordLogin:true,realSessionBoundFactorSetup:true,realTotpVerification:true,verifiedSessionReadback:true,roleGrantedOnlyInDisposableDatabase:true};
    await client.query("UPDATE users SET role='admin' WHERE id=$1",[expectedUserId]);
    const adminRoleReadback=await browserApi("/api/auth/me");
    if(adminRoleReadback.status!==200||adminRoleReadback.value?.id!==expectedUserId||adminRoleReadback.value?.role!=="admin") {
      throw new Error(`Admin role readback failed: HTTP ${adminRoleReadback.status}, role ${String(adminRoleReadback.value?.role??"unavailable")}`);
    }
    evidence.page80AdminAssurance.roleReadback=true;
    const adminPages = await sweepRoutes([{"route":"/admin/security","path":"/admin/security","scenario":"normal-route-render"},{"route":"/admin/audit-log","path":"/admin/audit-log","scenario":"normal-route-render"},{"route":"/admin/support/tickets/:ticketId","path":`/admin/support/tickets/${page80TicketId}`,"scenario":"owned-record-render"},{"route":"/admin/support","path":"/admin/support","scenario":"normal-route-render"},{"route":"/admin/kyc","path":"/admin/kyc","scenario":"normal-route-render"},{"route":"/admin/training","path":"/admin/training","scenario":"normal-route-render"},{"route":"/admin/content-sampler","path":"/admin/content-sampler","scenario":"normal-route-render"},{"route":"/admin/dashboard","path":"/admin/dashboard","scenario":"normal-route-render"},{"route":"/admin/beat-money-loop","path":"/admin/beat-money-loop","scenario":"normal-route-render"},{"route":"/admin","path":"/admin","scenario":"normal-route-render"},{"route":"/admin/autonomy","path":"/admin/autonomy","scenario":"normal-route-render"}], true);
    await client.query("UPDATE users SET role='user' WHERE id=$1",[expectedUserId]);
    const videoPrefillExpected = {
      topic: "isolated video acceptance topic",
      hook: "isolated video acceptance hook",
      body: "isolated video acceptance body",
      cta: "isolated video acceptance CTA",
    };
    const videoPrefillQuery = new URLSearchParams({
      platform: "youtube",
      topic: videoPrefillExpected.topic,
      hook: videoPrefillExpected.hook,
      body: videoPrefillExpected.body,
      cta: videoPrefillExpected.cta,
      template: "cinematic_promo",
      bg_color: "112233",
      accent_color: "445566",
    });
    await command("Page.navigate", {
      url: `http://localhost:${appPort}/video-generator?${videoPrefillQuery}`,
    });
    let videoPrefillState;
    const videoPrefillDeadline = Date.now() + 15_000;
    while (Date.now() < videoPrefillDeadline) {
      try {
        videoPrefillState = await evaluate(`(() => {
          const topic = document.querySelector("textarea")?.value ?? "";
          const inputByPlaceholder = (text) => Array.from(document.querySelectorAll("input"))
            .find((input) => input.placeholder === text)?.value ?? "";
          return {
            topic,
            hook: inputByPlaceholder("Attention-grabbing first line…"),
            body: inputByPlaceholder("Core message…"),
            cta: inputByPlaceholder("Stream now, follow for more…"),
            title: document.querySelector("h1")?.innerText ?? "",
          };
        })()`);
        if (
          videoPrefillState?.title === "AI Video Studio" &&
          videoPrefillState.topic === videoPrefillExpected.topic &&
          videoPrefillState.hook === videoPrefillExpected.hook &&
          videoPrefillState.body === videoPrefillExpected.body &&
          videoPrefillState.cta === videoPrefillExpected.cta
        ) break;
      } catch {}
      await new Promise(resolveWait => setTimeout(resolveWait, 250));
    }
    const videoPrefillPassed =
      videoPrefillState?.title === "AI Video Studio" &&
      videoPrefillState.topic === videoPrefillExpected.topic &&
      videoPrefillState.hook === videoPrefillExpected.hook &&
      videoPrefillState.body === videoPrefillExpected.body &&
      videoPrefillState.cta === videoPrefillExpected.cta;
    evidence.videoGeneratorDeepLinkPrefill = {
      status: videoPrefillPassed ? "pass" : "fail",
      fields: {
        topic: videoPrefillState?.topic === videoPrefillExpected.topic,
        hook: videoPrefillState?.hook === videoPrefillExpected.hook,
        body: videoPrefillState?.body === videoPrefillExpected.body,
        cta: videoPrefillState?.cta === videoPrefillExpected.cta,
      },
      generationSubmitted: false,
      scope: "disposable authenticated browser session; no provider generation",
    };
    if (!videoPrefillPassed) failures.push("video-generator deep-link prefill failed; see evidence");
    evidence.pageRoutes = { authenticated: authenticatedPages, administrator:adminPages };
    if ([...authenticatedPages,...adminPages].some(page=>!page.pass)) failures.push("authenticated/admin route acceptance failed; see evidence");
    const logoutResult=await browserApi('/api/auth/logout','POST');
    if(logoutResult.status!==200)throw Error('Browser logout failed: '+logoutResult.status);
    const afterLogout=await browserApi('/api/auth/me?acceptance-logout='+Date.now());
    if(afterLogout.status!==200||afterLogout.value!==null)throw Error('Browser logout did not revoke the session');
    await command("Storage.clearDataForOrigin", { origin: `http://localhost:${appPort}`, storageTypes: "all" });

    const publicPages = await sweepRoutes([{"route":"/","path":"/","scenario":"normal-route-render"},{"route":"/login","path":"/login","scenario":"normal-route-render"},{"route":"/forgot-password","path":"/forgot-password","scenario":"normal-route-render"},{"route":"/reset-password","path":"/reset-password","scenario":"normal-route-render"},{"route":"/register","path":"/register","scenario":"normal-route-render"},{"route":"/register/payment/:tier","path":"/register/payment/monthly","scenario":"provider-configuration-state"},{"route":"/register/success","path":"/register/success","scenario":"invalid-payment-session-error-state"},{"route":"/desktop-app","path":"/desktop-app","scenario":"normal-route-render"},{"route":"/marketplace/beat/:beatId","path":"/marketplace/beat/page80-missing","scenario":"missing-resource-error-state"},{"route":"/marketplace/producer/:producerId","path":"/marketplace/producer/page80-missing","scenario":"missing-resource-error-state"},{"route":"/pricing","path":"/pricing","scenario":"normal-route-render"},{"route":"/features","path":"/features","scenario":"normal-route-render"},{"route":"/api-docs","path":"/api-docs","scenario":"normal-route-render"},{"route":"/documentation","path":"/documentation","scenario":"normal-route-render"},{"route":"/about","path":"/about","scenario":"normal-route-render"},{"route":"/blog","path":"/blog","scenario":"normal-route-render"},{"route":"/blog/:slug","path":"/blog/welcome-to-max-booster","scenario":"published-record-render"},{"route":"/solo-founder-story","path":"/solo-founder-story","scenario":"normal-route-render"},{"route":"/security","path":"/security","scenario":"normal-route-render"},{"route":"/dmca","path":"/dmca","scenario":"normal-route-render"},{"route":"/terms","path":"/terms","scenario":"normal-route-render"},{"route":"/privacy","path":"/privacy","scenario":"normal-route-render"},{"route":"/help","path":"/help","scenario":"normal-route-render"},{"route":"/storefront/:slug","path":`/storefront/${page80StorefrontSlug}`,"scenario":"seeded-public-storefront-render"},{"route":"/store/:slug","path":`/store/${page80StorefrontSlug}`,"scenario":"seeded-public-storefront-alias-render"},{"route":"/s/:label","path":"/s/page80-missing","scenario":"missing-resource-error-state"},{"route":"/epk/:slug","path":`/epk/${slug}`,"scenario":"published-record-render"}], false);
    evidence.pageRoutes.public = publicPages;
    evidence.demoMode = "signed-out demo launch not exercised by this admin-only test policy";
    const allPageRoutes = [...authenticatedPages, ...adminPages, ...publicPages];
    if (allPageRoutes.length !== 82 || new Set(allPageRoutes.map(page => page.canonicalRoute)).size !== 82) {
      failures.push(`page route acceptance set does not match all 82 unique declarations (${allPageRoutes.length} observations)`);
    }
    if (publicPages.some(page => !page.pass)) failures.push("public browser route acceptance failed; see pageRoutes evidence");
    await command("Page.addScriptToEvaluateOnNewDocument", { source: "window.electronAPI = { isElectron: true };" });
    await command("Page.navigate", { url: `http://localhost:${appPort}/login` });
    const nativeLoginDeadline = Date.now() + 15_000;
    let nativeLogin = false;
    while (Date.now() < nativeLoginDeadline) {
      try { nativeLogin = await evaluate(`location.pathname === '/login' && Boolean(document.querySelector('[data-testid="button-login-submit"]'))`); } catch {}
      if (nativeLogin) break;
      await new Promise(resolveWait => setTimeout(resolveWait, 250));
    }
    evidence.nativeSignedOutLogin = { electronBridgePresent: true, hydratedLoginRemainsAccessible: nativeLogin };
    if (!nativeLogin) failures.push("signed-out native login failed hydration/accessibility");
    ws.close();
    ws = undefined;
    evidence.page80ApiResponses=apiResponses;
    return {
      engine: "Chromium CDP",
      hydrated: true,
      formLogin: true,
      sessionPersisted: true,
      logout: true,
      documentGeneration,
      contextTransitionsRecovered,
      screenshot: screenshotEvidence,
    };
  } finally {
    ws?.terminate();
    if (browser.exitCode === null) browser.kill("SIGTERM");
    await Promise.race([
      new Promise((resolveExit) => browser.once("exit", resolveExit)),
      new Promise((resolveExit) => setTimeout(resolveExit, 3_000)),
    ]);
    if (browser.exitCode === null) browser.kill("SIGKILL");
  }
}

async function waitFor(path, predicate, timeout) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    if (app?.exitCode !== null) {
      throw new Error(`application exited ${app?.exitCode}; sanitized tail:\n${sanitizedLogTail().slice(-1400)}`);
    }
    try {
      last = await request(path);
      if (path === "/api/ready") {
        try {
          const body = JSON.parse(last.body);
          evidence.lastReadinessObservation = {
            status: last.status,
            aggregate: body.status,
            unifiedAwarenessReady: body.unifiedAwareness?.ready,
            subsystems: Array.isArray(body.subsystems)
              ? body.subsystems.map(({ name, status }) => ({ name, status }))
              : null,
            routeRegistrationDetail: Array.isArray(body.subsystems)
              ? body.subsystems.find(({ name }) => name === "routes")?.detail
              : null,
          };
        } catch {
          evidence.lastReadinessObservation = { status: last.status, malformedJson: true };
        }
      }
      if (predicate(last)) return last;
    } catch (error) {
      last = { error: error.message };
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 750));
  }
  throw new Error(`timed out waiting for ${path}; last status ${last?.status ?? last?.error ?? "none"}; sanitized tail:\n${sanitizedLogTail().slice(-1400)}`);
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function memoryAdmissionSnapshot() {
  const meminfo = readFileSync("/proc/meminfo", "utf8");
  const availableKiB = Number(meminfo.match(/^MemAvailable:\s+(\d+)\s+kB$/m)?.[1] ?? 0);
  const hostMemAvailableBytes = availableKiB * 1024;
  let cgroup;
  try {
    const limitText = readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
    const current = Number(readFileSync("/sys/fs/cgroup/memory.current", "utf8").trim());
    const stat = Object.fromEntries(
      readFileSync("/sys/fs/cgroup/memory.stat", "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const [name, value] = line.split(/\s+/, 2);
          return [name, Number(value)];
        }),
    );
    const maximumBytes = limitText === "max" ? null : Number(limitText);
    cgroup = {
      currentBytes: current,
      maximumBytes,
      headroomBytes: maximumBytes === null ? null : Math.max(0, maximumBytes - current),
      anonymousBytes: stat.anon ?? null,
      filePageCacheBytes: stat.file ?? null,
      inactiveFileBytes: stat.inactive_file ?? null,
      activeFileBytes: stat.active_file ?? null,
      kernelBytes: stat.kernel ?? null,
      reclaimableKernelSlabBytes: stat.slab_reclaimable ?? null,
    };
  } catch {}
  const candidates = [
    hostMemAvailableBytes,
    ...(cgroup?.headroomBytes === null || cgroup?.headroomBytes === undefined
      ? []
      : [cgroup.headroomBytes]),
  ];
  return {
    source: "/proc/meminfo MemAvailable and cgroup v2 memory.current, memory.max, memory.stat",
    hostMemAvailableBytes,
    cgroup: cgroup ?? "unavailable",
    effectiveAvailableBytes: Math.min(...candidates),
    admissionRule: "minimum of host MemAvailable and raw cgroup headroom",
    reclaimableAccounting:
      "file/inactive_file page cache and slab_reclaimable are reported only; none is added to raw cgroup headroom",
  };
}

function nearestRank(values, percentile) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(percentile * sorted.length) - 1)];
}

async function createLoadSession(email, username, password, register) {
  const jar = new Map();
  // Each simulated browser keeps one stable TEST-NET address through the
  // fixture's trusted local proxy. Actual production rate limits stay enabled.
  loadClientIps.set(jar, `198.51.100.${++loadClientSequence}`);
  let response = await authRequest(jar, "/api/csrf-token");
  if (response.status !== 200) throw new Error(`load CSRF bootstrap returned HTTP ${response.status}`);
  const csrf = jsonBody(response).csrfToken;
  if (typeof csrf !== "string" || csrf.length > 256 || jar.get("csrf-token") !== csrf) {
    throw new Error(
      "load CSRF body/cookie binding failed: " +
      `bodyType=${typeof csrf}, bodyLength=${typeof csrf === "string" ? csrf.length : "n/a"}, ` +
      `cookieLength=${jar.get("csrf-token")?.length ?? "missing"}, ` +
      `setCookieNames=${response.setCookie.map((value) => value.split("=", 1)[0]).join(",") || "none"}`,
    );
  }
  response = await authRequest(jar, register ? "/api/auth/register" : "/api/auth/login", {
    method: "POST",
    csrf,
    body: register
      ? { email, username, password, confirmPassword: password, firstName: "Load", lastName: "User", birthdate: "1990-01-01" }
      : { email, password },
  });
  const user = jsonBody(response);
  if (response.status !== 200 || typeof user.id !== "string") {
    throw new Error(`${register ? "registration" : "login"} setup returned HTTP ${response.status}`);
  }
  if (register) await client.query("UPDATE users SET subscription_tier='pro', subscription_status='active', onboarding_completed=true WHERE id=$1", [user.id]);
  return { jar, csrf, userId: user.id };
}

async function runAuthenticatedHttpLoad() {
  const minimumAvailable = 1536 * 1024 * 1024;
  const admission = memoryAdmissionSnapshot();
  const admittedAvailable = admission.effectiveAvailableBytes;
  evidence.capacityAdmission = { ...admission, minimumAvailableBytes: minimumAvailable };
  if (admittedAvailable < minimumAvailable) {
    throw new Error(`HTTP load capacity admission denied: ${Math.floor(admittedAvailable / 1024 / 1024)} MiB available; 1536 MiB required`);
  }
  const accountCount = 10;
  const sessions = [];
  for (let index = 0; index < accountCount; index++) {
    const suffix = randomBytes(8).toString("hex");
    const email = `load-${suffix}@example.invalid`;
    const username = `load_${suffix}`;
    const password = `Load!${randomBytes(12).toString("base64url")}9a`;
    const primary = await createLoadSession(email, username, password, true);
    sessions.push(primary);
    sessions.push(await createLoadSession(email, username, password, false));
  }

  evidence.projectCrud = await runProjectCrud(sessions[0].jar, sessions[0].csrf, sessions[0].userId);
  const invalidCsrf = await authRequest(sessions[0].jar, "/api/auth/heartbeat", { method: "POST" });
  if (invalidCsrf.status !== 403) {
    throw new Error(`missing-CSRF mutation was not rejected (HTTP ${invalidCsrf.status})`);
  }

  const projectProbe = await authRequest(sessions[0].jar, "/api/projects", {
    method: "POST",
    csrf: sessions[0].csrf,
    body: { title: "Disposable load project", description: "isolated acceptance data", metadata: { synthetic: true } },
  });
  const projectWritesCompatible = projectProbe.status === 200 && typeof jsonBody(projectProbe).id === "string";
  if (!projectWritesCompatible) throw new Error(`paid project creation failed: HTTP ${projectProbe.status} ${projectProbe.body.slice(0,200)}`);
  const operations = projectWritesCompatible
    ? ["session-read", "project-read", "session-write", "project-write"]
    : ["session-read", "session-write"];
  const phaseSettings = [
    { name: "steady", workers: 10, durationMs: 20_000 },
    { name: "spike", workers: 20, durationMs: 10_000 },
  ];
  const phases = [];
  const failureCounts = new Map();

  for (const setting of phaseSettings) {
    const durations = [];
    let successful = 0;
    let failed = 0;
    const deadline = Date.now() + setting.durationMs;
    const workers = sessions.slice(0, setting.workers).map(async (session, workerIndex) => {
      let iteration = 0;
      while (Date.now() < deadline) {
        const cycleStarted = Date.now();
        const operation = operations[(workerIndex + iteration) % operations.length];
        const requestStarted = process.hrtime.bigint();
        try {
          let response;
          if (operation === "session-read") {
            response = await authRequest(session.jar, "/api/auth/me");
          } else if (operation === "project-read") {
            response = await authRequest(session.jar, "/api/projects");
          } else if (operation === "session-write") {
            response = await authRequest(session.jar, "/api/auth/heartbeat", { method: "POST", csrf: session.csrf });
          } else {
            response = await authRequest(session.jar, "/api/projects", {
              method: "POST",
              csrf: session.csrf,
              body: { title: `Synthetic ${workerIndex}-${iteration}`, metadata: { synthetic: true } },
            });
          }
          const valid = response.status === 200 &&
            (operation !== "session-read" || jsonBody(response)?.id === session.userId);
          if (valid) successful++;
          else {
            failed++;
            const key = `${operation}: HTTP ${response.status}`;
            failureCounts.set(key, (failureCounts.get(key) ?? 0) + 1);
          }
        } catch (error) {
          failed++;
          const key = `${operation}: ${String(error?.message ?? error).slice(0, 160)}`;
          failureCounts.set(key, (failureCounts.get(key) ?? 0) + 1);
        } finally {
          durations.push(Number(process.hrtime.bigint() - requestStarted) / 1e6);
        }
        iteration++;
        const waitMs = Math.min(3_000 - (Date.now() - cycleStarted), deadline - Date.now());
        if (waitMs > 0) await new Promise((resolveWait) => setTimeout(resolveWait, waitMs));
      }
    });
    await Promise.all(workers);
    const count = successful + failed;
    phases.push({
      name: setting.name,
      workers: setting.workers,
      configuredDurationSeconds: setting.durationMs / 1000,
      count,
      successful,
      failed,
      successPercent: count ? (successful / count) * 100 : 0,
      p95Ms: nearestRank(durations, 0.95),
      p99Ms: nearestRank(durations, 0.99),
      durationDefinition: "all completed request durations, including failed requests",
    });
  }

  const revokedCookie = cookieHeader(sessions[0].jar);
  const logout = await authRequest(sessions[0].jar, "/api/auth/logout", {
    method: "POST",
    csrf: sessions[0].csrf,
  });
  if (logout.status !== 200) throw new Error(`load logout returned HTTP ${logout.status}`);
  const revoked = await request("/api/projects", 15_000, { cookie: revokedCookie });
  if (revoked.status !== 401) throw new Error(`revoked logout session was not denied (HTTP ${revoked.status})`);

  const thresholdFailures = [];
  for (const phase of phases) {
    if (phase.count === 0) thresholdFailures.push(`${phase.name}: no requests completed`);
    if (phase.successPercent < 99) thresholdFailures.push(`${phase.name}: success ${phase.successPercent.toFixed(2)}% < 99%`);
    if (phase.p95Ms === null || phase.p95Ms > 500) thresholdFailures.push(`${phase.name}: p95 ${phase.p95Ms}ms > 500ms`);
    if (phase.p99Ms === null || phase.p99Ms > 1000) thresholdFailures.push(`${phase.name}: p99 ${phase.p99Ms}ms > 1000ms`);
  }
  const result = {
    label: "source application HTTP simulation; not packed application acceptance",
    admission: evidence.capacityAdmission,
    thresholds: { minimumSuccessPercent: 99, maximumP95Ms: 500, maximumP99Ms: 1000 },
    settings: {
      phases: phaseSettings.map(({ name, workers, durationMs }) => ({ name, workers, durationSeconds: durationMs / 1000 })),
      accounts: accountCount,
      clientAddressModel: "One stable TEST-NET address per simulated browser session through the local trusted proxy",
      sessions: sessions.length,
      pacingMs: 3000,
      requestTimeoutMs: 15000,
      maximumRequestBodyBytes: 1024,
      appMaxOldSpaceMiB: 768,
      overlappingRequestsPerVirtualUser: false,
      percentileMethod: "nearest-rank over all completed request durations, including failures",
    },
    callbacks: operations.map((name) => ({
      name,
      method: name === "session-read" || name === "project-read" ? "GET" : "POST",
      path: name === "session-read"
        ? "/api/auth/me"
        : name === "session-write"
          ? "/api/auth/heartbeat"
          : "/api/projects",
    })),
    coverage: {
      actualRegistrationAndLogin: true,
      sessionRead: true,
      csrfProtectedSessionWrite: true,
      projectRead: projectWritesCompatible,
      projectWrite: projectWritesCompatible,
      projectWriteProbeStatus: projectProbe.status,
      missingCsrfRejected: true,
      logoutSessionRevoked: true,
      durableLoadGeneratorWorker: false,
    },
    phases,
    failures: [...failureCounts].map(([failure, count]) => ({ failure, count })),
    thresholdFailures,
  };
  if (thresholdFailures.length) throw Object.assign(new Error(`HTTP load thresholds failed: ${thresholdFailures.join("; ")}`), { loadResult: result });
  return result;
}

try {
  if (httpLoadOnly) {
    const minimumAvailableBytes = 1536 * 1024 * 1024;
    evidence.capacityAdmission = {
      ...memoryAdmissionSnapshot(),
      minimumAvailableBytes,
    };
    if (evidence.capacityAdmission.effectiveAvailableBytes < minimumAvailableBytes) {
      throw new Error(
        `HTTP load capacity admission denied before PostgreSQL/application startup: ` +
        `${Math.floor(evidence.capacityAdmission.effectiveAvailableBytes / 1024 / 1024)} MiB effective available; ` +
        `1536 MiB required`,
      );
    }
  }
  mkdirSync(join(temp, "home"));
  mkdirSync(join(temp, "cwd"));
  mkdirSync(join(temp, "schema"));
  symlinkSync(join(root, "node_modules"), join(temp, "node_modules"), "dir");
  symlinkSync(join(root, "node_modules"), join(temp, "cwd", "node_modules"), "dir");
  symlinkSync(join(root, "dist"), join(temp, "cwd", "dist"), "dir");
  symlinkSync(join(root, "package.json"), join(temp, "cwd", "package.json"), "file");
  symlinkSync(join(root, "shared"), join(temp, "cwd", "shared"), "dir");
  symlinkSync(join(root, "external"), join(temp, "cwd", "external"), "dir");
  symlinkSync(join(root, "tsconfig.json"), join(temp, "cwd", "tsconfig.json"), "file");
  symlinkSync(join(root, "tsconfig.server.json"), join(temp, "cwd", "tsconfig.server.json"), "file");
  const baseEnv = {
    PATH: process.env.PATH,
    HOME: join(temp, "home"),
    LANG: "C",
    TZ: "UTC",
    ...((process.env.MAXBOOSTER_PYTHON || process.env.MAXBOOSTER_TEST_PYTHON)
      ? { MAXBOOSTER_PYTHON: process.env.MAXBOOSTER_PYTHON || process.env.MAXBOOSTER_TEST_PYTHON }
      : {}),
    ...(process.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {}),
  };

  const schema = readFileSync(join(root, "shared/schema.ts"), "utf8");
  const readinessExport = 'export * from "./readiness-schema";';
  if (schema.split(readinessExport).length !== 2) throw new Error("unexpected readiness schema export count");
  const baseline = schema.replace(readinessExport, "");
  writeFileSync(join(temp, "schema/schema.ts"), baseline);
  const drizzleConfig = join(temp, "drizzle.json");
  writeFileSync(drizzleConfig, JSON.stringify({
    dialect: "postgresql",
    schema: join(temp, "schema/schema.ts"),
    out: join(temp, "generated"),
  }));
  run(process.execPath, ["node_modules/drizzle-kit/bin.cjs", "generate", `--config=${drizzleConfig}`], baseEnv);
  const baselineMigrations = readdirSync(join(temp, "generated")).filter(name => name.endsWith(".sql")).sort();
  if (!baselineMigrations.length) throw new Error("Drizzle produced no baseline SQL despite exiting zero");
  evidence.schemaGeneration = "pass";

  run("initdb", ["-D", join(temp, "pg"), "-U", "acceptance", "--auth=trust", "--no-locale", "--encoding=UTF8"], baseEnv);
  // Every fixture client uses loopback TCP, so no Unix socket is needed.
  run("pg_ctl", [
    "-D", join(temp, "pg"),
    "-l", join(temp, "postgres.log"),
    "-o", `-h 127.0.0.1 -c unix_socket_directories= -p ${pgPort} -c shared_buffers=32MB -c max_connections=30`,
    "-w", "start",
  ], baseEnv);
  postgresStarted = true;
  client = new pg.Client({ host: "127.0.0.1", port: pgPort, user: "acceptance", database: "postgres" });
  await client.connect();
  for (const file of baselineMigrations) {
    await client.query(readFileSync(join(temp, "generated", file), "utf8"));
  }
  // The current Drizzle baseline already contains the 0100 MaxCore registry
  // and 0101 collaboration rooms. Their migration SQL is validated separately.
  for (const file of readdirSync(join(root, "migrations")).filter((name) =>
    /^\d+.*\.sql$/.test(name) && Number(name.split("_")[0]) >= 20
    && name !== "0100_maxcore_cognitive_registry.sql"
    && name !== "0101_collaboration_rooms.sql").sort()) {
    await client.query(readFileSync(join(root, "migrations", file), "utf8"));
  }
  evidence.postgres = "pass";

  const sessionSecret = randomBytes(48).toString("hex");
  const appEnv = {
    ...baseEnv,
    NODE_ENV: "production",
    // This opt-in is limited to the disposable acceptance process and database.
    // Production remains private/admin-only unless its own launch configuration
    // explicitly enables public access.
    MAXBOOSTER_ADMIN_ONLY_MODE: "false",
    MAXBOOSTER_PUBLIC_LAUNCH_ENABLED: "true",
    PORT: String(appPort),
    DATABASE_URL: `postgresql://acceptance@127.0.0.1:${pgPort}/postgres`,
    SESSION_SECRET: sessionSecret,
    READINESS_ISOLATED_PG: "1",
    READINESS_EGRESS_GUARD: "1",
    MAXCORE_LOCAL: "0",
    MAXCORE_API_URL: "http://127.0.0.1:9",
    MAXCORE_BASE_URL: "http://127.0.0.1:9",
    LOCAL_PDIM_PORT: String(pdimPort),
    LOCAL_PDIM_STORE_FILE: join(temp, "local-pdim-store.json"),
    ENABLE_BACKUPS: "false",
    ENABLE_FAN_DELIVERY_WORKER: "false",
    ACME_ENABLED: "false",
    DNS_NODE_LOCAL: "0",
    DISABLE_CLUSTER: "true",
    DB_POOL_SIZE: "2",
    DB_CONNECTION_TIMEOUT: "2000",
    APP_PORT: String(appPort),
    APP_URL: `http://localhost:${appPort}`,
    PUBLIC_APP_URL: `http://localhost:${appPort}`,
  };
  run(process.execPath, [
    "--import", join(root, "scripts/readiness-egress-guard.mjs"),
    "--input-type=module",
    "-e",
    `import net from "node:net"; import dgram from "node:dgram"; import cp from "node:child_process";
     let denied = 0;
     for (const fn of [
       () => net.connect({ host: "198.51.100.1", port: 443 }),
       () => new net.Socket().connect({ host: "198.51.100.1", port: 443 }),
       () => dgram.createSocket("udp4"),
       () => cp.spawn("true"),
     ]) { try { fn(); } catch (error) { if (/readiness-egress-denied/.test(error.message)) denied++; } }
     if (denied !== 4) throw new Error("egress guard preflight did not deny every transport");`,
  ], appEnv);
  evidence.egressGuard = "pass (external net.connect, direct Socket.connect, UDP, and child processes denied in preflight)";
  appLogPath = join(temp, "app.log");
  const appLog = createWriteStream(appLogPath, { flags: "wx" });
  app = spawn(process.execPath, [
    "--max-old-space-size=768",
    "--import", join(root, "scripts/readiness-egress-guard.mjs"),
    "--import", "tsx",
    join(root, "server/index.ts"),
  ], { cwd: join(temp, "cwd"), env: appEnv, stdio: ["ignore", "pipe", "pipe"] });
  const retainAppLogTail = (chunk) => {
    appLogTail = (appLogTail + chunk.toString("utf8")).slice(-64 * 1024);
  };
  app.stdout.on("data", retainAppLogTail);
  app.stderr.on("data", retainAppLogTail);
  app.stdout.pipe(appLog);
  app.stderr.pipe(appLog);
  evidence.appProcess = "started";

  const health = await waitFor("/api/health", (response) => response.status === 200, 25_000);
  evidence.health = { status: health.status, contentType: health.contentType };

  const frontend = await waitFor("/", (response) =>
    response.status === 200 &&
    /text\/html/.test(response.contentType) &&
    /<html|<!doctype/i.test(response.body),
  90_000);
  evidence.frontend = {
    status: frontend.status,
    contentType: frontend.contentType,
    bytes: frontend.bytes,
    sha256: sha256(frontend.body),
  };

  // Liveness and static HTML are served before asynchronous API registration.
  // Wait for the real read-only auth bootstrap before attempting credentials.
  await waitFor("/api/csrf-token", (response) =>
    response.status === 200 && /application\/json/.test(response.contentType) &&
    typeof jsonBody(response).csrfToken === "string", 90_000);

  const registrationSettingsDeadline = Date.now() + 90_000;
  let registrationDefaultsSeeded = false;
  while (Date.now() < registrationSettingsDeadline) {
    const defaults = await client.query(
      "SELECT 1 FROM system_settings WHERE key = 'user_registration_enabled'",
    );
    if (defaults.rowCount) {
      registrationDefaultsSeeded = true;
      break;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  }
  if (!registrationDefaultsSeeded) {
    throw new Error("Disposable app registration defaults did not seed before account acceptance");
  }
  await client.query(
    "INSERT INTO system_settings (key, value, description) VALUES ('platform.userRegistrationEnabled', $1::jsonb, 'Disposable public-account acceptance only') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    ["true"],
  );
  evidence.registrationPolicyFixture =
    "public registration enabled only in disposable PostgreSQL; production configuration is unchanged";
  evidence.registrationPolicy = evidence.registrationPolicyFixture;

  if (httpLoadOnly) {
    evidence.browser = "intentionally skipped only for explicit --http-load mode";
    try {
      evidence.httpLoad = await runAuthenticatedHttpLoad();
      evidence.authHttp = {
        csrfCookieHeaderBinding: "pass",
        register: "pass",
        login: "pass",
        sessionPersistence: "pass",
        csrfRejection: "pass",
        logoutInvalidation: "pass",
        syntheticUsersRemovedWithDatabase: true,
      };
    } catch (error) {
      if (error?.loadResult) evidence.httpLoad = error.loadResult;
      throw error;
    }
  } else {
    const authSuffix = randomBytes(8).toString("hex");
    const authEmail = `acceptance-${authSuffix}@example.invalid`;
    const authUsername = `accept_${authSuffix}`;
    const authPassword = `Acceptance!${randomBytes(12).toString("base64url")}9a`;
    const authResult = await runHttpAuthJourney(authEmail, authUsername, authPassword);
    evidence.authHttp = {
      csrfCookieHeaderBinding: "pass",
      register: "pass",
      registrationSession: "pass",
      login: "pass",
      sessionPersistence: "pass",
      logoutInvalidation: "pass",
      syntheticUserRemovedWithDatabase: true,
    };
    try {
      evidence.browser = await runBrowserJourney(
        authEmail,
        authPassword,
        authResult.userId,
        baseEnv,
      );
    } catch (error) {
      const browserFailure = String(error?.message ?? error).slice(0, 1200);
      const browserEvidence = typeof evidence.browser === "object" ? evidence.browser : {};
      const formLoginPassed = browserEvidence.formLogin === "pass";
      const loginAsset = readdirSync(join(root, "dist/public/assets"))
        .find((name) => name.startsWith("Login-") && name.endsWith(".js"));
      const staleLoginAsset = loginAsset
        ? !readFileSync(join(root, "dist/public/assets", loginAsset), "utf8").includes("x-csrf-token")
        : true;
      const prerequisite = !formLoginPassed && staleLoginAsset
        ? "Rebuild dist/public from current client source: the assembled Login asset lacks the source login CSRF-header logic."
        : formLoginPassed
          ? "Investigate the authenticated browser workflow failure recorded above."
          : "Investigate the recorded browser login failure against the current built asset.";
      evidence.browser = {
        engine: "Chromium CDP",
        ...browserEvidence,
        hydrated: browserEvidence.hydrated ?? false,
        formLogin: formLoginPassed ? "pass" : "fail",
        failure: browserFailure,
        prerequisite,
      };
      failures.push(`${formLoginPassed ? "authenticated browser workflow" : "browser login acceptance"} failed: ${prerequisite}`);
    }
  }

  // This deliberately sealed fixture has no model or MaxCore child process.
  // Assert its own contract rather than falsely treating it as full readiness.
  const ready = await waitFor("/api/ready", (response) => {
    try {
      const body = JSON.parse(response.body);
      return isExpectedIsolatedReadiness(response.status, body);
    } catch {
      return false;
    }
  }, 90_000);
  const readyBody = JSON.parse(ready.body);
  const subsystemStatuses = Array.isArray(readyBody.subsystems)
    ? Object.fromEntries(readyBody.subsystems.map((value, index) => [
        String(value?.name ?? index),
        {
          status: value?.status ?? "unknown",
          ...(typeof value?.detail === "string" ? { detail: value.detail } : {}),
        },
      ]))
    : Object.fromEntries(
        Object.entries(readyBody.subsystems ?? {}).map(([name, value]) => [
          name,
          value && typeof value === "object"
            ? {
                status: value.status ?? "unknown",
                ...(typeof value.detail === "string" ? { detail: value.detail } : {}),
              }
            : { status: String(value) },
        ]),
      );
  evidence.readiness = {
    scope: "sealed non-ML authentication, projects, and frontend acceptance",
    fullStackReadiness: "NOT_PROVEN: separate real imported MaxCore/model acceptance required",
    isolatedReadinessAsserted: true,
    unifiedAwarenessReady: readyBody.unifiedAwareness?.ready,
    status: ready.status,
    aggregate: readyBody.status ?? readyBody.phase ?? readyBody.ready ?? "unknown",
    ready: readyBody.ready,
    subsystems: subsystemStatuses,
  };
  evidence.appProcess = "pass";
  observations.push("Real application routes and production static frontend were served from the assembled server process.");
  observations.push("Normal registration/login used the real password hashing, CSRF, session store, and logout paths with a synthetic user; no auth bypass was used.");
  observations.push(
    httpLoadOnly
      ? "Explicit load-only mode did not launch Chromium; the default invocation retains its browser flow."
      : evidence.browser.formLogin === true
      ? "A real headless Chromium page hydrated the login UI, submitted the login form, persisted its cookie session, logged out, and captured a pre-credential screenshot."
      : "Chromium did not complete the browser acceptance journey. The report records the observed browser and HTTP authentication results.",
  );
  if (!isExpectedIsolatedReadiness(ready.status, readyBody)) {
    failures.push(
      `critical readiness gate did not pass: HTTP ${ready.status}, aggregate ${evidence.readiness.aggregate}`,
    );
  }
} catch (error) {
  failures.push(String(error?.message ?? error).replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgresql://[redacted]").slice(0, 1800));
} finally {
  if (app && app.exitCode === null) {
    app.kill("SIGTERM");
    await Promise.race([
      new Promise((resolveExit) => app.once("exit", resolveExit)),
      new Promise((resolveExit) => setTimeout(resolveExit, 5_000)),
    ]);
    if (app.exitCode === null) app.kill("SIGKILL");
  }
  if (client) await client.end().catch(() => {});
  if (postgresStarted) {
    const stop = spawnSync("pg_ctl", ["-D", join(temp, "pg"), "-m", "immediate", "-w", "stop"], {
      env: { PATH: process.env.PATH, HOME: join(temp, "home"), LANG: "C", TZ: "UTC" },
      encoding: "utf8",
      timeout: 30_000,
    });
    if (stop.status !== 0) failures.push("temporary PostgreSQL cleanup failed");
  }
  if(appLogPath){try{writeFileSync(join(reportDirectory, httpLoadOnly ? "isolated-app-http-load.log" : "isolated-app.log"),sanitizedLogTail());}catch{}}
  evidence.cleanup = failures.includes("temporary PostgreSQL cleanup failed") ? "fail" : "pass";
  rmSync(temp, { recursive: true, force: true });
}

const revisionResult = spawnSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  env: { PATH: process.env.PATH, HOME: "/tmp", LANG: "C" },
  encoding: "utf8",
  timeout: 5_000,
});
const sourceFiles = [
  "scripts/testing/page80-acceptance.mjs",
  "scripts/readiness-egress-guard.mjs",
  "scripts/lib/isolated-acceptance-readiness.mjs",
  "server/index.ts",
  "server/routes.ts",
  "server/middleware/csrf.ts",
  "client/src/App.tsx",
  "client/src/pages/Storefront.tsx",
  "client/src/pages/Royalties.tsx",
  "client/src/pages/Shows.tsx",
  "client/src/pages/SyncLicensing.tsx",
  "client/src/pages/MerchStore.tsx",
  "shared/schema.ts",
];
const result = {
  generatedAt: new Date().toISOString(),
  startedAt,
  decision: failures.length ? "FAIL" : "PASS_WITH_UNTESTED_CATEGORIES",
  command: `env -i PATH="$PATH" HOME=/tmp node scripts/testing/page80-acceptance.mjs`,
  artifactLabel: httpLoadOnly
    ? "sealed non-ML authenticated HTTP load; not full-stack or packed acceptance"
    : "sealed non-ML source application acceptance; not full-stack or packed acceptance",
  extendedRunnerSha256: sha256(readFileSync(process.argv[1])),
  sourceRevision: revisionResult.status === 0 ? revisionResult.stdout.trim() : "unavailable",
  sourceFileDigestsSha256: Object.fromEntries(sourceFiles.map((file) => [
    file,
    sha256(readFileSync(join(root, file))),
  ])),
  safety: {
    inheritedSecretNamesRejected: true,
    database: "ephemeral local PostgreSQL containing generated synthetic empty schema only",
    network: "child preloader permits loopback TCP/Unix sockets only; rejects wrapper and direct-socket external TCP, UDP, and child processes",
    pdim: "local imported PDIM on an ephemeral loopback port with disposable state; no production Redis credential or non-loopback endpoint is available",
    maxCore: "not started; loopback port 9 is a closed sentinel and no model is loaded",
    providerCredentialsPresent: false,
    productionDataPresent: false,
    disposableWorkingDirectory: true,
  },
  evidence,
  failures,
  observations,
  untested: [
    "authenticated business journeys beyond login/session/logout, project CRUD, preferences persistence, workspace ownership/list rendering, and press-kit form/publish/cache/unpublish checks",
    "provider sandbox delivery, OAuth, webhooks, messaging, push, email, social posting, and DSP contracts",
    "real-money payment, payout, refund, royalty, and financial reconciliation",
    "production-source restore/upgrade/rollback and durable backup recovery",
    "local MaxCore inference/model behavior (the only MaxCore implementation; intentionally not started in this bounded non-ML drill)",
    httpLoadOnly
      ? "Redis/PDIM loss recovery, soak, multi-process clustering, DNS/TLS, browser UI, and packed cold-image startup"
      : "Redis/PDIM loss recovery, load/soak, multi-worker clustering, DNS/TLS, and packed cold-image startup",
  ],
};
writeFileSync(reportJson, JSON.stringify(result, null, 2) + "\n");
const md = `# ${httpLoadOnly ? "Authenticated HTTP load simulation" : "Assembled application acceptance drill"}

Decision: **${result.decision}**

Artifact label: **${result.artifactLabel}**

## Replay

\`${result.command}\`

Run started: ${startedAt}

Report generated: ${result.generatedAt}

## Safety boundary

- The runner refuses inherited database, provider, token, key, secret, Sentry, Redis, and Node preload variables.
- The child receives an allowlisted environment, a generated one-run session secret, an ephemeral local PostgreSQL URL, and no provider credentials.
- The real application runs from a disposable working directory. PostgreSQL contains only a generated empty schema; no shared/live database or production data is read.
- A pre-import guard rejects non-loopback TCP/TLS (including direct Socket.connect), all UDP, and child processes. MaxCore local startup, fan delivery, ACME, DNS local startup, and clustering are explicitly off; none is counted as accepted.
- ${httpLoadOnly ? "Chromium is intentionally not launched in explicit load-only mode; the default browser flow is unchanged." : "Chromium is launched headless with external host resolution denied. Screenshot capture is attempted before credentials are entered; its exact result is recorded in the browser evidence."}
- Temporary database, logs, credentials, and working files are removed after the bounded run.

## Executed evidence

\`\`\`json
${JSON.stringify(evidence, null, 2)}
\`\`\`

${failures.length ? `## Sanitized failures\n\n${failures.map((failure) => `- ${failure}`).join("\n")}\n` : ""}
## Interpretation

${observations.length ? observations.map((item) => `- ${item}`).join("\n") : "- The assembled startup did not reach sufficient evidence for an acceptance observation."}
- A 200 liveness response alone is not treated as readiness. Frontend acceptance requires a real HTML response after the production static handler is active.
- \`frontend\` records the raw production HTML response; \`browser\` separately records JavaScript hydration and the real browser form/session journey.
- This result does not disable a failed critical readiness dependency or relabel degraded provider behavior as a pass.
- Passing load thresholds proves only this bounded source-app/ephemeral-PostgreSQL run. It does not prove PDIM, MaxCore, a packed artifact, production capacity, or provider acceptance.

## Still untested

${result.untested.map((item) => `- ${item}`).join("\n")}
`;
writeFileSync(reportMd, md);
console.log(JSON.stringify({ decision: result.decision, evidence, failures }, null, 2));
process.exitCode = failures.length ? 1 : 0;
