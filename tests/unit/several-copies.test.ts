import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { relaySharedMaps } from "../../server/lib/sharedMapRelay.js";

/** Storage that all copies share. */
function sharedStorage() {
  const hashes = new Map<string, Map<string, string>>();
  const of = (name: string) => hashes.get(name) ?? hashes.set(name, new Map()).get(name)!;
  return { hashes, client: {
    hkeys: async (name: string) => [...of(name).keys()],
    hmget: async (name: string, ...keys: string[]) => keys.map((key) => of(name).get(key) ?? null),
    hset: async (name: string, key: string, value: string) => of(name).set(key, value),
    hdel: async (name: string, key: string) => of(name).delete(key),
  } };
}

/** Starts copies of the module that only know each other through the cluster primary. */
async function copies(count: number, storage = sharedStorage(), define: (lib: any, copy: number) => Record<string, any> = (lib) => ({ things: new lib.SharedMap("things") })) {
  const cluster = new EventEmitter();
  relaySharedMaps(cluster);
  const list: any[] = [];
  for (let index = 0; index < count; index++) {
    vi.resetModules();
    const lib = await import("../../server/lib/sharedMap.js") as any;
    const maps = define(lib, index);
    const waiting = new Map<number, () => void>();
    let number = 0;
    const byName = new Map(Object.values(maps).map((map) => [map.name, map]));
    const worker = { id: index + 1, isConnected: () => true, send(message: any) {
      setTimeout(() => {
        if (message.type === "shared:done") { waiting.get(message.id)?.(); return; }
        for (const { name, key, data } of message.changes) byName.get(name)?.take(key, data);
        cluster.emit("message", worker, { type: "shared:applied", from: message.from, id: message.id });
      }, 1);
      return true;
    } };
    cluster.emit("message", worker, { type: "shared:hello" });
    await lib.startSharedMaps(lib.pdimMapStorage(storage.client), { through: { tell: (changes: unknown) => new Promise<void>((resolve) => {
      waiting.set(++number, resolve);
      cluster.emit("message", worker, { type: "shared:changes", id: number, changes });
    }) } });
    list.push({ ...maps, flush: lib.flushSharedMaps, lib, worker });
  }
  return { list, cluster, storage };
}

describe("a map that all copies share", () => {
  it("has a new thing everywhere when the visitor gets the answer, dates and lists included", async () => {
    const { list: [one, two, three] } = await copies(3);
    const made = { at: new Date("2027-01-01T00:00:00Z"), tags: ["a"], seen: new Set([1]), by: new Map([["x", { y: 1 }]]) };
    one.things.set("a", made);
    await one.flush();
    for (const copy of [two, three]) expect(copy.things.get("a")).toEqual(made);
    two.things.delete("a");
    await two.flush();
    expect([one.things.has("a"), three.things.has("a")]).toEqual([false, false]);
  });

  it("notices changes inside a stored object, also those that running work makes later", async () => {
    const { list: [one, two] } = await copies(2);
    const job = { progress: 0, stage: "queued" as string | undefined };
    one.things.set("job", job);
    await one.flush();
    job.progress = 50; // no set(): the work simply goes on
    delete job.stage;
    await one.flush();
    expect(two.things.get("job")).toEqual({ progress: 50 });
    // The other way round the running work sees what was decided elsewhere.
    two.things.get("job").cancelled = true;
    await two.flush();
    expect(job).toEqual({ progress: 50, cancelled: true });
  });

  it("is there again after a restart, and what is older than the limit is not", async () => {
    const storage = sharedStorage();
    const { list: [one] } = await copies(1, storage);
    one.things.set("invoice", { total: 12.5 });
    one.things.set("gone", 1);
    await one.flush();
    one.things.delete("gone");
    await one.flush();
    const old = storage.hashes.get("shared-map:things")!;
    old.set("ancient", old.get("invoice")!.replace(/^\d+/, "1000"));
    old.set("damaged", "nonsense");
    const { list: [next] } = await copies(1, storage);
    expect([...next.things.entries()]).toEqual([["invoice", { total: 12.5 }]]);
  });

  it("keeps secrets unreadable in storage", async () => {
    vi.stubEnv("TOKEN_ENCRYPTION_KEY", "k".repeat(64));
    const storage = sharedStorage(), define = (lib: any) => ({ things: new lib.SharedMap("things", { secret: true }) });
    const { list: [one] } = await copies(1, storage, define);
    one.things.set("form", { taxNumber: "very-private-value" });
    await one.flush();
    const kept = storage.hashes.get("shared-map:things")!.get("form")!;
    expect(Buffer.from(kept.split(" ")[1], "base64").toString("latin1")).not.toContain("very-private");
    const { list: [next] } = await copies(1, storage, define);
    expect(next.things.get("form")).toEqual({ taxNumber: "very-private-value" });
  });

  it("does not wait for a copy that dies, and works on while storage is away", async () => {
    const { list: [one, two, three], cluster, storage } = await copies(3);
    three.worker.send = () => true; // frozen: it never answers
    one.things.set("a", 1);
    const answered = one.flush();
    setTimeout(() => cluster.emit("exit", three.worker), 20);
    await answered;
    expect(two.things.get("a")).toBe(1);
    storage.client.hset = async () => { throw new Error("away"); };
    one.things.set("b", 2);
    await one.flush();
    expect(two.things.get("b")).toBe(2);
  });

  it("lets a visit wait for its own changes and for nobody else's", async () => {
    const storage = sharedStorage(), slow: Array<() => void> = [];
    storage.client.hset = async (_name, key) => { if (key.startsWith("slow")) await new Promise<void>((resolve) => slow.push(resolve)); return 1 as never; };
    const { list: [one, two] } = await copies(2, storage);
    const visit = one.lib.sharedMapsMiddleware();
    /** Runs `work` as a visit; tells when the answer goes out. */
    const visitor = async (work: () => void) => {
      let sent = false;
      const res: any = { end() { sent = true; } };
      visit({ headers: {} }, res, () => { void Promise.resolve().then(async () => { await new Promise((resolve) => setImmediate(resolve)); work(); res.end("done"); }); });
      await new Promise((resolve) => setTimeout(resolve, 25));
      return () => sent;
    };
    const writer = await visitor(() => one.things.set("slow-1", { n: 1 }));
    expect(writer()).toBe(false);
    const reader = await visitor(() => {}), other = await visitor(() => one.things.set("quick", { n: 2 }));
    expect([writer(), reader(), other()]).toEqual([false, true, true]);
    expect(two.things.get("quick")).toEqual({ n: 2 });
    // Whoever looks at what is still on its way waits with it.
    const second = await visitor(() => one.things.get("slow-1"));
    expect(second()).toBe(false);
    slow.forEach((go) => go());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect([writer(), second()]).toEqual([true, true]);
  });

  it("costs a visit nothing that thousands of other values are in use", async () => {
    const { list: [one] } = await copies(1);
    for (let n = 0; n < 20_000; n++) one.things.set(`customer-${n}`, { n, list: Array.from({ length: 20 }, (_, k) => k) });
    await one.flush();
    const visit = one.lib.sharedMapsMiddleware(), start = performance.now();
    for (let n = 0; n < 1_000; n++) { const res: any = { end() {} }; visit({ headers: {} }, res, () => { one.things.get(`customer-${n}`); res.end(); }); }
    expect(performance.now() - start).toBeLessThan(400);
  });

  it("tells whoever has to act on it", async () => {
    const stopped: string[] = [];
    const { list: [one] } = await copies(2, sharedStorage(), (lib, copy) => ({ things: new lib.SharedMap("things", { stored: false, taken: (key: string) => stopped.push(`${copy}:${key}`) }) }));
    one.things.set("export-7", "stop");
    await one.flush();
    expect(stopped).toEqual(["1:export-7"]);
  });
});

describe("the emergency stop", () => {
  it("stops every copy, also those that start later, and resumes them together", async () => {
    const storage = sharedStorage(), acts: string[] = [];
    const start = async (name: string) => {
      vi.resetModules();
      const { killSwitch } = await import("../../server/safety/killSwitch.js");
      const lib = await import("../../server/lib/sharedMap.js") as any;
      killSwitch.registerSystem("auto-posting-v2", { kill: () => acts.push(`${name} stops`), resume: () => acts.push(`${name} resumes`) });
      await lib.startSharedMaps(lib.pdimMapStorage(storage.client), { through: null });
      return { killSwitch, flush: lib.flushSharedMaps };
    };
    const first = await start("first");
    first.killSwitch.killAll("something is wrong", "owner");
    await first.flush();
    const second = await start("second");
    expect(acts).toEqual(["first stops", "second stops"]);
    expect(second.killSwitch.isOperationAllowed("auto-posting-v2")).toBe(false);
    second.killSwitch.registerSystem("autopilot-publisher", { kill: () => acts.push("late one stops"), resume: () => {} });
    expect(acts.at(-1)).toBe("late one stops");
    second.killSwitch.resumeAll("all is well", "owner");
    await second.flush();
    await start("third");
    expect(acts.slice(3)).toEqual(["second resumes"]);
  });
});

describe("work for one copy only", () => {
  afterEach(() => vi.unstubAllEnvs());
  const storage = () => { const taken = new Set<string>(); return async (key: string) => !taken.has(key) && !!taken.add(key); };

  it("is done once per period, by whichever copy comes first", async () => {
    vi.stubEnv("PDIM_CLUSTER_WORKERS", "4");
    const { onlyOneCopy } = await import("../../server/lib/onlyOneCopy.js");
    const reserve = storage(), day = 86_400_000;
    let mails = 0;
    for (const now of [day * 100 + 5, day * 101 + 5]) {
      const done = await Promise.all([0, 40, 900, 5_000].map((late) => onlyOneCopy("daily-mail", day, () => { mails++; }, { now: now + late, reserve })));
      expect(done.filter(Boolean)).toHaveLength(1);
    }
    expect(mails).toBe(2);
  });

  it("is left to the first copy while storage is away, and simply done when there is only one", async () => {
    const { onlyOneCopy } = await import("../../server/lib/onlyOneCopy.js");
    const away = async () => { throw new Error("away"); };
    vi.stubEnv("PDIM_CLUSTER_WORKERS", "4");
    vi.stubEnv("CLUSTER_WORKER_ID", "2");
    expect(await onlyOneCopy("mail", 1000, () => {}, { reserve: away })).toBe(false);
    vi.stubEnv("CLUSTER_WORKER_ID", "0");
    expect(await onlyOneCopy("mail", 1000, () => {}, { reserve: away })).toBe(true);
    vi.stubEnv("PDIM_CLUSTER_WORKERS", "1");
    expect(await onlyOneCopy("mail", 1000, () => {}, { reserve: away })).toBe(true);
  });
});

describe("a change to something in storage", () => {
  it("never loses another copy's change, and a dead copy does not block it for ever", async () => {
    const { withCopyLock } = await import("../../server/lib/copyLock.js");
    const held = new Map<string, { value: string; until: number }>();
    const storage = {
      async set(key: string, value: string, ...options: unknown[]) {
        const now = Date.now(), entry = held.get(key), there = !!entry && entry.until > now;
        if ((options.includes("NX") && there) || (options.includes("XX") && !there)) return null;
        held.set(key, { value, until: now + Number(options[options.indexOf("PX") + 1]) });
        return "OK";
      },
      async get(key: string) { const entry = held.get(key); return entry && entry.until > Date.now() ? entry.value : null; },
      async del(key: string) { held.delete(key); },
    };
    let files: number[] = [];
    await Promise.all(Array.from({ length: 12 }, (_, index) => withCopyLock(storage, "pocket", async () => {
      const read = files;
      await new Promise((resolve) => setTimeout(resolve, 2));
      files = [...read, index];
    })));
    expect(files.sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, index) => index));
    held.set("copy-lock:pocket", { value: "a dead copy", until: Date.now() + 60 });
    await withCopyLock(storage, "pocket", async () => { files = []; }, { heldMs: 60 });
    expect(files).toEqual([]);
    await expect(withCopyLock(storage, "pocket", async () => { throw new Error("full"); })).rejects.toThrow("full");
    expect(held.size).toBe(0);
  });
});
