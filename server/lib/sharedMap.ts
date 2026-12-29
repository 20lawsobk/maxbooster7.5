import { AsyncLocalStorage } from "node:async_hooks";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { deserialize, serialize } from "node:v8";
import type { NextFunction, Request, Response } from "express";
import { logger } from "../logger.js";

/**
 * A Map that all copies of the app have in common.
 *
 * The app runs in several copies on a large machine, and each visit may land in
 * another one. A plain Map belongs to one copy: an invoice made in the first
 * would not exist in the second, and nothing in it survives a restart.
 *
 * Use it like a Map. Reading is as fast, because every copy holds everything.
 * Changes, also those inside a stored object, are found by themselves, and a
 * visitor gets the answer only after every copy knows them (sharedMapsMiddleware).
 * They are kept in storage, so a new copy and the next version start with them.
 *
 * Objects reached by going through all values are not watched: store them again
 * with set() after a change. Only plain data can be shared, no functions or timers.
 */
export interface SharedMapOptions {
  /** Encrypted in storage: tax numbers, bank details and the like. */
  secret?: boolean;
  /** Forgotten this many days after the last change (90). */
  keepDays?: number;
  /** False when every copy can get it from the database: then it is not kept a second time. */
  stored?: boolean;
  /** Called when another copy has changed a value, or when the stored one was read. */
  taken?: (key: string) => void;
}
interface Change { name: string; key: string; data: string | null }
interface Channel {
  /** Resolves when the other copies have taken the changes over. */
  tell(changes: Change[]): Promise<void>;
}
interface Storage {
  read(name: string): AsyncIterable<[string, string]>;
  write(name: string, key: string, text: string): Promise<unknown>;
  remove(name: string, key: string): Promise<unknown>;
}

const WATCH_MS = 60_000;
/** How soon after the last change a value is looked at again; twice as long each time nothing was found. */
const LOOK_EVERY_MS = 500, LOOK_AT_LEAST_EVERY_MS = 4_000;
/** The most that looking may take at a time, however many values are watched. */
const LOOK_FOR_MS = 8;
const LONGEST_WAIT_MS = 2_000;
const maps = new Map<string, SharedMap<any>>();
let watchedMaps = new Set<SharedMap<any>>();
let queue: Change[] = [];
/** Changes that are on their way: `map\nkey` -> settles once every copy has it. */
const underWay = new Map<string, Promise<void>>();
let nextBatch: Promise<void> | null = null;

/** What one visit has touched. Its answer waits for that and for nothing else. */
interface Visit { touched: Map<SharedMap<any>, Set<string>>; answered?: boolean }
const visits = new AsyncLocalStorage<Visit>();
function touch(map: SharedMap<any>, key: string): void {
  const visit = visits.getStore();
  if (!visit || visit.answered) return; // work that goes on after the answer
  const { touched } = visit, keys = touched.get(map);
  if (keys) keys.add(key); else touched.set(map, new Set([key]));
}
let channel: Channel | null = null;
let storage: Storage | null = null;

const digest = (data: Buffer) => createHash("sha1").update(data).digest("base64");
const isPlain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** Brings `held` to the state of `next` without replacing it: running work may hold on to it. */
function adopt(held: unknown, next: unknown): unknown {
  if (Array.isArray(held) && Array.isArray(next)) { held.length = 0; for (const item of next) held.push(item); return held; }
  if (held instanceof Map && next instanceof Map) { held.clear(); for (const [key, value] of next) held.set(key, value); return held; }
  if (held instanceof Set && next instanceof Set) { held.clear(); for (const value of next) held.add(value); return held; }
  if (isPlain(held) && isPlain(next)) {
    for (const key of Object.keys(held)) if (!(key in next)) delete held[key];
    return Object.assign(held, next);
  }
  return next;
}

export class SharedMap<V> extends Map<string, V> {
  readonly #known = new Map<string, string>();
  readonly #watched = new Map<string, { until: number; next: number; pause: number }>();
  /** Changed here or by another copy while the stored state is still being read. */
  #newer: Set<string> | null = null;
  #unshareable = false;

  constructor(readonly name: string, readonly options: SharedMapOptions = {}) {
    super();
    if (maps.has(name)) throw new Error(`There are two shared maps called "${name}"`);
    maps.set(name, this);
    // Made by a part of the app that is only loaded when somebody needs it.
    if (started && storage) void this.load(storage).catch((error) => complain(error, "The stored state could not be read"));
  }

  override set(key: string, value: V): this {
    super.set(key, value);
    this.#watch(key);
    return this;
  }
  override get(key: string): V | undefined {
    const value = super.get(key);
    // What is handed out may be changed by whoever asked.
    if (typeof value === "object" && value !== null) this.#watch(key);
    return value;
  }
  /** Puts in what every copy reads by itself, without telling the others. */
  hold(key: string, value: V): void {
    super.set(key, value);
    try { this.#known.set(key, digest(serialize(value))); } catch { /* found out when it is changed */ }
  }
  override delete(key: string): boolean {
    const had = super.delete(key);
    this.#watched.delete(key);
    this.#newer?.add(key);
    touch(this, key);
    if (had && (this.#known.delete(key) || this.#newer)) queue.push({ name: this.name, key, data: null });
    return had;
  }
  override clear(): void {
    for (const key of [...this.keys()]) this.delete(key);
  }

  /** The keys that are watched at the moment. */
  watching(): string[] { return [...this.#watched.keys()]; }

  #watch(key: string): void {
    const now = Date.now();
    this.#watched.set(key, { until: now + WATCH_MS, next: now + LOOK_EVERY_MS, pause: LOOK_EVERY_MS });
    watchedMaps.add(this);
    touch(this, key);
  }

  /** Queues what has changed since it was last looked at: these keys, or all whose turn it is. */
  look(keys?: Iterable<string>, now = Date.now(), stopAt = Infinity): void {
    for (const key of keys ?? this.#watched.keys()) {
      const watch = this.#watched.get(key);
      if (!watch || (!keys && watch.next > now)) continue;
      if (!keys && performance.now() > stopAt) break;
      if (!super.has(key)) { this.#watched.delete(key); continue; }
      let data: Buffer;
      try { data = serialize(super.get(key)); } catch (error) {
        this.#watched.delete(key);
        if (!this.#unshareable) logger.error({ err: error, map: this.name }, "[SharedMap] This value cannot be shared and stays in one copy");
        this.#unshareable = true;
        continue;
      }
      const mark = digest(data);
      if (this.#known.get(key) !== mark) {
        this.#known.set(key, mark);
        this.#newer?.add(key);
        this.#watched.set(key, { until: now + WATCH_MS, next: now + LOOK_EVERY_MS, pause: LOOK_EVERY_MS });
        queue.push({ name: this.name, key, data: data.toString("base64") });
      } else if (watch.until <= now) this.#watched.delete(key);
      else {
        watch.pause = Math.min(watch.pause * 2, LOOK_AT_LEAST_EVERY_MS);
        watch.next = now + watch.pause;
      }
    }
    if (!this.#watched.size) watchedMaps.delete(this);
  }

  /** Another copy's change, or the stored state. */
  take(key: string, data: string | null, stored = false): void {
    if (stored && this.#newer?.has(key)) return;
    if (!stored) this.#newer?.add(key);
    if (data === null) { super.delete(key); this.#known.delete(key); this.#watched.delete(key); }
    else {
      const bytes = Buffer.from(data, "base64");
      super.set(key, adopt(super.get(key), deserialize(bytes)) as V);
      this.#known.set(key, digest(bytes));
    }
    try { this.options.taken?.(key); } catch (error) { logger.error({ err: error, map: this.name }, "[SharedMap] A change of another copy could not be followed"); }
  }

  async load(from: Storage): Promise<void> {
    if (this.options.stored === false) return;
    this.#newer = new Set(this.#watched.keys()); // what was only held gives way to the stored state
    const oldest = Date.now() - (this.options.keepDays ?? 90) * 86_400_000;
    try {
      for await (const [key, text] of from.read(this.name)) {
        const entry = open(text, this.options.secret);
        if (!entry || entry.at < oldest) { void from.remove(this.name, key).catch(() => {}); continue; }
        this.take(key, entry.data, true);
      }
    } finally { this.#newer = null; }
  }
}

// ── What is kept in storage: "<changed at> <data>", or encrypted ─────────────
function key(): Buffer {
  const secret = process.env.TOKEN_ENCRYPTION_KEY;
  if (!secret) throw new Error("TOKEN_ENCRYPTION_KEY is missing");
  return createHash("sha256").update(`shared-map:${secret}`).digest();
}
export function seal(data: string, secret = false, at = Date.now()): string {
  if (!secret) return `${at} ${data}`;
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key(), iv);
  const body = Buffer.concat([cipher.update(data, "base64"), cipher.final()]);
  return `${at} ${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64")}`;
}
export function open(text: string, secret = false): { at: number; data: string } | null {
  const space = text.indexOf(" "), at = Number(text.slice(0, space));
  if (space < 1 || !Number.isFinite(at)) return null;
  const rest = text.slice(space + 1);
  if (!secret) return { at, data: rest };
  try {
    const all = Buffer.from(rest, "base64"), decipher = createDecipheriv("aes-256-gcm", key(), all.subarray(0, 12));
    decipher.setAuthTag(all.subarray(12, 28));
    return { at, data: Buffer.concat([decipher.update(all.subarray(28)), decipher.final()]).toString("base64") };
  } catch { return null; }
}

// ── Sending ──────────────────────────────────────────────────────────────────
const within = <T>(work: Promise<T>, ms: number) => {
  let timer: NodeJS.Timeout;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms); })])
    .finally(() => clearTimeout(timer));
};
let complainedAt = 0;
const complain = (error: unknown, what: string) => {
  if (Date.now() - complainedAt < 30_000) return;
  complainedAt = Date.now();
  logger.warn({ err: error }, `[SharedMap] ${what}`);
};

/** Passes the queue on, once for everything that comes up at the same moment. */
function sendQueue(): Promise<void> {
  return nextBatch ??= new Promise((resolve) => setImmediate(() => {
    nextBatch = null;
    const changes = [...new Map(queue.map((change) => [`${change.name}\n${change.key}`, change])).entries()];
    queue = [];
    if (!changes.length) { resolve(); return; }
    // Messages to the other copies arrive in the order in which they are sent.
    const told = channel && within(channel.tell(changes.map(([, change]) => change)), LONGEST_WAIT_MS).catch((error) => complain(error, "Another copy of the app did not confirm a change in time"));
    const all = changes.map(([id, { name, key: entry, data }]) => {
      const { options } = maps.get(name)!;
      const keep = async () => { if (storage && options.stored !== false) await (data === null ? storage.remove(name, entry) : storage.write(name, entry, seal(data, options.secret))); };
      // Storage has to get the changes of one value one after another as well.
      const kept = (underWay.get(id) ?? Promise.resolve()).then(() => within(keep(), LONGEST_WAIT_MS))
        .catch((error) => complain(error, "Storage did not take a change over; it is kept in the running copies only"));
      const done: Promise<void> = Promise.all([told, kept]).then(() => { if (underWay.get(id) === done) underWay.delete(id); });
      underWay.set(id, done);
      return done;
    });
    void Promise.all(all).then(() => resolve());
  }));
}

/** Finds all changes and passes them on. Resolves once every copy has them. Never rejects. */
export async function flushSharedMaps(): Promise<void> {
  for (const map of [...watchedMaps]) map.look(map.watching());
  if (queue.length || nextBatch) await sendQueue();
  await Promise.all(underWay.values());
}

/** What this visit has changed is on its way everywhere: the promise to wait for, or null. */
function changesOf({ touched }: Visit): Promise<unknown> | null {
  if (!touched.size) return null;
  for (const [map, keys] of touched) map.look(keys);
  const mine = [...touched].flatMap(([map, keys]) => [...keys].map((key) => `${map.name}\n${key}`));
  if (queue.length) {
    const queued = new Set(queue.map(({ name, key }) => `${name}\n${key}`));
    if (mine.some((id) => queued.has(id))) return sendQueue().then(() => {});
  }
  const waits = mine.flatMap((id) => underWay.get(id) ?? []);
  return waits.length ? Promise.all(waits) : null;
}

/** Holds a visitor's answer back until every copy knows what this visit has changed. */
export function sharedMapsMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const visit: Visit = { touched: new Map() }, end = res.end;
    // Uploads are read by a parser that loses track of whose visit it is.
    const upload = String(req.headers["content-type"]).startsWith("multipart/");
    res.end = function (this: Response, ...args: any[]) {
      res.end = end;
      const wait = upload ? flushSharedMaps() : changesOf(visit);
      visit.answered = true;
      visit.touched.clear();
      if (!wait) return end.apply(this, args as any);
      void wait.then(() => end.apply(this, args as any));
      return this;
    } as typeof res.end;
    visits.run(visit, next);
  };
}

/** Looks for what running work has changed in the meantime, a few milliseconds at a time. */
function lookAround(): void {
  const stopAt = performance.now() + LOOK_FOR_MS;
  for (const map of [...watchedMaps]) {
    // Whoever is last now is first the next time.
    watchedMaps.delete(map);
    watchedMaps.add(map);
    map.look(undefined, Date.now(), stopAt);
    if (performance.now() > stopAt) break;
  }
  if (queue.length) void sendQueue();
}

const waiting = new Map<number, () => void>();
let count = 0;
/** The way to the other copies: through the cluster primary (relaySharedMaps). */
function clusterChannel(): Channel | null {
  if (typeof process.send !== "function" || process.env.CLUSTER_WORKER_ID === undefined) return null;
  process.on("message", (message: any) => {
    if (message?.type === "shared:apply") {
      for (const { name, key: id, data } of message.changes as Change[]) maps.get(name)?.take(id, data);
      process.send?.({ type: "shared:applied", from: message.from, id: message.id });
    } else if (message?.type === "shared:done") { waiting.get(message.id)?.(); waiting.delete(message.id); }
  });
  process.send({ type: "shared:hello" });
  return {
    tell: (changes) => new Promise((resolve, reject) => {
      const id = ++count;
      waiting.set(id, resolve);
      setTimeout(() => waiting.delete(id), LONGEST_WAIT_MS * 2).unref();
      process.send!({ type: "shared:changes", id, changes }, (error: Error | null) => { if (error) { waiting.delete(id); reject(error); } });
    }),
  };
}

let started: Promise<void> | null = null;
/** Connects all maps. Resolves when the stored state is there, at the latest after `ms`. */
export function startSharedMaps(from: Storage, { ms = 15_000, through = clusterChannel() }: { ms?: number; through?: Channel | null } = {}): Promise<void> {
  return started ??= (async () => {
    channel = through;
    storage = from; // whatever changes from now on is kept
    setInterval(lookAround, LOOK_EVERY_MS).unref();
    await within(Promise.all([...maps.values()].map((map) => map.load(from))), ms)
      .catch((error) => logger.error({ err: error }, "[SharedMap] The stored state could not be read; starting without it"));
  })();
}

/** The app's storage. Each map is one hash in it. */
export function pdimMapStorage(client: { hkeys(name: string): Promise<string[]>; hmget(name: string, ...keys: string[]): Promise<(string | null)[]>; hset(name: string, key: string, value: string): Promise<unknown>; hdel(name: string, key: string): Promise<unknown> }): Storage {
  const hash = (name: string) => `shared-map:${name}`;
  return {
    async *read(name) {
      const keys = await client.hkeys(hash(name));
      for (let at = 0; at < keys.length; at += 100) {
        const some = keys.slice(at, at + 100), values = await client.hmget(hash(name), ...some);
        for (const [index, id] of some.entries()) if (values[index]) yield [id, values[index] as string];
      }
    },
    write: (name, id, text) => client.hset(hash(name), id, text),
    remove: (name, id) => client.hdel(hash(name), id),
  };
}

/** For tests: how one copy sees itself. */
export const sharedMapNames = () => [...maps.keys()];
