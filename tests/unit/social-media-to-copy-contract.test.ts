import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractGeneratedSocialCopy } from "../../server/services/generatedSocialCopy";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const routeSource = readFileSync(path.join(root, "server/routes/socialMedia.ts"), "utf8");

describe("media-to-copy MaxCore output", () => {
  it.each([
    ["empty text", ""],
    ["whitespace", " \n\t "],
    ["an error-shaped result", { error: "provider failure" }],
    ["an empty content field", { content: "" }],
    ["a non-string content field", { content: { text: "not the contract" } }],
    ["null", null],
    ["undefined", undefined],
  ])("rejects %s as generated copy", (_label, value) => {
    expect(extractGeneratedSocialCopy(value)).toBeNull();
  });

  it.each([
    ["text", "  Generated social copy  ", "Generated social copy"],
    ["MaxCore envelope", { content: "  Generated social copy  " }, "Generated social copy"],
  ])("accepts usable %s output", (_label, value, expected) => {
    expect(extractGeneratedSocialCopy(value)).toBe(expected);
  });

  it.each([
    ["/analyze-audio", "// ── Media-to-Content: Image"],
    ["/analyze-image", "// ═══════════════════════════════════════════════════════════════════════════════"],
  ])("fails explicitly when %s receives no usable MaxCore copy", (route, nextSection) => {
    const start = routeSource.indexOf(`  "${route}",`);
    const end = routeSource.indexOf(nextSection, start);
    const handler = routeSource.slice(start, end < 0 ? routeSource.length : end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(handler).toContain("requireAuth");
    expect(handler).toContain("userId: req.user!.id");
    expect(handler).toContain(route === "/analyze-audio"
      ? "analyzeAudio(file.buffer, file.originalname)"
      : "analyzeImage(file.buffer, file.originalname)");
    expect(handler).toContain("generateContent({");
    expect(handler).toContain("extractGeneratedSocialCopy(content)");
    expect(handler).toContain('if (!generatedCopy)');
    expect(handler).toContain('status(502)');
    expect(handler).toContain('code: "MAXCORE_EMPTY_OUTPUT"');
    expect(handler).toContain("content: generatedCopy");
    expect(handler).not.toContain("(content as any).content || content || null");
  });
});
