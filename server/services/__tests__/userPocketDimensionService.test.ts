import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const files = new Map<string, string>();
  const pocket = {
    read: vi.fn(async (key: string) => {
      const value = files.get(key);
      if (value === undefined) throw Object.assign(new Error("missing pocket file"), { code: "ENOENT" });
      return Buffer.from(value);
    }),
    write: vi.fn(async (key: string, value: string | Buffer) => {
      files.set(key, Buffer.isBuffer(value) ? value.toString() : value);
      return { size: Buffer.byteLength(value), compressedSize: Buffer.byteLength(value) };
    }),
    delete: vi.fn(async (key: string) => files.delete(key)),
  };
  const rows: { storage: unknown[]; users: unknown[] } = { storage: [{ id: "storage-1", isActive: true }], users: [] };
  const query: any = {
    from: () => query,
    where: () => query,
    limit: async () => rows.storage,
    set: () => query,
  };
  const people: any = { from: () => people, where: () => people, limit: async () => rows.users };
  return {
    files,
    rows,
    pocket,
    // Only the owner lookup names the columns it wants.
    select: vi.fn((columns?: unknown) => (columns ? people : query)),
    insert: vi.fn(() => ({
      values: (row: Record<string, unknown>) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            if (rows.storage.length) return [];
            rows.storage = [{ id: "storage-new", ...row }];
            return rows.storage;
          },
        }),
      }),
    })),
    update: vi.fn(() => ({
      set: () => ({
        where: vi.fn(async () => undefined),
      }),
    })),
    openPocket: vi.fn(async () => pocket),
    closePocket: vi.fn(async () => undefined),
  };
});

vi.mock("../../db.js", () => ({
  db: {
    select: state.select,
    insert: state.insert,
    update: state.update,
  },
}));
vi.mock("@shared/schema", () => ({
  users: {},
  userStorage: {},
  userStorageFiles: {},
}));
vi.mock("drizzle-orm", () => ({
  and: vi.fn(),
  eq: vi.fn(),
  sql: vi.fn(),
}));
vi.mock("../../logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../pocket-dimension/index.js", () => ({
  pocketManager: {
    openPocket: state.openPocket,
    closePocket: state.closePocket,
  },
  PocketDimension: class {},
}));

import { userPocketService } from "../userPocketDimensionService.js";

describe("user pocket generation learning records", () => {
  beforeEach(() => {
    state.files.clear();
    vi.clearAllMocks();
    vi.spyOn(userPocketService, "getUserPocket").mockResolvedValue(state.pocket as any);
  });

  afterEach(async () => {
    await userPocketService.closeUserPocket("owner-1");
    await userPocketService.closeUserPocket("owner-2");
    vi.restoreAllMocks();
  });

  it("serializes concurrent generation writes and updates a stable generation ID", async () => {
    await Promise.all([
      userPocketService.recordGeneration("owner-1", {
        generationId: "generation-a",
        prompt: "First",
        type: "text",
        platform: "instagram",
        metadata: {
          schema_version: 1,
          request_id: "generation-a",
          domain: "social_media",
          intent: "social_copy",
          modality: "text",
          endpoint: "/api/platform/social/generate",
        },
      }),
      userPocketService.recordGeneration("owner-1", {
        generationId: "generation-b",
        prompt: "Second",
        type: "image",
        platform: "instagram",
      }),
    ]);
    await userPocketService.recordGeneration("owner-1", {
      generationId: "generation-a",
      prompt: "First",
      type: "text",
      outputText: "Completed text",
      status: "completed",
    });
    await userPocketService.recordGeneration("owner-1", {
      generationId: "generation-a",
      prompt: "First",
      type: "text",
      status: "queued",
    });

    const history = await userPocketService.getGenerationHistory("owner-1", 10);
    expect(history).toHaveLength(2);
    expect(history.find((event) => event.generationId === "generation-a")).toMatchObject({
      prompt: "First",
      outputText: "Completed text",
      status: "completed",
      metadata: {
        schema_version: 1,
        request_id: "generation-a",
        domain: "social_media",
        intent: "social_copy",
      },
    });
    expect(history.find((event) => event.generationId === "generation-b")?.prompt).toBe("Second");
  });

  it("stores performance in the same owner's pocket and links it to the generation", async () => {
    await userPocketService.recordGeneration("owner-1", {
      generationId: "generation-a",
      prompt: "A post",
      type: "text",
      platform: "instagram",
    });

    await userPocketService.recordPerformance("owner-1", {
      recordId: "performance-a",
      generationId: "generation-a",
      platform: "instagram",
      postId: "post-a",
      hookType: "question",
      source: "user_submitted",
      metrics: { impressions: 100, likes: 10, engagementRate: 10 },
    });

    const events = await userPocketService.getGenerationHistory("owner-1", 10);
    const performance = await userPocketService.getPerformanceHistory("owner-1", 10);
    expect(events[0]).toMatchObject({
      generationId: "generation-a",
      performanceRecordId: "performance-a",
      performance: { impressions: 100, likes: 10, engagementRate: 10 },
    });
    expect(performance[0]).toMatchObject({
      recordId: "performance-a",
      generationId: "generation-a",
      platform: "instagram",
      source: "user_submitted",
    });
  });

  it("keeps the history when storage fails for a moment", async () => {
    const record = (generationId: string) => userPocketService.recordGeneration("owner-1", { generationId, prompt: "Song", type: "text" });
    await record("generation-a");
    await userPocketService.updateAiProfile("owner-1", { taste: "house" });
    state.pocket.read.mockRejectedValueOnce(new Error("storage outage"));
    await expect(record("generation-b")).rejects.toThrow("storage outage");
    state.pocket.read.mockRejectedValueOnce(new Error("storage outage"));
    await expect(userPocketService.updateAiProfile("owner-1", { mood: "calm" })).rejects.toThrow("storage outage");

    await record("generation-b");
    await userPocketService.updateAiProfile("owner-1", { mood: "calm" });
    expect((await userPocketService.getGenerationHistory("owner-1")).map((event) => event.generationId))
      .toEqual(["generation-a", "generation-b"]);
    expect(await userPocketService.getAiProfile("owner-1")).toMatchObject({ taste: "house", mood: "calm" });
  });
});

describe("a customer whose storage was not created at sign-up", () => {
  beforeEach(() => {
    state.files.clear();
    vi.clearAllMocks();
    state.rows.storage = [];
    state.rows.users = [{ email: "artist@example.test" }];
  });

  afterEach(async () => {
    await userPocketService.closeUserPocket("late-owner");
    state.rows.storage = [{ id: "storage-1", isActive: true }];
    state.rows.users = [];
  });

  it("gets it with the first thing they do, once", async () => {
    await Promise.all(["one", "two"].map((generationId) =>
      userPocketService.recordGeneration("late-owner", { generationId, prompt: "Song", type: "text" })));
    expect(await userPocketService.getGenerationHistory("late-owner")).toHaveLength(2);
    expect(state.rows.storage).toMatchObject([{ userId: "late-owner", isActive: true }]);
    expect(state.insert).toHaveBeenCalledTimes(1);
  });

  it("gets it on the next try when the first one fails", async () => {
    state.pocket.write.mockRejectedValueOnce(new Error("storage outage"));
    expect(await userPocketService.getUserPocket("late-owner")).toBeNull();
    expect(await userPocketService.getUserPocket("late-owner")).toBe(state.pocket);
  });

  it("does not get it without an account, or when it was switched off", async () => {
    state.rows.users = [];
    expect(await userPocketService.getUserPocket("late-owner")).toBeNull();
    state.rows.storage = [{ id: "storage-1", isActive: false }];
    expect(await userPocketService.getUserPocket("late-owner")).toBeNull();
    expect(state.insert).not.toHaveBeenCalled();
  });
});
