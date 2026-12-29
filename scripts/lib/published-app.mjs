/**
 * Starts the built app the way it is published (dist/cluster.mjs with its worker,
 * MaxCore and every background job) on a throwaway database and folder, free ports
 * and an environment without a single key, so nothing can reach a real account.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { cleanEnv } from "../launch/lib.mjs";

export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const freePorts = async (count) => {
  const servers = await Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
    const server = net.createServer().once("error", reject).listen(0, "127.0.0.1", () => resolve(server));
  })));
  const ports = servers.map((server) => server.address().port);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
};

/** Every process below the app: { pid, parent, command, folder, state }. */
export function family(ancestor) {
  const all = fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const [state, parent] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const command = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
      const folder = fs.readlinkSync(`/proc/${pid}/cwd`);
      return state === "Z" ? [] : [{ pid: Number(pid), parent: Number(parent), command, folder, state }];
    } catch { return []; }
  });
  const found = [];
  for (let level = [ancestor]; level.length;) {
    const next = all.filter((item) => level.includes(item.parent));
    found.push(...next);
    level = next.map((item) => item.pid);
  }
  return found;
}

/** Whether this process takes visitors on this port. A copy that is still starting does not. */
export function listens(pid, port) {
  const local = `:${port.toString(16).toUpperCase().padStart(4, "0")}`, sockets = new Set();
  for (const table of ["tcp", "tcp6"]) {
    let lines = [];
    try { lines = fs.readFileSync(`/proc/${pid}/net/${table}`, "utf8").split("\n").slice(1); } catch { continue; }
    for (const line of lines) {
      const field = line.trim().split(/\s+/);
      if (field[1]?.endsWith(local) && field[3] === "0A") sockets.add(`socket:[${field[9]}]`);
    }
  }
  try {
    return fs.readdirSync(`/proc/${pid}/fd`).some((name) => {
      try { return sockets.has(fs.readlinkSync(`/proc/${pid}/fd/${name}`)); } catch { return false; }
    });
  } catch { return false; }
}

/** A customer's browser behind the platform's secure address. `headers()` is what it would send next. */
export function browser(origin, address = "198.51.100.7") {
  const jar = new Map();
  const headers = (method) => ({
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
    "content-type": "application/json", "x-forwarded-proto": "https", "x-forwarded-for": address,
    cookie: [...jar].map((pair) => pair.join("=")).join("; "),
    ...(method === "GET" ? {} : { "x-csrf-token": jar.get("csrf-token") ?? "" }),
  });
  const visit = async (method, where, body) => {
    // A new connection each time, so that every copy of the app gets its turn.
    const reply = await fetch(origin + where, {
      method, signal: AbortSignal.timeout(120_000), headers: { ...headers(method), connection: "close" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    for (const line of reply.headers.getSetCookie()) {
      const [name, ...value] = line.split(";")[0].split("=");
      jar.set(name, value.join("="));
    }
    const text = await reply.text();
    try { return { status: reply.status, json: JSON.parse(text) }; } catch { return { status: reply.status, json: null, text }; }
  };
  return Object.assign(visit, { headers });
}

export async function startPublishedApp({ root, name, withMaxcore = true, appWorkers = 1, port, settings = {}, say = console.log }) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  const secret = randomBytes(48).toString("hex");
  const env = cleanEnv(process.env, { HOME: path.join(temp, "home"), LANG: "C", TZ: "UTC" });
  const logFile = path.join(temp, "app.log");
  const pgdata = path.join(temp, "pg");
  let app, database = false, exit = null, ports;
  const run = (command, args, options = {}) => {
    const done = spawnSync(command, args, { cwd: root, env, encoding: "utf8", maxBuffer: 2 ** 27, ...options });
    if (done.status !== 0) throw new Error(`${command} ${args[0]} failed:\n${`${done.stdout ?? ""}${done.stderr ?? ""}`.slice(-3000)}`);
    return done.stdout;
  };
  const startDatabase = () => {
    run("pg_ctl", ["-D", pgdata, "-l", path.join(temp, "postgres.log"), "-w", "-o",
      `-h 127.0.0.1 -p ${ports[8]} -c unix_socket_directories= -c shared_buffers=64MB -c max_connections=100`, "start"], { stdio: "ignore" });
    database = true;
  };
  const stopDatabase = () => run("pg_ctl", ["-D", pgdata, "-m", "immediate", "-w", "stop"]);

  /** Removes everything. The app's log is kept in reports/ when `keepLog` is set. */
  const stop = (keepLog = false) => {
    if (app?.pid) for (const pid of [app.pid, ...family(app.pid).map((item) => item.pid)]) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    spawnSync("pkill", ["-9", "-f", path.join(root, "bin/boosterstate")]);
    if (database) spawnSync("pg_ctl", ["-D", pgdata, "-m", "immediate", "stop"], { stdio: "ignore", env });
    if (keepLog && fs.existsSync(logFile)) {
      fs.mkdirSync(path.join(root, "reports"), { recursive: true });
      fs.copyFileSync(logFile, path.join(root, `reports/${name}.log`));
    }
    fs.rmSync(temp, { recursive: true, force: true });
  };
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { stop(); process.exit(130); });
  /** The last telling lines of the app's log. */
  const lastWords = () => !fs.existsSync(logFile) ? "" : fs.readFileSync(logFile, "utf8").split("\n")
    .filter((line) => /error|fatal|warn|\[Cluster\]|exit/i.test(line)).slice(-25).map((line) => line.slice(0, 240)).join("\n");

  try {
    for (const file of ["dist/cluster.mjs", "dist/index.mjs", "dist/public/index.html"]) {
      if (!fs.existsSync(path.join(root, file))) throw new Error(`${file} is missing. Run npm run build first.`);
    }
    fs.mkdirSync(env.HOME);
    ports = await freePorts(9);
    if (port) ports[0] = port;

    say("… preparing a throwaway database");
    const schemaFolder = path.join(temp, "schema");
    fs.mkdirSync(schemaFolder);
    fs.symlinkSync(path.join(root, "node_modules"), path.join(temp, "node_modules"), "dir");
    fs.writeFileSync(path.join(schemaFolder, "schema.ts"),
      fs.readFileSync(path.join(root, "shared/schema.ts"), "utf8").replace('export * from "./readiness-schema";', ""));
    const drizzle = path.join(temp, "drizzle.json");
    fs.writeFileSync(drizzle, JSON.stringify({ dialect: "postgresql", schema: path.join(schemaFolder, "schema.ts"), out: path.join(temp, "generated") }));
    run(process.execPath, ["node_modules/drizzle-kit/bin.cjs", "generate", `--config=${drizzle}`]);
    run("initdb", ["-D", pgdata, "-U", "acceptance", "--auth=trust", "--no-locale", "--encoding=UTF8"]);
    startDatabase();
    const url = `postgresql://acceptance@127.0.0.1:${ports[8]}/postgres`;
    const sql = async (text, values) => {
      const connection = new pg.Client(url);
      await connection.connect();
      try { return await connection.query(text, values); } finally { await connection.end(); }
    };
    const generated = path.join(temp, "generated");
    const migrations = path.join(root, "migrations");
    for (const file of [
      ...fs.readdirSync(generated).filter((item) => item.endsWith(".sql")).sort().map((item) => path.join(generated, item)),
      // Both are part of the generated baseline already (see page80-acceptance.mjs).
      ...fs.readdirSync(migrations).filter((item) => /^\d+.*\.sql$/.test(item) && Number(item.split("_")[0]) >= 20 &&
        !["0100_maxcore_cognitive_registry.sql", "0101_collaboration_rooms.sql"].includes(item)).sort().map((item) => path.join(migrations, item)),
    ]) await sql(fs.readFileSync(file, "utf8"));

    say("… starting the app as it is published");
    const origin = `http://127.0.0.1:${ports[0]}`;
    app = spawn(process.execPath, ["dist/cluster.mjs"], {
      cwd: root,
      detached: true,
      stdio: ["ignore", fs.openSync(logFile, "w"), fs.openSync(logFile, "a")],
      env: {
        ...env,
        NODE_ENV: "production", ENABLE_CLUSTER: "true", CLUSTER_WORKERS: String(appWorkers),
        ...(appWorkers > 1 ? { APP_WORKER_CPU_SHARE: String(0.99 / appWorkers) } : {}),
        ...(appWorkers > 4 ? { APP_WORKER_MIN_MEMORY_MB: "512" } : {}), // just to see what crowding does
        PORT: String(ports[0]), LOCAL_PDIM_PORT: String(ports[1]), MAXCORE_LOCAL_PORT: String(ports[2]),
        MODEL_API_PORT: String(ports[3]), MODEL_API_HEALTH_PORT: String(ports[4]), BOOSTERSTATE_SIDECAR_PORT: String(ports[5]),
        DNS_API_PORT: String(ports[6]), DNS_AUTHORITY_PORT: String(ports[7]), DNS_NODE_LOCAL: "0",
        DATABASE_URL: url, READINESS_ISOLATED_PG: "1", READINESS_EGRESS_GUARD: "1", DB_POOL_SIZE: "10",
        SESSION_SECRET: secret, TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
        ADMIN_KEY: randomBytes(24).toString("hex"), AI_SERVER_KEY: randomBytes(24).toString("hex"),
        MAXCORE_LOCAL: withMaxcore ? "1" : "0", MAXCORE_SERVING_RELEASE: "live-awareness", PDIM_FORCE_REMOTE: "0",
        PDIM_PERSISTENCE: "disk", LOCAL_PDIM_STORE_FILE: path.join(temp, "pdim.json"), MAXCORE_PRIVATE_STATE_DIR: path.join(temp, "maxcore"),
        PDIM_RECOVERY_JOB_STORE_PATH: path.join(temp, "recovery-jobs.json"),
        ENABLE_BACKUPS: "false", ACME_ENABLED: "false", STRIPE_ALLOW_CATALOG_PROVISIONING: "0",
        MAXBOOSTER_PUBLIC_LAUNCH_ENABLED: "true", MAXBOOSTER_ADMIN_ONLY_MODE: "false", APP_URL: origin, PUBLIC_APP_URL: origin,
        ...settings,
      },
    });
    app.once("exit", (code, signal) => { exit = { code, signal }; });

    const ask = async (address, ms = 5_000) => {
      const reply = await fetch(`${origin}${address}`, { signal: AbortSignal.timeout(ms), headers: { connection: "close" } });
      const text = await reply.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* a page */ }
      return { status: reply.status, text, json };
    };
    const until = async (what, seconds, test) => {
      const started = Date.now();
      for (; Date.now() - started < seconds * 1000; await pause(500)) {
        if (exit) throw new Error(`the app ended (${exit.code ?? exit.signal}) while waiting until ${what}`);
        try { if (await test()) return Math.round((Date.now() - started) / 1000); } catch { /* not yet */ }
      }
      throw new Error(`gave up after ${seconds} s waiting until ${what}`);
    };
    const working = async () => typeof (await ask("/api/csrf-token")).json?.csrfToken === "string";
    const subsystem = async (part) => (await ask("/api/ready", 10_000)).json?.subsystems?.find((item) => item.name === part)?.status === "ok";
    // Reads the database through the pool that every feature uses.
    const databaseWorks = () => subsystem("database");
    // The app may still remember an answer from before the break, so ask the model server too.
    const maxcoreWorks = async () =>
      (await fetch(`http://127.0.0.1:${ports[3]}/ready`, { signal: AbortSignal.timeout(10_000) })).status === 200 && await subsystem("maxcore");
    // MaxCore's front layer is an index.mjs as well; it runs in its own folder.
    const isFront = ({ folder }) => folder.endsWith("/api-server");
    const children = () => family(app.pid).filter(({ parent, command }) => parent === app.pid && /index\.mjs/.test(command));
    const workers = () => children().filter((item) => !isFront(item)).map(({ pid }) => pid);
    const worker = () => workers()[0];
    /** The copies that take visitors now. */
    const serving = () => workers().filter((pid) => listens(pid, ports[0]));
    const front = () => children().find(isFront)?.pid;
    const python = () => family(app.pid).find(({ command }) => /python\S* .*server\.py/.test(command))?.pid;

    const ready = await until("every page works", 240, working);
    say(`✓ ready after ${ready} s, worker ${worker()}`);
    if (withMaxcore) say(`✓ MaxCore works after another ${await until("MaxCore works", 600, maxcoreWorks)} s`);
    if (workers().length !== appWorkers) throw new Error(`expected ${appWorkers} app workers, found ${workers().length}`);

    let registrationsOpen = false;
    /** A paying customer who is signed in. Each has an address of their own. */
    const newCustomer = async (address) => {
      if (!registrationsOpen) {
        await sql("INSERT INTO system_settings (key, value, description) VALUES ('platform.userRegistrationEnabled', 'true'::jsonb, 'Published test') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
      }
      const customer = browser(origin, address);
      const id = randomBytes(6).toString("hex");
      const person = { email: `artist_${id}@maxbooster-test.invalid`, password: `Aa1!${randomBytes(12).toString("hex")}`,
        username: `artist_${id}`, firstName: "Test", lastName: "Artist", birthdate: "1990-01-01" };
      await until("a customer can sign up", 90, async () => {
        await customer("GET", "/api/csrf-token");
        return (await customer("POST", "/api/auth/register", person)).status === 200;
      });
      registrationsOpen = true;
      await sql("UPDATE users SET subscription_tier='pro', subscription_status='active', onboarding_completed=true WHERE email=$1", [person.email]);
      const signedIn = await customer("POST", "/api/auth/login", { email: person.email, password: person.password });
      if (signedIn.status !== 200) throw new Error(`the customer could not sign in (${signedIn.status})`);
      return customer;
    };

    /**
     * Many signed-in customers at once: copies of a real one, each with an account,
     * a sign-in and an address of their own: { address, cookie, token }.
     */
    const manyCustomers = async (count) => {
      const model = await newCustomer("198.18.0.1");
      const { rows: [{ sess, expire, user }] } = await sql("SELECT sess, expire, sess::jsonb->>'userId' AS user FROM pg_sessions WHERE sess::jsonb->>'userId' IS NOT NULL ORDER BY expire DESC LIMIT 1");
      const people = Array.from({ length: count }, (_, index) => ({ id: randomUUID(), sid: randomBytes(24).toString("base64url"), name: `copy_${index}_${randomBytes(4).toString("hex")}` }));
      const ids = people.map(({ id }) => id);
      await sql(`INSERT INTO users SELECT (jsonb_populate_record(u, jsonb_build_object('id', n.id, 'email', n.name || '@maxbooster-test.invalid', 'username', n.name))).*
        FROM users u, unnest($2::text[], $3::text[]) AS n(id, name) WHERE u.id = $1`, [user, ids, people.map(({ name: own }) => own)]);
      await sql(`INSERT INTO auth_session_epochs SELECT (jsonb_populate_record(e, jsonb_build_object('user_id', n))).*
        FROM auth_session_epochs e, unnest($2::text[]) AS n WHERE e.user_id = $1`, [user, ids]);
      await sql("INSERT INTO pg_sessions (sid, sess, expire) SELECT * FROM unnest($1::text[], $2::text[], $3::bigint[])",
        [people.map(({ sid }) => sid), ids.map((id) => sess.replaceAll(user, id)), people.map(() => expire)]);
      const token = model.headers("POST")["x-csrf-token"];
      return people.map(({ sid }, index) => {
        const signature = createHmac("sha256", secret).update(sid).digest("base64").replace(/=+$/, "");
        return { address: `198.18.${(index >> 8) & 255}.${index & 255}`, cookie: `sessionId=${encodeURIComponent(`s:${sid}.${signature}`)}; csrf-token=${token}`, token };
      });
    };

    return { app, origin, ports, temp, logFile, sql, manyCustomers, ask, until, working, databaseWorks, maxcoreWorks, workers, serving, worker, front, python,
      newCustomer, startDatabase, stopDatabase, stop, lastWords, exited: () => exit };
  } catch (error) {
    const words = lastWords();
    if (words) console.error(words);
    stop(true);
    throw error;
  }
}
