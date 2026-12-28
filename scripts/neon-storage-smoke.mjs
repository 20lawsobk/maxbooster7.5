import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

const envPath = [".env.local", ".env"]
  .map((name) => path.resolve(name))
  .find((candidate) => existsSync(candidate));
if (!envPath) throw new Error("Missing .env.local or .env; run `neon env pull` first.");
dotenv.config({ path: envPath, override: true, quiet: true });

try {
  const { getNeonUploads } = await import("../server/services/neonFiles.ts");
  const files = getNeonUploads();
  const content = "Neon Files SDK upload and read-back verification.\n";
  const key = `smoke-tests/neon-files-sdk-${randomUUID()}.txt`;

  await files.upload(key, content, { contentType: "text/plain; charset=utf-8" });

  const listing = await files.list({ prefix: key, limit: 10 });
  if (!listing.items.some((item) => item.key === key)) {
    throw new Error("The uploaded object was not returned by the bucket listing.");
  }

  const downloaded = await files.download(key);
  const readBack = await downloaded.text();
  if (readBack !== content) {
    throw new Error("The downloaded object did not match the uploaded text.");
  }

  console.log(`uploaded: ${key}`);
  console.log("listed: yes");
  console.log("read-back: yes");
  console.log("contents:");
  process.stdout.write(readBack);
} catch (error) {
  const status = error?.$metadata?.httpStatusCode;
  console.error(
    `Neon storage smoke failed: ${error?.name ?? "Error"}${status ? ` (HTTP ${status})` : ""}`,
  );
  process.exitCode = 1;
}
