const MARKETPLACE_AUDIO_ROUTE = "/api/marketplace/audio/";

const FORMAT_BY_EXTENSION: Record<string, string[]> = {
  ".aac": ["aac"],
  // Howler does not register AIFF itself. This format hint lets its HTML5
  // backend defer the actual format decision to the browser's audio decoder,
  // which receives the accurate audio/aiff response header from the server.
  ".aif": ["mp3"],
  ".aiff": ["mp3"],
  ".caf": ["caf"],
  ".flac": ["flac"],
  ".m4a": ["m4a"],
  ".mp3": ["mp3"],
  ".mp4": ["mp4"],
  ".oga": ["ogg"],
  ".ogg": ["ogg"],
  ".opus": ["opus"],
  ".wav": ["wav"],
  ".webm": ["webm"],
};

export interface MarketplaceAudioSource {
  url: string;
  formats?: string[];
}

export interface MarketplaceAudioLoadFailureActions {
  cleanupPlayer(): void;
  reportError(error: unknown): void;
  showUnavailable(): void;
  setIsPlaying(beatId: null): void;
  setIsLoadingAudio(isLoading: false): void;
  setShowPreviewPlayer(show: false): void;
}

/** Keep player state consistent when a preview request or decoder fails. */
export function handleMarketplaceAudioLoadFailure(
  error: unknown,
  actions: MarketplaceAudioLoadFailureActions,
): void {
  actions.cleanupPlayer();
  actions.reportError(error);
  actions.showUnavailable();
  actions.setIsPlaying(null);
  actions.setIsLoadingAudio(false);
  actions.setShowPreviewPlayer(false);
}

export function selectMarketplacePreviewUrl(
  beatUrl: string | undefined,
  beat:
    | { previewUrl?: string | null; audioUrl?: string | null; fullUrl?: string | null }
    | undefined,
): string | undefined {
  return (
    beatUrl ||
    beat?.previewUrl ||
    beat?.audioUrl ||
    beat?.fullUrl ||
    undefined
  );
}

/** Resolve stored file keys and relative URLs to the Marketplace audio route. */
export function resolveMarketplaceAudioSource(
  audioUrl: string,
  origin: string,
): MarketplaceAudioSource {
  const trimmed = audioUrl.trim();
  if (!trimmed) throw new Error("Audio URL is required");

  let resolvedUrl: URL;
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("//")) {
    resolvedUrl = new URL(trimmed, origin);
  } else {
    const routedUrl =
      trimmed.startsWith("/api/")
        ? trimmed
        : `${MARKETPLACE_AUDIO_ROUTE}${trimmed.replace(/^\/+/, "")}`;
    resolvedUrl = new URL(routedUrl, origin);
  }

  const extension = resolvedUrl.pathname.match(/\.[^./]+$/)?.[0]?.toLowerCase();
  const formats = extension ? FORMAT_BY_EXTENSION[extension] : undefined;
  return {
    url: resolvedUrl.href,
    ...(formats ? { formats } : {}),
  };
}

