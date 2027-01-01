import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

const HOME = path.resolve(
  import.meta.dirname,
  "../../external/maxcore/artifacts/ai-training-server/ai_model/studio",
);
const load = (file: string) =>
  import(/* @vite-ignore */ pathToFileURL(path.join(HOME, file)).href) as Promise<Record<string, any>>;

const { brief, NotCopy } = await load("node/brief.mjs");
const maker = await load("node/maker.mjs");

describe("MaxCore's creative model", () => {
  const model = maker.load(path.join(HOME, "core/model/model.json"));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "creative-model-"));
  afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

  it.each([
    ["Midnight Sleeve", "Midnight Sleeve", ""],
    ["my trap album Detroit Nights, out Friday", "Detroit Nights", "My trap album Detroit Nights, out Friday."],
    ['Write a caption for my single "Night Drive" dropping March 3', "Night Drive", 'My single "Night Drive" dropping March 3.'],
    ["We hit 10,000 streams on Paper Lanterns, thank you!", "Paper Lanterns", "We hit 10,000 streams on Paper Lanterns, thank you!"],
    ["Campaign task: introduce the release. Release: Low Tide. Genre: soul.", "Low Tide", ""],
    ["Low Tide by Ella; account-specific measured style themes: story, video", "Low Tide", "Low Tide by Ella."],
    ["new music", "my new music", ""],
    ["behind the scenes of recording my album", "my album", "Behind the scenes of recording my album."],
    ["studio session tips for vocals", "", "Studio session tips for vocals."],
  ])("finds the name and keeps the facts of %j", (idea, subject, fact) => {
    expect(brief(idea)).toMatchObject({ subject, fact });
  });

  it.each([
    ["How do I upload a song?", ""],
    ["I can't open my account", ""],
    ["sales campaign on meta", ""],
    ["Low Tide", "Complete this assigned finance task"],
    ["", ""],
  ])("does not turn %j into an advert", (idea, goal) => {
    expect(() => brief(idea, { goal })).toThrow(NotCopy);
  });

  it("refuses its own claims about dates, prices, places to click and success", () => {
    for (const claim of [
      "Low Tide is out now.", "See you Friday.", "Link in bio.", "Only $5 today.", "10 new songs.",
      "Cheaper than therapy.", "Zero a slow Monday.", "Get it for free.",
      "Big day for us: Low Tide is live!", "It is available for you to hear today.", "Please visit our store to learn more.",
    ]) expect(maker.honest(claim, "low tide"), claim).toBe(false);
    expect(maker.honest("See you Friday.", "low tide drops friday")).toBe(true);
    expect(maker.honest("Low Tide is out now.", "low tide is out today")).toBe(true);
    expect(maker.honest("Wait for the breath before the chorus.", "low tide")).toBe(true);
  });

  it("refuses the same choice twice and the same sentence twice", () => {
    for (const slip of [
      "Tell me: the front row or the front row?", "From the late session to the late session.",
      "The car, late. One good song. The car, late.", "Listen when the back yard.",
    ]) expect(maker.honest(slip, "low tide"), slip).toBe(false);
    expect(maker.honest("Tell me: the dance floor or the car?", "low tide")).toBe(true);
    expect(maker.honest("Wait for it when the drums come back in.", "low tide")).toBe(true);
  });

  it("writes an opening line, a body and a request for every tone and purpose", () => {
    const seen = new Set<string>();
    for (const [seed, tone] of ["hype", "calm", "funny", "professional", "authentic"].entries()) {
      for (const goal of ["awareness", "drive_purchase", "engagement"]) {
        const made = maker.script(model, { idea: "Low Tide", tone, goal, seed });
        expect(made.hook.length).toBeGreaterThan(10);
        expect(made.body.length).toBeGreaterThan(15);
        expect(`${made.hook} ${made.body} ${made.cta}`).not.toMatch(/[{}<>@]|\bundefined\b/);
        seen.add(made.hook + made.body);
      }
    }
    expect(seen.size).toBeGreaterThan(12);
  });

  it("composes exactly as long as asked, in the key and tempo asked", () => {
    const out = path.join(folder, "song");
    const made = maker.song(model, { genre: "house", key: "G minor", bpm: 124, seconds: 9.5, seed: 1, out });
    expect(made).toMatchObject({ style: "house", key: "G minor", bpm: 124 });
    expect(fs.statSync(out).size).toBe(Math.floor(9.5 * 44100) * 2 * 4);
    expect(made.form.reduce((n: number, s: { bars: number }) => n + s.bars, 0)).toBe(Math.ceil(9.5 / (240 / 124)));
    // Country is one of the styles it has learned since; opera still is not.
    expect(() => maker.song(model, { genre: "opera", seconds: 4, out })).toThrow(/not learned/);
  });

  it("paints what the words are about", async () => {
    const out = path.join(folder, "picture");
    for (const [idea, scene] of [["Ocean Drive", "ocean"], ["Summer in Detroit", "city"], ["Low Tide", "ocean"]]) {
      // The picture maker may photograph as well as draw, so it answers later.
      const made = await maker.picture(model, { idea, width: 64, height: 48, seed: 2, title: idea, out });
      expect(made.scene, idea).toBe(scene);
      expect(fs.statSync(out).size).toBe(64 * 48 * 3);
    }
  });

  it("passes the checks that came with the model", async () => {
    const { NODE_TEST_CONTEXT: _outer, ...env } = process.env;
    const { stdout } = await promisify(execFile)(
      process.execPath, ["--test", "--test-reporter=tap", path.join(HOME, "core/tests/studio.test.mjs")],
      { env, timeout: 280_000, maxBuffer: 8 * 1024 * 1024 },
    );
    expect(stdout).toMatch(/^# fail 0$/m);
  }, 300_000);
});
