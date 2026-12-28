import fs from "node:fs";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";

/**
 * The built pages' files (scripts, styles, images), answered from memory.
 *
 * They are the same for everybody and never change while the app runs, so a
 * visitor costs no disk access and no compression. The list of files is read
 * once; nothing outside it can be asked for. Whatever cannot be answered here
 * (part of a file, a file that is too large or cannot be read) is left to the
 * ordinary file handler.
 */
const TYPES: Record<string, string> = {
  ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8", ".xml": "application/xml; charset=utf-8", ".txt": "text/plain; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".woff": "font/woff",
};
const TEXT = new Set([".js", ".css", ".json", ".svg", ".xml", ".txt"]);
const LARGEST = 4 * 1024 * 1024;
const TOTAL = 64 * 1024 * 1024;

interface Asset { file: string; type: string; cacheControl: string; encodings: string[]; text: boolean }

/** Vite puts a fingerprint of the content into the name, so these never change. */
const FINGERPRINT = /\/assets\/[^/]*-[A-Za-z0-9_-]{6,16}\.(js|css|woff2?|ttf|eot|svg|png|jpe?g|webp|gif|avif)$/;

export function assetCacheControl(name: string): string {
  if (name.endsWith(".html")) return "no-cache, no-store, must-revalidate";
  if (FINGERPRINT.test(name)) return "public, max-age=31536000, immutable";
  if (/\.(js|css)$/.test(name)) return "public, max-age=3600, must-revalidate";
  if (/\.(woff2?|ttf|eot)$/.test(name)) return "public, max-age=604800";
  return "public, max-age=86400";
}

export function assetMemory(root: string) {
  const assets = new Map<string, Asset>();
  const names = new Set(fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `/${path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/")}`));
  for (const name of names) {
    const extension = path.extname(name).toLowerCase();
    if (!TYPES[extension] || name.split("/").some((part) => part.startsWith("."))) continue;
    assets.set(name, {
      file: path.join(root, name), type: TYPES[extension], cacheControl: assetCacheControl(name), text: TEXT.has(extension),
      encodings: [["br", ".br"], ["gzip", ".gz"]].filter(([, ending]) => names.has(name + ending)).map(([encoding]) => encoding),
    });
  }

  const memory = new Map<string, Promise<{ body: Buffer; etag: string } | null>>();
  let used = 0;
  const load = (file: string) => {
    let entry = memory.get(file);
    if (entry) {
      memory.delete(file); // the most recently used goes to the end
      memory.set(file, entry);
      return entry;
    }
    entry = (async () => {
      const { size, mtimeMs } = await fs.promises.stat(file);
      if (size > LARGEST) return null;
      const body = await fs.promises.readFile(file);
      used += body.length;
      for (const oldest of memory.keys()) {
        if (used <= TOTAL || oldest === file) break;
        used -= (await memory.get(oldest))?.body.length ?? 0;
        memory.delete(oldest);
      }
      return { body, etag: `"${size.toString(36)}-${Math.round(mtimeMs).toString(36)}"` };
    })();
    memory.set(file, entry);
    entry.catch(() => memory.delete(file)); // try again next time
    return entry;
  };

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const asset = req.method === "GET" || req.method === "HEAD" ? assets.get(req.path) : undefined;
    if (!asset || req.headers.range) return next();
    const accepted = String(req.headers["accept-encoding"] ?? "");
    const encoding = asset.encodings.find((name) => accepted.includes(name));
    // Text without a compressed copy goes through the ordinary handler, which compresses it.
    if (!encoding && asset.text && /\b(br|gzip)\b/.test(accepted)) return next();
    let found;
    try { found = await load(asset.file + (encoding === "br" ? ".br" : encoding === "gzip" ? ".gz" : "")); } catch { found = null; }
    if (!found) return next();
    res.setHeader("Content-Type", asset.type);
    res.setHeader("Cache-Control", asset.cacheControl);
    res.setHeader("Vary", "Accept-Encoding");
    res.setHeader("ETag", found.etag);
    if (encoding) res.setHeader("Content-Encoding", encoding);
    if (req.headers["if-none-match"] === found.etag) { res.status(304).end(); return; }
    res.setHeader("Content-Length", found.body.length);
    res.status(200).end(req.method === "HEAD" ? undefined : found.body);
  };
}
