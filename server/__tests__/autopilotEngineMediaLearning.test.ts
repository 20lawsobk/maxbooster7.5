import { describe, expect, it } from "vitest";
import { measuredMediaEntry } from "../autopilot-engine.js";

describe("autopilot measured media rows", () => {
  it("returns one image row when a real asset and exposure are measured", () => {
    expect(
      measuredMediaEntry({
        mediaType: "image",
        mediaUrl: "https://cdn.example.com/cover.png",
        engagementRate: 4.5,
        impressions: 120,
      }),
    ).toEqual([
      {
        modality: "image",
        assetId: "https://cdn.example.com/cover.png",
        engagementRate: 4.5,
      },
    ]);
  });

  it("accepts audio and video rows", () => {
    expect(
      measuredMediaEntry({
        mediaType: "audio",
        mediaUrl: "https://cdn.example.com/clip.mp3",
        engagementRate: 0,
        reach: 90,
      }),
    ).toEqual([
      {
        modality: "audio",
        assetId: "https://cdn.example.com/clip.mp3",
        engagementRate: 0,
      },
    ]);
    expect(
      measuredMediaEntry({
        mediaType: "video",
        mediaUrl: "https://cdn.example.com/clip.mp4",
        engagementRate: 2,
        reach: 90,
      })?.[0]?.modality,
    ).toBe("video");
  });

  it("rejects text, unknown types, missing assets, and zero-counter records", () => {
    expect(
      measuredMediaEntry({
        mediaType: "text",
        mediaUrl: "https://cdn.example.com/post",
        engagementRate: 3,
        impressions: 10,
      }),
    ).toBeUndefined();
    expect(
      measuredMediaEntry({
        mediaType: "image",
        engagementRate: 3,
        impressions: 10,
      }),
    ).toBeUndefined();
    expect(
      measuredMediaEntry({
        mediaType: "image",
        mediaUrl: "https://cdn.example.com/cover.png",
        engagementRate: 3,
      }),
    ).toBeUndefined();
    expect(
      measuredMediaEntry({
        mediaType: "image",
        mediaUrl: "https://cdn.example.com/cover.png",
        engagementRate: Number.NaN,
        impressions: 10,
      }),
    ).toBeUndefined();
  });
});
