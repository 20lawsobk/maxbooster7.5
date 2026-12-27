import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { generateMaxResponse } from "../../server/services/maxAssistantService.js";
import { supportAnswer } from "../../server/services/maxSupport.js";
import { sendToTeam, teamMessageSchema } from "../../server/services/supportHandoff.js";

const topicOf = (message: string) => supportAnswer(message)?.topic ?? null;

describe("Max answers support requests", () => {
  it.each([
    ["I want a refund", "refund"],
    ["how do i get my money back", "refund"],
    ["You charged me twice!", "refund"],
    ["my payment failed", "payment-problem"],
    ["my card keeps getting declined", "payment-problem"],
    ["I can't log in", "sign-in"],
    ["i forgot my password", "sign-in"],
    ["I lost my phone and can’t do two factor", "lost-two-factor"],
    ["I think someone hacked my account", "hacked"],
    ["I found a security vulnerability", "security-report"],
    ["someone stole my song and uploaded it here", "copyright"],
    ["file a DMCA takedown", "copyright"],
    ["I want to file a copyright notice", "copyright"],
    ["I have a copyright question", "copyright"],
    ["why was my release rejected", "release-problem"],
    ["how do I approve a release in a workspace", "approvals"],
    ["how do I import royalty statements", "statement-import"],
    ["how do I make a pre-save page", "pre-save"],
    ["how do I verify my identity", "verification"],
    ["I have a privacy request", "privacy"],
    ["I have a legal question", "legal"],
    ["how do I report a bug", "bug"],
    ["I want to report an error", "bug"],
    ["I want to report a security issue", "security-report"],
    ["I have a question about my identity check", "verification"],
    ["I need to talk to a person", "person"],
    ["I need support", "person"],
  ])("%s -> %s", (message, topic) => {
    expect(topicOf(message)).toBe(topic);
    const reply = generateMaxResponse(message, []);
    expect(reply.category).toBe("support");
    expect(reply.handoffs!.length).toBeGreaterThan(0);
  });

  it.each([
    "How do I distribute my music?", "how do royalties work?", "when do I get my payout", "my payout failed",
    "how do I sell beats", "how do I mix my song", "how do I connect Instagram", "what does it cost",
    "how do I copy a track in the studio", "how do I use a sample legally cleared",
  ])("leaves ordinary questions to the knowledge base: %s", (message) => {
    expect(topicOf(message)).toBeNull();
  });

  it("states the refund rule from the Terms page, everywhere", () => {
    expect(readFileSync("client/src/pages/Terms.tsx", "utf8")).toMatch(/within the 90-day window/i);
    expect(generateMaxResponse("I want a refund", []).content).toContain("90-day money-back guarantee");
    const cancel = generateMaxResponse("how do I cancel my subscription", []).content;
    expect(cancel).toContain("full refund within 90 days");
    expect(cancel).not.toContain("No refunds");
  });

  it("offers a person when it is unsure, and never cheers at bad news", () => {
    expect(generateMaxResponse("zorp blimfle quux", []).handoffs).toHaveLength(1);
    expect(generateMaxResponse("someone stole my song and uploaded it here", []).content).not.toMatch(/banked|rep\b/i);
  });
});

describe("every support link in the app", () => {
  it("asks Max something he has an answer for", () => {
    const pages = ["DMCA", "Privacy", "Terms", "SecurityPage", "Help", "not-found", "Verification"]
      .map((name) => readFileSync(`client/src/pages/${name}.tsx`, "utf8")).join("\n") +
      readFileSync("client/src/lib/errorService.ts", "utf8") + readFileSync("server/config/appAddress.ts", "utf8");
    const questions = [...pages.matchAll(/(?:question=|openMax\(|maxHref\(|supportLink\(|question = )"([^"]+)"/g)].map((match) => match[1]);
    expect(new Set(questions).size).toBeGreaterThan(8);
    for (const question of questions) expect(topicOf(question) ?? `no answer: ${question}`).not.toContain("no answer");
  });
});

describe("passing a message to the team", () => {
  const input = teamMessageSchema.parse({ message: "Please help", email: "fan@mail.example" });
  const channels = (delivered: boolean) => ({
    createTicket: vi.fn(async () => ({ id: "t1" })),
    tellOwner: vi.fn(async () => delivered),
  });

  it("saves a ticket for members, even when the heads-up fails", async () => {
    const team = { ...channels(true), tellOwner: vi.fn(async () => { throw new Error("mail is down"); }) };
    const result = await sendToTeam(input, { id: "u1", email: "me@mail.example" }, team);
    expect(result).toMatchObject({ ok: true, ticketId: "t1" });
    expect(team.createTicket).toHaveBeenCalledTimes(1);
  });

  it("never claims a visitor's message was sent when it was not", async () => {
    expect(await sendToTeam(input, null, channels(false))).toMatchObject({ ok: false, status: 503 });
    expect(await sendToTeam({ ...input, email: undefined }, null, channels(true))).toMatchObject({ ok: false, status: 400 });
    const team = channels(true);
    expect(await sendToTeam(input, null, team)).toMatchObject({ ok: true, ticketId: null });
    expect(team.createTicket).toHaveBeenCalledTimes(0);
  });

  it("refuses empty and oversized messages", () => {
    expect(teamMessageSchema.safeParse({ message: "  " }).success).toBe(false);
    expect(teamMessageSchema.safeParse({ message: "x".repeat(5001) }).success).toBe(false);
  });
});
