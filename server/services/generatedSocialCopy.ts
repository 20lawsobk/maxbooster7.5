export function extractGeneratedSocialCopy(value: unknown): string | null {
  const candidate =
    typeof value === "string"
      ? value
      : value && typeof value === "object" && "content" in value
        ? value.content
        : null;

  if (typeof candidate !== "string") return null;
  const text = candidate.trim();
  return text.length > 0 ? text : null;
}
