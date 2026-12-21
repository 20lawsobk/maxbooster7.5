import { describe, expect, it, vi } from "vitest";
import {
  canAccessBeatMoneyLoopSourceAudio,
  getMarketplaceAudioFileKey,
  getDistinctBeatMoneyLoopPreviewUrl,
} from "../../server/services/beatMoneyLoopAudioAccess.js";
import {
  getMarketplaceAudioContentType,
  parseMarketplaceAudioRange,
} from "../../server/services/marketplaceAudioDelivery.js";
import {
  handleMarketplaceAudioLoadFailure,
  resolveMarketplaceAudioSource,
  selectMarketplacePreviewUrl,
} from "../../client/src/lib/marketplaceAudio";

describe("Beat Money Loop full-audio access", () => {
  it.each([
    ["listing owner", { ownerId: "owner", viewerId: "owner" }, true],
    ["admin", { ownerId: "owner", viewerId: "admin", viewerRole: "admin" }, true],
    [
      "completed buyer",
      { ownerId: "owner", viewerId: "buyer", hasCompletedPurchase: true },
      true,
    ],
    ["anonymous visitor", { ownerId: "owner" }, false],
    ["unpaid visitor", { ownerId: "owner", viewerId: "visitor" }, false],
    [
      "visitor with incomplete purchase",
      {
        ownerId: "owner",
        viewerId: "visitor",
        hasCompletedPurchase: false,
      },
      false,
    ],
  ])("authorizes the full WAV only for %s", (_label, viewer, expected) => {
    expect(canAccessBeatMoneyLoopSourceAudio(viewer)).toBe(expected);
  });

  it("returns only a distinct preview URL for public use", () => {
    expect(
      getDistinctBeatMoneyLoopPreviewUrl(
        "beat-money-loop",
        "/api/marketplace/audio/source.wav",
        "/api/marketplace/audio/preview.wav",
      ),
    ).toBe("/api/marketplace/audio/preview.wav");
    expect(
      getDistinctBeatMoneyLoopPreviewUrl(
        "beat-money-loop",
        "/api/marketplace/audio/source.wav",
        "/api/marketplace/audio/source.wav",
      ),
    ).toBeNull();
    expect(
      getDistinctBeatMoneyLoopPreviewUrl(
        "beat-money-loop",
        "/api/marketplace/audio/source.wav",
        null,
      ),
    ).toBeNull();
  });

  it("recognizes the same protected source across URL encodings and origins", () => {
    expect(
      getDistinctBeatMoneyLoopPreviewUrl(
        "beat-money-loop",
        "/api/marketplace/audio/beats/source.wav",
        "https://marketplace.example/api/marketplace/audio/beats/source.wav?cache=1",
      ),
    ).toBeNull();
    expect(
      getDistinctBeatMoneyLoopPreviewUrl(
        "beat-money-loop",
        "/api/marketplace/audio/beats/source.wav",
        "/api/marketplace/audio/beats%2Fsource.wav",
      ),
    ).toBeNull();
    expect(
      getDistinctBeatMoneyLoopPreviewUrl(
        "beat-money-loop",
        "https://private-storage.example/audio/master.wav?private=1",
        "https://public-cdn.example/audio/master.wav?public=1",
      ),
    ).toBeNull();
    expect(
      getMarketplaceAudioFileKey(
        "https://marketplace.example/api/marketplace/audio/beats%2Fpreview.wav?x=1",
      ),
    ).toBe("beats/preview.wav");
  });
});

describe("Marketplace audio URL resolution", () => {
  it("uses the stored preview URL before any full-audio URL", () => {
    expect(
      selectMarketplacePreviewUrl(undefined, {
        previewUrl: "/api/marketplace/audio/preview.wav",
        audioUrl: "/api/marketplace/audio/full.wav",
        fullUrl: "/api/marketplace/audio/full.wav",
      }),
    ).toBe("/api/marketplace/audio/preview.wav");
  });

  it.each([
    ["stored key", "audio/owner/beat.wav", "https://app.test/api/marketplace/audio/audio/owner/beat.wav", ["wav"]],
    ["existing API path", "/api/marketplace/audio/beat.mp3", "https://app.test/api/marketplace/audio/beat.mp3", ["mp3"]],
    ["query string", "/api/marketplace/audio/preview.ogg?version=2", "https://app.test/api/marketplace/audio/preview.ogg?version=2", ["ogg"]],
    ["absolute URL", "https://cdn.test/preview.flac?token=fixture", "https://cdn.test/preview.flac?token=fixture", ["flac"]],
    ["AIFF native decoding", "/api/marketplace/audio/preview.aiff", "https://app.test/api/marketplace/audio/preview.aiff", ["mp3"]],
    ["unknown extension", "/api/marketplace/audio/track?format=audio", "https://app.test/api/marketplace/audio/track?format=audio", undefined],
  ])("resolves %s without losing format detection", (_label, value, expectedUrl, formats) => {
    expect(resolveMarketplaceAudioSource(value, "https://app.test")).toEqual({
      url: expectedUrl,
      ...(formats ? { formats } : {}),
    });
  });

  it("clears player state and reports a failed audio load", () => {
    const actions = {
      cleanupPlayer: vi.fn(),
      reportError: vi.fn(),
      showUnavailable: vi.fn(),
      setIsPlaying: vi.fn(),
      setIsLoadingAudio: vi.fn(),
      setShowPreviewPlayer: vi.fn(),
    };
    const error = new Error("404");

    handleMarketplaceAudioLoadFailure(error, actions);

    expect(actions.cleanupPlayer).toHaveBeenCalledOnce();
    expect(actions.reportError).toHaveBeenCalledWith(error);
    expect(actions.showUnavailable).toHaveBeenCalledOnce();
    expect(actions.setIsPlaying).toHaveBeenCalledWith(null);
    expect(actions.setIsLoadingAudio).toHaveBeenCalledWith(false);
    expect(actions.setShowPreviewPlayer).toHaveBeenCalledWith(false);
  });
});

describe("Marketplace audio HTTP delivery helpers", () => {
  it.each([
    ["open range", "bytes=10-", 100, { valid: true, start: 10, end: 99 }],
    ["bounded range", "bytes=10-19", 100, { valid: true, start: 10, end: 19 }],
    ["suffix range", "bytes=-10", 100, { valid: true, start: 90, end: 99 }],
    ["oversized suffix", "bytes=-200", 100, { valid: true, start: 0, end: 99 }],
    ["unsatisfiable range", "bytes=100-", 100, { valid: false }],
    ["malformed range", "items=0-1", 100, { valid: false }],
  ])("parses %s", (_label, range, fileSize, expected) => {
    expect(parseMarketplaceAudioRange(range, fileSize)).toEqual(expected);
  });

  it.each([
    ["song.mp3", "audio/mpeg"],
    ["song.wav", "audio/wav"],
    ["song.webm", "audio/webm"],
    ["song.opus", "audio/opus"],
    ["song.unknown", "application/octet-stream"],
  ])("returns the right content type for %s", (key, contentType) => {
    expect(getMarketplaceAudioContentType(key)).toBe(contentType);
  });
});