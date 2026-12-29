/**
 * Sends a stored song, video or download piece by piece.
 *
 * The storage is a tree of packed pieces, so nothing has to be unpacked as a
 * whole: whoever skips to the last minute of a song gets just that piece. A copy
 * of the app holds one piece per listener instead of one song per listener.
 */
import type { Request, Response } from "express";
import { logger } from "../logger.js";
import { parseMarketplaceAudioRange } from "../services/marketplaceAudioDelivery.js";

export interface StoredFile {
  size: number;
  /** The bytes from `start` up to, but not including, `end`. */
  pieces(start?: number, end?: number): AsyncIterable<Buffer>;
}

/** What a player gets per request. It asks for more long before it runs out. */
export const PLAYER_PART_BYTES = 4 * 1024 * 1024;

const roomFor = (res: Response) => new Promise<void>((resolve) => {
  const go = () => { res.off("drain", go); res.off("close", go); resolve(); };
  res.on("drain", go);
  res.on("close", go);
});

/**
 * Fails before anything was sent or any header set when the first piece cannot
 * be read, so the caller can still try elsewhere or answer with an error.
 */
export async function sendStored(req: Request, res: Response, file: StoredFile, headers: Record<string, string>): Promise<void> {
  const { size } = file;
  let start = 0, end = size;
  const range = req.headers.range;
  if (range) {
    const wanted = parseMarketplaceAudioRange(range, size);
    if (!wanted.valid) {
      res.setHeader("Content-Range", `bytes */${size}`);
      res.status(416).json({ error: "Requested range not satisfiable" });
      return;
    }
    start = wanted.start;
    end = wanted.end + 1;
    // A player asks for "everything from here" and then stops reading for minutes,
    // which would keep a piece in memory for as long as the song plays.
    if (/^bytes=\d+-$/.test(range) && ["audio", "video"].includes(String(req.headers["sec-fetch-dest"]))) {
      end = Math.min(end, (Math.floor(start / PLAYER_PART_BYTES) + 1) * PLAYER_PART_BYTES);
    }
  }
  const pieces = file.pieces(start, end)[Symbol.asyncIterator]();
  try {
    let piece = req.method === "HEAD" || start === end ? null : await pieces.next();
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    res.setHeader("Accept-Ranges", "bytes");
    if (range) {
      res.status(206);
      res.setHeader("Content-Range", `bytes ${start}-${end - 1}/${size}`);
      // Packing a part again on the way would make these numbers wrong.
      const cache = res.getHeader("Cache-Control");
      res.setHeader("Cache-Control", cache ? `${cache}, no-transform` : "no-transform");
    }
    res.setHeader("Content-Length", end - start);
    try {
      let sent = 0;
      for (; piece && !piece.done && !res.destroyed; piece = await pieces.next()) {
        sent += piece.value.length;
        if (!res.write(piece.value) && !res.destroyed) await roomFor(res);
      }
      if (res.destroyed) return;
      if (piece && sent !== end - start) throw new Error(`only ${sent} of ${end - start} bytes are there`);
      res.end();
    } catch (error) {
      // Too late for an error page. A broken connection makes the browser ask again.
      logger.warn({ err: error }, "[Storage] A file could not be sent to the end");
      res.destroy();
    }
  } finally {
    await pieces.return?.();
  }
}
