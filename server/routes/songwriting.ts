// @ts-nocheck
import { Router } from "express";
import { db } from "../db";
import {
  songwritingSessions,
  insertSongwritingSessionSchema,
} from "@shared/schema";
import { and, eq, desc, count, sql, ilike, or } from "drizzle-orm";
import { requireAuth } from "../middleware/auth.js";
import { logger } from "../logger.js";
import { z } from "zod";
import { parsePaginationParams } from "../middleware/pagination.js";
import { queryCache, createCacheKey } from "../lib/queryCache.js";
import { findRhymes, rhymeTarget } from "../lib/rhymes.js";
import { maxCoreControlTransport } from "../services/maxcoreControlTransport.js";
import { selectArm } from "../services/adaptiveGenerationEngine.js";

const router = Router();
const CACHE_TTL = 120;

const aiAssistSchema = z.object({
  prompt: z.string().max(1000).optional(),
  genre: z.string().max(100).optional(),
  mood: z.string().max(100).optional(),
  existing: z.string().max(5000).optional(),
});

router.get("/", requireAuth, async (req, res) => {
  try {
    const { limit, offset } = parsePaginationParams(req);
    const { search, genre, mood, status } = req.query;

    const conditions = [eq(songwritingSessions.userId, req.user!.id)];
    if (search && typeof search === "string" && search?.trim()) {
      // Clamp search to 200 chars — an unbounded ilike pattern causes the DB
      // to do a full-table regex scan against potentially very long strings.
      const safeSearch = search?.trim().slice(0, 200);
      conditions?.push(
        or(
          ilike(songwritingSessions.title, `%${safeSearch}%`),
          ilike(songwritingSessions.notes, `%${safeSearch}%`),
        ) as Record<string, unknown>,
      );
    }
    if (genre && typeof genre === "string") {
      conditions?.push(eq(songwritingSessions.genre, genre));
    }
    if (mood && typeof mood === "string") {
      conditions?.push(eq(songwritingSessions.mood, mood));
    }
    if (status && typeof status === "string") {
      conditions?.push(eq(songwritingSessions.status, status));
    }

    const sessions = await db
      .select()
      .from(songwritingSessions)
      .where(and(...conditions))
      .orderBy(desc(songwritingSessions.updatedAt))
      .limit(limit)
      .offset(offset);
    res.json(sessions);
  } catch (error) {
    logger.warn({ err: error }, "[Songwriting] Failed to list sessions:");
    res.status(500).json({ error: "Failed to fetch songwriting sessions" });
  }
});

router.get("/stats", requireAuth, async (req, res) => {
  try {
    const userId = req.user!.id;
    const cacheKey = createCacheKey("stats:songwriting", userId);

    const stats = await queryCache?.getOrCompute(
      cacheKey,
      async () => {
        const [totals] = await db
          .select({
            total: count(),
            inProgress: sql<number>`count(*) filter (where status = 'in_progress')`,
            completed: sql<number>`count(*) filter (where status = 'completed')`,
            archived: sql<number>`count(*) filter (where status = 'archived')`,
            aiAssisted: sql<number>`count(*) filter (where ai_assisted = true)`,
            withCoWriters: sql<number>`count(*) filter (where array_length(co_writers, 1) > 0)`,
            withLyrics: sql<number>`count(*) filter (where lyrics is not null and lyrics != '')`,
          })
          .from(songwritingSessions)
          .where(eq(songwritingSessions.userId, userId));

        const genreBreakdown = await db
          .select({
            genre: songwritingSessions.genre,
            count: count(),
          })
          .from(songwritingSessions)
          .where(
            and(eq(songwritingSessions.userId, userId), sql`genre is not null`),
          )
          .groupBy(songwritingSessions.genre)
          .orderBy(desc(count()))
          .limit(8);

        return {
          total: Number(totals?.total),
          inProgress: Number(totals?.inProgress),
          completed: Number(totals?.completed),
          archived: Number(totals?.archived),
          aiAssisted: Number(totals?.aiAssisted),
          withCoWriters: Number(totals?.withCoWriters),
          withLyrics: Number(totals?.withLyrics),
          topGenres: genreBreakdown.map((g) => ({
            genre: g.genre,
            count: Number(g?.count),
          })),
        };
      },
      CACHE_TTL,
    );

    res.json(stats);
  } catch (error) {
    logger.warn({ err: error }, "[Songwriting] Failed to fetch stats:");
    res.status(500).json({ error: "Failed to fetch songwriting stats" });
  }
});

router.get("/:id", requireAuth, async (req, res) => {
  try {
    const [item] = await db
      .select()
      .from(songwritingSessions)
      .where(
        and(
          eq(songwritingSessions.id, (req.params.id as string)),
          eq(songwritingSessions.userId, req.user!.id),
        ),
      )
      .limit(1);
    if (!item) return res.status(404).json({ error: "Session not found" });
    res.json(item);
  } catch (error) {
    logger.warn({ err: error }, "[Songwriting] Failed to fetch session:");
    res.status(500).json({ error: "Failed to fetch songwriting session" });
  }
});

router.post("/", requireAuth, async (req, res) => {
  try {
    const data = insertSongwritingSessionSchema?.parse({
      ...req.body,
      userId: req.user!.id,
    });
    const [session] = await db
      .insert(songwritingSessions)
      .values(data)
      .returning();
    await queryCache?.invalidate(
      createCacheKey("stats:songwriting", req.user!.id),
    );
    res.status(201).json(session);
  } catch (error: unknown) {
    logger.warn({ err: error }, "[Songwriting] Failed to create session:");
    if (error instanceof Error && error?.name === "ZodError") {
      return res
        .status(400)
        .json({
          error: "Validation error",
          details: (error as unknown as Record<string, unknown>).flatten(),
        });
    }
    res.status(500).json({ error: "Failed to create songwriting session" });
  }
});

router.put("/:id", requireAuth, async (req, res) => {
  try {
    const userId = req.user!.id;
    const { id } = req.params as Record<string, string>;

    const existing = await db
      .select()
      .from(songwritingSessions)
      .where(
        and(
          eq(songwritingSessions.id, id),
          eq(songwritingSessions.userId, userId),
        ),
      )
      .limit(1);

    if (existing?.length === 0) {
      return res.status(404).json({ error: "Session not found" });
    }

    const data = insertSongwritingSessionSchema?.partial().parse(req.body);
    const [session] = await db
      .update(songwritingSessions)
      .set({ ...data, updatedAt: new Date() })
      .where(
        and(
          eq(songwritingSessions.id, id),
          eq(songwritingSessions.userId, userId),
        ),
      )
      .returning();
    await queryCache?.invalidate(createCacheKey("stats:songwriting", userId));
    res.json(session);
  } catch (error: unknown) {
    logger.warn({ err: error }, "[Songwriting] Failed to update session:");
    if (error instanceof Error && error?.name === "ZodError") {
      return res
        .status(400)
        .json({
          error: "Validation error",
          details: (error as unknown as Record<string, unknown>).flatten(),
        });
    }
    res.status(500).json({ error: "Failed to update songwriting session" });
  }
});

router.delete("/:id", requireAuth, async (req, res) => {
  try {
    const userId = req.user!.id;
    const { id } = req.params as Record<string, string>;

    const existing = await db
      .select()
      .from(songwritingSessions)
      .where(
        and(
          eq(songwritingSessions.id, id),
          eq(songwritingSessions.userId, userId),
        ),
      )
      .limit(1);

    if (existing?.length === 0) {
      return res.status(404).json({ error: "Session not found" });
    }

    await db
      .delete(songwritingSessions)
      .where(
        and(
          eq(songwritingSessions.id, id),
          eq(songwritingSessions.userId, userId),
        ),
      );
    await queryCache?.invalidate(createCacheKey("stats:songwriting", userId));
    res.json({ success: true });
  } catch (error) {
    logger.warn({ err: error }, "[Songwriting] Failed to delete session:");
    res.status(500).json({ error: "Failed to delete songwriting session" });
  }
});

router.get("/rhyme/:word", requireAuth, async (req, res) => {
  try {
    const word = (req.params.word as string)
      .toLowerCase()
      .trim()
      .replace(/[^a-z'-]/g, "");
    if (!word || word.length < 2) {
      return res
        .status(400)
        .json({ error: "Word must be at least 2 characters" });
    }
    const { rhymes, match } = findRhymes(word);
    res.json({ word, rhymes, match, count: rhymes.length });
  } catch (error) {
    logger.warn({ err: error }, "[Songwriting] Rhyme lookup error:");
    res.status(500).json({ error: "Failed to look up rhymes" });
  }
});

router.post("/ai-assist", requireAuth, async (req, res) => {
  try {
    const parsed = aiAssistSchema.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: "Validation error", details: parsed.error.flatten() });
    }

    const {
      prompt = "",
      genre = "pop",
      mood = "uplifting",
      existing = "",
    } = parsed.data;
    const genreNorm = (genre || "pop").toLowerCase();
    const moodNorm = (mood || "uplifting").toLowerCase();

    // Rhymes, chords and structures need nothing but this request. Line ideas
    // come from MaxCore; when it is restarting the rest is still returned, with
    // a plain note about the missing part.
    const { rhymes, match } = findRhymes(rhymeTarget(prompt, existing));
    let suggestions: string[] = [];
    let notice: string | undefined;
    try {
      const ideas = await maxCoreControlTransport.request<{ suggestions?: unknown }>(
        "/api/measured/songwriting",
        {
          method: "POST",
          authScope: "generation",
          userId: req.user!.id,
          timeoutMs: 20_000,
          body: {
            prompt: prompt || "music",
            genre: genreNorm,
            mood: moodNorm,
            existing,
          },
        },
      );
      suggestions = Array.isArray(ideas.suggestions)
        ? ideas.suggestions.filter((line): line is string => typeof line === "string" && line.length > 0)
        : [];
    } catch (error) {
      logger.warn({ err: error }, "[Songwriting] line ideas unavailable");
    }
    if (suggestions.length === 0) {
      notice = "Line ideas are taking a break. Try again in a minute.";
    }

    const chordProgression = await getChordSuggestion(
      genreNorm,
      moodNorm,
      req.user!.id,
    );

    res.json({
      suggestions,
      rhymes,
      rhymeMatch: match,
      chordProgression,
      structures: getSongStructures(),
      ...(notice ? { notice } : {}),
    });
  } catch (error) {
    logger.warn({ err: error }, "[Songwriting] AI assist error:");
    res.status((error as { status?: number })?.status === 503 ? 503 : 500).json({ error: "Failed to generate suggestions" });
  }
});

async function getChordSuggestion(
  genre?: string,
  mood?: string,
  userId?: string,
): Promise<string> {
  const progressions: Record<string, string[]> = {
    pop: [
      "I – V – vi – IV (C–G–Am–F)",
      "I – IV – V (C–F–G)",
      "vi – IV – I – V (Am–F–C–G)",
      "I – V – IV – I",
    ],
    "hip-hop": [
      "i – VII – VI (Am–G–F)",
      "i – iv – VII (Am–Dm–G)",
      "I – IV – I – V (C–F–C–G)",
      "i – VI – III – VII",
    ],
    rnb: [
      "Imaj7 – IVmaj7 – iii – vi (Cmaj7–Fmaj7–Em–Am)",
      "ii – V – I (Dm–G–C)",
      "Imaj7 – vi – ii – V",
      "I – IV – iii – vi",
    ],
    rock: [
      "I – IV – V (C–F–G)",
      "I – bVII – IV (C–Bb–F)",
      "vi – IV – I – V",
      "I – V – vi – iii – IV",
    ],
    country: [
      "I – IV – V – I",
      "I – V – vi – IV",
      "I – II – IV – I",
      "I – IV – I – V",
    ],
    electronic: [
      "i – VI – III – VII",
      "I – V – vi – IV",
      "i – iv – i – V",
      "I – iii – IV – V",
    ],
    reggae: [
      "I – IV – I – V",
      "I – bVII – IV",
      "i – VII – VI – VII",
      "I – IV – V – IV",
    ],
    jazz: [
      "ii – V – I (Dm7–G7–Cmaj7)",
      "I – VI – ii – V",
      "iii – VI – ii – V",
      "I – IV – iii – VI – ii – V",
    ],
    blues: [
      "I – IV – I – V – IV – I (12-bar blues)",
      "i – iv – i – V",
      "I7 – IV7 – I7 – V7",
    ],
    trap: [
      "i – VI – III – VII",
      "i – VII – VI – VII",
      "i – iv – bVII – i",
      "i – bIII – bVII – IV",
    ],
    soul: [
      "I – IV – iii – vi",
      "ii – V – I – VI",
      "Imaj7 – IVmaj7 – ii – V",
      "I – III – IV – iv",
    ],
    phonk: [
      "i – bVII – bVI – V",
      "i – iv – bVII – i",
      "i – VI – III – VII",
      "i – bIII – bVII – i",
    ],
    lofi: [
      "Imaj7 – IVmaj7 – iii – vi",
      "ii – V – Imaj7",
      "I – vi – IV – V (laid back)",
      "Imaj7 – iii – vi – IV",
    ],
    folk: [
      "I – IV – V – I",
      "I – V – IV – I",
      "vi – IV – I – V",
      "I – IV – I – V – IV",
    ],
    afrobeats: [
      "I – IV – V – vi",
      "i – VII – VI – VII",
      "I – V – vi – IV",
      "i – VI – III – VII",
    ],
    dancehall: [
      "I – IV – I – V",
      "i – VII – VI – VII",
      "I – bVII – IV",
      "i – iv – bVII – i",
    ],
    gospel: [
      "I – IV – V – IV",
      "I – IV – iii – vi – ii – V",
      "IV – I – V – vi",
      "I – ii – IV – V",
    ],
    latin: [
      "i – VI – III – VII",
      "i – iv – V – i",
      "I – IV – V – I (salsa)",
      "i – bVII – bVI – V",
    ],
    classical: [
      "I – V – vi – iii – IV – I – IV – V",
      "i – iv – V – i",
      "I – IV – V7 – I",
      "vi – ii – V – I",
    ],
    "k-pop": [
      "I – V – vi – IV",
      "vi – IV – I – V",
      "I – iii – IV – V",
      "I – IV – vi – V",
    ],
    metal: [
      "i – bVI – bVII – i",
      "i – bVII – bVI – V",
      "i – iv – bVII – i",
      "i – bIII – bVII – i",
    ],
    indie: [
      "I – V – vi – IV",
      "IV – I – V – vi",
      "I – iii – IV – I",
      "vi – iii – IV – I",
    ],
    disco: [
      "I – IV – V – IV",
      "i – IV – V – i",
      "I – V – vi – IV",
      "Imaj7 – IVmaj7 – V7 – I",
    ],
    funk: ["I7 – IV7", "i – iv (with groove)", "I – bVII – IV", "I7 – V7 – I7"],
  };
  const moodOverrides: Record<string, string> = {
    dark: "i – VI – III – VII",
    sad: "vi – IV – I – V (minor feel)",
    happy: "I – V – vi – IV",
    uplifting: "I – IV – V – I",
    aggressive: "i – bVII – bVI – V",
    romantic: "Imaj7 – IVmaj7 – iii – vi",
    nostalgic: "I – vi – IV – V",
    energetic: "I – V – vi – IV (up-tempo)",
    melancholic: "vi – IV – I – V (slow, minor)",
    spiritual: "I – IV – V – IV (gospel feel)",
    triumphant: "I – IV – V – I (strong resolution)",
    mysterious: "i – bVI – bVII – i",
  };

  const g = (genre || "pop").toLowerCase();
  const m = (mood || "").toLowerCase();

  if (m && moodOverrides[m]) {
    return moodOverrides[m];
  }

  const options = progressions[g] || progressions["pop"];
  if (options.length <= 1) return options[0];

  // Rotate through this genre's chord progressions instead of freezing on
  // one forever: the old seed (genre+mood only, with no time/history/outcome
  // component) mathematically always returned the same progression once mood
  // didn't hit an override above. selectArm forces exploration of untried
  // progressions and avoids repeating the last pick, scoped per user so each
  // songwriter sees real variety across repeated "AI assist" requests for the
  // same genre. No measured reward exists for progression quality, so this
  // is rotation-only (forced exploration + anti-repeat), never a fabricated
  // outcome.
  try {
    const { chosen } = await selectArm({
      domain: "songwriting_chord_progression",
      scope: userId ? `${userId}:${g}` : g,
      candidates: options,
    });
    return chosen;
  } catch (err) {
    // Every option here is a fixed, genuine progression for the genre. Only the
    // turn-taking is lost, so take the next one by the clock.
    logger.warn({ err }, "[Songwriting] progression history unavailable");
    return options[Math.floor(Date.now() / 60_000) % options.length];
  }
}

function getSongStructures(): string[] {
  return [
    "Verse – Chorus – Verse – Chorus – Bridge – Chorus",
    "Intro – Verse – Pre-Chorus – Chorus – Verse – Pre-Chorus – Chorus – Outro",
    "Intro – Verse – Chorus – Verse – Chorus – Bridge – Chorus – Outro",
    "Verse – Verse – Chorus – Verse – Chorus – Outro",
    "Intro – Hook – Verse – Hook – Bridge – Hook",
    "Verse – Chorus – Verse – Chorus – Chorus (extended outro)",
    "Hook – Verse – Hook – Verse – Bridge – Hook",
    "Intro – Verse – Verse – Chorus – Verse – Chorus – Outro (no pre-chorus)",
    "Verse – Pre-Chorus – Chorus – Post-Chorus – Verse – Pre-Chorus – Chorus – Post-Chorus – Bridge – Chorus",
    "Intro – Verse – Chorus – Bridge – Verse – Chorus – Outro (compressed)",
    "A – B – A – B – C – B (ABABCB — common in pop ballads)",
    "Verse – Chorus – Verse – Chorus – Bridge – Chorus – Outro (with tag)",
  ];
}

export default router;
