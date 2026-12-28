import { describe, expect, it } from "vitest";
import { findRhymes, rhymeTarget } from "../../server/lib/rhymes.js";

describe("songwriting rhymes", () => {
  it.each([
    ["blue", "true"], ["night", "light"], ["Pain", "rain"], ["fire", "desire"],
    ["home", "chrome"], ["dreams", "team"], ["money", "honey"],
  ])("%s rhymes with %s", (word, rhyme) => {
    const result = findRhymes(word);
    expect(result.match).toBe("sound");
    expect(result.rhymes).toContain(rhyme);
    expect(result.rhymes).not.toContain(word.toLowerCase());
  });

  it("does not repeat the old wrong answers", () => {
    expect(findRhymes("pain").rhymes).not.toContain("tree");
    expect(findRhymes("breath").rhymes).toEqual(["death"]);
  });

  it("marks a spelling match as near and admits when there is nothing", () => {
    expect(findRhymes("highlight")).toMatchObject({ match: "near" });
    expect(findRhymes("orange").match).toBe("none");
    expect(findRhymes("7").rhymes).toEqual([]);
  });

  it("picks the word a writer means", () => {
    expect(rhymeTarget("write me a hook about the rain")).toBe("rain");
    expect(rhymeTarget("love")).toBe("love");
    expect(rhymeTarget("", "first line\nstill waiting on the moon")).toBe("moon");
    expect(rhymeTarget("", "")).toBe("");
  });
});
