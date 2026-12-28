/**
 * USER POCKET DIMENSION SERVICE
 *
 * Automatically creates and manages a personal Pocket Dimension storage space
 * for each user account. Each user gets their own infinite-capacity storage
 * with encryption, compression, and nested dimension support.
 */

import { pocketManager, PocketDimension } from "../pocket-dimension/index.js";
import { db } from "../db.js";
import {
  users,
  userStorage,
  userStorageFiles,
  type UserStorage,
} from "@shared/schema";
import { and, eq, sql } from "drizzle-orm";
import { logger } from "../logger.js";
import { createHash, randomBytes, randomUUID } from "crypto";
import { env } from "../config/env.js";

const DEFAULT_QUOTA_BYTES = 5 * 1024 * 1024 * 1024; // 5GB default quota

export class UserPocketDimensionService {
  private static instance: UserPocketDimensionService;
  private activePockets: Map<string, PocketDimension> = new Map();
  /** Storage spaces being opened or created right now, one attempt per user. */
  private opening: Map<string, Promise<PocketDimension | null>> = new Map();
  /** Per-user write locks — serialises concurrent read-modify-write operations per user. */
  private writeLocks: Map<string, Promise<void>> = new Map();

  private constructor() {}

  /**
   * Acquire a per-user write lock. Returns a release function.
   * All callers for the same userId are serialised via promise chaining.
   */
  private acquireWriteLock(userId: string): Promise<() => void> {
    let release!: () => void;
    const previous = this.writeLocks.get(userId) ?? Promise.resolve();
    const pending = previous.then(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    this.writeLocks.set(userId, pending);
    return previous.then(
      () => () => {
        release();
        if (this.writeLocks.get(userId) === pending) {
          this.writeLocks.delete(userId);
        }
      },
    );
  }

  static getInstance(): UserPocketDimensionService {
    if (!UserPocketDimensionService?.instance) {
      UserPocketDimensionService.instance = new UserPocketDimensionService();
    }
    return UserPocketDimensionService?.instance;
  }

  /**
   * Initialize a pocket dimension for a new user account
   * Called automatically when a user account is created
   */
  async initializeUserStorage(
    userId: string,
    email: string,
  ): Promise<UserStorage> {
    const storagePrefix = this.generateStoragePrefix(userId);
    const encryptionKey = this.generateEncryptionKey(userId, email);

    try {
      const pocket = await pocketManager?.openPocket(`user-${userId}`, {
        encryptionKey,
        compressionLevel: 9,
        enableDeduplication: true,
        enableVersioning: true,
        chunkSize: 1024 * 1024, // 1MB chunks
      });

      await pocket?.write(
        ".pocket-init",
        JSON.stringify({
          createdAt: new Date().toISOString(),
          userId,
          version: "1.0.0",
        }),
      );

      const defaultFolders = [
        "audio",
        "artwork",
        "documents",
        "beats",
        "stems",
        "exports",
        "ai-journey",
        "autopilot-knowledge",
      ];
      for (const folder of defaultFolders) {
        await pocket?.write(`${folder}/.gitkeep`, "");
      }

      const [created] = await db
        .insert(userStorage)
        .values({
          userId,
          storagePrefix,
          totalBytes: 0,
          fileCount: 0,
          quotaBytes: DEFAULT_QUOTA_BYTES,
          isActive: true,
          lastAccessedAt: new Date(),
        })
        .onConflictDoNothing()
        .returning();
      // Sign-up and the first upload may both get here.
      const storage = created ?? (await db
        .select()
        .from(userStorage)
        .where(eq(userStorage.userId, userId))
        .limit(1))[0];

      this.activePockets.set(userId, pocket);

      logger.info(`[PocketDimension] Created storage space for user ${userId}`);

      return storage;
    } catch (error) {
      logger.warn(
        { err: error },
        `[PocketDimension] Failed to create storage for user ${userId}:`,
      );
      throw error;
    }
  }

  /**
   * Get or open a user's pocket dimension
   */
  async getUserPocket(userId: string): Promise<PocketDimension | null> {
    const active = this.activePockets.get(userId);
    if (active) return active;
    let opening = this.opening.get(userId);
    if (!opening) {
      opening = this.openUserPocket(userId).finally(() => this.opening.delete(userId));
      this.opening.set(userId, opening);
    }
    return opening;
  }

  private async openUserPocket(userId: string): Promise<PocketDimension | null> {
    const [storage] = await db
      .select()
      .from(userStorage)
      .where(eq(userStorage.userId, userId))
      .limit(1);

    if (!storage) {
      // Sign-up creates the space in the background. When that is not finished,
      // or failed, the customer's first upload or creation does it instead.
      const [owner] = await db
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      if (!owner) return null;
      try {
        await this.initializeUserStorage(userId, owner.email);
      } catch {
        return null; // logged there; the next request tries again
      }
      return this.activePockets.get(userId) ?? null;
    }
    if (!storage.isActive) return null;

    try {
      const pocket = await pocketManager.openPocket(`user-${userId}`);
      this.activePockets.set(userId, pocket);

      await db
        .update(userStorage)
        .set({ lastAccessedAt: new Date() })
        .where(eq(userStorage.userId, userId));

      return pocket;
    } catch (error) {
      logger.warn(
        { err: error },
        `[PocketDimension] Failed to open storage for user ${userId}:`,
      );
      return null;
    }
  }

  /**
   * Store a file in user's pocket dimension
   */
  async storeFile(
    userId: string,
    fileName: string,
    data: Buffer,
    options?: {
      folder?: string;
      mimeType?: string;
      isPublic?: boolean;
      metadata?: Record<string, any>;
    },
  ): Promise<{ fileKey: string; sizeBytes: number; compressedSize: number }> {
    const release = await this.acquireWriteLock(userId);
    try {
      const pocket = await this.getUserPocket(userId);
      if (!pocket) {
        throw new Error(`Storage not initialized for user ${userId}`);
      }

      const folder = (options?.folder || "uploads")
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "");
      const folderParts = folder.split("/");
      if (
        !folder ||
        folderParts.some(
          (part) =>
            !part ||
            part === "." ||
            part === ".." ||
            !/^[a-zA-Z0-9._-]{1,100}$/.test(part),
        )
      ) {
        throw new Error("Invalid storage folder");
      }

      const safeFileName = fileName
        .replace(/[\\/]/g, "_")
        .replace(/[\u0000-\u001f\u007f]/g, "_")
        .trim()
        .slice(0, 180);
      if (!safeFileName || safeFileName === "." || safeFileName === "..") {
        throw new Error("Invalid file name");
      }
      const fileKey = `${folder}/${randomUUID()}-${safeFileName}`;

      const [storage] = await db
        .select()
        .from(userStorage)
        .where(eq(userStorage.userId, userId))
        .limit(1);
      if (!storage || !storage.isActive) {
        throw new Error(`Storage not initialized for user ${userId}`);
      }

      let entry: Awaited<ReturnType<typeof pocket.write>>;
      try {
        entry = await pocket.write(fileKey, data);
        await db.transaction(async (tx) => {
          await tx.insert(userStorageFiles).values({
            userId,
            storageId: storage.id,
            fileName: safeFileName,
            fileKey,
            mimeType: options?.mimeType ?? "application/octet-stream",
            sizeBytes: data.length,
            folder,
            isPublic: options?.isPublic ?? false,
            metadata: options?.metadata ?? {},
          });

          await tx
            .update(userStorage)
            .set({
              totalBytes: sql`COALESCE(${userStorage.totalBytes}, 0) + ${data.length}`,
              fileCount: sql`COALESCE(${userStorage.fileCount}, 0) + 1`,
              lastAccessedAt: new Date(),
            })
            .where(eq(userStorage.id, storage.id));
        });
      } catch (error) {
        try {
          await pocket.delete(fileKey);
        } catch (cleanupError) {
          logger.error(
            { err: cleanupError, userId, fileKey },
            "[PocketDimension] Failed to remove an untracked file after storage failure",
          );
        }
        throw error;
      }

      logger.info(`[PocketDimension] Stored file ${fileKey} for user ${userId}`);
      return {
        fileKey,
        sizeBytes: entry.size,
        compressedSize: entry.compressedSize,
      };
    } finally {
      release();
    }
  }

  /**
   * Read a file from user's pocket dimension
   */
  async readFile(userId: string, fileKey: string): Promise<Buffer> {
    const pocket = await this.getUserPocket(userId);
    if (!pocket) {
      throw new Error(`Storage not initialized for user ${userId}`);
    }

    return await pocket.read(fileKey);
  }

  /**
   * Delete a file from user's pocket dimension
   */
  async deleteFile(userId: string, fileKey: string): Promise<boolean> {
    const pocket = await this.getUserPocket(userId);
    if (!pocket) {
      return false;
    }

    const [trackedFile] = await db
      .select()
      .from(userStorageFiles)
      .where(
        and(
          eq(userStorageFiles.userId, userId),
          eq(userStorageFiles.fileKey, fileKey),
        ),
      )
      .limit(1);
    const deleted = await pocket.delete(fileKey);

    if (trackedFile) {
      await db.transaction(async (tx) => {
        const [removedRecord] = await tx
          .delete(userStorageFiles)
          .where(
            and(
              eq(userStorageFiles.userId, userId),
              eq(userStorageFiles.fileKey, fileKey),
            ),
          )
          .returning({ id: userStorageFiles.id });
        if (!removedRecord) return;
        await tx
          .update(userStorage)
          .set({
            totalBytes: sql`GREATEST(0, COALESCE(${userStorage.totalBytes}, 0) - ${trackedFile.sizeBytes ?? 0})`,
            fileCount: sql`GREATEST(0, COALESCE(${userStorage.fileCount}, 0) - 1)`,
            lastAccessedAt: new Date(),
          })
          .where(eq(userStorage.userId, userId));
      });
    }

    return deleted || Boolean(trackedFile);
  }

  /**
   * List files in user's pocket dimension
   */
  async listFiles(
    userId: string,
    folder?: string,
  ): Promise<
    {
      path: string;
      size: number;
      compressedSize: number;
      type: string;
      createdAt: Date;
    }[]
  > {
    const pocket = await this.getUserPocket(userId);
    if (!pocket) {
      return [];
    }

    const entries = await pocket.list(folder);
    return entries.map((entry) => ({
      path: entry.path,
      size: entry.size,
      compressedSize: entry.compressedSize,
      type: entry.type,
      createdAt: entry.createdAt,
    }));
  }

  /**
   * Get storage stats for a user
   */
  async getStorageStats(userId: string): Promise<{
    totalBytes: number;
    compressedBytes: number;
    fileCount: number;
    quotaBytes: number;
    usagePercent: number;
    compressionRatio: number;
  }> {
    const pocket = await this.getUserPocket(userId);
    const [storage] = await db
      .select()
      .from(userStorage)
      .where(eq(userStorage.userId, userId))
      .limit(1);

    if (!pocket || !storage) {
      return {
        totalBytes: 0,
        compressedBytes: 0,
        fileCount: 0,
        quotaBytes: DEFAULT_QUOTA_BYTES,
        usagePercent: 0,
        compressionRatio: 1,
      };
    }

    const stats = pocket.getStats();

    return {
      totalBytes: stats.totalSize,
      compressedBytes: stats.compressedSize,
      fileCount: stats.totalEntries,
      quotaBytes: storage.quotaBytes || DEFAULT_QUOTA_BYTES,
      usagePercent:
        ((storage.totalBytes || 0) /
          (storage.quotaBytes || DEFAULT_QUOTA_BYTES)) *
        100,
      compressionRatio: stats.compressionRatio,
    };
  }

  /**
   * Create a nested dimension within user's storage (folder with special powers)
   */
  async createNestedDimension(
    userId: string,
    dimensionName: string,
  ): Promise<PocketDimension> {
    const pocket = await this.getUserPocket(userId);
    if (!pocket) {
      throw new Error(`Storage not initialized for user ${userId}`);
    }

    return await pocket?.createNestedDimension(dimensionName);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // AI JOURNEY METHODS
  // All per-user AI knowledge lives in the ai-journey/ folder of each pocket.
  // Base model knowledge lives on the D: drive Model Knowledge Server.
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Record one AI generation event in the user's journey.
   * Appended to ai-journey/generation-history.json (capped at 1000 entries).
   */
  async recordGeneration(
    userId: string,
    meta: {
      generationId?: string;
      prompt: string;
      type: "text" | "video" | "audio" | "image" | "beat";
      platform?: string;
      status?: string;
      outputText?: string;
      outputRef?: string;
      request?: Record<string, unknown>;
      durationSec?: number;
      genre?: string;
      mood?: string;
      rating?: number;
      createdAt?: string;
      metadata?: {
        schema_version: number;
        request_id: string;
        domain: string;
        intent: string;
        modality: string;
        endpoint: string;
      };
    },
  ): Promise<string> {
    const pocket = await this.getUserPocket(userId);
    if (!pocket) {
      throw new Error(`Storage not initialized for user ${userId}`);
    }
    const requestedGenerationId = meta.generationId?.trim();
    const generationId =
      requestedGenerationId && /^[A-Za-z0-9._:-]{1,128}$/.test(requestedGenerationId)
        ? requestedGenerationId
        : randomUUID();

    // Serialise concurrent writes to prevent the read-modify-write race condition
    // where two concurrent calls each read the same history and overwrite each other.
    const release = await this.acquireWriteLock(userId);
    try {
      const KEY = "ai-journey/generation-history.json";
      let history = await this.savedList(pocket, KEY);

      const request = meta.request && typeof meta.request === "object" &&
          !Array.isArray(meta.request)
        ? meta.request
        : undefined;
      if (request && Buffer.byteLength(JSON.stringify(request)) > 4_096) {
        throw new RangeError("Generation request record exceeds its account storage limit");
      }

      const event = {
        ...meta,
        generationId,
        prompt: meta.prompt.slice(0, 4000),
        outputText: meta.outputText?.slice(0, 8000),
        outputRef: meta.outputRef?.slice(0, 500),
        request,
        platform: meta.platform?.slice(0, 80),
        status: meta.status?.slice(0, 40),
        createdAt: meta.createdAt ?? new Date().toISOString(),
      };
      const existingIndex = history.findIndex(
        (item) =>
          item !== null &&
          typeof item === "object" &&
          (item as Record<string, unknown>).generationId === generationId,
      );
      if (existingIndex >= 0) {
        const existing = history[existingIndex] as Record<string, unknown>;
        const shouldPreserveProgress =
          event.status === "queued" &&
          typeof existing.status === "string" &&
          existing.status !== "queued";
        history[existingIndex] = {
          ...existing,
          ...event,
          ...(shouldPreserveProgress
            ? {
                status: existing.status,
                outputText: existing.outputText,
                outputRef: existing.outputRef,
                completedAt: existing.completedAt,
              }
            : {}),
        };
      } else {
        history.push(event);
      }
      if (history.length > 1000) history = history.slice(-1000);

      await pocket.write(KEY, JSON.stringify(history));
    } finally {
      release();
    }
    logger.debug(
      `[AIJourney] Recorded ${meta.type} generation for user ${userId}`,
    );
    return generationId;
  }

  /**
   * Read a saved file that is about to be changed and written back. Only a file
   * that does not exist, or is unreadable for good, counts as empty: treating a
   * short storage outage as empty would erase the customer's history.
   */
  private async savedJson(pocket: PocketDimension, key: string): Promise<unknown> {
    let raw: Buffer;
    try {
      raw = await pocket.read(key);
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      return JSON.parse(raw.toString());
    } catch {
      logger.warn({ key }, "[AIJourney] A saved record was not readable and starts again");
      return undefined;
    }
  }

  private async savedList(pocket: PocketDimension, key: string): Promise<Record<string, unknown>[]> {
    const saved = await this.savedJson(pocket, key);
    return Array.isArray(saved) ? saved : [];
  }

  async updateGeneration(
    userId: string,
    generationId: string,
    updates: Record<string, unknown>,
  ): Promise<boolean> {
    const pocket = await this.getUserPocket(userId);
    if (!pocket) return false;
    const release = await this.acquireWriteLock(userId);
    try {
      const key = "ai-journey/generation-history.json";
      const raw = await pocket.read(key);
      const history = JSON.parse(raw.toString()) as Record<string, unknown>[];
      const index = history.findIndex((event) => event.generationId === generationId);
      if (index < 0) return false;
      history[index] = {
        ...history[index],
        ...updates,
        updatedAt: new Date().toISOString(),
      };
      await pocket.write(key, JSON.stringify(history));
      return true;
    } catch {
      return false;
    } finally {
      release();
    }
  }

  async updateGenerationByOutputRef(
    userId: string,
    outputRef: string,
    updates: Record<string, unknown>,
  ): Promise<boolean> {
    const pocket = await this.getUserPocket(userId);
    if (!pocket) return false;
    const release = await this.acquireWriteLock(userId);
    try {
      const key = "ai-journey/generation-history.json";
      const raw = await pocket.read(key);
      const history = JSON.parse(raw.toString()) as Record<string, unknown>[];
      const index = history.findIndex((event) => event.outputRef === outputRef);
      if (index < 0) return false;
      history[index] = {
        ...history[index],
        ...updates,
        updatedAt: new Date().toISOString(),
      };
      await pocket.write(key, JSON.stringify(history));
      return true;
    } catch {
      return false;
    } finally {
      release();
    }
  }

  async recordPerformance(
    userId: string,
    record: {
      recordId: string;
      generationId?: string;
      platform: string;
      postId?: string;
      contentType?: string;
      hookType?: string;
      contentText?: string;
      source: "user_submitted" | "official_api";
      metrics: Record<string, number>;
      recordedAt?: string;
    },
  ): Promise<void> {
    const pocket = await this.getUserPocket(userId);
    if (!pocket) {
      throw new Error(`Storage not initialized for user ${userId}`);
    }
    const recordId = record.recordId.trim().slice(0, 128) || randomUUID();
    const safeMetrics = Object.fromEntries(
      Object.entries(record.metrics).filter(
        ([name, value]) =>
          /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(name) &&
          Number.isFinite(value) &&
          value >= 0,
      ),
    );
    const release = await this.acquireWriteLock(userId);
    try {
      const key = "ai-journey/performance-history.json";
      let history = await this.savedList(pocket, key);
      const entry = {
        ...record,
        recordId,
        postId: record.postId?.slice(0, 200),
        contentText: record.contentText?.slice(0, 4000),
        platform: record.platform.slice(0, 80),
        contentType: record.contentType?.slice(0, 80),
        hookType: record.hookType?.slice(0, 80),
        generationId: record.generationId?.slice(0, 128),
        metrics: safeMetrics,
        recordedAt: record.recordedAt ?? new Date().toISOString(),
      };
      const index = history.findIndex((item) => item.recordId === recordId);
      if (index >= 0) history[index] = { ...history[index], ...entry };
      else history.push(entry);
      if (history.length > 1000) history = history.slice(-1000);
      await pocket.write(key, JSON.stringify(history));
    } finally {
      release();
    }
    if (record.generationId) {
      await this.updateGeneration(userId, record.generationId, {
        performanceRecordId: recordId,
        performanceSource: record.source,
        performance: safeMetrics,
        performanceRecordedAt: record.recordedAt ?? new Date().toISOString(),
      });
    }
  }

  async getPerformanceHistory(userId: string, limit = 50): Promise<any[]> {
    const pocket = await this.getUserPocket(userId);
    if (!pocket) return [];
    try {
      const raw = await pocket.read("ai-journey/performance-history.json");
      const history = JSON.parse(raw.toString()) as Record<string, unknown>[];
      return history.slice(-Math.max(0, Math.min(1000, limit)));
    } catch {
      return [];
    }
  }

  /**
   * Get or update a user's AI preference profile.
   * Stored in ai-journey/profile?.json — accumulates taste signals over time.
   */
  async getAiProfile(userId: string): Promise<Record<string, any>> {
    const pocket = await this.getUserPocket(userId);
    if (!pocket) return {};
    try {
      const raw = await pocket?.read("ai-journey/profile.json");
      return JSON.parse(raw?.toString());
    } catch {
      return {};
    }
  }

  async updateAiProfile(
    userId: string,
    updates: Record<string, any>,
  ): Promise<void> {
    const pocket = await this.getUserPocket(userId);
    if (!pocket) return;
    // Serialise concurrent updates to prevent last-write-wins overwrite.
    const release = await this.acquireWriteLock(userId);
    try {
      const saved = await this.savedJson(pocket, "ai-journey/profile.json");
      const current = saved && typeof saved === "object" ? saved : {};
      const merged = {
        ...current,
        ...updates,
        updatedAt: new Date().toISOString(),
      };
      await pocket?.write("ai-journey/profile.json", JSON.stringify(merged));
    } finally {
      release();
    }
  }

  /**
   * Get a user's recent generation history.
   */
  async getGenerationHistory(userId: string, limit = 50): Promise<any[]> {
    const pocket = await this.getUserPocket(userId);
    if (!pocket) return [];
    try {
      const raw = await pocket.read("ai-journey/generation-history.json");
      const history = JSON.parse(raw.toString()) as Record<string, unknown>[];
      return history.slice(-limit);
    } catch {
      return [];
    }
  }

  /**
   * Save a fine-tune delta for this user (personalisation weights offset).
   * Stored as binary in ai-journey/fine-tune-delta.bin — applied on top of
   * the base model weights that live on the D: drive Model Knowledge Server.
   */
  async saveFinetuneDelata(userId: string, deltaBytes: Buffer): Promise<void> {
    const pocket = await this.getUserPocket(userId);
    if (!pocket) return;
    await pocket.write("ai-journey/fine-tune-delta.bin", deltaBytes);
    logger.info(
      `[AIJourney] Saved fine-tune delta (${deltaBytes.length} bytes) for user ${userId}`,
    );
  }

  async getFinetuneDelata(userId: string): Promise<Buffer | null> {
    const pocket = await this.getUserPocket(userId);
    if (!pocket) return null;
    try {
      return await pocket.read("ai-journey/fine-tune-delta.bin");
    } catch {
      return null;
    }
  }

  /**
   * Close a user's pocket dimension (free memory)
   */
  async closeUserPocket(userId: string): Promise<void> {
    const pocket = this.activePockets.get(userId);
    if (pocket) {
      await pocketManager?.closePocket(`user-${userId}`);
      this.activePockets.delete(userId);
    }
  }

  private generateStoragePrefix(userId: string): string {
    const hash = createHash("sha256")
      .update(userId)
      .digest("hex")
      .substring(0, 12);
    return `pd-${hash}`;
  }

  private generateEncryptionKey(userId: string, _email: string): string {
    const uniqueSalt = randomBytes(32).toString("hex");
    const masterSecret = env?.SESSION_SECRET || randomBytes(32).toString("hex");
    return createHash("sha512")
      .update(`${masterSecret}:${uniqueSalt}:${userId}:${Date.now()}`)
      .digest("hex")
      .substring(0, 64);
  }
}

export const userPocketService = UserPocketDimensionService?.getInstance();
