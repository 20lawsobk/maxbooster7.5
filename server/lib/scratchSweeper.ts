/**
 * Work files are removed when a job ends. A job that was cut off (restart, crash)
 * leaves them behind, and a server that runs for months would slowly fill its
 * disk until nothing can be saved any more. Only names that this app creates for
 * scratch work are touched; caches and other programs' files are not.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { logger } from "../logger.js";

const SCRATCH = /^(?:tts|vo|pause|concat|mb_audio|mb_image|render_mix|render_final|audio_src|waveform|converted|mix|track|pitch|beat_analysis|beat_autotag|ddex_art|fp_check|fp_gen|distribution|diffusion|stem_export|audio_sep)_|^(?:generic-export|generated-verify|labelgrid|beat-money-loop|studio-comp|pdim-bucket-export|pdim-operator-recovery|fabric-media|zstd-train)-/;
const HOUR = 60 * 60_000;
export const LOW_DISK_BYTES = 1024 ** 3;

export async function sweepScratch(options: { folder?: string; now?: number; freeBytes?: number } = {}): Promise<number> {
  const folder = options.folder ?? os.tmpdir();
  const now = options.now ?? Date.now();
  const disk = await fs.statfs(folder);
  const free: number = options.freeBytes ?? disk.bavail * disk.bsize;
  const low = free < LOW_DISK_BYTES;
  // No job runs for a day; when space is short, two hours have to do.
  const maxAge = low ? 2 * HOUR : 24 * HOUR;
  let removed = 0;
  for (const name of await fs.readdir(folder)) {
    if (!SCRATCH.test(name)) continue;
    const file = path.join(folder, name);
    try {
      if (now - (await fs.lstat(file)).mtimeMs < maxAge) continue;
      await fs.rm(file, { recursive: true, force: true });
      removed++;
    } catch { /* gone already, or still in use */ }
  }
  if (removed) logger.info(`[Scratch] Removed ${removed} leftover work file(s)`);
  if (low) logger.error(`[Scratch] Only ${Math.round(free / 1024 ** 2)} MB of disk space is left`);
  return removed;
}

export function startScratchSweeper(): void {
  const sweep = () => void sweepScratch().catch((err) => logger.warn({ err }, "[Scratch] Sweep failed"));
  setTimeout(sweep, 5 * 60_000).unref();
  setInterval(sweep, HOUR).unref();
}
