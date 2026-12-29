import { createHash } from "crypto";
import { cdcChunker } from "./ContentDefinedChunker.js";
import { layersOf, packLayers } from "./LayerStack.js";
import { zstdEngine } from "./ZstdEngine.js";
import { mediaTranscoder, classifyContentType } from "./MediaTranscoder.js";
import { semanticArchiver } from "./SemanticArchiver.js";
import type {
  CompressionProfile,
  ContentClass,
  StoreOptions,
  CompressionResult,
} from "./types.js";

const MEDIA_CLASSES = new Set<ContentClass>(["video", "audio", "image"]);
const SEMANTIC_CLASSES = new Set<ContentClass>([
  "json",
  "log",
  "text",
  "metrics",
]);
const ALREADY_COMPRESSED = new Set<ContentClass>(["archive"]);

const LARGE_MEDIA_THRESHOLD = 50 * 1024 * 1024;
const LOSSY_SIZE_THRESHOLD = 5 * 1024 * 1024;

export class CompressionProfileRouter {
  chooseProfile(
    contentClass: ContentClass,
    opts: StoreOptions,
  ): CompressionProfile {
    if (opts.profile) return opts.profile;

    if (MEDIA_CLASSES.has(contentClass)) {
      const size = opts.sizeHintBytes ?? 0;
      if (
        // Only on request: a master that was turned into 64 kbit Opus never comes back.
        opts.allowLossy === true &&
        (size === 0 || size >= LOSSY_SIZE_THRESHOLD)
      ) {
        return "media-lossy";
      }
      return "lossless-max-dedup";
    }

    if (SEMANTIC_CLASSES.has(contentClass)) {
      return "semantic-archive";
    }

    return "lossless-max-dedup";
  }

  async process(
    data: Buffer,
    originalName: string,
    contentType: string,
    opts: StoreOptions = {},
  ): Promise<CompressionResult> {
    const contentClass = classifyContentType(contentType, originalName);
    const profile = this.chooseProfile(contentClass, {
      ...opts,
      sizeHintBytes: data.length,
    });

    switch (profile) {
      case "media-lossy":
        return this.processMediaLossy(data, contentClass, originalName, opts);
      case "semantic-archive":
        return this.processSemanticArchive(data, contentClass, opts);
      default:
        return this.processLosslessMaxDedup(
          data,
          contentClass,
          originalName,
          opts,
        );
    }
  }

  private async processLosslessMaxDedup(
    data: Buffer,
    contentClass: ContentClass,
    originalName: string,
    opts: StoreOptions,
  ): Promise<CompressionResult> {
    const domain = opts.dimensionHint ?? contentClass;
    const packed = await packLayers(data);

    return {
      data: packed,
      profile: "lossless-max-dedup",
      contentClass,
      originalBytes: data.length,
      compressedBytes: packed.length,
      ratio: data.length / (packed.length || 1),
      codec: "layers",
      isDelta: false,
      metadata: { objectId: this.hashContent(data), domain, layers: layersOf(packed) },
    };
  }

  private async processMediaLossy(
    data: Buffer,
    contentClass: ContentClass,
    originalName: string,
    opts: StoreOptions,
  ): Promise<CompressionResult> {
    let workingData = data;
    let codec = "passthrough";
    let wasTranscoded = false;

    const transcodeResult = await mediaTranscoder.transcode(
      data,
      contentClass,
      originalName,
    );

    if (transcodeResult && transcodeResult.ratio > 1.1) {
      workingData = transcodeResult.data;
      codec = transcodeResult.codec;
      wasTranscoded = true;
    }

    const domain = `media-${contentClass}`;
    const { compressed } = await zstdEngine.compress(workingData);

    const finalData =
      compressed.length < workingData.length ? compressed : workingData;
    const finalCodec =
      compressed.length < workingData.length ? `${codec}+zstd` : codec;

    return {
      data: finalData,
      profile: "media-lossy",
      contentClass,
      originalBytes: data.length,
      compressedBytes: finalData.length,
      ratio: data.length / (finalData.length || 1),
      codec: finalCodec,
      isDelta: false,
      metadata: {
        transcoded: wasTranscoded,
        transcodeCodec: wasTranscoded ? codec : null,
        domain,
      },
    };
  }

  private async processSemanticArchive(
    data: Buffer,
    contentClass: ContentClass,
    opts: StoreOptions,
  ): Promise<CompressionResult> {
    const archiveResult = await semanticArchiver.archive(data, contentClass);

    // The summary is an extra. What is stored is always the whole content.
    const packed = await packLayers(data);

    return {
      data: packed,
      profile: "semantic-archive",
      contentClass,
      originalBytes: data.length,
      compressedBytes: packed.length,
      ratio: data.length / (packed.length || 1),
      codec: "layers",
      isDelta: false,
      metadata: {
        archiveSummary: archiveResult.summary,
        domain: `semantic-${contentClass}`,
        layers: layersOf(packed),
      },
    };
  }

  async trainDictionaries(): Promise<Record<string, string | null>> {
    const domains = [
      "video",
      "audio",
      "image",
      "json",
      "log",
      "text",
      "metrics",
      "media-video",
      "media-audio",
      "media-image",
      "semantic-json",
      "semantic-log",
      "semantic-text",
      "semantic-metrics",
    ];

    const results: Record<string, string | null> = {};
    for (const d of domains) {
      results[d] = await zstdEngine.trainDict(d);
    }
    return results;
  }

  private hashContent(data: Buffer): string {
    return createHash("sha256").update(data).digest("hex");
  }
}

export const compressionRouter = new CompressionProfileRouter();
