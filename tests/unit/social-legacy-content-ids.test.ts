import { describe, expect, it, vi } from "vitest";
import { SocialMediaJobRepository } from "../../server/services/socialMediaJobRepository.js";

describe("SocialMediaJobRepository.getLatest legacy url-content ID backfill", () => {
  it("backfills stable legacy IDs when persisted url-content items lack an id field", async () => {
    const queries: string[] = [];
    const database = {
      query: vi.fn(async (text: string) => {
        queries.push(text);
        if (text.includes("SELECT id,status,result,error FROM social_media_jobs")) {
          return {
            rows: [
              {
                id: "urlcontent_legacy_1",
                status: "done",
                result: {
                  url: "https://example.com/track",
                  format: "video",
                  generatedContent: [
                    { platform: "instagram", content: "Post A" },
                    { platform: "tiktok", content: "Post B" },
                  ],
                },
                error: null,
              },
            ],
          };
        }
        if (text.includes("jsonb_set")) {
          return {
            rows: [
              {
                result: {
                  url: "https://example.com/track",
                  format: "video",
                  generatedContent: [
                    { id: "legacy-0", platform: "instagram", content: "Post A" },
                    { id: "legacy-1", platform: "tiktok", content: "Post B" },
                  ],
                },
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };

    const repo = new SocialMediaJobRepository(database);
    const latest = await repo.getLatest("url-content", "user-1");

    expect(latest?.id).toBe("urlcontent_legacy_1");
    expect(queries.some((sql) => sql.includes("jsonb_set"))).toBe(true);
    expect(latest?.result?.generatedContent).toEqual([
      { id: "legacy-0", platform: "instagram", content: "Post A" },
      { id: "legacy-1", platform: "tiktok", content: "Post B" },
    ]);
  });

  it("does not run an UPDATE when all persisted url-content items already have IDs", async () => {
    const queries: string[] = [];
    const database = {
      query: vi.fn(async (text: string) => {
        queries.push(text);
        if (text.includes("SELECT id,status,result,error FROM social_media_jobs")) {
          return {
            rows: [
              {
                id: "urlcontent_new_1",
                status: "done",
                result: {
                  url: "https://example.com/track",
                  format: "text",
                  generatedContent: [
                    { id: "item-uuid-1", platform: "twitter", content: "Hello" },
                  ],
                },
                error: null,
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };

    const repo = new SocialMediaJobRepository(database);
    const latest = await repo.getLatest("url-content", "user-1");

    expect(latest?.id).toBe("urlcontent_new_1");
    expect(queries.some((sql) => sql.includes("jsonb_set"))).toBe(false);
  });
});
