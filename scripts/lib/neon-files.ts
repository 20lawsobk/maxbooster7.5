import { Files } from "files-sdk";
import { neon } from "files-sdk/neon";

const REQUIRED_STORAGE_ENV = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_ENDPOINT_URL_S3",
  "AWS_REGION",
] as const;

let uploads: Files | undefined;

export function getNeonUploads(): Files {
  const missing = REQUIRED_STORAGE_ENV.filter((name) => !process.env[name]?.trim());
  if (missing.length) {
    throw new Error(`Neon uploads storage is not configured: ${missing.join(", ")}`);
  }

  uploads ??= new Files({ adapter: neon({ bucket: "uploads" }) });
  return uploads;
}
