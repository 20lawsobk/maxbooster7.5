import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("isolated browser route acceptance inventory", () => {
  it("includes the current public demo route and expects all 82 registered pages", () => {
    const source = readFileSync("scripts/testing/page80-acceptance.mjs", "utf8");

    expect(source).toContain('"route":"/live-demo","path":"/live-demo"');
    expect(source).toContain("allPageRoutes.length !== 82");
    expect(source).toContain("new Set(allPageRoutes.map(page => page.canonicalRoute)).size !== 82");
  });
});
