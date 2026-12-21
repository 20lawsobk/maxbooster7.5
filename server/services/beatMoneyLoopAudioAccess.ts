export interface BeatMoneyLoopAudioViewer {
  ownerId: string;
  viewerId?: string;
  viewerRole?: string;
  hasCompletedPurchase?: boolean;
}

/** A source WAV is available only to its owner, an admin, or a completed buyer. */
export function canAccessBeatMoneyLoopSourceAudio(
  viewer: BeatMoneyLoopAudioViewer,
): boolean {
  return (
    viewer.viewerId === viewer.ownerId ||
    viewer.viewerRole === "admin" ||
    viewer.hasCompletedPurchase === true
  );
}

const MARKETPLACE_AUDIO_PREFIX = "/api/marketplace/audio/";

/**
 * Convert a Marketplace audio URL to its canonical file identity. Hosts,
 * query strings, fragments, and percent-encoded path separators do not change
 * which stored file the URL addresses.
 */
export function getMarketplaceAudioFileKey(
  audioUrl: string | null | undefined,
): string | null {
  if (!audioUrl || typeof audioUrl !== "string") return null;
  try {
    const pathname = new URL(audioUrl, "https://marketplace.invalid").pathname;
    if (!pathname.startsWith(MARKETPLACE_AUDIO_PREFIX)) return null;
    const encodedKey = pathname.slice(MARKETPLACE_AUDIO_PREFIX.length);
    const key = decodeURIComponent(encodedKey);
    if (
      !key ||
      key.startsWith("/") ||
      key.includes("\0") ||
      key.split("/").some((segment) => segment === "." || segment === "..")
    ) {
      return null;
    }
    return key;
  } catch {
    return null;
  }
}

function normalizeAudioReference(audioUrl: string): string | null {
  try {
    const parsed = new URL(audioUrl, "https://marketplace.invalid");
    const key = getMarketplaceAudioFileKey(audioUrl);
    if (key !== null) return `marketplace-audio:${key}`;
    parsed.search = "";
    parsed.hash = "";
    // A different origin or signed query string is not proof that a protected
    // master differs from its proposed public preview. Fail closed on matching
    // paths, even if that occasionally hides a genuinely separate CDN file.
    return `audio-path:${parsed.pathname}`;
  } catch {
    return null;
  }
}

/**
 * Old records may have stored the full source URL as their preview URL. Such a
 * URL is never a public preview; fail closed instead of returning the source.
 */
export function getDistinctBeatMoneyLoopPreviewUrl(
  source: unknown,
  audioUrl: string | null | undefined,
  previewUrl: string | null | undefined,
): string | null {
  if (!previewUrl) return null;
  if (
    source === "beat-money-loop" &&
    audioUrl &&
    normalizeAudioReference(previewUrl) === normalizeAudioReference(audioUrl)
  ) {
    return null;
  }
  return previewUrl;
}
