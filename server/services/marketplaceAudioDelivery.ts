const AUDIO_CONTENT_TYPES: Record<string, string> = {
  ".aac": "audio/aac",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
  ".caf": "audio/x-caf",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".mp4": "audio/mp4",
  ".oga": "audio/ogg",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".wav": "audio/wav",
  ".webm": "audio/webm",
};

export function getMarketplaceAudioContentType(fileKey: string): string {
  const extension = fileKey.match(/\.[^./]+$/)?.[0]?.toLowerCase() ?? "";
  return AUDIO_CONTENT_TYPES[extension] ?? "application/octet-stream";
}

export type MarketplaceAudioRange =
  | { valid: true; start: number; end: number }
  | { valid: false };

/** Parse one RFC 7233 byte range, including open-ended and suffix ranges. */
export function parseMarketplaceAudioRange(
  range: string,
  fileSize: number,
): MarketplaceAudioRange {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || fileSize <= 0) return { valid: false };

  const [, startPart, endPart] = match;
  if (!startPart && !endPart) return { valid: false };

  if (!startPart) {
    const suffixLength = Number(endPart);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { valid: false };
    }
    return {
      valid: true,
      start: Math.max(0, fileSize - suffixLength),
      end: fileSize - 1,
    };
  }

  const start = Number(startPart);
  const requestedEnd = endPart ? Number(endPart) : fileSize - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start >= fileSize ||
    start > requestedEnd
  ) {
    return { valid: false };
  }
  return { valid: true, start, end: Math.min(requestedEnd, fileSize - 1) };
}
