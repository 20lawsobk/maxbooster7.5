import { describe, expect, it } from "vitest";
import { GenerationAdmission } from "../generationAdmission.js";

const limits = {
  maxActive: 1,
  maxActivePerOwner: 1,
  maxQueued: 8,
  maxQueuedPerOwner: 4,
  waitMs: 100,
};

describe("GenerationAdmission", () => {
  it("gives owners round-robin turns while preserving each owner's FIFO order", async () => {
    const gate = new GenerationAdmission(limits);
    const firstA = await gate.acquire("owner-a");
    expect(firstA).toBeTypeOf("function");
    const secondA = gate.acquire("owner-a");
    const firstB = gate.acquire("owner-b");

    firstA!();
    const secondARelease = await secondA;
    expect(secondARelease).toBeTypeOf("function");
    expect(gate.stats()).toMatchObject({ active: 1, queued: 1 });
    secondARelease!();

    const firstBRelease = await firstB;
    expect(firstBRelease).toBeTypeOf("function");
    firstBRelease!();
    expect(gate.stats()).toEqual({
      active: 0,
      queued: 0,
      ownersActive: 0,
      ownersQueued: 0,
    });
  });

  it("rejects excess backlog instead of growing memory without a bound", async () => {
    const gate = new GenerationAdmission({ ...limits, maxQueued: 1, maxQueuedPerOwner: 1 });
    const active = await gate.acquire("owner-a");
    const waiting = gate.acquire("owner-b");
    await expect(gate.acquire("owner-c")).resolves.toBeNull();
    active!();
    const release = await waiting;
    expect(release).toBeTypeOf("function");
    release!();
  });

  it("expires a queued request and does not consume an execution slot", async () => {
    const gate = new GenerationAdmission({ ...limits, waitMs: 10 });
    const active = await gate.acquire("owner-a");
    await expect(gate.acquire("owner-b")).resolves.toBeNull();
    expect(gate.stats()).toMatchObject({ active: 1, queued: 0 });
    active!();
    expect(gate.stats().active).toBe(0);
  });

  it("enforces per-owner concurrency without blocking another owner", async () => {
    const gate = new GenerationAdmission({ ...limits, maxActive: 2 });
    const firstA = await gate.acquire("owner-a");
    const waitingA = gate.acquire("owner-a");
    const firstB = await gate.acquire("owner-b");
    expect(firstB).toBeTypeOf("function");
    expect(gate.stats()).toMatchObject({ active: 2, queued: 1 });
    firstA!();
    const secondA = await waitingA;
    expect(secondA).toBeTypeOf("function");
    secondA!();
    firstB!();
  });
});
