/**
 * An append-only log file that can neither fill the disk nor stop the app.
 * At `maxBytes` the file becomes `<name>.1` (older ones move up to `.keep`).
 * When it cannot be written, lines go to stdout and the file is tried again later.
 */
import { createWriteStream, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync, type WriteStream } from "node:fs";
import { dirname } from "node:path";

const TRY_AGAIN_AFTER_MS = 60_000;

export class BoundedLog {
  private stream: WriteStream | null = null;
  private size = 0;
  private brokenUntil = 0;

  constructor(
    private readonly file: string,
    private readonly maxBytes = 50 * 1024 * 1024,
    private readonly keep = 3,
    private readonly fallback: (line: string) => void = (line) => { process.stdout.write(line); },
    private readonly now: () => number = Date.now,
  ) {}

  write(line: string): void {
    const bytes = Buffer.byteLength(line);
    if (this.stream && this.size > 0 && this.size + bytes > this.maxBytes) this.rotate();
    const stream = this.stream ?? this.open();
    if (!stream) { this.fallback(line); return; }
    this.size += bytes;
    stream.write(line);
  }

  private open(): WriteStream | null {
    if (this.now() < this.brokenUntil) return null;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      this.size = existsSync(this.file) ? statSync(this.file).size : 0;
      if (this.size >= this.maxBytes) { this.shift(); this.size = 0; }
      const stream = createWriteStream(this.file, { fd: openSync(this.file, "a") });
      // Without this listener a full disk would end the whole process.
      stream.on("error", (error) => {
        if (this.stream !== stream) return;
        this.stream = null;
        this.brokenUntil = this.now() + TRY_AGAIN_AFTER_MS;
        console.error(`[BoundedLog] ${this.file} cannot be written (${error.message}); using stdout for now`);
      });
      this.stream = stream;
      return stream;
    } catch (error) {
      this.brokenUntil = this.now() + TRY_AGAIN_AFTER_MS;
      console.error(`[BoundedLog] ${this.file} cannot be opened (${(error as Error).message}); using stdout for now`);
      return null;
    }
  }

  private rotate(): void {
    this.stream?.end();
    this.stream = null;
    try { this.shift(); } catch { /* the next open() reports it */ }
  }

  private shift(): void {
    rmSync(`${this.file}.${this.keep}`, { force: true });
    for (let index = this.keep - 1; index >= 1; index--) {
      if (existsSync(`${this.file}.${index}`)) renameSync(`${this.file}.${index}`, `${this.file}.${index + 1}`);
    }
    renameSync(this.file, `${this.file}.1`);
  }
}
