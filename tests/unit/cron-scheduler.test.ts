import { afterEach, describe, expect, it, vi } from "vitest";
import { nextExecution, parseCron, schedule } from "../../server/lib/cronScheduler.js";

function runs(expression: string, from: string, count: number, tz = "UTC") {
  const found: string[] = [];
  let at = new Date(from);
  for (let index = 0; index < count; index++) {
    const next = nextExecution(parseCron(expression), at, tz);
    if (!next) break;
    found.push(next.toISOString().slice(0, 16));
    at = next;
  }
  return found;
}

describe("planned times", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("keep weekly mail weekly and monthly work monthly", () => {
    expect(runs("0 9 * * 1", "2026-12-28T12:34:00Z", 3)).toEqual(["2027-01-04T09:00", "2027-01-11T09:00", "2027-01-18T09:00"]);
    expect(runs("0 8 1 * *", "2026-12-28T12:34:00Z", 3)).toEqual(["2027-01-01T08:00", "2027-02-01T08:00", "2027-03-01T08:00"]);
    expect(runs("0 0 1 3 *", "2026-12-28T12:34:00Z", 2)).toEqual(["2027-03-01T00:00", "2028-03-01T00:00"]);
    expect(runs("0 0 29 2 *", "2026-12-28T12:34:00Z", 1)).toEqual(["2028-02-29T00:00"]);
    expect(runs("0 0 30 2 *", "2026-12-28T12:34:00Z", 1)).toEqual([]);
    // Both given: either counts, as in every cron.
    expect(runs("0 6 15 * 1", "2027-01-12T00:00:00Z", 3)).toEqual(["2027-01-15T06:00", "2027-01-18T06:00", "2027-01-25T06:00"]);
  });

  it("do not miss the first time after a start", () => {
    expect(runs("0 9 * * *", "2026-12-28T12:34:00Z", 2)).toEqual(["2026-12-29T09:00", "2026-12-30T09:00"]);
    expect(runs("*/15 * * * *", "2026-12-28T12:34:00Z", 3)).toEqual(["2026-12-28T12:45", "2026-12-28T13:00", "2026-12-28T13:15"]);
  });

  it("follow the clock of a place through summer time", () => {
    expect(runs("0 9 * * 1", "2027-03-07T00:00:00Z", 3, "America/New_York")).toEqual(["2027-03-08T14:00", "2027-03-15T13:00", "2027-03-22T13:00"]);
    expect(runs("30 0 * * *", "2027-03-13T12:00:00Z", 3, "America/New_York")).toEqual(["2027-03-14T05:30", "2027-03-15T04:30", "2027-03-16T04:30"]);
  });

  it("wait for months without running at once", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-02T00:00:00Z") });
    let count = 0;
    const task = schedule("0 8 1 * *", () => { count++; });
    await vi.advanceTimersByTimeAsync(29 * 86_400_000);
    expect(count).toBe(0);
    await vi.advanceTimersByTimeAsync(86_400_000 + 9 * 3_600_000);
    expect(count).toBe(1);
    task.stop();
  });
});
