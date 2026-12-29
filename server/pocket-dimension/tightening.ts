/**
 * Makes stored files smaller after the visitor has long got an answer.
 *
 * An upload is saved in the quickest way. A few seconds later its pieces are
 * packed once more with all lossless layers and replace the first version. That
 * happens piece by piece and only with a small part of one core, because a song
 * takes several seconds of work. If the app stops in between, the first version
 * stays, which is just as complete.
 */
import { encodeContainer } from "./fabric/compression/ContainerFormat.js";
import { packLayers } from "./fabric/compression/LayerStack.js";
import { logger } from "../logger.js";

/** Below this the gain is not worth the work. */
export const WORTH_TIGHTENING = 64 * 1024;
const WAIT_MS = 5_000;
const MOST_WAITING = 1_000;
const PACE = 0.25;

const waiting: Array<() => Promise<unknown>> = [];
let working: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

export function tightenLater(work: () => Promise<unknown>): void {
  if (waiting.length >= MOST_WAITING) return; // it only stays larger
  waiting.push(work);
  if (timer || working) return;
  timer = setTimeout(() => { timer = null; void tightenNow(); }, WAIT_MS);
  timer.unref?.();
}

/** Works off what is waiting. Resolves when nothing is left. */
export function tightenNow(): Promise<void> {
  return working ??= (async () => {
    for (let work = waiting.shift(); work; work = waiting.shift()) {
      try { await work(); } catch (error) { logger.warn({ err: error }, "[Storage] A stored file could not be made smaller; it stays as it is"); }
    }
  })().finally(() => { working = null; });
}

/** The stronger version of a piece, or null when it is hardly smaller than the present one. */
export async function tighter(original: Buffer, presentSize: number, pace = PACE): Promise<Buffer | null> {
  const packed = encodeContainer({ profile: "lossless-max-dedup", contentClass: "unknown", codec: "layers", isDelta: false,
    originalBytes: original.length }, await packLayers(original, { pace }));
  return packed.length < presentSize * 0.98 ? packed : null;
}
