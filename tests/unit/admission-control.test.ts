import { describe, expect, it } from "vitest";
import { Admission } from "../../server/middleware/admissionControl.js";

const settings = { mostOpen: 10, mostOpenAtAll: 30, lateMs: 120 };
const T = 1_000_000_000;
/** Of `count` visitors, how many get in (and leave at once)? Chance is spread evenly. */
function welcome(admission: Admission, count: number, signedIn = false, path = "/api/projects") {
  let inside = 0;
  for (let index = 0; index < count; index++) { const leave = admission.enter(path, signedIn, T); if (leave) { inside++; leave(); } }
  return inside / count;
}
function make() {
  let turn = 0;
  return new Admission(settings, () => (turn = (turn + 0.37) % 1));
}

describe("overload protection", () => {
  it("lets everybody in while the worker keeps up", () => {
    const admission = make();
    for (let index = 0; index < 50; index++) admission.tick(20, T);
    expect(welcome(admission, 1_000)).toBe(1);
  });

  it("asks more and more visitors to come back while the worker is late, strangers first, and never a payment report", () => {
    const admission = make();
    for (let index = 0; index < 4; index++) admission.tick(500, T);
    const strangers = welcome(admission, 1_000), customers = welcome(admission, 1_000, true);
    expect(strangers).toBeLessThan(0.5);
    expect(customers).toBeGreaterThan(strangers + 0.3);
    for (let index = 0; index < 40; index++) admission.tick(500, T);
    expect(welcome(admission, 1_000)).toBeGreaterThan(0); // some work always goes on
    for (const path of ["/api/webhooks/stripe", "/api/health", "/health", "/api/billing/portal"]) expect([path, welcome(admission, 50, false, path)]).toEqual([path, 1]);
  });

  it("opens again by itself when the wave is over", () => {
    const admission = make();
    for (let index = 0; index < 40; index++) admission.tick(500, T);
    for (let index = 0; index < 4; index++) admission.tick(10, T);
    expect(welcome(admission, 1_000)).toBeLessThan(0.5); // carefully, not all at once
    for (let index = 0; index < 80; index++) admission.tick(10, T); // 20 seconds
    expect(welcome(admission, 1_000)).toBe(1);
  });

  it("stops at a number of open requests, and does not count long uploads and AI work for ever", () => {
    const admission = make();
    const leave = Array.from({ length: 10 }, () => admission.enter("/x", false, T)!);
    expect(leave.every(Boolean)).toBe(true);
    expect(admission.enter("/x", false, T)).toBeNull();
    leave[0]();
    leave[0](); // leaving twice counts once
    expect(admission.enter("/x", false, T)).toBeTypeOf("function");
    expect(admission.enter("/x", false, T)).toBeNull();
    // Six seconds later the ten are long-running work; there is room for short visits again.
    const later = Array.from({ length: 10 }, () => admission.enter("/x", false, T + 6_000));
    expect(later.every(Boolean)).toBe(true);
    leave[1](); // an old one leaves without making room for more short ones
    expect(admission.enter("/x", false, T + 6_000)).toBeNull();
    // Whatever takes long, thirty at once is the end.
    for (let wave = 2; wave < 9; wave++) for (let index = 0; index < 11; index++) admission.enter("/x", false, T + wave * 6_000);
    expect(admission.status().open).toBe(30);
  });
});
