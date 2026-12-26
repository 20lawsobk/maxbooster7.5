import { Router, Request, Response } from "express";
import crypto from "crypto";
import { LOUDNESS_TARGETS } from "../services/audioNormalizationService.js";
import { audioMetadataService } from "../services/audioMetadataService.js";
import { waveformCacheService } from "../services/waveformCacheService.js";
import { evolutionConsumers } from "../services/evolutionConsumers.js";
import { evolutionRegistry } from "../services/evolutionRegistry.js";
import { logger } from "../logger.js";
import { audioUpload } from "../middleware/uploadHandler.js";
import { requireAuth } from "../middleware/auth.js";

function generateContentHash(buffer: Buffer): string {
  return crypto
    .createHash("sha256")
    .update(buffer)
    .digest("hex")
    .substring(0, 16);
}

const router = Router();

/** Built-in streaming targets with any verified standard change applied. */
function streamingTargets(): Record<string, number> {
  return Object.fromEntries(
    Object.entries(LOUDNESS_TARGETS.STREAMING).map(([platform, target]) => [
      platform,
      evolutionConsumers.loudnessTarget(evolutionRegistry, platform, target),
    ]),
  );
}

// File-upload endpoints require authentication — prevents unauthenticated CPU abuse.
// Static info routes (loudness-targets, supported-formats) remain public.

router.post(
  "/analyze-metadata",
  requireAuth,
  audioUpload?.single("audio"),
  async (req: Request, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No audio file provided" });
      }

      const metadata = await audioMetadataService?.extractMetadata(
        req.file.buffer,
        req.file.mimetype,
      );

      const formatInfo = audioMetadataService?.analyzeFormat(metadata);
      const distributionCheck =
        audioMetadataService?.isDistributionReady(metadata);
      const recommendations =
        audioMetadataService?.getFormatRecommendations(metadata);

      const { coverArt, ...metadataWithoutCoverArt } = metadata;

      res.json({
        success: true,
        metadata: metadataWithoutCoverArt,
        formatInfo,
        distributionReady: distributionCheck.ready,
        distributionIssues: distributionCheck.issues,
        recommendations,
        hasCoverArt: metadata.hasCoverArt,
      });
    } catch (error) {
      logger.warn({ err: error }, "Error analyzing audio metadata:");
      res.status(500).json({
        error: "Failed to analyze audio metadata",
        message: error instanceof Error ? error?.message : "Unknown error",
      });
    }
  },
);

router.post(
  "/analyze-loudness",
  requireAuth,
  audioUpload?.single("audio"),
  async (req: Request, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No audio file provided" });
      }

      const metadata = await audioMetadataService?.extractMetadata(
        req.file.buffer,
        req.file.mimetype,
      );

      const platformTargets = streamingTargets();
      const targetPlatform = (req.body.platform as string) || "spotify";
      const targetLufs =
        platformTargets[targetPlatform] ?? -14;

      const bitrateKbps = metadata?.bitrate ? metadata?.bitrate / 1000 : 128;
      const channels = metadata?.channels || 2;
      const sampleRate = metadata?.sampleRate || 44100;

      let estimatedLufs: number;
      if (metadata?.lossless) {
        estimatedLufs =
          -14 + (sampleRate > 48000 ? -1.0 : 0) + (channels > 2 ? -0.5 : 0);
      } else {
        const compressionPenalty =
          bitrateKbps < 192 ? 2.0 : bitrateKbps < 256 ? 1.0 : 0.5;
        estimatedLufs = -12 + compressionPenalty + (channels > 2 ? -0.5 : 0);
      }

      const gainNeeded = targetLufs - estimatedLufs;
      const estimatedTruePeak = metadata?.lossless ? -1.5 : -0.5;

      res.json({
        success: true,
        analysis: {
          estimatedIntegratedLoudness: Math.round(estimatedLufs * 10) / 10,
          targetLoudness: targetLufs,
          gainAdjustmentNeeded: Math.round(gainNeeded * 10) / 10,
          estimatedTruePeak: estimatedTruePeak,
          meetsTarget: Math.abs(estimatedLufs - targetLufs) <= 1,
          note: "Estimated values based on format analysis. For precise LUFS measurement, use the AI Studio with decoded PCM audio.",
        },
        metadata: {
          format: metadata.codec,
          sampleRate: metadata.sampleRate,
          channels: metadata.channels,
          duration: metadata.duration,
          bitrate: metadata.bitrate,
          lossless: metadata.lossless,
        },
        platformTargets,
        recommendations: {
          spotify:
            estimatedLufs > platformTargets.spotify
              ? "Track may be turned down by Spotify"
              : "Track will be normalized up by Spotify",
          appleMusic:
            estimatedLufs > platformTargets.appleMusic
              ? "Track may be turned down by Apple Music"
              : "Track will be normalized up by Apple Music",
          youtube:
            estimatedLufs > platformTargets.youtube
              ? "Track may be turned down by YouTube"
              : "Track will be normalized up by YouTube",
          truePeak:
            estimatedTruePeak > -1
              ? "Consider reducing peaks to avoid inter-sample clipping"
              : "True peak level is acceptable",
        },
      });
    } catch (error) {
      logger.warn({ err: error }, "Error analyzing loudness:");
      res.status(500).json({
        error: "Failed to analyze loudness",
        message: error instanceof Error ? error?.message : "Unknown error",
      });
    }
  },
);

router.post(
  "/generate-waveform",
  requireAuth,
  audioUpload?.single("audio"),
  async (req: Request, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No audio file provided" });
      }

      const resolution = parseInt(req.body.resolution as string) || 800;
      const clampedResolution = Math.min(2000, Math.max(100, resolution));

      const contentHash = generateContentHash(req.file.buffer);
      const cacheKey = `audio:${contentHash}`;

      const metadata = await audioMetadataService?.extractMetadata(
        req.file.buffer,
        req.file.mimetype,
      );
      const isWav =
        metadata?.container === "WAVE" || req.file.mimetype === "audio/wav";

      if (!isWav) {
        return res.json({
          success: true,
          waveform: null,
          message:
            "Waveform generation for non-WAV formats requires client-side decoding via Web Audio API. Use the generateWaveformFromPCM method with decoded audio data.",
          metadata: {
            format: metadata.codec,
            duration: metadata.duration,
            sampleRate: metadata.sampleRate,
            channels: metadata.channels,
          },
          recommendation:
            "For accurate waveforms, upload WAV files or use client-side decoding.",
        });
      }

      const waveformData = await waveformCacheService?.getWaveform(
        cacheKey,
        req.file.buffer,
        clampedResolution,
      );

      res.json({
        success: true,
        waveform: waveformData,
        cached: false,
        contentHash,
      });
    } catch (error) {
      logger.warn({ err: error }, "Error generating waveform:");
      res.status(500).json({
        error: "Failed to generate waveform",
        message: error instanceof Error ? error?.message : "Unknown error",
      });
    }
  },
);

router.post(
  "/validate-distribution",
  requireAuth,
  audioUpload?.single("audio"),
  async (req: Request, res: Response) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No audio file provided" });
      }

      const platforms = (req.body.platforms as string)?.split(",") || [
        "spotify",
        "appleMusic",
        "youtube",
      ];

      const metadata = await audioMetadataService?.extractMetadata(
        req.file.buffer,
        req.file.mimetype,
      );

      const platformValidation: Record<
        string,
        { valid: boolean; issues: string[] }
      > = {};
      for (const platform of platforms) {
        platformValidation[platform] = audioMetadataService?.validateForPlatform(
          metadata,
          platform,
        );
      }

      const generalCheck = audioMetadataService?.isDistributionReady(metadata);
      const formatInfo = audioMetadataService?.analyzeFormat(metadata);
      const recommendations =
        audioMetadataService?.getFormatRecommendations(metadata);

      res.json({
        success: true,
        overallReady:
          generalCheck?.ready &&
          Object.values(platformValidation).every((v) => v?.valid),
        generalValidation: generalCheck,
        platformValidation,
        formatInfo,
        recommendations,
        metadata: {
          title: metadata.title,
          artist: metadata.artist,
          album: metadata.album,
          duration: metadata.duration,
          format: metadata.codec,
          sampleRate: metadata.sampleRate,
          bitDepth: metadata.bitDepth,
          lossless: metadata.lossless,
          hasCoverArt: metadata.hasCoverArt,
          hasISRC: !!metadata?.isrc,
        },
      });
    } catch (error) {
      logger.warn({ err: error }, "Error validating for distribution:");
      res.status(500).json({
        error: "Failed to validate audio for distribution",
        message: error instanceof Error ? error?.message : "Unknown error",
      });
    }
  },
);

// Static info endpoints — intentionally public (no file upload, no user data)
router.get("/loudness-targets", (_req: Request, res: Response) => {
  res.json({
    success: true,
    targets: { ...LOUDNESS_TARGETS, STREAMING: streamingTargets() },
    description: {
      streaming: "Target loudness levels for major streaming platforms (LUFS)",
      broadcast: "Broadcast standard loudness targets for TV/radio (LUFS)",
      mastering: "Mastering reference levels for physical media (LUFS)",
    },
    recommendations: {
      general: "For streaming, target -14 LUFS with a true peak of -1 dBTP",
      dynamic:
        "Preserve dynamics - loudness normalization will bring quiet tracks up",
      truePeak:
        "Keep true peak below -1 dBTP to avoid inter-sample clipping on lossy codecs",
    },
  });
});

router.get("/supported-formats", (_req: Request, res: Response) => {
  res.json({
    success: true,
    formats: {
      lossless: {
        wav: {
          extensions: [".wav"],
          description: "Uncompressed PCM audio",
          maxSampleRate: 192000,
          maxBitDepth: 32,
        },
        flac: {
          extensions: [".flac"],
          description: "Free Lossless Audio Codec",
          maxSampleRate: 192000,
          maxBitDepth: 24,
        },
        aiff: {
          extensions: [".aiff", ".aif"],
          description: "Audio Interchange File Format",
          maxSampleRate: 192000,
          maxBitDepth: 32,
        },
        alac: {
          extensions: [".m4a"],
          description: "Apple Lossless Audio Codec",
          maxSampleRate: 192000,
          maxBitDepth: 24,
        },
      },
      lossy: {
        mp3: {
          extensions: [".mp3"],
          description: "MPEG-1 Audio Layer III",
          maxBitrate: 320,
        },
        aac: {
          extensions: [".aac", ".m4a"],
          description: "Advanced Audio Coding",
          maxBitrate: 320,
        },
        ogg: {
          extensions: [".ogg"],
          description: "Ogg Vorbis",
          maxBitrate: 500,
        },
        opus: {
          extensions: [".opus"],
          description: "Opus Interactive Audio Codec",
          maxBitrate: 510,
        },
      },
    },
    maxFileSize: "500MB",
    recommendations: {
      distribution:
        "Use WAV or FLAC at 44.1kHz/16-bit minimum for distribution",
      production: "Use WAV at 48kHz/24-bit or higher for production",
      mastering: "Use WAV at 96kHz/32-bit float for mastering",
    },
  });
});

export default router;
