function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyText(value: unknown): string | null {
  const parts = Array.isArray(value) ? value : [value];
  const text = parts
    .filter((part): part is string => typeof part === "string")
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n\n");
  return text || null;
}

function copyFromPayload(value: unknown): string | null {
  if (!isRecord(value) || ("error" in value && value.error)) return null;

  const caption = nonEmptyText(value.caption) ?? nonEmptyText(value.content);
  if (caption) return caption;

  const structuredCopy = [value.hook, value.body, value.cta]
    .map(nonEmptyText)
    .filter((part): part is string => part !== null)
    .join("\n\n");
  return structuredCopy || null;
}

export function extractGeneratedSocialCopy(value: unknown): string | null {
  const directText = nonEmptyText(value);
  if (directText) return directText;
  if (!isRecord(value) || ("error" in value && value.error)) return null;

  if ("success" in value) {
    if (value.success !== true) return null;
    return copyFromPayload(value.data);
  }

  return copyFromPayload(value);
}
