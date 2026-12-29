import { storage } from "../storage";
import { bandcampSlug, fetchBandcampPage } from "./bandcampUrl.js";
import { logger } from "../logger";
import { z } from "zod";
import { createHash } from "crypto";
import { distroReleases, distroTracks } from "@shared/schema";
import { eq } from "drizzle-orm";
import {
  CircuitBreaker,
  CircuitBreakerRegistry,
} from "../services/circuitBreaker";
import { DISTRIBUTION_PLATFORMS } from "../seed/distributionPlatforms.js";
import { withCatalogImportLock } from "./catalogImportLock.js";
import { saveCatalogTransfer, readCatalogTransfer, listCatalogTransfers } from "./catalogTransferRepository.js";
import {
  normalizeArtistNameForIdentity,
  normalizeReleaseTitleForIdentity,
  normalizeIdentityValue,
  normalizedUpc,
  releaseArtistTitleKey,
  mergeTrackMetadata,
  findExistingReleaseAcrossTables,
  buildCrossTableBackfillPatch,
  syncDistroTrackRows,
  type CrossTableReleaseMatch,
} from "./releaseIdentity.js";
import { releases as legacyReleasesTable } from "@shared/schema";
import { SharedMap } from "../lib/sharedMap.js";

// ── Timeout-guarded fetch: adds a 15s default signal so no outbound HTTP call
// can hold the event loop indefinitely.  Per-call signal overrides this default.
const timedFetch = (
  url: string | URL | Request,
  init: RequestInit = {},
): Promise<Response> =>
  fetch(url, { signal: AbortSignal.timeout(15_000), ...init });

// Catalog fallbacks are only safe when the provider returns the exact
// registered artist name. A "best" fuzzy/name-popularity match can silently
// import another artist with the same or a similar name.
// normalizeArtistNameForIdentity, normalizeReleaseTitleForIdentity,
// normalizeIdentityValue, normalizedUpc, releaseArtistTitleKey, and
// mergeTrackMetadata now live in ./releaseIdentity.js — shared with
// catalogImporter.ts so both catalog-import entry points agree on identity
// matching instead of carrying two divergent implementations.

const uniqueStrings = (values: unknown[]): string[] =>
  Array.from(
    new Set(
      values
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  );

export const SUPPORTED_DISTRIBUTORS = [
  {
    id: "distrokid",
    name: "DistroKid",
    importFormat: "csv",
    exportUrl: "https://distrokid.com/stats/",
  },
  {
    id: "tunecore",
    name: "TuneCore",
    importFormat: "csv",
    exportUrl: "https://www.tunecore.com/dashboard",
  },
  {
    id: "cdbaby",
    name: "CD Baby",
    importFormat: "csv",
    exportUrl: "https://members.cdbaby.com/",
  },
  {
    id: "landr",
    name: "LANDR",
    importFormat: "csv",
    exportUrl: "https://app.landr.com/distribution",
  },
  {
    id: "ditto",
    name: "Ditto Music",
    importFormat: "csv",
    exportUrl: "https://members.dittomusic.com/",
  },
  {
    id: "amuse",
    name: "Amuse",
    importFormat: "csv",
    exportUrl: "https://artists.amuse.io/",
  },
  {
    id: "unitedmasters",
    name: "UnitedMasters",
    importFormat: "csv",
    exportUrl: "https://unitedmasters.com/dashboard",
  },
  {
    id: "onerpm",
    name: "ONErpm",
    importFormat: "csv",
    exportUrl: "https://onerpm.com/",
  },
  {
    id: "routenote",
    name: "RouteNote",
    importFormat: "csv",
    exportUrl: "https://routenote.com/account/",
  },
  {
    id: "believe",
    name: "Believe Distribution",
    importFormat: "csv",
    exportUrl: "https://backstage.believe.com/",
  },
  {
    id: "symphonic",
    name: "Symphonic Distribution",
    importFormat: "csv",
    exportUrl: "https://portal.symphonic.com/",
  },
  {
    id: "repost",
    name: "Repost by SoundCloud",
    importFormat: "csv",
    exportUrl: "https://repostnetwork.com/",
  },
  {
    id: "manual",
    name: "Manual Entry",
    importFormat: "manual",
    exportUrl: null,
  },
] as const;

/**
 * Per-platform scanner configuration.
 *
 * syncMethod:
 *   'api'    — dedicated scanner using the platform's own public API
 *   'scrape' — HTML scraping (no official API available)
 *   'proxy'  — use iTunes as a proxy (all DistroKid releases land on Apple
 *              Music simultaneously, so the iTunes catalog is a faithful mirror)
 *   'manual' — no automated catalog retrieval; user must enter data manually
 *
 * scannerAlias — redirect to another scanner key (e.g. 'itunes' → 'apple_music')
 */
const PLATFORM_SCANNER_CONFIG: Record<
  string,
  {
    profileType: string;
    syncMethod: "api" | "scrape" | "proxy" | "manual";
    scannerAlias?: string;
  }
> = {
  spotify: { profileType: "spotify_artist_id", syncMethod: "api" },
  "apple-music": {
    profileType: "apple_artist_id",
    syncMethod: "api",
    scannerAlias: "apple_music",
  },
  itunes: {
    profileType: "apple_artist_id",
    syncMethod: "api",
    scannerAlias: "apple_music",
  },
  "amazon-music": { profileType: "amazon_artist_asin", syncMethod: "proxy" },
  tidal: { profileType: "tidal_artist_id", syncMethod: "proxy" },
  deezer: { profileType: "deezer_artist_id", syncMethod: "api" },
  "youtube-music": { profileType: "youtube_channel_id", syncMethod: "proxy" },
  pandora: { profileType: "pandora_artist_id", syncMethod: "proxy" },
  iheartradio: { profileType: "iheartradio_artist_id", syncMethod: "proxy" },
  napster: { profileType: "napster_artist_id", syncMethod: "proxy" },
  beatport: { profileType: "beatport_artist_id", syncMethod: "manual" },
  "juno-download": { profileType: "juno_artist_id", syncMethod: "manual" },
  bandcamp: { profileType: "bandcamp_url", syncMethod: "scrape" },
  soundcloud: { profileType: "soundcloud_permalink", syncMethod: "api" },
  audiomack: { profileType: "audiomack_url", syncMethod: "api" },
  traxsource: { profileType: "traxsource_artist_id", syncMethod: "manual" },
  "netease-cloud-music": {
    profileType: "netease_artist_id",
    syncMethod: "proxy",
  },
  "qq-music": { profileType: "qq_artist_id", syncMethod: "proxy" },
  kugou: { profileType: "kugou_artist_id", syncMethod: "proxy" },
  kuwo: { profileType: "kuwo_artist_id", syncMethod: "proxy" },
  kuaishou: { profileType: "kuaishou_artist_id", syncMethod: "proxy" },
  jiosaavn: { profileType: "jiosaavn_artist_id", syncMethod: "proxy" },
  saavn: { profileType: "saavn_artist_id", syncMethod: "proxy" },
  gaana: { profileType: "gaana_artist_id", syncMethod: "proxy" },
  anghami: { profileType: "anghami_artist_id", syncMethod: "proxy" },
  boomplay: { profileType: "boomplay_artist_id", syncMethod: "proxy" },
  joox: { profileType: "joox_artist_id", syncMethod: "proxy" },
  kkbox: { profileType: "kkbox_artist_id", syncMethod: "proxy" },
  awa: { profileType: "awa_artist_id", syncMethod: "proxy" },
  flo: { profileType: "flo_artist_id", syncMethod: "proxy" },
  melon: { profileType: "melon_artist_id", syncMethod: "proxy" },
  "yandex-music": { profileType: "yandex_artist_id", syncMethod: "proxy" },
  "vk-music": { profileType: "vk_artist_id", syncMethod: "proxy" },
  "claro-musica": { profileType: "claro_artist_id", syncMethod: "proxy" },
  trebel: { profileType: "trebel_artist_id", syncMethod: "proxy" },
  tiktok: { profileType: "tiktok_unique_id", syncMethod: "manual" },
  "meta-library": { profileType: "meta_page_id", syncMethod: "manual" },
  instagram: { profileType: "instagram_handle", syncMethod: "manual" },
  facebook: { profileType: "facebook_page_id", syncMethod: "manual" },
  snapchat: { profileType: "snapchat_handle", syncMethod: "manual" },
  "youtube-content-id": {
    profileType: "youtube_channel_id",
    syncMethod: "manual",
  },
  twitch: { profileType: "twitch_channel", syncMethod: "manual" },
  soundexchange: { profileType: "soundexchange_id", syncMethod: "manual" },
  peloton: { profileType: "peloton_artist_id", syncMethod: "proxy" },
  "soundtrack-your-brand": {
    profileType: "syb_artist_id",
    syncMethod: "proxy",
  },
  "pretzel-rocks": { profileType: "pretzel_artist_id", syncMethod: "proxy" },
  roblox: { profileType: "roblox_creator_id", syncMethod: "manual" },
  "amazon-mp3": { profileType: "amazon_artist_asin", syncMethod: "proxy" },
  "7digital": { profileType: "7digital_artist_id", syncMethod: "proxy" },
  qobuz: { profileType: "qobuz_artist_id", syncMethod: "proxy" },
  medianet: { profileType: "medianet_artist_id", syncMethod: "proxy" },
  gracenote: { profileType: "gracenote_artist_id", syncMethod: "manual" },
  shazam: { profileType: "shazam_artist_id", syncMethod: "proxy" },
  "tencent-music": { profileType: "tencent_artist_id", syncMethod: "proxy" },
  luna: { profileType: "luna_artist_id", syncMethod: "proxy" },
  capcut: { profileType: "capcut_creator_id", syncMethod: "manual" },
  wesing: { profileType: "wesing_artist_id", syncMethod: "proxy" },
  "ultimate-music": { profileType: "ultimate_artist_id", syncMethod: "proxy" },
  bilibili: { profileType: "bilibili_uid", syncMethod: "proxy" },
  "tencent-video": { profileType: "tencent_video_id", syncMethod: "proxy" },
  iqiyi: { profileType: "iqiyi_artist_id", syncMethod: "proxy" },
  siri: {
    profileType: "apple_artist_id",
    syncMethod: "proxy",
    scannerAlias: "apple_music",
  },
  vevo: { profileType: "vevo_artist_id", syncMethod: "proxy" },
  "kuack-media": { profileType: "kuack_artist_id", syncMethod: "proxy" },
  bugs: { profileType: "bugs_artist_id", syncMethod: "proxy" },
  genie: { profileType: "genie_artist_id", syncMethod: "proxy" },
  vibe: { profileType: "vibe_artist_id", syncMethod: "proxy" },
  "line-music": { profileType: "line_artist_id", syncMethod: "proxy" },
  "rakuten-music": { profileType: "rakuten_artist_id", syncMethod: "proxy" },
  mora: { profileType: "mora_artist_id", syncMethod: "proxy" },
  recochoku: { profileType: "recochoku_artist_id", syncMethod: "proxy" },
  nuuday: { profileType: "nuuday_artist_id", syncMethod: "proxy" },
  zvuk: { profileType: "zvuk_artist_id", syncMethod: "proxy" },
  livexlive: { profileType: "livexlive_artist_id", syncMethod: "proxy" },
  mixcloud: { profileType: "mixcloud_username", syncMethod: "proxy" },
  resso: { profileType: "resso_artist_id", syncMethod: "proxy" },
  uma: { profileType: "uma_artist_id", syncMethod: "proxy" },
  touchtunes: { profileType: "touchtunes_artist_id", syncMethod: "proxy" },
  "tim-music": { profileType: "tim_artist_id", syncMethod: "proxy" },
  wynk: { profileType: "wynk_artist_id", syncMethod: "proxy" },
  hungama: { profileType: "hungama_artist_id", syncMethod: "proxy" },
  mdundo: { profileType: "mdundo_artist_id", syncMethod: "proxy" },
  udux: { profileType: "udux_artist_id", syncMethod: "proxy" },
  "amazon-alexa": { profileType: "amazon_artist_asin", syncMethod: "proxy" },
  "google-assistant": { profileType: "google_artist_id", syncMethod: "proxy" },
  "apple-fitness-plus": {
    profileType: "apple_artist_id",
    syncMethod: "proxy",
    scannerAlias: "apple_music",
  },
  "feed-fm": { profileType: "feedfm_artist_id", syncMethod: "proxy" },
  "epidemic-sound": { profileType: "epidemic_artist_id", syncMethod: "proxy" },
  fortnite: { profileType: "fortnite_creator_id", syncMethod: "manual" },
  "dj-city": { profileType: "djcity_artist_id", syncMethod: "manual" },
  "bpm-supreme": { profileType: "bpm_artist_id", syncMethod: "manual" },
  "digital-dj-pool": {
    profileType: "digitaldj_artist_id",
    syncMethod: "manual",
  },
  dubset: { profileType: "dubset_artist_id", syncMethod: "manual" },
  emusic: { profileType: "emusic_artist_id", syncMethod: "proxy" },
  hdtracks: { profileType: "hdtracks_artist_id", syncMethod: "proxy" },
  primephonic: { profileType: "primephonic_artist_id", syncMethod: "proxy" },
  idagio: { profileType: "idagio_artist_id", syncMethod: "proxy" },
};

/**
 * All 97 active distribution platforms derived from the canonical seed list.
 *
 * This single source of truth replaces the old hardcoded 10-platform array.
 * Each entry carries:
 *   id           — snake_case version of the slug (backward-compatible profile key)
 *   slug         — canonical hyphenated form from DISTRIBUTION_PLATFORMS
 *   name         — display name
 *   profileType  — artist identifier field expected when linking the profile
 *   syncMethod   — how the scanner retrieves catalog data
 *   scannerAvailable — true when automated catalog retrieval is possible
 *   category     — 'streaming' | 'store' | 'social' | 'fitness' | 'gaming' | etc.
 *   region       — 'global' | 'north_america' | 'asia' | etc.
 *   scannerAlias — if set, delegates to another scanner (e.g. iTunes for 'siri')
 */
export const STREAMING_PLATFORMS = DISTRIBUTION_PLATFORMS.map((p) => {
  const cfg = PLATFORM_SCANNER_CONFIG[p.slug] ?? {
    profileType: `${p.slug.replace(/-/g, "_")}_artist_id`,
    syncMethod: "proxy" as const,
  };
  const meta = p.metadata as Record<string, unknown>;
  return {
    id: p.slug.replace(/-/g, "_"),
    slug: p.slug,
    name: p.name,
    profileType: cfg.profileType,
    apiSupported: cfg.syncMethod !== "manual",
    syncMethod: cfg.syncMethod,
    scannerAvailable: cfg.syncMethod !== "manual",
    category: (meta.category ?? "streaming") as string,
    region: (meta.region ?? "global") as string,
    ...(cfg.scannerAlias ? { scannerAlias: cfg.scannerAlias } : {}),
  };
});

export interface ImportedRelease {
  title: string;
  artistName: string;
  releaseType: "single" | "EP" | "album";
  releaseDate: string | null;
  upc?: string;
  isrc?: string;
  genre?: string;
  label?: string;
  tracks: ImportedTrack[];
  platformLinks?: Record<string, string>;
  platforms?: string[];
  coverUrl?: string;
  originalDistributor: string;
  streamingStats?: {
    totalStreams?: number;
    monthlyListeners?: number;
    platforms?: Record<string, { streams: number; revenue: number }>;
  };
}

export interface ImportedTrack {
  title: string;
  trackNumber: number;
  isrc?: string;
  duration?: number;
  explicit?: boolean;
  contributors?: Array<{ name: string; role: string }>;
}

export interface StreamingProfileData {
  platformId: string;
  artistId: string;
  artistName: string;
  profileUrl: string;
  verified: boolean;
  followers?: number;
  monthlyListeners?: number;
  totalStreams?: number;
  topTracks?: Array<{ title: string; streams: number; isrc?: string }>;
  topCities?: Array<{ city: string; country: string; listeners: number }>;
  genres?: string[];
  imageUrl?: string;
  bio?: string;
  socialLinks?: Record<string, string>;
  lastSyncedAt?: string;
  lastSyncStatus?: "success" | "failed" | "partial";
  lastSyncMethod?: "auto" | "manual" | "api" | "proxy" | "scrape" | "scraping";
  syncCount?: number;
  consecutiveFailures?: number;
  autoSyncEnabled?: boolean;
}

export interface ScannedRelease {
  id: string;
  title: string;
  artistName: string;
  releaseType: "single" | "EP" | "album";
  releaseDate: string | null;
  trackCount: number;
  coverUrl?: string;
  platformUrl?: string;
  platformId: string;
  externalId: string;
  upc?: string;
  genre?: string;
  platforms?: string[];
  tracks?: Array<{
    title: string;
    trackNumber: number;
    isrc?: string;
    duration?: number;
  }>;
  streamingStats?: ImportedRelease["streamingStats"];
}

export interface CatalogScanCoverage {
  status: "complete" | "partial" | "proxy" | "manual" | "failed";
  method: "dedicated" | "proxy" | "manual";
  complete: boolean;
  reason: string;
  limit?: number;
}

export interface CatalogScanResult {
  releases: ScannedRelease[];
  coverage: CatalogScanCoverage;
}

export interface DataTransferJob {
  id: string;
  userId: string;
  type: "import" | "sync";
  source: string;
  status: "pending" | "processing" | "completed" | "failed" | "partial";
  progress: number;
  totalItems: number;
  processedItems: number;
  successItems: number;
  failedItems: number;
  errors: Array<{ item: string; error: string }>;
  createdAt: Date;
  updatedAt: Date;
  completedAt?: Date;
  result?: {
    importedReleases?: number;
    syncedProfiles?: number;
    totalStreams?: number;
    linkedPlatforms?: string[];
  };
}

interface SyncResult {
  platformId: string;
  status: "success" | "failed";
  error?: string;
  timestamp: string;
}

interface SyncHistoryEntry {
  syncId: string;
  userId: string;
  timestamp: string;
  method: "auto" | "manual";
  results: SyncResult[];
  summary: { total: number; succeeded: number; failed: number };
}

interface AutoSyncState {
  interval: NodeJS.Timeout;
  intervalMinutes: number;
  startedAt: string;
  lastSyncAt?: string;
}

const importedReleaseSchema = z.object({
  title: z.string().min(1),
  artistName: z.string().min(1),
  releaseType: z.enum(["single", "EP", "album"]).default("single"),
  releaseDate: z.string().nullable().optional(),
  upc: z.string().optional(),
  genre: z.string().optional(),
  label: z.string().optional(),
  tracks: z
    .array(
      z.object({
        title: z.string(),
        trackNumber: z.number().int().positive(),
        isrc: z.string().optional(),
        duration: z.number().optional(),
        explicit: z.boolean().optional(),
      }),
    )
    .default([]),
  platformLinks: z.record(z.string(), z.string()).optional(),
  originalDistributor: z.string(),
});


/**
 * Thrown when a single-release import target already exists in the legacy
 * `releases` table. There is no cross-table merge path, so the caller must
 * surface a clear conflict rather than silently creating a second copy of
 * the same real-world release in `distro_releases`.
 */
export class DuplicateCatalogReleaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DuplicateCatalogReleaseError";
  }
}

class DistributionDataTransferService {
  private jobs: Map<string, DataTransferJob> = new SharedMap("catalog-transfer-jobs", { keepDays: 7 });
  private linkedProfiles: Map<string, Map<string, StreamingProfileData>> =
    new SharedMap("catalog-linked-profiles");
  private autoSyncStates: Map<string, AutoSyncState> = new Map();
  private syncHistory: Map<string, SyncHistoryEntry[]> = new SharedMap("catalog-sync-history");
  private circuitBreakers: Map<string, CircuitBreaker> = new Map();
  private spotifyTokenCache: { token: string; expiresAt: number } | null = null;
  private readonly registry = CircuitBreakerRegistry.getInstance();

  // Hard caps — entries beyond these are evicted oldest-first so a single
  // instance can serve tens of millions of users without heap exhaustion.
  private static readonly MAX_JOBS = 100_000;
  private static readonly MAX_LINKED_USERS = 100_000;
  private static readonly JOB_TTL_MS = 48 * 60 * 60 * 1000; // 48 h

  constructor() {
    logger.info(
      "[DataTransfer] Distribution data transfer service initialized",
    );
    this.initCircuitBreakers();
    this.startMemoryCleanup();
  }

  private startMemoryCleanup(): void {
    // Run hourly; evict stale jobs and inactive user profile entries.
    setInterval(
      () => {
        const now = Date.now();

        // 1. Evict jobs older than 48 h (completed or abandoned).
        for (const [jobId, job] of this.jobs) {
          if (
            now - job.createdAt.getTime() >
            DistributionDataTransferService.JOB_TTL_MS
          ) {
            this.jobs.delete(jobId);
          }
        }
        // Safety valve: if still over cap after TTL eviction, drop oldest.
        while (this.jobs.size > DistributionDataTransferService.MAX_JOBS) {
          const oldest = this.jobs.keys().next().value;
          if (oldest !== undefined) this.jobs.delete(oldest);
          else break;
        }

        // 2. Evict linkedProfiles + syncHistory for users over the cap.
        // Users with active autoSync are exempt from eviction.
        if (
          this.linkedProfiles.size >
          DistributionDataTransferService.MAX_LINKED_USERS
        ) {
          const overflow =
            this.linkedProfiles.size -
            DistributionDataTransferService.MAX_LINKED_USERS;
          let evicted = 0;
          for (const userId of this.linkedProfiles.keys()) {
            if (evicted >= overflow) break;
            if (!this.autoSyncStates.has(userId)) {
              this.linkedProfiles.delete(userId);
              this.syncHistory.delete(userId);
              evicted++;
            }
          }
        }
      },
      60 * 60 * 1000,
    );
  }

  private initCircuitBreakers(): void {
    const platforms = [
      "spotify",
      "apple_music",
      "youtube_music",
      "deezer",
      "soundcloud",
      "tidal",
      "bandcamp",
      "audiomack",
    ];
    for (const platform of platforms) {
      const breaker = new CircuitBreaker({
        name: `streaming-${platform}`,
        failureThreshold: 3,
        resetTimeout: 60000,
        monitorInterval: 30000,
        timeout: 15000,
        successThreshold: 2,
      });
      this.circuitBreakers.set(platform, breaker);
      this.registry.register(breaker);
    }
  }

  private getCircuitBreaker(platformId: string): CircuitBreaker | undefined {
    return this.circuitBreakers.get(platformId);
  }

  getSupportedDistributors() {
    return SUPPORTED_DISTRIBUTORS;
  }

  getSupportedPlatforms() {
    return STREAMING_PLATFORMS;
  }

  async createTransferJob(
    userId: string,
    type: "import" | "sync",
    source: string,
  ): Promise<DataTransferJob> {
    const jobId = `transfer_${Date.now()}_${createHash("md5").update(`${userId}-${Date.now()}`).digest("hex").substring(0, 7)}`;

    const job: DataTransferJob = {
      id: jobId,
      userId,
      type,
      source,
      status: "pending",
      progress: 0,
      totalItems: 0,
      processedItems: 0,
      successItems: 0,
      failedItems: 0,
      errors: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    this.jobs.set(jobId, job);
    await saveCatalogTransfer(job);
    logger.info(
      `[DataTransfer] Created ${type} job ${jobId} for user ${userId} from ${source}`,
    );

    return job;
  }

  async getTransferJob(jobId: string): Promise<DataTransferJob | null> {
    return readCatalogTransfer(jobId);
  }

  async getUserTransferJobs(userId: string): Promise<DataTransferJob[]> {
    return listCatalogTransfers(userId);
  }

  async parseDistributorCSV(
    csvContent: string,
    distributor: string,
  ): Promise<ImportedRelease[]> {
    const lines = csvContent.split("\n").filter((line) => line.trim());

    if (lines.length < 2) {
      throw new Error("CSV file is empty or has no data rows");
    }

    const headers = lines[0]
      .split(",")
      .map((h) => h.trim().toLowerCase().replace(/['"]/g, ""));

    const columnMappings: Record<string, Record<string, string>> = {
      distrokid: {
        title: "title",
        artist: "artist",
        album: "album",
        upc: "upc",
        isrc: "isrc",
        release_date: "date",
        streams: "streams",
        revenue: "earnings",
      },
      tunecore: {
        title: "song name",
        artist: "artist name",
        album: "album name",
        upc: "upc",
        isrc: "isrc",
        release_date: "release date",
        streams: "streams",
        revenue: "net earnings",
      },
      cdbaby: {
        title: "track title",
        artist: "artist",
        album: "album title",
        upc: "upc",
        isrc: "isrc",
        release_date: "date",
        streams: "units",
        revenue: "earnings",
      },
      landr: {
        title: "track",
        artist: "artist",
        album: "release",
        upc: "upc",
        isrc: "isrc",
        release_date: "release date",
        streams: "streams",
        revenue: "revenue",
      },
      ditto: {
        title: "track title",
        artist: "artist name",
        album: "release title",
        upc: "upc",
        isrc: "isrc",
        release_date: "release date",
        streams: "streams",
        revenue: "earnings",
      },
      amuse: {
        title: "track",
        artist: "artist",
        album: "album",
        upc: "upc",
        isrc: "isrc",
        release_date: "date",
        streams: "streams",
        revenue: "revenue",
      },
      unitedmasters: {
        title: "song",
        artist: "artist",
        album: "project",
        upc: "upc",
        isrc: "isrc",
        release_date: "release date",
        streams: "plays",
        revenue: "earnings",
      },
      onerpm: {
        title: "track title",
        artist: "artist",
        album: "album title",
        upc: "upc",
        isrc: "isrc",
        release_date: "release date",
        streams: "quantity",
        revenue: "net revenue",
      },
      routenote: {
        title: "title",
        artist: "artist",
        album: "release",
        upc: "upc",
        isrc: "isrc",
        release_date: "date",
        streams: "streams",
        revenue: "net revenue",
      },
      believe: {
        title: "track name",
        artist: "main artist",
        album: "album name",
        upc: "ean/upc",
        isrc: "isrc",
        release_date: "sale start date",
        streams: "streams",
        revenue: "net revenue",
      },
      symphonic: {
        title: "track",
        artist: "artist",
        album: "album",
        upc: "upc",
        isrc: "isrc",
        release_date: "release date",
        streams: "units",
        revenue: "net revenue",
      },
      repost: {
        title: "track title",
        artist: "artist",
        album: "release",
        upc: "upc",
        isrc: "isrc",
        release_date: "date",
        streams: "plays",
        revenue: "revenue",
      },
      default: {
        title: "title",
        artist: "artist",
        album: "album",
        upc: "upc",
        isrc: "isrc",
        release_date: "release_date",
        streams: "streams",
        revenue: "revenue",
      },
    };

    const mapping = columnMappings[distributor] || columnMappings.default;

    const findColumnIndex = (targetName: string): number => {
      const normalizedTarget = targetName.toLowerCase();
      return headers.findIndex(
        (h) => h.includes(normalizedTarget) || normalizedTarget.includes(h),
      );
    };

    const columnIndices: Record<string, number> = {};
    for (const [key, value] of Object.entries(mapping)) {
      columnIndices[key] = findColumnIndex(value);
    }
    const optionalColumnIndices = {
      coverUrl: ["cover_url", "cover art url", "artwork_url", "artwork"],
      platforms: ["platforms", "platform", "dsp", "stores"],
    };
    for (const [key, candidates] of Object.entries(optionalColumnIndices)) {
      columnIndices[key] = candidates
        .map((candidate) => findColumnIndex(candidate))
        .find((index) => index >= 0) ?? -1;
    }

    const releaseMap = new Map<string, ImportedRelease>();

    for (let i = 1; i < lines.length; i++) {
      const values = this.parseCSVLine(lines[i]);

      const getValue = (key: string): string => {
        const idx = columnIndices[key];
        return idx >= 0 && idx < values.length
          ? values[idx].replace(/['"]/g, "").trim()
          : "";
      };

      const title = getValue("title");
      const artistName = getValue("artist");
      const albumTitle = getValue("album") || title;
      const coverUrl = getValue("coverUrl") || undefined;
      const platforms = getValue("platforms")
        .split(/[|;,]/)
        .map((platform) => platform.trim())
        .filter(Boolean);

      if (!title || !artistName) continue;

       const upc = getValue("upc");
       const releaseKey = `${normalizeIdentityValue(artistName)}_${normalizeIdentityValue(albumTitle)}_${upc || "no-upc"}`;

      if (!releaseMap.has(releaseKey)) {
        releaseMap.set(releaseKey, {
          title: albumTitle,
          artistName,
          releaseType: "single",
          releaseDate: getValue("release_date") || null,
           upc: upc || undefined,
          genre: undefined,
          tracks: [],
           coverUrl,
           platforms,
          originalDistributor: distributor,
          streamingStats: {
            totalStreams: 0,
            platforms: {},
          },
        });
      }

      const release = releaseMap.get(releaseKey)!;
      if (!release.coverUrl && coverUrl) release.coverUrl = coverUrl;
      if (platforms.length) {
        release.platforms = uniqueStrings([
          ...(release.platforms ?? []),
          ...platforms,
        ]);
      }

       const track = {
        title,
        trackNumber: release.tracks.length + 1,
        isrc: getValue("isrc") || undefined,
        explicit: false,
       };
       const duplicateTrack = release.tracks.some(
         (existingTrack) =>
           (track.isrc &&
             existingTrack.isrc &&
             track.isrc === existingTrack.isrc) ||
           (!track.isrc && existingTrack.title === track.title),
       );
       if (!duplicateTrack) release.tracks.push(track);

      const streams = parseInt(getValue("streams")) || 0;
       if (release.streamingStats && !duplicateTrack) {
        release.streamingStats.totalStreams =
          (release.streamingStats.totalStreams || 0) + streams;
      }

      if (release.tracks.length > 1 && release.tracks.length <= 6) {
        release.releaseType = "EP";
      } else if (release.tracks.length > 6) {
        release.releaseType = "album";
      }
    }

    return Array.from(releaseMap.values());
  }

  private parseCSVLine(line: string): string[] {
    const values: string[] = [];
    let current = "";
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
      const char = line[i];

      if (char === '"') {
        inQuotes = !inQuotes;
      } else if (char === "," && !inQuotes) {
        values.push(current.trim());
        current = "";
      } else {
        current += char;
      }
    }
    values.push(current.trim());

    return values;
  }

  async importFromDistributor(
    userId: string,
    distributor: string,
    csvContent: string,
  ): Promise<DataTransferJob> {
    const job = await this.createTransferJob(userId, "import", distributor);

    try {
      job.status = "processing";
      job.updatedAt = new Date();
      await saveCatalogTransfer(job);

      const releases = await this.parseDistributorCSV(csvContent, distributor);
      job.totalItems = releases.length;

      let imported = 0;
      let failed = 0;

      await withCatalogImportLock(userId, async (tx) => {
        const knownReleases = await tx
          .select()
          .from(distroReleases)
          .where(eq(distroReleases.artistId, userId));

        for (const release of releases) {
          try {
            const validated = importedReleaseSchema.parse(release);
            const scanned: ScannedRelease = {
              id: `${distributor}:${validated.upc || validated.title}`,
              externalId: `${distributor}:${validated.upc || validated.title}`,
              title: validated.title,
              artistName: validated.artistName,
              releaseType: validated.releaseType,
              releaseDate: validated.releaseDate ?? null,
              trackCount: validated.tracks.length,
              coverUrl: release.coverUrl,
              platformUrl: release.platformLinks?.[distributor],
              platformId: distributor,
              upc: validated.upc,
              genre: validated.genre,
              platforms: release.platforms ?? [distributor],
              tracks: validated.tracks.map((track) => ({
                title: track.title,
                trackNumber: track.trackNumber,
                isrc: track.isrc,
                duration: track.duration,
              })),
              streamingStats: release.streamingStats,
            };
            const existing = this.findExistingCatalogRelease(
              knownReleases,
              scanned,
              validated.artistName,
            );

            // Each release's DB work runs in its own savepoint so one bad
            // release (e.g. a constraint violation) can't poison the shared
            // batch transaction — an aborted Postgres transaction fails
            // every subsequent statement until rollback, which would both
            // cascade-fail the rest of this loop and roll back releases
            // already reported to the user as successful when the outer
            // transaction tries to commit.
            const outcome = await tx.transaction(async (spTx: any) => {
              const crossTableMatch = existing
                ? null
                : await this.findCrossTableDuplicate(userId, spTx, {
                    title: scanned.title,
                    artistName: scanned.artistName,
                    upc: scanned.upc,
                  });

              if (crossTableMatch) {
                await this.backfillLegacyReleaseFromScan(
                  spTx,
                  crossTableMatch.id,
                  {
                    ...scanned,
                    upc: scanned.upc,
                    coverUrl: scanned.coverUrl,
                    platforms: scanned.platforms,
                    tracks: scanned.tracks,
                  },
                );
                return { skipped: true as const, matchId: crossTableMatch.id };
              }

              const written = await this.upsertCatalogReleaseInTransaction(
                spTx,
                userId,
                distributor,
                scanned,
                existing,
              );
              return { skipped: false as const, written };
            });

            if (outcome.skipped) {
              logger.info(
                `[DataTransfer] "${release.title}" already exists in catalog (release ${outcome.matchId}) — backfilled any missing cover art/track/platform data`,
              );
            } else if (existing) {
              const index = knownReleases.findIndex(
                (item: any) => item.id === existing.id,
              );
              if (index >= 0) knownReleases[index] = outcome.written;
              logger.info(`[DataTransfer] Merged release: ${release.title}`);
            } else {
              knownReleases.push(outcome.written);
              logger.info(
                `[DataTransfer] Imported release: ${release.title}`,
              );
            }

            imported++;
            job.successItems = imported;
          } catch (err) {
            failed++;
            job.failedItems = failed;
            job.errors.push({
              item: release.title,
              error: (err as Error).message || "Unknown error",
            });
            logger.warn(
              { err: err },
              `[DataTransfer] Failed to import release ${release.title}:`,
            );
          }

          job.processedItems = imported + failed;
          job.progress = job.totalItems
            ? Math.round((job.processedItems / job.totalItems) * 100)
            : 100;
          job.updatedAt = new Date();
        }
      });

      job.status =
        failed === 0 ? "completed" : imported > 0 ? "partial" : "failed";
      job.completedAt = new Date();
      job.result = {
        importedReleases: imported,
        totalStreams: releases.reduce(
          (sum, r) => sum + (r.streamingStats!.totalStreams || 0),
          0,
        ),
      };

      logger.info(
        `[DataTransfer] Import job ${job.id} completed: ${imported} imported, ${failed} failed`,
      );
    } catch (error) {
      job.status = "failed";
      job.errors.push({ item: "CSV parsing", error: (error as Error).message });
      logger.warn(
        { err: error },
        `[DataTransfer] Import job ${job.id} failed:`,
      );
    }

    await saveCatalogTransfer(job);
    return job;
  }

  private async findExistingRelease(
    userId: string,
    upc?: string,
    title?: string,
    artistName?: string,
  ): Promise<any | null> {
    const releases = await storage.getDistroReleasesByArtist(userId);

    for (const release of releases) {
      const metadata = (release.metadata || {}) as Record<string, unknown>;
      const normalizedArtist = artistName
        ? normalizeArtistNameForIdentity(artistName)
        : "";
      const normalizedReleaseArtist = normalizeArtistNameForIdentity(
        metadata.artistName,
      );
      const sameArtist =
        !normalizedArtist || normalizedArtist === normalizedReleaseArtist;

      if (
        upc &&
        typeof metadata.upc === "string" &&
        metadata.upc.trim() === upc.trim() &&
        sameArtist
      ) {
        return release;
      }

      if (title && artistName) {
        const normalizedTitle = normalizeReleaseTitleForIdentity(title);
        const normalizedReleaseTitle = normalizeReleaseTitleForIdentity(
          release.title,
        );

        if (
          normalizedTitle === normalizedReleaseTitle &&
          sameArtist
        ) {
          return release;
        }
      }
    }

    return null;
  }

  async linkStreamingProfile(
    userId: string,
    platformId: string,
    profileUrl: string,
    profileData?: Partial<StreamingProfileData>,
  ): Promise<StreamingProfileData> {
    const platform = STREAMING_PLATFORMS.find((p) => p.id === platformId);
    if (!platform) {
      throw new Error(`Unsupported platform: ${platformId}`);
    }

    const artistId = this.extractArtistIdFromUrl(platformId, profileUrl);

    const profile: StreamingProfileData = {
      platformId,
      artistId,
      artistName: profileData!.artistName || "Unknown Artist",
      profileUrl,
      verified: false,
      followers: profileData!.followers,
      monthlyListeners: profileData!.monthlyListeners,
      totalStreams: profileData!.totalStreams,
      topTracks: profileData!.topTracks,
      topCities: profileData!.topCities,
      genres: profileData!.genres,
      imageUrl: profileData!.imageUrl,
      bio: profileData!.bio,
      socialLinks: profileData!.socialLinks,
      syncCount: 0,
      consecutiveFailures: 0,
    };

    if (!this.linkedProfiles.has(userId)) {
      this.linkedProfiles.set(userId, new Map());
    }
    this.linkedProfiles.get(userId)!.set(platformId, profile);

    await this.saveProfileToStorage(userId, profile);

    logger.info(
      `[DataTransfer] Linked ${platformId} profile for user ${userId}: ${artistId}`,
    );

    this.syncProfileData(userId, platformId).catch((err) => {
      logger.warn(
        `[DataTransfer] Initial sync failed for ${platformId}: ${err.message}`,
      );
    });

    return profile;
  }

  private extractArtistIdFromUrl(platformId: string, url: string): string {
    if (platformId === "bandcamp") return bandcampSlug(url);
    const patterns: Record<string, RegExp> = {
      spotify: /artist\/([a-zA-Z0-9]+)/,
      apple_music: /(?:artist\/[^/]*\/|artist\/)(\d+)/,
      youtube_music: /channel\/([a-zA-Z0-9_-]+)/,
      deezer: /artist\/([0-9]+)/,
      tidal: /artist\/([0-9]+)/,
      soundcloud: /soundcloud\.com\/([a-zA-Z0-9_-]+)/,
      bandcamp: /([a-zA-Z0-9_-]+)\.bandcamp\.com/,
      audiomack: /audiomack\.com\/([a-zA-Z0-9_-]+)/,
    };

    const pattern = patterns[platformId];
    if (pattern) {
      const match = url.match(pattern);
      if (match) {
        return match[1];
      }
    }

    return url;
  }

  private async saveProfileToStorage(
    userId: string,
    profile: StreamingProfileData,
  ): Promise<void> {
    try {
      const user = await storage.getUser(userId);
      if (!user) return;

      const existingPrefs = (user.preferences as Record<string, any>) || {};
      const streamingProfiles = existingPrefs.streamingProfiles || {};
      streamingProfiles[profile.platformId] = {
        artistId: profile.artistId,
        artistName: profile.artistName,
        profileUrl: profile.profileUrl,
        verified: profile.verified,
        linkedAt: new Date().toISOString(),
        followers: profile.followers,
        monthlyListeners: profile.monthlyListeners,
        lastSyncedAt: profile.lastSyncedAt,
        lastSyncStatus: profile.lastSyncStatus,
        lastSyncMethod: profile.lastSyncMethod,
        syncCount: profile.syncCount,
        consecutiveFailures: profile.consecutiveFailures,
      };

      await storage.updateUser(userId, {
        preferences: { ...existingPrefs, streamingProfiles },
      } as Record<string, unknown>);
    } catch (error) {
      logger.warn(
        { err: error },
        `[DataTransfer] Failed to save profile to storage:`,
      );
    }
  }

  async getLinkedProfiles(userId: string): Promise<StreamingProfileData[]> {
    // Hydrate from DB if the in-memory map is empty (e.g. after server restart).
    if (!this.linkedProfiles.has(userId)) {
      await this.hydrateProfilesFromStorage(userId);
    }
    const userProfiles = this.linkedProfiles.get(userId);
    if (!userProfiles) return [];
    return Array.from(userProfiles.values());
  }

  /**
   * Load saved streaming profiles from the user's DB preferences into the
   * in-memory map. Called lazily whenever the map is empty for a given user
   * (typically on the first request after a server restart).
   */
  private async hydrateProfilesFromStorage(userId: string): Promise<void> {
    try {
      const user = await storage.getUser(userId);
      if (!user) return;
      const prefs = (user.preferences as Record<string, any>) || {};
      const saved = prefs.streamingProfiles || {};
      if (Object.keys(saved).length === 0) return;

      if (!this.linkedProfiles.has(userId)) {
        this.linkedProfiles.set(userId, new Map());
      }
      const userMap = this.linkedProfiles.get(userId)!;

      for (const [platformId, data] of Object.entries(saved)) {
        const p = data as Record<string, unknown>;
        userMap.set(platformId, {
          platformId,
          artistId: p.artistId as string,
          artistName: (p.artistName as string) || "Unknown Artist",
          profileUrl: p.profileUrl as string,
          verified: (p.verified as boolean) || false,
          followers: p.followers as number | undefined,
          monthlyListeners: p.monthlyListeners as number | undefined,
          totalStreams: p.totalStreams as number | undefined,
          lastSyncedAt: p.lastSyncedAt as string | undefined,
          lastSyncStatus: p.lastSyncStatus as StreamingProfileData["lastSyncStatus"],
          lastSyncMethod: p.lastSyncMethod as StreamingProfileData["lastSyncMethod"],
          syncCount: (p.syncCount as number) || 0,
          consecutiveFailures: (p.consecutiveFailures as number) || 0,
        });
      }
      logger.info(
        `[DataTransfer] Hydrated ${Object.keys(saved).length} profile(s) from DB for user ${userId}`,
      );
    } catch (err) {
      logger.warn(
        { err: (err as Error).message },
        "[DataTransfer] Failed to hydrate profiles from storage:",
      );
    }
  }

  async unlinkStreamingProfile(
    userId: string,
    platformId: string,
  ): Promise<boolean> {
    const userProfiles = this.linkedProfiles.get(userId);
    if (!userProfiles) {
      return false;
    }

    const deleted = userProfiles.delete(platformId);

    if (deleted) {
      try {
        const user = await storage.getUser(userId);
        if (user) {
          const existingPrefs = (user.preferences as Record<string, any>) || {};
          const streamingProfiles = existingPrefs.streamingProfiles || {};
          delete streamingProfiles[platformId];
          await storage.updateUser(userId, {
            preferences: { ...existingPrefs, streamingProfiles },
          } as Record<string, unknown>);
        }
      } catch (error) {
        logger.warn(
          { err: error },
          `[DataTransfer] Failed to remove profile from storage:`,
        );
      }

      logger.info(
        `[DataTransfer] Unlinked ${platformId} profile for user ${userId}`,
      );
    }

    return deleted;
  }

  async syncProfileData(
    userId: string,
    platformId: string,
    sharedTopTracks?: Array<{ title: string; streams: number; isrc?: string }>,
  ): Promise<StreamingProfileData | null> {
    const userProfiles = this.linkedProfiles.get(userId);
    if (!userProfiles || !userProfiles.has(platformId)) {
      return null;
    }

    const profile = userProfiles.get(platformId)!;

    // Use the shared Spotify release catalog for non-Spotify platforms so the
    // artist's release data is only fetched from one authoritative source per sync.
    const updatedData = await this.fetchPlatformData(
      platformId,
      profile.artistId,
      sharedTopTracks,
    );

    const platformDef = STREAMING_PLATFORMS.find((p) => p.id === platformId);
    const resolvedMethod = platformDef!.syncMethod || "api";

    if (updatedData) {
      Object.assign(profile, updatedData);
      profile.verified = resolvedMethod === "api";
      profile.lastSyncedAt = new Date().toISOString();
      profile.lastSyncStatus = "success";
      profile.lastSyncMethod = resolvedMethod;
      profile.syncCount = (profile.syncCount || 0) + 1;
      profile.consecutiveFailures = 0;
      userProfiles.set(platformId, profile);

      await this.saveProfileToStorage(userId, profile);

      logger.info(
        `[DataTransfer] Synced ${platformId} profile data for user ${userId} (method: ${resolvedMethod})`,
      );
    } else {
      profile.lastSyncedAt = new Date().toISOString();
      profile.lastSyncStatus = "failed";
      profile.lastSyncMethod = resolvedMethod;
      profile.consecutiveFailures = (profile.consecutiveFailures || 0) + 1;
      profile.syncCount = (profile.syncCount || 0) + 1;
      userProfiles.set(platformId, profile);

      await this.saveProfileToStorage(userId, profile);
    }

    return profile;
  }

  async syncAllProfiles(userId: string): Promise<{
    total: number;
    succeeded: number;
    failed: number;
    results: SyncResult[];
  }> {
    const userProfiles = this.linkedProfiles.get(userId);
    if (!userProfiles || userProfiles.size === 0) {
      return { total: 0, succeeded: 0, failed: 0, results: [] };
    }

    // Fetch Spotify release catalog ONCE and share it across all platform syncs.
    // This prevents Apple Music, Deezer, and other platforms from independently
    // re-importing the same release data on every sync cycle.
    let sharedTopTracks:
      | Array<{ title: string; streams: number; isrc?: string }>
      | undefined;
    const spotifyProfile = userProfiles.get("spotify");
    if (spotifyProfile!.artistId) {
      try {
        const spotifyData = await this.fetchSpotifyData(
          spotifyProfile!.artistId,
        );
        if (spotifyData!.topTracks) {
          sharedTopTracks = spotifyData!.topTracks;
          logger.info(
            `[DataTransfer] Shared release catalog from Spotify (${sharedTopTracks.length} tracks) for user ${userId}`,
          );
        }
      } catch (err) {
        logger.warn(
          { err: err },
          "[DataTransfer] Could not fetch Spotify catalog for sharing — each platform will fetch independently:",
        );
      }
    }

    const platformIds = Array.from(userProfiles.keys());
    const settled = await Promise.allSettled(
      platformIds.map((pid) =>
        this.syncProfileData(userId, pid, sharedTopTracks),
      ),
    );

    const results: SyncResult[] = [];
    let succeeded = 0;
    let failed = 0;

    for (let i = 0; i < settled.length; i++) {
      const outcome = settled[i];
      const pid = platformIds[i];
      if (
        outcome.status === "fulfilled" &&
        outcome.value!.lastSyncStatus === "success"
      ) {
        succeeded++;
        results.push({
          platformId: pid,
          status: "success",
          timestamp: new Date().toISOString(),
        });
      } else {
        failed++;
        const error =
          outcome.status === "rejected"
            ? String(outcome.reason)
            : "sync returned failure";
        results.push({
          platformId: pid,
          status: "failed",
          error,
          timestamp: new Date().toISOString(),
        });
      }
    }

    const historyEntry: SyncHistoryEntry = {
      syncId: `sync_${Date.now()}`,
      userId,
      timestamp: new Date().toISOString(),
      method: this.autoSyncStates.has(userId) ? "auto" : "manual",
      results,
      summary: { total: platformIds.length, succeeded, failed },
    };
    this.addSyncHistory(userId, historyEntry);

    logger.info(
      `[DataTransfer] syncAllProfiles for ${userId}: ${succeeded}/${platformIds.length} succeeded`,
    );

    return { total: platformIds.length, succeeded, failed, results };
  }

  startAutoSync(userId: string, intervalMinutes: number = 60): void {
    this.stopAutoSync(userId);

    const intervalMs = intervalMinutes * 60 * 1000;
    const interval = setInterval(() => {
      this.syncAllProfiles(userId).catch((err) => {
        logger.warn(
          { err: err },
          `[DataTransfer] Auto-sync failed for ${userId}:`,
        );
      });
    }, intervalMs);

    this.autoSyncStates.set(userId, {
      interval,
      intervalMinutes,
      startedAt: new Date().toISOString(),
    });

    const userProfiles = this.linkedProfiles.get(userId);
    if (userProfiles) {
      for (const [, profile] of userProfiles) {
        profile.autoSyncEnabled = true;
      }
    }

    logger.info(
      `[DataTransfer] Auto-sync started for ${userId} every ${intervalMinutes} minutes`,
    );

    this.syncAllProfiles(userId).catch((err) => {
      logger.warn(
        { err: err },
        `[DataTransfer] Initial auto-sync failed for ${userId}:`,
      );
    });
  }

  stopAutoSync(userId: string): void {
    const state = this.autoSyncStates.get(userId);
    if (state) {
      clearInterval(state.interval);
      this.autoSyncStates.delete(userId);

      const userProfiles = this.linkedProfiles.get(userId);
      if (userProfiles) {
        for (const [, profile] of userProfiles) {
          profile.autoSyncEnabled = false;
        }
      }

      logger.info(`[DataTransfer] Auto-sync stopped for ${userId}`);
    }
  }

  getAutoSyncStatus(userId: string): {
    enabled: boolean;
    intervalMinutes?: number;
    startedAt?: string;
    lastSyncAt?: string;
    nextSyncAt?: string;
    platformResults: Array<{
      platformId: string;
      lastSyncStatus?: string;
      lastSyncedAt?: string;
    }>;
  } {
    const state = this.autoSyncStates.get(userId);
    const userProfiles = this.linkedProfiles.get(userId);
    const platformResults: Array<{
      platformId: string;
      lastSyncStatus?: string;
      lastSyncedAt?: string;
    }> = [];

    if (userProfiles) {
      for (const [pid, profile] of userProfiles) {
        platformResults.push({
          platformId: pid,
          lastSyncStatus: profile.lastSyncStatus,
          lastSyncedAt: profile.lastSyncedAt,
        });
      }
    }

    if (!state) {
      return { enabled: false, platformResults };
    }

    const history = this.syncHistory.get(userId);
    const lastEntry = history![history!.length - 1];
    const lastSyncAt = lastEntry.timestamp;

    let nextSyncAt: string | undefined;
    if (lastSyncAt) {
      const next = new Date(
        new Date(lastSyncAt).getTime() + state.intervalMinutes * 60 * 1000,
      );
      nextSyncAt = next.toISOString();
    } else {
      const next = new Date(
        new Date(state.startedAt).getTime() + state.intervalMinutes * 60 * 1000,
      );
      nextSyncAt = next.toISOString();
    }

    return {
      enabled: true,
      intervalMinutes: state.intervalMinutes,
      startedAt: state.startedAt,
      lastSyncAt,
      nextSyncAt,
      platformResults,
    };
  }

  getSyncHistory(userId: string): SyncHistoryEntry[] {
    return this.syncHistory.get(userId) || [];
  }

  private addSyncHistory(userId: string, entry: SyncHistoryEntry): void {
    if (!this.syncHistory.has(userId)) {
      this.syncHistory.set(userId, []);
    }
    const history = this.syncHistory.get(userId)!;
    history.push(entry);
    if (history.length > 50) {
      history.splice(0, history.length - 50);
    }
  }

  private async getSpotifyToken(): Promise<string | null> {
    if (
      this.spotifyTokenCache &&
      this.spotifyTokenCache.expiresAt > Date.now()
    ) {
      return this.spotifyTokenCache.token;
    }

    const clientId = process.env.SPOTIFY_CLIENT_ID;
    const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      return null;
    }

    try {
      const resp = await timedFetch("https://accounts.spotify.com/api/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        },
        body: "grant_type=client_credentials",
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as Record<string, unknown>;
      this.spotifyTokenCache = {
        token: data.access_token as string,
        expiresAt: Date.now() + ((data.expires_in as any) - 60) * 1000,
      };
      return data.access_token as string;
    } catch {
      return null;
    }
  }

  private async fetchSpotifyData(
    artistId: string,
  ): Promise<Partial<StreamingProfileData> | null> {
    const token = await this.getSpotifyToken();
    if (!token) {
      logger.warn(
        "[DataTransfer] No Spotify credentials available, skipping API sync",
      );
      return null;
    }

    const breaker = this.getCircuitBreaker("spotify");
    const fetcher = async () => {
      const [artistResp, topTracksResp] = await Promise.all([
        fetch(`https://api.spotify.com/v1/artists/${artistId}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15_000),
        }),
        fetch(
          `https://api.spotify.com/v1/artists/${artistId}/top-tracks?market=US`,
          {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(15_000),
          },
        ),
      ]);

      if (!artistResp.ok)
        throw new Error(`Spotify artist API returned ${artistResp.status}`);
      const artist = (await artistResp.json()) as Record<string, unknown>;

      let topTracks: Array<{ title: string; streams: number; isrc?: string }> =
        [];
      if (topTracksResp.ok) {
        const ttData = (await topTracksResp.json()) as Record<string, unknown>;
        topTracks = ((ttData.tracks as unknown[]) || [])
          .slice(0, 5)
          .map((t: unknown) => {
            const track = t as Record<string, unknown>;
            return {
              title: track.name as string,
              streams: (track.popularity as number) * 10000,
              isrc: (track.external_ids as any).isrc as string | undefined,
            };
          });
      }

      return {
        artistName: artist.name,
        followers: (artist.followers as any).total,
        monthlyListeners: (artist.followers as any).total,
        genres: artist.genres,
        imageUrl: (artist.images as any)[0].url,
        profileUrl: (artist.external_urls as any).spotify,
        topTracks,
        verified: true,
      } as Partial<StreamingProfileData>;
    };

    if (breaker) {
      return breaker.execute(fetcher, () => null);
    }
    try {
      return await fetcher();
    } catch (err) {
      logger.warn(
        { err: err },
        `[DataTransfer] Spotify fetch failed for ${artistId}:`,
      );
      return null;
    }
  }

  private async fetchAppleMusicData(
    artistId: string,
    sharedTopTracks?: Array<{ title: string; streams: number; isrc?: string }>,
  ): Promise<Partial<StreamingProfileData> | null> {
    const breaker = this.getCircuitBreaker("apple_music");
    const fetcher = async () => {
      // When Spotify shared catalog is available, only look up the artist profile
      // (no songs) to avoid re-importing the same release data from a second source.
      const entityParam = sharedTopTracks ? "musicArtist" : "song";
      const limitParam = sharedTopTracks ? "1" : "10";
      const resp = await timedFetch(
        `https://itunes.apple.com/lookup?id=${artistId}&entity=${entityParam}&limit=${limitParam}`,
      );
      if (!resp.ok) throw new Error(`iTunes API returned ${resp.status}`);
      const data = (await resp.json()) as Record<string, unknown>;
      const results = data.results || [];
      if ((results as any).length === 0) return null;

      const artistResult = (results as any).find(
        (r: Record<string, unknown>) =>
          r.wrapperType === "artist" || r.artistId,
      );
      const songs = (results as any).filter(
        (r: Record<string, unknown>) => r.wrapperType === "track",
      );

      // Guard: artistResult may be undefined if iTunes returns only tracks,
      // and songs[0] may be undefined if the catalog returned artist-only rows.
      if (!artistResult && songs.length === 0) return null;
      const firstSong = songs[0] as Record<string, unknown> | undefined;
      return {
        artistName:
          (artistResult?.artistName as string | undefined) ??
          (firstSong?.artistName as string | undefined) ??
          "Unknown Artist",
        genres: artistResult?.primaryGenreName
          ? [artistResult.primaryGenreName as string]
          : undefined,
        profileUrl: artistResult?.artistLinkUrl as string | undefined,
        imageUrl: firstSong?.artworkUrl100
          ? (firstSong.artworkUrl100 as string).replace("100x100", "500x500")
          : undefined,
        // Use shared Spotify catalog if provided — do NOT re-import from Apple
        topTracks:
          sharedTopTracks ??
          songs.slice(0, 5).map((s: Record<string, unknown>) => ({
            title: s.trackName as string,
            streams: 0,
          })),
        verified: true,
      } as Partial<StreamingProfileData>;
    };

    if (breaker) {
      return breaker.execute(fetcher, () => null);
    }
    try {
      return await fetcher();
    } catch (err) {
      logger.warn(
        { err: err },
        `[DataTransfer] Apple Music fetch failed for ${artistId}:`,
      );
      return null;
    }
  }

  private async fetchYouTubeMusicData(
    channelId: string,
  ): Promise<Partial<StreamingProfileData> | null> {
    const apiKey = process.env.YOUTUBE_API_KEY || process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      return this.fetchYouTubeMusicFallback(channelId);
    }

    const breaker = this.getCircuitBreaker("youtube_music");
    const fetcher = async () => {
      const resp = await timedFetch(
        `https://www.googleapis.com/youtube/v3/channels?part=statistics,snippet&id=${channelId}&key=${apiKey}`,
      );
      if (!resp.ok) throw new Error(`YouTube API returned ${resp.status}`);
      const data = (await resp.json()) as Record<string, unknown>;
      const channel = (data.items as any)[0];
      if (!channel) return null;

      return {
        artistName: channel.snippet.title,
        bio: channel.snippet.description,
        imageUrl: channel.snippet.thumbnails.high.url,
        followers: parseInt(channel.statistics.subscriberCount || "0"),
        totalStreams: parseInt(channel.statistics.viewCount || "0"),
        profileUrl: `https://www.youtube.com/channel/${channelId}`,
        verified: true,
      } as Partial<StreamingProfileData>;
    };

    if (breaker) {
      return breaker.execute(fetcher, () => null);
    }
    try {
      return await fetcher();
    } catch (err) {
      logger.warn(
        { err: err },
        `[DataTransfer] YouTube API fetch failed for ${channelId}:`,
      );
      return this.fetchYouTubeMusicFallback(channelId);
    }
  }

  private async fetchYouTubeMusicFallback(
    channelId: string,
  ): Promise<Partial<StreamingProfileData> | null> {
    try {
      const resp = await timedFetch(
        `https://www.youtube.com/channel/${channelId}`,
        {
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; MaxBooster/1.0)",
            "Accept-Language": "en-US,en;q=0.9",
          },
        },
      );
      if (!resp.ok) return null;
      const html = await resp.text();

      const nameMatch = html.match(
        /<meta\s+property="og:title"\s+content="([^"]+)"/,
      );
      const descMatch = html.match(
        /<meta\s+property="og:description"\s+content="([^"]+)"/,
      );
      const imgMatch = html.match(
        /<meta\s+property="og:image"\s+content="([^"]+)"/,
      );
      const subsMatch = html.match(
        /"subscriberCountText":\s*\{"simpleText":\s*"([^"]+)"/,
      );

      let followers = 0;
      if (subsMatch) {
        const subText = subsMatch[1].replace(/,/g, "");
        const numMatch = subText.match(/([\d.]+)\s*(K|M|B)?/i);
        if (numMatch) {
          let num = parseFloat(numMatch[1]);
          const suffix = (numMatch[2] || "").toUpperCase();
          if (suffix === "K") num *= 1000;
          else if (suffix === "M") num *= 1000000;
          else if (suffix === "B") num *= 1000000000;
          followers = Math.round(num);
        }
      }

      return {
        artistName: nameMatch ? nameMatch[1].trim() : undefined,
        bio: descMatch ? descMatch[1].trim() : undefined,
        imageUrl: imgMatch ? imgMatch[1] : undefined,
        followers,
        profileUrl: `https://www.youtube.com/channel/${channelId}`,
        lastSyncMethod: "scraping",
        verified: true,
      } as Partial<StreamingProfileData>;
    } catch (err) {
      logger.warn(
        { err: err },
        `[DataTransfer] YouTube fallback scrape failed for ${channelId}:`,
      );
      return null;
    }
  }

  private async fetchDeezerData(
    artistId: string,
    sharedTopTracks?: Array<{ title: string; streams: number; isrc?: string }>,
  ): Promise<Partial<StreamingProfileData> | null> {
    const breaker = this.getCircuitBreaker("deezer");
    const fetcher = async () => {
      // When Spotify shared catalog is available, only fetch artist profile (not top tracks)
      // so the release catalog is imported once per sync — not separately from each DSP.
      const requests: Promise<Response>[] = [
        fetch(`https://api.deezer.com/artist/${artistId}`, { signal: AbortSignal.timeout(15_000) }),
      ];
      if (!sharedTopTracks) {
        requests.push(
          fetch(`https://api.deezer.com/artist/${artistId}/top?limit=5`, { signal: AbortSignal.timeout(15_000) }),
        );
      }
      const [artistResp, topResp] = await Promise.all(requests);

      if (!artistResp.ok)
        throw new Error(`Deezer API returned ${artistResp.status}`);
      const artist = (await artistResp.json()) as Record<string, unknown>;
      if (artist.error)
        throw new Error((artist.error as any).message || "Deezer API error");

      let topTracks: Array<{ title: string; streams: number; isrc?: string }>;
      if (sharedTopTracks) {
        topTracks = sharedTopTracks;
      } else if (topResp.ok) {
        const topData = (await topResp.json()) as Record<string, unknown>;
        topTracks = ((topData.data as unknown[]) || [])
          .slice(0, 5)
          .map((t: unknown) => {
            const track = t as Record<string, unknown>;
            return {
              title: track.title as string,
              streams: (track.rank as number) || 0,
            };
          });
      } else {
        topTracks = [];
      }

      return {
        artistName: artist.name as string,
        followers: artist.nb_fan as number,
        imageUrl: (artist.picture_xl || artist.picture_big) as string | undefined,
        profileUrl: artist.link as string,
        topTracks,
        verified: true,
      } as Partial<StreamingProfileData>;
    };

    if (breaker) {
      return breaker.execute(fetcher, () => null);
    }
    try {
      return await fetcher();
    } catch (err) {
      logger.warn(
        { err: err },
        `[DataTransfer] Deezer fetch failed for ${artistId}:`,
      );
      return null;
    }
  }

  private soundCloudClientId: string | null = null;
  private soundCloudClientIdExpiry = 0;

  private async getSoundCloudClientId(): Promise<string | null> {
    if (process.env.SOUNDCLOUD_CLIENT_ID) {
      return process.env.SOUNDCLOUD_CLIENT_ID;
    }

    if (this.soundCloudClientId && this.soundCloudClientIdExpiry > Date.now()) {
      return this.soundCloudClientId;
    }

    try {
      const pageResp = await timedFetch("https://soundcloud.com", {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        },
      });
      if (!pageResp.ok) return null;
      const html = await pageResp.text();

      const scriptUrls = html.match(
        /https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js/g,
      );
      if (!scriptUrls || scriptUrls.length === 0) return null;

      for (const url of scriptUrls.slice(-3)) {
        const jsResp = await timedFetch(url);
        if (!jsResp.ok) continue;
        const js = await jsResp.text();
        const match = js.match(/client_id:"([a-zA-Z0-9]+)"/);
        if (match) {
          this.soundCloudClientId = match[1];
          this.soundCloudClientIdExpiry = Date.now() + 6 * 3600 * 1000;
          logger.info(`[DataTransfer] Auto-discovered SoundCloud client_id`);
          return match[1];
        }
      }
    } catch (err) {
      logger.warn(
        `[DataTransfer] Failed to auto-discover SoundCloud client_id: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return null;
  }

  private async fetchSoundCloudData(
    permalink: string,
  ): Promise<Partial<StreamingProfileData> | null> {
    const breaker = this.getCircuitBreaker("soundcloud");
    const fetcher = async () => {
      const clientId = await this.getSoundCloudClientId();
      if (clientId) {
        const resp = await timedFetch(
          `https://api-v2.soundcloud.com/resolve?url=https://soundcloud.com/${permalink}&client_id=${clientId}`,
        );
        if (resp.ok) {
          const user = (await resp.json()) as {
            username?: string;
            followers_count?: number;
            playback_count?: number;
            description?: string;
            avatar_url?: string;
            permalink_url?: string;
          };
          if (user && user.username) {
            return {
              artistName: user.username,
              followers: user.followers_count || 0,
              totalStreams: user.playback_count || 0,
              bio: user.description,
              imageUrl: user.avatar_url,
              profileUrl:
                user.permalink_url || `https://soundcloud.com/${permalink}`,
              verified: true,
            } as Partial<StreamingProfileData>;
          }
        }
      }

      const resp = await timedFetch(`https://soundcloud.com/${permalink}`, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });
      if (!resp.ok) throw new Error(`SoundCloud returned ${resp.status}`);
      const html = await resp.text();

      const nameMatch = html.match(
        /<meta\s+property="og:title"\s+content="([^"]+)"/,
      );
      const descMatch = html.match(
        /<meta\s+property="og:description"\s+content="([^"]+)"/,
      );
      const imgMatch = html.match(
        /<meta\s+property="og:image"\s+content="([^"]+)"/,
      );

      return {
        artistName: nameMatch
          ? nameMatch[1]
              .replace(/ \| Free Listening.*$/, "")
              .replace(/ \| Listen.*$/, "")
              .trim()
          : permalink,
        bio: descMatch ? descMatch[1].trim() : undefined,
        imageUrl: imgMatch ? imgMatch[1] : undefined,
        profileUrl: `https://soundcloud.com/${permalink}`,
        lastSyncMethod: "scraping",
        verified: true,
      } as Partial<StreamingProfileData>;
    };

    if (breaker) {
      return breaker.execute(fetcher, () => null);
    }
    try {
      return await fetcher();
    } catch (err) {
      logger.warn(
        { err: err },
        `[DataTransfer] SoundCloud fetch failed for ${permalink}:`,
      );
      return null;
    }
  }

  private async fetchTidalData(
    artistId: string,
  ): Promise<Partial<StreamingProfileData> | null> {
    const breaker = this.getCircuitBreaker("tidal");
    const fetcher = async () => {
      const tidalToken = process.env.TIDAL_TOKEN;
      if (tidalToken) {
        try {
          const resp = await timedFetch(
            `https://api.tidal.com/v1/artists/${artistId}?countryCode=US`,
            {
              headers: { "x-tidal-token": tidalToken },
            },
          );
          if (resp.ok) {
            const artist = (await resp.json()) as {
              name?: string;
              picture?: string;
            };
            return {
              artistName: artist.name,
              imageUrl: artist.picture
                ? `https://resources.tidal.com/images/${artist.picture.replace(/-/g, "/")}/750x750.jpg`
                : undefined,
              profileUrl: `https://tidal.com/artist/${artistId}`,
              verified: true,
            } as Partial<StreamingProfileData>;
          }
        } catch {}
      }

      const resp = await timedFetch(
        `https://listen.tidal.com/artist/${artistId}`,
        {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "Accept-Language": "en-US,en;q=0.9",
          },
        },
      );
      if (!resp.ok) throw new Error(`Tidal returned ${resp.status}`);
      const html = await resp.text();

      const nameMatch = html.match(
        /<meta\s+property="og:title"\s+content="([^"]+)"/,
      );
      const imgMatch = html.match(
        /<meta\s+property="og:image"\s+content="([^"]+)"/,
      );
      const descMatch = html.match(
        /<meta\s+property="og:description"\s+content="([^"]+)"/,
      );

      return {
        artistName: nameMatch ? nameMatch[1].trim() : undefined,
        bio: descMatch ? descMatch[1].trim() : undefined,
        imageUrl: imgMatch ? imgMatch[1] : undefined,
        profileUrl: `https://tidal.com/artist/${artistId}`,
        lastSyncMethod: "scraping",
        verified: true,
      } as Partial<StreamingProfileData>;
    };

    if (breaker) {
      return breaker.execute(fetcher, () => null);
    }
    try {
      return await fetcher();
    } catch (err) {
      logger.warn(
        { err: err },
        `[DataTransfer] Tidal fetch failed for ${artistId}:`,
      );
      return null;
    }
  }

  private async fetchBandcampData(
    slug: string,
  ): Promise<Partial<StreamingProfileData> | null> {
    const breaker = this.getCircuitBreaker("bandcamp");
    const fetcher = async () => {
      const html = await fetchBandcampPage(slug);

      const nameMatch = html.match(/<title>([^|<]+)/);
      const bioMatch = html.match(
        /<meta\s+name="description"\s+content="([^"]+)"/,
      );
      const imgMatch = html.match(
        /<img[^>]+class="[^"]*band-photo[^"]*"[^>]+src="([^"]+)"/,
      );

      return {
        artistName: nameMatch ? nameMatch[1].trim() : slug,
        bio: bioMatch ? bioMatch[1].trim() : undefined,
        imageUrl: imgMatch ? imgMatch[1] : undefined,
        profileUrl: `https://${slug}.bandcamp.com`,
        verified: true,
      } as Partial<StreamingProfileData>;
    };

    if (breaker) {
      return breaker.execute(fetcher, () => null);
    }
    try {
      return await fetcher();
    } catch (err) {
      logger.warn(
        { err: err },
        `[DataTransfer] Bandcamp fetch failed for ${slug}:`,
      );
      return null;
    }
  }

  private async fetchAudiomackData(
    slug: string,
  ): Promise<Partial<StreamingProfileData> | null> {
    const breaker = this.getCircuitBreaker("audiomack");
    const fetcher = async () => {
      const resp = await timedFetch(
        `https://api.audiomack.com/v1/artist/${slug}`,
      );
      if (!resp.ok) throw new Error(`Audiomack API returned ${resp.status}`);
      const data = (await resp.json()) as {
        results?: {
          name?: string;
          followers?: number;
          plays?: number;
          image?: string;
          url?: string;
          bio?: string;
        };
      };
      const artist = data.results;
      if (!artist) return null;

      return {
        artistName: artist.name,
        followers: artist.followers,
        totalStreams: artist.plays,
        imageUrl: artist.image,
        profileUrl: artist.url || `https://audiomack.com/${slug}`,
        bio: artist.bio,
        verified: true,
      } as Partial<StreamingProfileData>;
    };

    if (breaker) {
      return breaker.execute(fetcher, () => null);
    }
    try {
      return await fetcher();
    } catch (err) {
      logger.warn(
        { err: err },
        `[DataTransfer] Audiomack fetch failed for ${slug}:`,
      );
      return null;
    }
  }

  private async fetchPlatformData(
    platformId: string,
    artistId: string,
    sharedTopTracks?: Array<{ title: string; streams: number; isrc?: string }>,
  ): Promise<Partial<StreamingProfileData> | null> {
    logger.info(
      `[DataTransfer] Fetching data for ${platformId} artist: ${artistId}`,
    );

    try {
      switch (platformId) {
        case "spotify":
          return await this.fetchSpotifyData(artistId);
        case "apple_music":
          // Use shared Spotify catalog when available — skip Apple's own song lookup
          // so the release catalog is only imported once per sync cycle.
          return await this.fetchAppleMusicData(artistId, sharedTopTracks);
        case "youtube_music":
          return await this.fetchYouTubeMusicData(artistId);
        case "deezer":
          // Use shared Spotify catalog when available — skip Deezer's own top-track fetch.
          return await this.fetchDeezerData(artistId, sharedTopTracks);
        case "soundcloud":
          return await this.fetchSoundCloudData(artistId);
        case "tidal":
          return await this.fetchTidalData(artistId);
        case "bandcamp":
          return await this.fetchBandcampData(artistId);
        case "audiomack":
          return await this.fetchAudiomackData(artistId);
        case "amazon_music":
        case "beatport":
          return {
            lastSyncMethod: "manual",
            verified: true,
          } as Partial<StreamingProfileData>;
        default:
          return null;
      }
    } catch (err) {
      logger.warn(
        { err: err },
        `[DataTransfer] Platform fetch failed for ${platformId}/${artistId}:`,
      );
      return null;
    }
  }

  // ─── Catalog scanning methods ─────────────────────────────────────────────

  private async fetchSpotifyAlbums(
    artistId: string,
    artistName: string,
  ): Promise<ScannedRelease[]> {
    const token = await this.getSpotifyToken();

    if (token) {
      try {
        const results: ScannedRelease[] = [];
        let url: string | null =
          `https://api.spotify.com/v1/artists/${artistId}/albums?include_groups=album,single,ep&limit=50&market=US`;
        let spotifyApiBlocked = false;
        const seenPages = new Set<string>();

        while (url) {
          const pageUrl = new URL(url);
          if (pageUrl.origin !== "https://api.spotify.com" || !pageUrl.pathname.startsWith("/v1/") ||
              pageUrl.username || pageUrl.password || pageUrl.hash) throw new Error("Invalid Spotify album cursor");
          if (seenPages.has(pageUrl.href) || seenPages.size >= 1000) throw new Error("Spotify album pagination did not exhaust");
          seenPages.add(pageUrl.href);
          const resp = await timedFetch(url, {
            headers: { Authorization: `Bearer ${token}` },
            redirect: "error",
          });

          if (!resp.ok) {
            // Detect premium-subscription block on the developer app — the
            // Spotify API responds with a plain-text message (not JSON) when the
            // app owner's account doesn't have an active Spotify premium
            // subscription.  In that case we fall through to the iTunes catalog.
            const body = await resp.text().catch(() => "");
            if (results.length === 0 && (body.toLowerCase().includes("premium") || resp.status === 403)) {
              logger.warn(
                `[DataTransfer] Spotify API blocked (status ${resp.status}): ${body.slice(0, 120)} — falling back to iTunes catalog`,
              );
              spotifyApiBlocked = true;
            } else {
              throw new Error(`Spotify albums request failed: ${resp.status}`);
            }
            break;
          }

          const data = (await resp.json()) as {
            items?: Array<{
              id?: string;
              name?: string;
              album_type?: string;
              total_tracks?: number;
              artists?: Array<{ name?: string }>;
              release_date?: string;
              images?: Array<{ url?: string }>;
              external_urls?: { spotify?: string };
              external_ids?: { upc?: string };
              genres?: string[];
            }>;
            next?: string | null;
          };
          for (const item of data.items || []) {
            const type =
              item.album_type === "album"
                ? (item.total_tracks ?? 0) >= 6
                  ? "album"
                  : "EP"
                : "single";
            results.push({
              id: `spotify-${item.id}`,
              externalId: item.id ?? "",
              platformId: "spotify",
              title: item.name ?? "",
              artistName: item.artists?.[0]?.name || artistName,
              releaseType: type as "single" | "EP" | "album",
              releaseDate: item.release_date || null,
              trackCount: item.total_tracks || 1,
              coverUrl: item.images?.[0]?.url,
              platformUrl: item.external_urls?.spotify,
              upc: item.external_ids?.upc,
              genre: item.genres?.[0],
            });
          }

           // Follow Spotify's pagination until the provider reports no next
           // page. The previous local 100-release cap silently truncated
           // larger artist catalogs.
           if (!Array.isArray(data.items) || (data.next !== null && typeof data.next !== "string")) {
             throw new Error("Malformed Spotify album pagination");
           }
           if (data.next === "") throw new Error("Malformed Spotify album cursor");
           url = data.next || null;
        }

        if (results.length > 0) {
          // Sequential albums bound concurrency; every track page is required.
          const { collectSpotifyPages } = await import("./catalogPagination.js");
          for (const release of results) {
            const tracks = await collectSpotifyPages<{
              name?: string; track_number?: number; duration_ms?: number;
              external_ids?: { isrc?: string };
            }>(
              `https://api.spotify.com/v1/albums/${release.externalId}/tracks?limit=50`,
              token, timedFetch,
            );
            release.tracks = tracks.map((track, index) => ({
              title: track.name ?? "",
              trackNumber: track.track_number || index + 1,
              isrc: track.external_ids?.isrc,
              duration: track.duration_ms === undefined ? undefined : Math.round(track.duration_ms / 1000),
            }));
            release.trackCount = tracks.length;
          }
          logger.info(
            `[DataTransfer] Spotify API returned ${results.length} releases for artist ${artistId}`,
          );
          return results;
        }

        // An authoritative empty catalog is not a reason to import namesakes.
        if (!spotifyApiBlocked) return [];
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          `[DataTransfer] Spotify album scan error for ${artistId}:`,
        );
        throw err;
      }
    } else {
      logger.info(
        `[DataTransfer] No Spotify token — going direct to iTunes catalog for artist "${artistName}"`,
      );
    }

    // ── iTunes/Apple Music catalog (credential-free) ──────────────────────────
    // Cross-provider discovery is only a partial candidate catalog, never
    // evidence of the contents or exhaustion of the Spotify artist catalog.
    const itunesReleases = await this.fetchItunesCatalogByArtistName(
      artistName,
      "spotify",
    );
    if (itunesReleases?.length > 0) {
      logger.info(
        `[DataTransfer] iTunes catalog returned ${itunesReleases?.length} releases for "${artistName}"`,
      );
      return itunesReleases;
    }

    // ── MusicBrainz last-resort fallback ─────────────────────────────────────
    logger.info(
      `[DataTransfer] iTunes returned 0 results — trying MusicBrainz for artist ${artistId}`,
    );
    return this.fetchMusicBrainzAlbums(artistId, artistName);
  }

  /**
   * Fetch a bounded candidate catalog from the iTunes / Apple Music search API.
   * Cross-provider availability and namesake identity are not authoritative.
   *
   * The iTunes search API is public and free — no authentication required.
   * We search by artist name, pick the best-matching artist ID, then pull all
   * their albums and singles (up to 200 items).
   */
  private async fetchItunesCatalogByArtistName(
    artistName: string,
    platformId: string,
  ): Promise<ScannedRelease[]> {
    if (!artistName || artistName === "Unknown Artist") return [];

    try {
      // Step 1 — Find the iTunes artist ID by name
      const searchResp = await timedFetch(
        `https://itunes.apple.com/search?term=${encodeURIComponent(artistName)}&entity=album&limit=50&country=US`,
      );
      if (!searchResp.ok) return [];

      const searchData = (await searchResp.json()) as {
        results?: Record<string, unknown>[];
      };
      const items: Record<string, unknown>[] = searchData.results || [];
      if (items.length === 0) return [];

      const expectedArtistName = normalizeArtistNameForIdentity(artistName);
      // Only accept an exact normalized artist-name match. Picking the most
      // frequent result is not an identity check and can select a namesake.
      const exactItems = items.filter(
        (item) =>
          expectedArtistName &&
          normalizeArtistNameForIdentity(item.artistName) ===
            expectedArtistName,
      );
      if (exactItems.length === 0) {
        logger.warn(
          `[DataTransfer] iTunes artist lookup rejected non-exact match for "${artistName}"`,
        );
        return [];
      }

      // Among exact-name results, choose the artist ID appearing most often.
      const idCounts: Record<number, number> = {};
      for (const item of exactItems) {
        const aid = item?.artistId as number | undefined;
        if (aid) idCounts[aid] = (idCounts[aid] || 0) + 1;
      }
      const bestId = Number(
        Object.entries(idCounts).sort((a, b) => b[1] - a[1])[0]?.[0],
      );
      if (!bestId) return [];

      // Step 2 — Get all releases for that artist ID (up to 200)
      const lookupResp = await timedFetch(
        `https://itunes.apple.com/lookup?id=${bestId}&entity=album&limit=200&country=US`,
      );
      if (!lookupResp?.ok) return [];

      const lookupData = (await lookupResp?.json()) as {
        results?: Record<string, unknown>[];
      };
      interface ItunesCollection {
        wrapperType?: string;
        collectionId?: number | string;
        collectionName?: string;
        artistName?: string;
        trackCount?: number;
        releaseDate?: string;
        artworkUrl100?: string;
        collectionViewUrl?: string;
        primaryGenreName?: string;
      }
      const releases = (lookupData?.results || []).filter(
        (r: Record<string, unknown>) =>
          (r?.wrapperType === "collection" || r?.collectionId) &&
          normalizeArtistNameForIdentity(r.artistName) === expectedArtistName,
      ) as ItunesCollection[];

      if (releases.length === 0) return [];

      const resolvedArtistName = releases[0]?.artistName || artistName;

      const normalizeType = (trackCount: number): "single" | "EP" | "album" => {
        if (trackCount <= 2) return "single";
        if (trackCount <= 6) return "EP";
        return "album";
      };

      return releases?.map((item): ScannedRelease => ({
        id: `itunes-${item?.collectionId}`,
        externalId: String(item?.collectionId),
        platformId,
        title:
          item?.collectionName?.replace(/ - Single$| - EP$/, "") ||
          item?.collectionName ||
          "",
        artistName: item.artistName || resolvedArtistName,
        releaseType: item.collectionName?.endsWith(" - Single")
          ? "single"
          : item?.collectionName?.endsWith(" - EP")
            ? "EP"
            : normalizeType(item?.trackCount || 1),
        releaseDate: item.releaseDate ? item?.releaseDate.split("T")[0] : null,
        trackCount: item.trackCount || 1,
        coverUrl: item.artworkUrl100?.replace("100x100bb", "600x600bb"),
        platformUrl: item.collectionViewUrl,
        upc: undefined,
        genre: item.primaryGenreName || undefined,
      }));
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        `[DataTransfer] iTunes catalog lookup failed for "${artistName}":`,
      );
      return [];
    }
  }

  /**
   * MusicBrainz open-catalog fallback for Spotify scans.
   *
   * MusicBrainz is a freely licensed music encyclopedia — no API credentials
   * required.  We resolve the Spotify artist ID to a MusicBrainz MBID via their
   * URL relationship lookup, then fetch all official release-groups for that artist.
   *
   * Rate-limit note: MusicBrainz asks for ≤1 req/s for unauthenticated callers.
   * We stagger two calls with a short delay and include a descriptive User-Agent
   * as required by their terms of service.
   */
  private async fetchMusicBrainzAlbums(
    spotifyArtistId: string,
    artistName: string,
  ): Promise<ScannedRelease[]> {
    const UA =
      "MaxBooster/1.0 (maxbooster.replit.app; music career management platform)";
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

    try {
      // ── Step 1: Resolve Spotify artist ID → MusicBrainz MBID ──────────────
      let mbid: string | null = null;

      try {
        const spotifyUrl = `https://open.spotify.com/artist/${spotifyArtistId}`;
        const urlResp = await timedFetch(
          `https://musicbrainz.org/ws/2/url?resource=${encodeURIComponent(spotifyUrl)}&inc=artist-rels&fmt=json`,
          { headers: { "User-Agent": UA } },
        );
        if (urlResp?.ok) {
          const urlData = (await urlResp?.json()) as {
            relations?: Array<{
              "target-type"?: string;
              artist?: { id?: string };
            }>;
          };
          const artistRel = (urlData?.relations || []).find(
            (r) => r["target-type"] === "artist",
          );
          mbid = artistRel?.artist?.id || null;
        }
      } catch {
        /* non-fatal — fall through to name search */
      }

      // ── Step 2: Fall back to name search if URL lookup missed ─────────────
      if (!mbid && artistName && artistName !== "Unknown Artist") {
        await delay(300); // respect rate limit
        try {
          const searchResp = await timedFetch(
            `https://musicbrainz.org/ws/2/artist/?query=${encodeURIComponent(artistName)}&fmt=json&limit=5`,
            { headers: { "User-Agent": UA } },
          );
          if (searchResp?.ok) {
            const searchData = (await searchResp?.json()) as {
              artists?: Array<{ id?: string; name?: string }>;
            };
            const expectedName = artistName
              .normalize("NFD")
              .replace(/[\u0300-\u036f]/g, "")
              .toLowerCase()
              .replace(/[^a-z0-9]/g, "");
            const exactArtist = searchData?.artists?.find(
              (artist) =>
                String(artist.name ?? "")
                  .normalize("NFD")
                  .replace(/[\u0300-\u036f]/g, "")
                  .toLowerCase()
                  .replace(/[^a-z0-9]/g, "") === expectedName,
            );
            mbid = exactArtist?.id || null;
          }
        } catch {
          /* non-fatal */
        }
      }

      if (!mbid) {
        logger.warn(
          `[DataTransfer] MusicBrainz: could not resolve MBID for Spotify artist ${spotifyArtistId}`,
        );
        return [];
      }

      // ── Step 3: Fetch release-groups (with genre tags + release counts) ─────
      await delay(300);
      const rgResp = await timedFetch(
        `https://musicbrainz.org/ws/2/release-group?artist=${mbid}&type=album%7Csingle%7Cep&fmt=json&limit=100&inc=tags%2Breleases`,
        { headers: { "User-Agent": UA } },
      );
      if (!rgResp?.ok) return [];

      interface MbRelease {
        "track-count"?: number;
        media?: Array<{ "track-count"?: number }>;
        barcode?: string;
      }
      interface MbReleaseGroup {
        id?: string;
        title?: string;
        "primary-type"?: string;
        "secondary-types"?: string[];
        "first-release-date"?: string;
        releases?: MbRelease[];
        tags?: Array<{ name?: string; count?: number }>;
      }
      const rgData = (await rgResp?.json()) as {
        "release-groups"?: MbReleaseGroup[];
      };
      const groups: MbReleaseGroup[] = rgData["release-groups"] || [];

      const normalizeType = (
        primary: string,
        secondary: string[],
      ): "single" | "EP" | "album" => {
        const t = (primary || "").toLowerCase();
        if (t === "single") return "single";
        if (
          t === "ep" ||
          (secondary || []).map((s: string) => s?.toLowerCase()).includes("ep")
        )
          return "EP";
        return "album";
      };

      // ── Step 4: Batch-resolve cover art from Cover Art Archive ────────────
      // CAA is hosted by the Internet Archive — no strict rate limit, but we
      // use controlled concurrency (8 parallel) to be polite and avoid errors.
      const coverUrlMap = new Map<string, string>();
      const CAA_CONCURRENCY = 8;
      for (let i = 0; i < groups.length; i += CAA_CONCURRENCY) {
        const chunk = groups?.slice(i, i + CAA_CONCURRENCY);
        await Promise.allSettled(
          chunk?.map(async (rg) => {
            try {
              const caaResp = await timedFetch(
                `https://coverartarchive.org/release-group/${rg.id}`,
                {
                  headers: { "User-Agent": UA },
                  signal: AbortSignal.timeout(4000),
                },
              );
              if (caaResp?.ok) {
                const caaData = (await caaResp?.json()) as {
                  images?: Array<{
                    front?: boolean;
                    thumbnails?: {
                      "500"?: string;
                      large?: string;
                    };
                    image?: string;
                  }>;
                };
                const frontImg =
                  (caaData?.images || []).find((img) => img?.front) ||
                  caaData?.images?.[0];
                if (frontImg && rg.id) {
                  const url =
                    frontImg?.thumbnails?.["500"] ||
                    frontImg?.thumbnails?.large ||
                    frontImg?.image;
                  if (url) coverUrlMap?.set(rg.id, url);
                }
              }
            } catch {
              /* non-fatal — no cover art */
            }
          }),
        );
      }

      const results: ScannedRelease[] = groups?.map((rg): ScannedRelease => {
        // Best-effort track count from the first release in the release-group
        const firstRelease = (rg?.releases || [])[0];
        const trackCount =
          firstRelease?.["track-count"] ||
          firstRelease?.media?.[0]?.["track-count"] ||
          1;
        // Top genre tag (highest vote count wins)
        const topTag = (rg?.tags || []).sort(
          (a, b) => (b?.count || 0) - (a?.count || 0),
        )[0];
        return {
          id: `mb-${rg?.id}`,
          externalId: rg.id ?? "",
          platformId: "spotify",
          title: rg.title ?? "",
          artistName,
          releaseType: normalizeType(
            rg["primary-type"] || "album",
            rg["secondary-types"] || [],
          ),
          releaseDate: rg["first-release-date"] || null,
          trackCount,
          coverUrl: rg.id ? coverUrlMap.get(rg.id) : undefined,
          platformUrl: `https://musicbrainz.org/release-group/${rg.id}`,
          genre: topTag?.name,
          upc: firstRelease?.barcode,
        };
      });

      logger.info(
        `[DataTransfer] MusicBrainz returned ${results.length} release-group(s) for artist ${artistName} (mbid=${mbid}, ${coverUrlMap?.size} with cover art)`,
      );
      return results;
    } catch (err) {
      logger.warn(
        `[DataTransfer] MusicBrainz fallback failed for ${spotifyArtistId}:`,
        (err as any)?.message,
      );
      return [];
    }
  }

  private async fetchAppleMusicAlbums(
    artistId: string,
    artistName: string,
  ): Promise<ScannedRelease[]> {
    try {
      const resp = await timedFetch(
        `https://itunes.apple.com/lookup?id=${artistId}&entity=album&limit=200`,
      );
      if (!resp?.ok) return [];
      const data = (await resp?.json()) as Record<string, unknown>;
      const albums = ((data?.results || []) as any).filter(
        (r: Record<string, unknown>) =>
          r?.collectionType === "Album" || r?.wrapperType === "collection",
      );

      return albums?.map((item: Record<string, unknown>) => ({
        id: `apple-${item?.collectionId}`,
        externalId: String(item?.collectionId),
        platformId: "apple_music",
        title: item.collectionName,
        artistName: item.artistName || artistName,
        releaseType: ((item?.trackCount as number) >= 6
          ? "album"
          : (item?.trackCount as number) >= 3
            ? "EP"
            : "single") as "single" | "EP" | "album",
        releaseDate: item.releaseDate ? (item?.releaseDate as any).split("T")[0] : null,
        trackCount: (item.trackCount as number) || 1,
        coverUrl: (item.artworkUrl100 as any)?.replace("100x100", "600x600"),
        platformUrl: item.collectionViewUrl,
        genre: item.primaryGenreName,
      }));
    } catch (err) {
      logger.warn(
        { err: err },
        `[DataTransfer] Apple Music album scan failed for ${artistId}:`,
      );
      return [];
    }
  }

  private async fetchDeezerAlbums(
    artistId: string,
    artistName: string,
  ): Promise<ScannedRelease[]> {
    try {
      const results: ScannedRelease[] = [];
      let url: string | null =
        `https://api.deezer.com/artist/${artistId}/albums?limit=50`;
      const seenPages = new Set<string>();
      while (url) {
        const pageUrl = new URL(url);
        if (pageUrl.origin !== "https://api.deezer.com" || pageUrl.username || pageUrl.password ||
            pageUrl.hash || seenPages.has(pageUrl.href) || seenPages.size >= 1000) {
          throw new Error("Deezer pagination is invalid or did not exhaust");
        }
        seenPages.add(pageUrl.href);
        const resp = await timedFetch(url, { redirect: "error" });
        if (!resp?.ok) {
          throw new Error(`Deezer catalog page failed with status ${resp.status}`);
        }
        const data = (await resp?.json()) as Record<string, unknown>;
        if (data?.error) {
          throw new Error("Deezer returned a catalog error");
        }
        if (!Array.isArray(data.data)) throw new Error("Deezer returned an invalid catalog page");
        for (const item of ((data?.data || []) as any[])) {
          results.push({
            id: `deezer-${item?.id}`,
            externalId: String(item?.id),
            platformId: "deezer",
            title: item.title,
            artistName,
            releaseType: ((item?.nb_tracks as number) >= 6
              ? "album"
              : (item?.nb_tracks as number) >= 3
                ? "EP"
                : "single") as "single" | "EP" | "album",
            releaseDate: item.release_date || null,
            trackCount: (item.nb_tracks as number) || 1,
            coverUrl: item.cover_xl || item?.cover_big || item?.cover_medium,
            platformUrl: item.link,
            upc: item.upc,
            genre: (item.genres as any)?.data?.[0]?.name,
          });
        }
        if (data.next !== undefined && data.next !== null &&
            (typeof data.next !== "string" || !data.next)) throw new Error("Invalid Deezer next cursor");
        url = typeof data.next === "string" ? data.next : null;
      }
      return results;
    } catch (err) {
      logger.warn(
        { err: err },
        `[DataTransfer] Deezer album scan failed for ${artistId}:`,
      );
      throw err;
    }
  }

  /**
   * Deezer artist-name search → album list.
   *
   * Used as a secondary proxy when the iTunes catalog returns nothing.
   * Searches by artist name, picks the best match, then fetches their albums.
   * No authentication required.
   */
  private async fetchDeezerCatalogByArtistName(
    artistName: string,
    platformId: string,
  ): Promise<ScannedRelease[]> {
    if (!artistName || artistName === "Unknown Artist") return [];
    try {
      const searchResp = await timedFetch(
        `https://api.deezer.com/search/artist?q=${encodeURIComponent(artistName)}&limit=5`,
      );
      if (!searchResp?.ok) return [];
      const searchData = (await searchResp?.json()) as Record<string, unknown>;
      const artists: Record<string, unknown>[] = (searchData?.data as Record<string, unknown>[]) || [];
      if (artists?.length === 0) return [];

      const expectedArtistName = normalizeArtistNameForIdentity(artistName);
      const exactArtists = artists.filter(
        (artist) =>
          normalizeArtistNameForIdentity(artist.name) === expectedArtistName,
      );
      const bestArtist = exactArtists.sort(
        (a, b) => Number(b.nb_fan || 0) - Number(a.nb_fan || 0),
      )[0];

      if (!bestArtist?.id) return [];

      const albumResp = await timedFetch(
        `https://api.deezer.com/artist/${bestArtist.id}/albums?limit=50`,
      );
      if (!albumResp?.ok) return [];
      const albumData = (await albumResp?.json()) as Record<string, unknown>;
      if (albumData?.error) return [];

      return ((albumData?.data || []) as any).map((item: Record<string, unknown>) => ({
        id: `deezer-proxy-${item?.id}`,
        externalId: String(item?.id),
        platformId,
        title: item.title,
        artistName,
        releaseType: ((item?.nb_tracks as number) >= 6
          ? "album"
          : (item?.nb_tracks as number) >= 3
            ? "EP"
            : "single") as "single" | "EP" | "album",
        releaseDate: item.release_date || null,
        trackCount: (item.nb_tracks as number) || 1,
        coverUrl: item.cover_xl || item?.cover_big || item?.cover_medium,
        platformUrl: item.link,
        upc: item.upc,
        genre: (item.genres as any)?.data?.[0]?.name,
      }));
    } catch (err) {
      logger.warn(
        `[DataTransfer] Deezer catalog proxy failed for "${artistName}":`,
        (err as any)?.message,
      );
      return [];
    }
  }

  private async fetchSoundCloudAlbums(
    permalink: string,
    artistName: string,
  ): Promise<{ releases: ScannedRelease[]; exhausted: boolean }> {
    try {
      let exhausted = true;
      const clientId = await this.getSoundCloudClientId();
      if (!clientId) throw new Error("SoundCloud catalog credentials unavailable");

      const userResp = await timedFetch(
        `https://api-v2.soundcloud.com/resolve?url=https://soundcloud.com/${permalink}&client_id=${clientId}`,
      );
      if (!userResp?.ok) throw new Error(`SoundCloud profile lookup failed: ${userResp.status}`);
      const user = (await userResp?.json()) as Record<string, unknown>;
      if (!user?.id) throw new Error("SoundCloud profile lookup returned no artist ID");

      const fetchAll = async (initialUrl: string): Promise<any[]> => {
        const collection: any[] = [];
        let nextUrl: string | null = initialUrl;
        let pages = 0;
        while (nextUrl && pages < 100) {
          const response = await timedFetch(nextUrl);
          if (!response.ok) {
            throw new Error(
              `SoundCloud catalog page failed with status ${response.status}`,
            );
          }
          const data = (await response.json()) as Record<string, unknown>;
          if (!Array.isArray(data.collection)) throw new Error("SoundCloud returned an invalid catalog page");
          collection.push(...((data.collection || []) as any[]));
          nextUrl =
            typeof data.next_href === "string" ? data.next_href : null;
          pages++;
        }
        if (nextUrl) exhausted = false;
        return collection;
      };

      const [playlists, tracks] = await Promise.all([
        fetchAll(
          `https://api-v2.soundcloud.com/users/${user.id}/playlists?client_id=${clientId}&limit=50`,
        ),
        fetchAll(
          `https://api-v2.soundcloud.com/users/${user.id}/tracks?client_id=${clientId}&limit=50`,
        ),
      ]);

      const results: ScannedRelease[] = [];

      for (const pl of playlists) {
        const trackCount = pl?.track_count || pl?.tracks?.length || 1;
        results?.push({
          id: `soundcloud-pl-${pl?.id}`,
          externalId: String(pl?.id),
          platformId: "soundcloud",
          title: pl.title,
          artistName: pl.user?.username || artistName,
          releaseType:
            trackCount >= 6 ? "album" : trackCount >= 3 ? "EP" : "single",
          releaseDate:
            pl?.release_date || pl?.created_at?.split("T")[0] || null,
          trackCount,
          coverUrl: pl.artwork_url?.replace("-large", "-t500x500"),
          platformUrl: pl.permalink_url,
          genre: pl.genre || pl?.tracks?.[0]?.genre || undefined,
        });
      }

      for (const track of tracks) {
        results?.push({
          id: `soundcloud-tr-${track?.id}`,
          externalId: String(track?.id),
          platformId: "soundcloud",
          title: track.title,
          artistName: track.user?.username || artistName,
          releaseType: "single",
          releaseDate:
            track?.release_date || track?.created_at?.split("T")[0] || null,
          trackCount: 1,
          coverUrl: track.artwork_url?.replace("-large", "-t500x500"),
          platformUrl: track.permalink_url,
          genre: track.genre || undefined,
        });
      }

      return { releases: results, exhausted };
    } catch (err) {
      logger.warn(
        { err: err },
        `[DataTransfer] SoundCloud album scan failed for ${permalink}:`,
      );
      throw err;
    }
  }

  private async fetchBandcampAlbums(
    slug: string,
    artistName: string,
  ): Promise<ScannedRelease[]> {
    try {
      const html = await fetchBandcampPage(slug, "/music");

      const results: ScannedRelease[] = [];
      const itemRegex = /<li[^>]*data-item-id="[^"]*"[^>]*>[\s\S]*?<\/li>/g;
      const titleRegex = /<p[^>]*class="title"[^>]*>([\s\S]*?)<\/p>/;
      const imgRegex = /<img[^>]+src="([^"]+)"/;
      const linkRegex = /<a[^>]+href="([^"]+)"/;
      const typeRegex = /\/(album|track)\//;

      let match: RegExpExecArray | null;
      while ((match = itemRegex.exec(html)) !== null && results.length < 30) {
        const block = match[0];
        const titleM = titleRegex.exec(block);
        const imgM = imgRegex.exec(block);
        const linkM = linkRegex.exec(block);
        const typeM = linkM ? typeRegex.exec(linkM[1]) : null;

        const title = titleM ? titleM[1].replace(/<[^>]+>/g, "").trim() : null;
        if (!title) continue;

        const rawType = typeM![1];
        const releaseType = rawType === "album" ? "album" : "single";
        const href = linkM![1] || "";
        const fullUrl = href.startsWith("http")
          ? href
          : `https://${slug}.bandcamp.com${href}`;

        results.push({
          id: `bandcamp-${Buffer.from(fullUrl).toString("base64").substring(0, 16)}`,
          externalId: fullUrl,
          platformId: "bandcamp",
          title,
          artistName,
          releaseType: releaseType as "single" | "EP" | "album",
          releaseDate: null,
          trackCount: releaseType === "album" ? 5 : 1,
          coverUrl: imgM![1],
          platformUrl: fullUrl,
        });
      }

      return results;
    } catch (err) {
      logger.warn(
        { err: err },
        `[DataTransfer] Bandcamp album scan failed for ${slug}:`,
      );
      return [];
    }
  }

  private async fetchAudiomackAlbums(
    slug: string,
    artistName: string,
  ): Promise<ScannedRelease[]> {
    try {
      const resp = await timedFetch(
        `https://api.audiomack.com/v1/artist/${slug}/playlists?limit=20`,
      );
      if (!resp.ok) return [];
      const data = (await resp.json()) as Record<string, unknown>;
      const items = data.results || data.data || [];

      return (items as any).map((item: Record<string, unknown>) => ({
        id: `audiomack-${item.id || item.slug}`,
        externalId: String(item.id || item.slug),
        platformId: "audiomack",
        title: item.title,
        artistName: (item.artist as Error).name || artistName,
        releaseType: ((item.song_count as any) >= 6
          ? "album"
          : (item.song_count as any) >= 3
            ? "EP"
            : "single") as "single" | "EP" | "album",
        releaseDate: item.released_at
          ? new Date((item.released_at as number) * 1000).toISOString().split("T")[0]
          : null,
        trackCount: item.song_count || 1,
        coverUrl: item.image,
        platformUrl: item.url || `https://audiomack.com/${slug}/${item.slug}`,
      }));
    } catch (err) {
      logger.warn(
        { err: err },
        `[DataTransfer] Audiomack album scan failed for ${slug}:`,
      );
      return [];
    }
  }

  async scanReleasesFromProfile(
    userId: string,
    platformId: string,
  ): Promise<CatalogScanResult> {
    // Hydrate from DB first if the in-memory map is missing this user/platform
    // (common after a server restart when the map hasn't been populated yet).
    if (
      !this.linkedProfiles.has(userId) ||
      !this.linkedProfiles.get(userId)!.has(platformId)
    ) {
      await this.hydrateProfilesFromStorage(userId);
    }

    const userProfiles = this.linkedProfiles.get(userId);
    if (!userProfiles || !userProfiles.has(platformId)) {
      throw new Error("Profile not linked");
    }

    const profile = userProfiles.get(platformId)!;
    return this.scanReleasesForArtist(
      platformId,
      profile.artistId,
      profile.artistName || "Unknown Artist",
    );
  }

  async scanReleasesFromProfileUrl(
    platformId: string,
    profileUrl: string,
    artistName: string,
  ): Promise<CatalogScanResult> {
    return this.scanReleasesForArtist(
      platformId,
      this.extractArtistIdFromUrl(platformId, profileUrl),
      artistName || "Unknown Artist",
    );
  }

  private async scanReleasesForArtist(
    platformId: string,
    artistId: string,
    artistName: string,
  ): Promise<CatalogScanResult> {
    logger.info(
      `[DataTransfer] Scanning catalog for ${platformId} / artist "${artistName}" (${artistId})`,
    );

    // Normalize: accept both hyphenated slugs ('apple-music') and the
    // legacy snake_case ids ('apple_music') that profile keys use.
    const normId = platformId.replace(/-/g, "_");

    // Resolve scannerAlias — e.g. 'itunes' and 'apple-music' both delegate
    // to the apple_music scanner which uses the iTunes lookup API.
    const platformMeta = STREAMING_PLATFORMS.find(
      (p) => p.id === normId || p.slug === platformId,
    );
    const scannerKey =
      (platformMeta as Record<string, unknown>).scannerAlias ?? normId;

    // Manual-only platforms (DJ pools, gaming stores, social CMS) have no
    // automated catalog retrieval path.
    if (platformMeta!.syncMethod === "manual") {
      logger.warn(
        `[DataTransfer] "${platformId}" is manual-entry only — no automated scanner. ` +
          `Category: ${platformMeta!.category}`,
      );
      return {
        releases: [],
        coverage: {
          status: "manual",
          method: "manual",
          complete: false,
          reason: "This platform requires a manual catalog import.",
        },
      };
    }

    // ── Dedicated scanners ────────────────────────────────────────────────────
    // These platforms have a stable, free public API that we query directly.
    switch (scannerKey) {
      case "spotify": {
        const releases = await this.fetchSpotifyAlbums(artistId, artistName);
        return {
          releases,
          coverage: this.coverageForScanner("spotify", releases.length),
        };
      }
      case "apple_music": {
        const releases = await this.fetchAppleMusicAlbums(artistId, artistName);
        return {
          releases,
          coverage: this.coverageForScanner("apple_music", releases.length),
        };
      }
      case "deezer": {
        const releases = await this.fetchDeezerAlbums(artistId, artistName);
        return {
          releases,
          coverage: this.coverageForScanner("deezer", releases.length),
        };
      }
      case "soundcloud": {
        const scan = await this.fetchSoundCloudAlbums(artistId, artistName);
        return {
          releases: scan.releases,
          coverage: {
            status: scan.exhausted ? "complete" : "partial",
            method: "dedicated",
            complete: scan.exhausted,
            reason: scan.exhausted
              ? "SoundCloud playlist and track cursors were exhausted."
              : "SoundCloud page limit reached with an unconsumed cursor; more releases may exist.",
          },
        };
      }
      case "bandcamp": {
        const releases = await this.fetchBandcampAlbums(artistId, artistName);
        return {
          releases,
          coverage: this.coverageForScanner("bandcamp", releases.length),
        };
      }
      case "audiomack": {
        const releases = await this.fetchAudiomackAlbums(artistId, artistName);
        return {
          releases,
          coverage: this.coverageForScanner("audiomack", releases.length),
        };
      }
    }

    // ── iTunes proxy fallback (covers all 97 DistroKid DSPs) ─────────────────
    // DistroKid distributes to all registered platforms simultaneously, so the
    // Apple Music / iTunes catalog carries an identical copy of every release.
    // For any platform without a dedicated scanner we use iTunes as a proxy —
    // the artist name is sufficient to identify the right catalog.
    logger.info(
      `[DataTransfer] No dedicated scanner for "${platformId}" ` +
        `(syncMethod: ${platformMeta!.syncMethod ?? "proxy"}) — ` +
        `using iTunes proxy catalog for artist "${artistName}"`,
    );

    const proxyReleases = await this.fetchItunesCatalogByArtistName(
      artistName,
      platformId,
    );
    if (proxyReleases.length > 0) {
      logger.info(
        `[DataTransfer] iTunes proxy returned ${proxyReleases.length} releases ` +
          `for "${artistName}" (routed via ${platformId})`,
      );
      return {
        releases: proxyReleases,
        coverage: {
          status: "proxy",
          method: "proxy",
          complete: false,
          reason:
            "The artist identity was matched by name through an iTunes proxy; this is not an independently verified platform catalog.",
          limit: 200,
        },
      };
    }

    // Secondary proxy: Deezer artist-name search
    logger.info(
      `[DataTransfer] iTunes proxy returned 0 results — trying Deezer name search ` +
        `for "${artistName}" (routed via ${platformId})`,
    );
    const secondaryProxyReleases = await this.fetchDeezerCatalogByArtistName(
      artistName,
      platformId,
    );
    return {
      releases: secondaryProxyReleases,
      coverage: {
        status: "proxy",
        method: "proxy",
        complete: false,
        reason:
          "The catalog was matched by artist name through a Deezer proxy; this is not an independently verified platform catalog.",
        limit: 50,
      },
    };
  }

  private coverageForScanner(
    scannerKey: string,
    count: number,
  ): CatalogScanCoverage {
    const limits: Record<string, number> = {
      apple_music: 200,
      soundcloud: 20,
      bandcamp: 30,
      audiomack: 20,
    };
    const limit = limits[scannerKey];
    const capped = typeof limit === "number" && count >= limit;

    if (scannerKey === "spotify") {
      return {
        status: "partial",
        method: "dedicated",
        complete: false,
        reason: "Release discovery may use cross-provider search and a market-specific catalog. Full Spotify catalog and metadata coverage is not certified.",
      };
    }

    if (scannerKey === "deezer") {
      return {
        status: "complete",
        method: "dedicated",
        complete: true,
        reason:
          "The scanner followed the provider pagination cursor until no additional releases were reported.",
      };
    }

    if (scannerKey === "bandcamp" || scannerKey === "audiomack") {
      return {
        status: "partial",
        method: "dedicated",
        complete: false,
        reason:
          "The provider endpoint is currently bounded and does not expose a complete pagination contract.",
        limit,
      };
    }

    if (scannerKey === "soundcloud") {
      return {
        status: "complete",
        method: "dedicated",
        complete: true,
        reason:
          "The scanner followed SoundCloud next_href cursors for playlists and tracks.",
      };
    }

    return {
      status: "partial",
      method: "dedicated",
      complete: false,
      reason: capped
        ? `The provider returned the current scan limit of ${limit}; more releases may exist.`
        : "A bounded search result does not prove an exhaustive catalog; no exhausted pagination evidence is available.",
      limit,
    };
  }

  async previewProfileCatalog(
    userId: string,
    platformId: string,
    releases: ScannedRelease[],
    canonicalArtistName?: string,
  ): Promise<{
    platformId: string;
    scanned: number;
    newReleases: number;
    existingReleases: number;
    failed: number;
    status: "preview" | "preview_error";
    releases: Array<{
      id: string;
      title: string;
      artistName: string;
      releaseDate: string | null;
      releaseType: ScannedRelease["releaseType"];
      trackCount: number;
      coverUrl?: string;
      platformUrl?: string;
      upc?: string;
      match: "new" | "existing";
    }>;
  }> {
    let newReleases = 0;
    let existingReleases = 0;
    let failed = 0;
    const previewReleases: Array<{
      id: string;
      title: string;
      artistName: string;
      releaseDate: string | null;
      releaseType: ScannedRelease["releaseType"];
      trackCount: number;
      coverUrl?: string;
      platformUrl?: string;
      upc?: string;
      match: "new" | "existing";
    }> = [];

    for (const release of releases) {
      try {
        if (
          canonicalArtistName &&
          normalizeArtistNameForIdentity(release.artistName) !==
            normalizeArtistNameForIdentity(canonicalArtistName)
        ) {
          failed++;
          continue;
        }
        const existing = await this.findExistingRelease(
          userId,
          release.upc,
          release.title,
          canonicalArtistName || release.artistName,
        );
        const match = existing ? "existing" : "new";
        if (existing) existingReleases++;
        else newReleases++;
        previewReleases.push({
          id: release.id,
          title: release.title,
          artistName: release.artistName,
          releaseDate: release.releaseDate,
          releaseType: release.releaseType,
          trackCount: release.trackCount,
          coverUrl: release.coverUrl,
          platformUrl: release.platformUrl,
          upc: release.upc,
          match,
        });
      } catch (err) {
        failed++;
        logger.warn(
          { err },
          `[DataTransfer] Failed to preview release ${release.title}:`,
        );
      }
    }

    return {
      platformId,
      scanned: releases.length,
      newReleases,
      existingReleases,
      failed,
      status: failed > 0 ? "preview_error" : "preview",
      releases: previewReleases,
    };
  }

  async importProfileCatalog(
    userId: string,
    platformId: string,
    releases: ScannedRelease[],
    canonicalArtistName?: string,
  ): Promise<DataTransferJob> {
    // A provider can return the same release more than once (for example
    // separate editions or a repeated page item). Collapse the request before
    // writing so one import request cannot create duplicate local releases.
    //
    // Match by UPC when both sides have one, and by artist + title when either
    // side is missing a UPC. This lets a second provider enrich an Apple
    // release that was first seen without a UPC, while not collapsing two
    // genuinely different releases that have conflicting UPCs.
    const uniqueReleases: ScannedRelease[] = [];
    for (const release of releases) {
      // A profile-scoped scan must never import a namesake returned by a
      // provider fallback. Fail closed for a different normalized artist and
      // persist the profile's canonical spelling for accepted records.
      if (
        canonicalArtistName &&
        normalizeArtistNameForIdentity(release.artistName) !==
          normalizeArtistNameForIdentity(canonicalArtistName)
      ) {
        logger.warn(
          `[DataTransfer] Skipping release "${release.title}" from non-canonical artist "${release.artistName}"`,
        );
        continue;
      }
      const scopedRelease = canonicalArtistName
        ? { ...release, artistName: canonicalArtistName }
        : release;
      const existingIndex = uniqueReleases.findIndex((existing) => {
        if (
          existing.id &&
          scopedRelease.id &&
          existing.id === scopedRelease.id &&
          existing.platformId === scopedRelease.platformId
        ) {
          return true;
        }
        const incomingUpc = normalizedUpc(scopedRelease.upc);
        const existingUpc = normalizedUpc(existing.upc);
        if (incomingUpc && existingUpc) return incomingUpc === existingUpc;
        return (
          releaseArtistTitleKey(existing.artistName, existing.title) ===
          releaseArtistTitleKey(scopedRelease.artistName, scopedRelease.title)
        );
      });
      const existing =
        existingIndex >= 0 ? uniqueReleases[existingIndex] : undefined;
      if (!existing) {
        uniqueReleases.push({
          ...scopedRelease,
          platforms: uniqueStrings([
            ...(scopedRelease.platforms ?? []),
            platformId,
          ]),
        });
        continue;
      }

      uniqueReleases[existingIndex] = {
        ...existing,
        coverUrl: existing.coverUrl || scopedRelease.coverUrl,
        releaseDate: existing.releaseDate || scopedRelease.releaseDate,
        platformUrl: existing.platformUrl || scopedRelease.platformUrl,
        upc: existing.upc || scopedRelease.upc,
        genre: existing.genre || scopedRelease.genre,
        trackCount: Math.max(
          existing.trackCount || 0,
          scopedRelease.trackCount || 0,
        ),
        tracks: mergeTrackMetadata(
          existing.tracks,
          scopedRelease.tracks,
        ) as ScannedRelease["tracks"],
        platforms: uniqueStrings([
          ...(existing.platforms ?? []),
          ...(scopedRelease.platforms ?? []),
          platformId,
        ]),
      };
    }

    const job = await this.createTransferJob(
      userId,
      "import",
      `${platformId}_profile_scan`,
    );
    job.status = "processing";
    job.totalItems = uniqueReleases.length;
    job.updatedAt = new Date();
    await saveCatalogTransfer(job);

    let imported = 0;
    let failed = 0;

    // The advisory lock and the release reads/writes must use the same
    // transaction connection. Calling storage.* after acquiring a lock on a
    // different pooled connection would leave the check-then-insert race
    // unchanged.
    try {
    await withCatalogImportLock(userId, async (tx) => {
      const knownReleases = await tx
        .select()
        .from(distroReleases)
        .where(eq(distroReleases.artistId, userId));

      for (const release of uniqueReleases) {
        try {
          const existing = this.findExistingCatalogRelease(
            knownReleases,
            release,
            canonicalArtistName,
          );
          // Each release's DB work runs in its own savepoint so one bad
          // release can't poison the shared batch transaction — see the
          // matching comment in importFromDistributor for why that matters.
          const outcome = await tx.transaction(async (spTx: any) => {
            const crossTableMatch = existing
              ? null
              : await this.findCrossTableDuplicate(userId, spTx, {
                  title: release.title,
                  artistName: canonicalArtistName || release.artistName,
                  upc: release.upc,
                });

            if (crossTableMatch) {
              await this.backfillLegacyReleaseFromScan(
                spTx,
                crossTableMatch.id,
                {
                  ...release,
                  upc: release.upc,
                  coverUrl: release.coverUrl,
                  platforms: release.platforms,
                  tracks: release.tracks,
                },
              );
              return { skipped: true as const, matchId: crossTableMatch.id };
            }

            const written = await this.upsertCatalogReleaseInTransaction(
              spTx,
              userId,
              platformId,
              release,
              existing,
            );
            return { skipped: false as const, written };
          });

          if (outcome.skipped) {
            logger.info(
              `[DataTransfer] "${release.title}" from ${platformId} already exists in catalog (release ${outcome.matchId}) — backfilled any missing cover art/track/platform data`,
            );
          } else if (existing) {
            const index = knownReleases.findIndex(
              (item: any) => item.id === existing.id,
            );
            if (index >= 0) knownReleases[index] = outcome.written;
            logger.info(
              `[DataTransfer] Merged existing release from ${platformId}: ${release.title}`,
            );
          } else {
            knownReleases.push(outcome.written);
            logger.info(
              `[DataTransfer] Imported release from ${platformId} profile: ${release.title}`,
            );
          }

          imported++;
          job.successItems = imported;
        } catch (err) {
          failed++;
          job.failedItems = failed;
          job.errors.push({
            item: release.title,
            error: (err as Error).message || "Unknown error",
          });
          logger.warn(
            { err: err },
            `[DataTransfer] Failed to import profile release ${release.title}:`,
          );
        }

        job.processedItems = imported + failed;
        job.progress = job.totalItems
          ? Math.round((job.processedItems / job.totalItems) * 100)
          : 100;
        job.updatedAt = new Date();
      }
    });

    job.status =
      failed === 0 ? "completed" : imported > 0 ? "partial" : "failed";
    job.completedAt = new Date();
    job.result = { importedReleases: imported };
    await saveCatalogTransfer(job);
    } catch (error) {
      job.status = "failed";
      job.updatedAt = new Date();
      job.errors.push({ item: "catalog transaction", error: error instanceof Error ? error.message : "Catalog import failed" });
      await saveCatalogTransfer(job);
      throw error;
    }

    logger.info(
      `[DataTransfer] Profile catalog import ${job.id}: ${imported} imported, ${failed} failed`,
    );
    return job;
  }

  /**
   * Import one release from an artist-scoped catalog page. This is the shared
   * path used by the Too Lost catalog route and the profile sync UI; keeping it
   * here prevents that route from reintroducing an unlocked check-then-insert.
   */
  async importCatalogRelease(
    userId: string,
    platformId: string,
    artistName: string,
    release: {
      sourceReleaseId?: string;
      title: string;
      releaseType?: ScannedRelease["releaseType"];
      releaseDate?: string | null;
      upc?: string | null;
      coverUrl?: string | null;
      genre?: string | null;
      platforms?: string[];
      tracks?: ScannedRelease["tracks"];
      metadata?: Record<string, unknown>;
    },
  ): Promise<{ releaseId: string; title: string; status: string; release: any }> {
    const scanned: ScannedRelease = {
      id: release.sourceReleaseId || `${platformId}:${release.title}`,
      externalId: release.sourceReleaseId || `${platformId}:${release.title}`,
      platformId,
      title: release.title,
      artistName,
      releaseType: release.releaseType || "single",
      releaseDate: release.releaseDate ?? null,
      trackCount: release.tracks?.length ?? 0,
      coverUrl: release.coverUrl ?? undefined,
      upc: release.upc ?? undefined,
      genre: release.genre ?? undefined,
      platforms: release.platforms ?? [],
      tracks: release.tracks,
    };

    const written = await withCatalogImportLock(userId, async (tx) => {
      const knownReleases = await tx
        .select()
        .from(distroReleases)
        .where(eq(distroReleases.artistId, userId));
      const existing = this.findExistingCatalogRelease(
        knownReleases,
        scanned,
        artistName,
      );
      if (!existing) {
        const crossTableMatch = await this.findCrossTableDuplicate(userId, tx, {
          title: scanned.title,
          artistName,
          upc: scanned.upc,
        });
        if (crossTableMatch) {
          // Capture any cover art/track/platform data this request has that
          // the existing row doesn't, even though the request itself is
          // rejected as a duplicate rather than creating a second release.
          await this.backfillLegacyReleaseFromScan(tx, crossTableMatch.id, {
            upc: scanned.upc,
            coverUrl: scanned.coverUrl,
            platforms: scanned.platforms,
            tracks: scanned.tracks,
          });
          throw new DuplicateCatalogReleaseError(
            `"${scanned.title}" already exists in your catalog.`,
          );
        }
      }
      return this.upsertCatalogReleaseInTransaction(
        tx,
        userId,
        platformId,
        scanned,
        existing,
        release.metadata,
      );
    });

    return {
      releaseId: written.id,
      title: written.title,
      status: written.status || "draft",
      release: written,
    };
  }

  private findExistingCatalogRelease(
    releases: any[],
    incoming: ScannedRelease,
    canonicalArtistName?: string,
  ): any | null {
    const incomingArtist = canonicalArtistName || incoming.artistName;
    const artistKey = normalizeArtistNameForIdentity(incomingArtist);
    if (!artistKey) return null;
    const incomingUpc = normalizedUpc(incoming.upc);

    return (
      releases.find((candidate) => {
        const metadata = (candidate.metadata || {}) as Record<string, unknown>;
        if (
          normalizeArtistNameForIdentity(metadata.artistName) !== artistKey
        ) {
          return false;
        }

        const incomingSourceId = normalizeIdentityValue(incoming.id);
        const existingSourceId = normalizeIdentityValue(
          metadata.sourceReleaseId,
        );
        if (
          incomingSourceId &&
          existingSourceId &&
          incomingSourceId === existingSourceId
        ) {
          return true;
        }

        const existingUpc = normalizedUpc(metadata.upc);
        if (incomingUpc && existingUpc) return incomingUpc === existingUpc;

        return (
          releaseArtistTitleKey(metadata.artistName, candidate.title) ===
          releaseArtistTitleKey(incomingArtist, incoming.title)
        );
      }) || null
    );
  }

  /**
   * `findExistingCatalogRelease` only ever sees `distro_releases` rows. A
   * release imported earlier through the CSV catalog importer
   * (catalogImporter.ts) lives in the separate legacy `releases` table and
   * would otherwise never be found, so the same real-world release could end
   * up once per table. A hit here means "do not create a second copy" — the
   * caller backfills any new cover art/track/platform data onto the existing
   * `releases` row via `backfillLegacyReleaseFromScan` instead of creating a
   * duplicate `distro_releases` row.
   */
  private async findCrossTableDuplicate(
    userId: string,
    tx: any,
    release: { title: string; artistName: string; upc?: string | null },
  ): Promise<CrossTableReleaseMatch | null> {
    const match = await findExistingReleaseAcrossTables(
      userId,
      {
        title: release.title,
        artistName: release.artistName,
        upc: release.upc ?? undefined,
      },
      tx,
    );
    return match && match.table === "releases" ? match : null;
  }

  /**
   * Backfill gaps on a legacy `releases` row this import matched by identity
   * (never overwrites data the row already has). There is still no full
   * cross-table merge — the row keeps living in `releases`, not
   * `distro_releases` — this only prevents "already exists elsewhere" from
   * meaning "the newly-scanned cover art/tracks/platform links are discarded".
   */
  private async backfillLegacyReleaseFromScan(
    tx: any,
    matchId: string,
    incoming: Parameters<typeof buildCrossTableBackfillPatch>[1],
  ): Promise<void> {
    const [existingRow] = await tx
      .select()
      .from(legacyReleasesTable)
      .where(eq(legacyReleasesTable.id, matchId));
    if (!existingRow) return;

    const patch = buildCrossTableBackfillPatch(
      { artworkUrl: existingRow.artworkUrl, releaseDate: existingRow.releaseDate, metadata: existingRow.metadata },
      incoming,
    );
    if (!patch) return;

    await tx
      .update(legacyReleasesTable)
      .set(patch)
      .where(eq(legacyReleasesTable.id, matchId));
  }

  private async upsertCatalogReleaseInTransaction(
    tx: any,
    userId: string,
    platformId: string,
    release: ScannedRelease,
    existing: any | null,
    metadataOverrides: Record<string, unknown> = {},
  ): Promise<any> {
    const existingMetadata = (existing?.metadata || {}) as Record<
      string,
      unknown
    >;
    const existingLinks =
      existingMetadata.originalPlatformLinks &&
      typeof existingMetadata.originalPlatformLinks === "object" &&
      !Array.isArray(existingMetadata.originalPlatformLinks)
        ? (existingMetadata.originalPlatformLinks as Record<string, string>)
        : existingMetadata.distributionPlatformLinks &&
            typeof existingMetadata.distributionPlatformLinks === "object" &&
            !Array.isArray(existingMetadata.distributionPlatformLinks)
          ? (existingMetadata.distributionPlatformLinks as Record<string, string>)
          : {};
    const platformLinks = {
      ...existingLinks,
      ...(release.platformUrl ? { [platformId]: release.platformUrl } : {}),
    };
    const distributionPlatforms = uniqueStrings([
      ...(Array.isArray(existingMetadata.distributionPlatforms)
        ? existingMetadata.distributionPlatforms
        : []),
      ...(Array.isArray(existingMetadata.platforms)
        ? existingMetadata.platforms
        : []),
      ...(release.platforms ?? []),
      platformId,
    ]);
    const existingTrackRows = existing
      ? await tx
          .select()
          .from(distroTracks)
          .where(eq(distroTracks.releaseId, existing.id))
      : [];
    const tracks = mergeTrackMetadata(
      [
        ...(Array.isArray(existingMetadata.tracks)
          ? existingMetadata.tracks
          : []),
        ...existingTrackRows.map((track: Record<string, unknown>) => ({
          title: track.title,
          trackNumber: track.trackNumber,
          isrc: track.isrc,
          duration: track.duration,
        })),
      ],
      release.tracks,
    );
    const coverUrl =
      (typeof existing?.artworkUrl === "string" && existing.artworkUrl) ||
      (typeof existingMetadata.coverUrl === "string" &&
        existingMetadata.coverUrl) ||
      (typeof existingMetadata.coverArtUrl === "string" &&
        existingMetadata.coverArtUrl) ||
      release.coverUrl ||
      null;
    const importedPlatforms = uniqueStrings([
      ...(Array.isArray(existingMetadata.importedFromPlatforms)
        ? existingMetadata.importedFromPlatforms
        : []),
      platformId,
    ]);
    const incomingStreamingStats = release.streamingStats;
    const existingStreamingStats =
      existingMetadata.streamingStats &&
      typeof existingMetadata.streamingStats === "object"
        ? (existingMetadata.streamingStats as Record<string, unknown>)
        : {};
    const mergedStreamingStats = incomingStreamingStats
      ? {
          ...existingStreamingStats,
          ...incomingStreamingStats,
          platforms: {
            ...(typeof existingStreamingStats.platforms === "object" &&
            existingStreamingStats.platforms
              ? existingStreamingStats.platforms
              : {}),
            ...(incomingStreamingStats.platforms ?? {}),
          },
          totalStreams: Math.max(
            Number(existingStreamingStats.totalStreams) || 0,
            Number(incomingStreamingStats.totalStreams) || 0,
          ),
        }
      : existingMetadata.streamingStats;
    const artistName =
      (typeof existingMetadata.artistName === "string" &&
        existingMetadata.artistName) ||
      release.artistName;
    const mergedMetadata: Record<string, unknown> = {
      ...existingMetadata,
      ...metadataOverrides,
      artistName,
      releaseType:
        existingMetadata.releaseType || release.releaseType || "single",
      primaryGenre:
        existingMetadata.primaryGenre && existingMetadata.primaryGenre !== "Other"
          ? existingMetadata.primaryGenre
          : release.genre || existingMetadata.primaryGenre || null,
      upc: existingMetadata.upc || release.upc || null,
      originalPlatformLinks: platformLinks,
      distributionPlatformLinks: platformLinks,
      distributionPlatforms,
      platforms: distributionPlatforms,
      importedFromPlatforms: importedPlatforms,
      importedFrom:
        existingMetadata.importedFrom || `${platformId}_profile_scan`,
      source: existingMetadata.source || "catalog_import",
      selectedPlatforms:
        Array.isArray(existingMetadata.selectedPlatforms) &&
        existingMetadata.selectedPlatforms.length > 0
          ? existingMetadata.selectedPlatforms
          : distributionPlatforms,
      ...(mergedStreamingStats
        ? { streamingStats: mergedStreamingStats }
        : {}),
      coverUrl,
      coverArtUrl: coverUrl,
      artworkUrl: coverUrl,
      trackCount: Math.max(
        Number(existingMetadata.trackCount) || 0,
        release.trackCount || 0,
        tracks.length,
      ),
      tracks,
      isImported: true,
      importedAt:
        (typeof existingMetadata.importedAt === "string" &&
          existingMetadata.importedAt) ||
        new Date().toISOString(),
      ...(release.externalId
        ? { scannedExternalId: release.externalId }
        : {}),
      ...(release.id ? { sourceReleaseId: release.id } : {}),
    };

    if (existing) {
      const [updated] = await tx
        .update(distroReleases)
        .set({
          metadata: mergedMetadata,
          ...(existing.artworkUrl || !coverUrl
            ? {}
            : { artworkUrl: coverUrl }),
          ...(existing.releaseDate || !release.releaseDate
            ? {}
            : { releaseDate: new Date(release.releaseDate) }),
        })
        .where(eq(distroReleases.id, existing.id))
        .returning();
      await syncDistroTrackRows(tx, updated.id, tracks);
      return updated;
    }

    const [created] = await tx
      .insert(distroReleases)
      .values({
        artistId: userId,
        title: release.title,
        releaseDate: release.releaseDate
          ? new Date(release.releaseDate)
          : null,
        artworkUrl: coverUrl,
        metadata: mergedMetadata,
      })
      .returning();
    await syncDistroTrackRows(tx, created.id, tracks);
    return created;
  }

  async generateMigrationReport(userId: string): Promise<{
    totalReleases: number;
    totalTracks: number;
    totalStreams: number;
    platforms: Array<{ name: string; releases: number; streams: number }>;
    linkedProfiles: StreamingProfileData[];
    recommendations: string[];
  }> {
    const releases = await storage.getDistroReleasesByArtist(userId);
    const linkedProfiles = await this.getLinkedProfiles(userId);

    let totalTracks = 0;
    let totalStreams = 0;
    const platformStats: Record<string, { releases: number; streams: number }> =
      {};

    for (const release of releases) {
      const metadata = release.metadata as Record<string, unknown>;
      totalTracks += Array.isArray(metadata.tracks)
        ? metadata.tracks.length
        : 0;
      totalStreams +=
        Number(
          (metadata.streamingStats as Record<string, unknown> | undefined)
            ?.totalStreams,
        ) || 0;

      const platformStreams =
        (metadata.streamingStats as Record<string, unknown> | undefined)
          ?.platforms &&
        typeof (metadata.streamingStats as Record<string, unknown>).platforms ===
          "object"
          ? ((metadata.streamingStats as Record<string, unknown>)
              .platforms as Record<string, unknown>)
          : {};
      for (const [platform, stats] of Object.entries(platformStreams)) {
        if (!platformStats[platform]) {
          platformStats[platform] = { releases: 0, streams: 0 };
        }
        platformStats[platform].releases++;
        platformStats[platform].streams +=
          ((stats as Record<string, unknown>).streams as number) || 0;
      }
    }

    const recommendations: string[] = [];

    if (linkedProfiles.length === 0) {
      recommendations.push(
        "Link your streaming platform profiles to sync your analytics and verify your artist identity.",
      );
    }

    if (releases.some((r) => !(r.metadata as Record<string, unknown>).upc)) {
      recommendations.push(
        "Some releases are missing UPC codes. Consider generating or importing them for proper tracking.",
      );
    }

    const unverifiedProfiles = linkedProfiles.filter((p) => !p.verified);
    if (unverifiedProfiles.length > 0) {
      recommendations.push(
        `Verify your ${unverifiedProfiles.map((p) => p.platformId).join(", ")} profile(s) to unlock advanced analytics.`,
      );
    }

    return {
      totalReleases: releases.length,
      totalTracks,
      totalStreams,
      platforms: Object.entries(platformStats).map(([name, stats]) => ({
        name,
        releases: stats.releases,
        streams: stats.streams,
      })),
      linkedProfiles,
      recommendations,
    };
  }

  async validateImportData(
    csvContent: string,
    distributor: string,
  ): Promise<{
    valid: boolean;
    totalRows: number;
    validRows: number;
    errors: Array<{ row: number; error: string }>;
    preview: ImportedRelease[];
  }> {
    const errors: Array<{ row: number; error: string }> = [];
    let validRows = 0;

    try {
      const releases = await this.parseDistributorCSV(csvContent, distributor);

      const lines = csvContent.split("\n").filter((line) => line?.trim());
      const totalRows = Math.max(0, lines?.length - 1);

      for (const release of releases) {
        if (release?.title && release?.artistName) {
          validRows++;
        }
      }

      return {
        valid: validRows > 0,
        totalRows,
        validRows,
        errors,
        preview: releases.slice(0, 5),
      };
    } catch (error) {
      return {
        valid: false,
        totalRows: 0,
        validRows: 0,
        errors: [{ row: 0, error: (error as Error).message }],
        preview: [],
      };
    }
  }
}

export const distributionDataTransferService =
  new DistributionDataTransferService();
