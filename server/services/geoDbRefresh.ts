/**
 * Max Booster — keeps the GeoIP database in place and fresh.
 *
 * The database is a file, kept out of the source code, so every new copy of
 * the app starts without one. It used to be fetched only on the 1st of each
 * month: a copy published on the 2nd had no locations for four weeks, and lost
 * them again at the next publish. Now it is fetched as soon as the app finds
 * it missing or old, and looked at again every hour.
 *
 * Every machine keeps its own file, so this is not left to one leader; a lock
 * file keeps two processes on one machine from fetching at once. A download is
 * opened and asked a question before it replaces the file in use, so a broken
 * one never does. Any failure leaves the database as it was, and DNS answers
 * with the default address meanwhile.
 *
 * Needs GEODNS_ENABLED=true, MAXMIND_ACCOUNT_ID and MAXMIND_LICENSE_KEY.
 * scripts/download-geodb.sh does the same by hand.
 */
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import cron from "../lib/cronScheduler.js";
import { logger } from "../logger.js";
import { geoDbPaths, geoDnsEnabled, openGeoDb, reloadGeoReader } from "./geoDns.js";

const DAY_MS = 86_400_000;
const REFRESH_AFTER_DAYS = 30;
/** MaxMind allows 30 downloads a day: after a failure, wait before asking again. */
const RETRY_AFTER_MS = 6 * 60 * 60_000;
const LOCK_IS_STALE_MS = 10 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 2 * 60_000;
const LARGEST_DOWNLOAD = 128 * 1024 * 1024;
const LARGEST_UNPACKED = 512 * 1024 * 1024;

/** The first .mmdb file in a tar archive, or null. */
export function mmdbInTar(tar: Buffer): Buffer | null {
  let at = 0;
  while (at + 512 <= tar.length && tar[at] !== 0) {
    const text = (from: number, length: number) =>
      tar.toString("latin1", at + from, at + from + length).replace(/\0.*$/s, "").trim();
    const size = Number.parseInt(text(124, 12), 8);
    if (!Number.isSafeInteger(size) || size < 0) return null;
    const start = at + 512;
    if (start + size > tar.length) return null; // cut off
    const type = tar[at + 156];
    if ((type === 0x30 || type === 0) && text(0, 100).endsWith(".mmdb")) return tar.subarray(start, start + size);
    at = start + Math.ceil(size / 512) * 512;
  }
  return null;
}

export type GeoDbOutcome = "off" | "no-keys" | "fresh" | "busy" | "waiting" | "updated" | "failed";

export interface GeoDbWorld {
  env: NodeJS.ProcessEnv;
  enabled: () => boolean;
  /** Where the file may live, best first. */
  paths: () => string[];
  fetch: typeof fetch;
  /** Opens a database file and proves that it answers; throws when it does not. */
  prove: (file: string) => Promise<void>;
  reload: () => Promise<boolean>;
  now: () => number;
}

const realWorld: GeoDbWorld = {
  env: process.env,
  enabled: geoDnsEnabled,
  paths: geoDbPaths,
  fetch: (...given) => fetch(...given),
  prove: async (file) => {
    const reader = await openGeoDb(file);
    if (!reader.get("8.8.8.8")) throw new Error("the downloaded database does not know a well-known address");
  },
  reload: reloadGeoReader,
  now: Date.now,
};

let failedAt = Number.NEGATIVE_INFINITY;

/** The first folder that can be written to, or null. */
function writableTarget(paths: string[]): string | null {
  for (const file of paths) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.accessSync(path.dirname(file), fs.constants.W_OK);
      return file;
    } catch {
      /* try the next one */
    }
  }
  return null;
}

function modifiedAt(file: string): number | null {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size > 0 ? stat.mtimeMs : null;
  } catch {
    return null;
  }
}

function takeLock(lock: string, now: number): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
      const since = modifiedAt(lock);
      if (since !== null && now - since < LOCK_IS_STALE_MS) return false;
      fs.rmSync(lock, { force: true }); // left by a process that was cut off
    }
  }
  return false;
}

/** Fetches the database when it is missing or old. Never throws. */
export async function ensureGeoDb(given: Partial<GeoDbWorld> = {}): Promise<GeoDbOutcome> {
  const world = { ...realWorld, ...given };
  if (!world.enabled()) return "off";
  const now = world.now();
  const paths = world.paths();
  const newest = Math.max(...paths.map((file) => modifiedAt(file) ?? Number.NEGATIVE_INFINITY));
  if (now - newest < REFRESH_AFTER_DAYS * DAY_MS) return "fresh";

  const account = world.env.MAXMIND_ACCOUNT_ID?.trim();
  const key = world.env.MAXMIND_LICENSE_KEY?.trim();
  if (!account || !key) {
    logger.warn("[GeoDNS] The location database is missing or old, and MAXMIND_ACCOUNT_ID / MAXMIND_LICENSE_KEY are not set: every visitor gets the default address");
    return "no-keys";
  }
  if (now - failedAt < RETRY_AFTER_MS) return "waiting";

  const target = writableTarget(paths);
  if (!target) {
    failedAt = now;
    logger.warn("[GeoDNS] No folder for the location database can be written to");
    return "failed";
  }
  const lock = `${target}.lock`;
  if (!takeLock(lock, now)) return "busy";
  const fresh = `${target}.${process.pid}.new`;
  try {
    const edition = path.basename(target, ".mmdb");
    const reply = await world.fetch(
      `https://download.maxmind.com/geoip/databases/${encodeURIComponent(edition)}/download?suffix=tar.gz`,
      {
        headers: { authorization: `Basic ${Buffer.from(`${account}:${key}`).toString("base64")}` },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      },
    );
    if (!reply.ok) {
      await reply.body?.cancel().catch(() => undefined);
      throw new Error(reply.status === 401 || reply.status === 403
        ? `MaxMind refused the saved account ID or license key (status ${reply.status})`
        : `MaxMind answered with status ${reply.status}`);
    }
    if (Number(reply.headers.get("content-length") ?? 0) > LARGEST_DOWNLOAD) throw new Error("the download is far too large");
    const packed = Buffer.from(await reply.arrayBuffer());
    const database = mmdbInTar(await promisify(gunzip)(packed, { maxOutputLength: LARGEST_UNPACKED }));
    if (!database?.length) throw new Error("the download holds no database");
    await fs.promises.writeFile(fresh, database);
    await world.prove(fresh);
    await fs.promises.rename(fresh, target); // in one step: a reader sees the old file or the new one
    failedAt = Number.NEGATIVE_INFINITY;
    await world.reload();
    logger.info(`[GeoDNS] Location database updated (${Math.round(database.length / 1024)} KB)`);
    return "updated";
  } catch (error) {
    failedAt = now;
    logger.warn({ err: (error as Error).message }, "[GeoDNS] Could not update the location database; trying again in 6 hours");
    return "failed";
  } finally {
    fs.rmSync(fresh, { force: true });
    fs.rmSync(lock, { force: true });
  }
}

/** Looks now, then every hour. Call once per machine at start-up; waits for nothing. */
export function startGeoDbRefreshCron(): void {
  if (!geoDnsEnabled()) return;
  void ensureGeoDb();
  cron.schedule("15 * * * *", () => { void ensureGeoDb(); }, { timezone: "UTC" });
  logger.info("[GeoDNS] Location database is checked at start-up and every hour");
}
