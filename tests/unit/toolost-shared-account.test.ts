/**
 * The platform's own Too Lost account (the administrator's, a label account).
 * Only the administrator has to sign in to Too Lost; every paying account is
 * served through that one connection, and nobody else is. A user who is served
 * by it never sees another artist's releases.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const doubles = vi.hoisted(() => ({
  own: vi.fn(), shared: vi.fn(), getUser: vi.fn(), forUser: vi.fn(), waiver: vi.fn(),
}));
vi.mock("../../server/storage.js", () => ({
  storage: { getToolostConnection: doubles.own, getAdminToolostConnection: doubles.shared, getUser: doubles.getUser },
}));
vi.mock("../../server/services/toolost-service.js", () => ({ toolostService: { forUser: doubles.forUser } }));
vi.mock("../../server/services/jwtAuthService.js", () => ({ jwtAuthService: { verifyAccessToken: vi.fn() } }));
vi.mock("../../server/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("../../server/lib/redisConnectionFactory.js", () => ({ getRedisClient: async () => null }));
vi.mock("../../server/middleware/authAssurance.js", () => ({
  enforceAssurance: () => true, markVerifiedJwtFactor: () => {},
}));

import {
  SharedDistributorAccessError,
  getDistributionToolostService,
  refusedSharedDistributor,
  resolveToolostConnection,
  sharedCatalogReleaseIds,
} from "../../server/services/toolostRuntimeConfig";
import { paymentBypassService } from "../../server/services/paymentBypassService";

const past = new Date("2000-01-01T00:00:00Z");
const future = new Date("2100-01-01T00:00:00Z");
const labelAccount = { id: "connection-label", connectedByUserId: "admin-1", environment: "production" };
const account = (more: Record<string, unknown> = {}) => ({
  id: "artist-1", role: "user", email: "artist@example.test", subscriptionTier: null, subscriptionStatus: null,
  trialEndsAt: null, subscriptionEndsAt: null, createdAt: new Date("2026-06-01T00:00:00Z"), ...more,
});

beforeEach(() => {
  vi.restoreAllMocks();
  for (const double of Object.values(doubles)) double.mockReset();
  doubles.own.mockResolvedValue(undefined);
  doubles.shared.mockResolvedValue(labelAccount);
  doubles.waiver.mockResolvedValue(null);
  doubles.forUser.mockImplementation((userId: string) => ({ servedBy: userId }));
  vi.spyOn(paymentBypassService, "waiverFor").mockImplementation(doubles.waiver);
});

describe("only the administrator signs in to Too Lost", () => {
  it.each([
    ["a monthly subscriber", { subscriptionTier: "monthly", subscriptionStatus: "active", subscriptionEndsAt: future }],
    ["a yearly subscriber", { subscriptionTier: "yearly", subscriptionStatus: "active", subscriptionEndsAt: future }],
    ["a lifetime account", { subscriptionTier: "lifetime", subscriptionStatus: "active" }],
    ["an account in its trial", { subscriptionTier: "trial", subscriptionStatus: "trialing", trialEndsAt: future }],
  ])("%s is served by the platform's account without an account of their own", async (_name, plan) => {
    doubles.getUser.mockResolvedValue(account(plan));
    expect(await resolveToolostConnection("artist-1")).toEqual({ connection: labelAccount, source: "admin" });
    expect(await getDistributionToolostService("artist-1")).toEqual({ servedBy: "admin-1" });
    expect(doubles.forUser).toHaveBeenCalledWith("admin-1");
  });

  it("the administrator uses the account they linked", async () => {
    doubles.own.mockResolvedValue(labelAccount);
    expect(await resolveToolostConnection("admin-1")).toEqual({ connection: labelAccount, source: "user" });
    expect(doubles.getUser).not.toHaveBeenCalled();
  });

  it("a second administrator is served by the platform's account too", async () => {
    doubles.getUser.mockResolvedValue(account({ id: "admin-2", role: "admin" }));
    expect((await resolveToolostConnection("admin-2"))?.source).toBe("admin");
  });
});

describe("the platform's account serves paying accounts only", () => {
  it.each([
    ["an account with no plan", {}],
    ["a free account", { subscriptionTier: "free", subscriptionStatus: "active" }],
    ["a subscriber whose subscription has run out", { subscriptionTier: "monthly", subscriptionStatus: "active", subscriptionEndsAt: past }],
    ["a cancelled subscriber", { subscriptionTier: "monthly", subscriptionStatus: "canceled", subscriptionEndsAt: future }],
    ["an account whose trial is over", { subscriptionTier: "trial", subscriptionStatus: "trialing", trialEndsAt: past }],
  ])("%s is refused, and no request is sent to Too Lost", async (_name, plan) => {
    doubles.getUser.mockResolvedValue(account(plan));
    await expect(resolveToolostConnection("artist-1")).rejects.toBeInstanceOf(SharedDistributorAccessError);
    await expect(getDistributionToolostService("artist-1")).rejects.toThrow("Paid subscription required");
    expect(doubles.forUser).not.toHaveBeenCalled();
  });

  it("payment paused for everybody, or an account made during a pause, is served", async () => {
    doubles.getUser.mockResolvedValue(account());
    doubles.waiver.mockResolvedValue("pause");
    expect((await resolveToolostConnection("artist-1"))?.source).toBe("admin");
    doubles.waiver.mockResolvedValue("pause_account");
    expect((await resolveToolostConnection("artist-1"))?.source).toBe("admin");
  });

  it("a paying account is not asked about pauses at all", async () => {
    doubles.getUser.mockResolvedValue(account({ subscriptionTier: "lifetime", subscriptionStatus: "active" }));
    await resolveToolostConnection("artist-1");
    expect(doubles.waiver).not.toHaveBeenCalled();
  });

  it.each(["suspended", "banned"])("a %s account is refused whatever else is true", async (subscriptionStatus) => {
    doubles.waiver.mockResolvedValue("pause");
    doubles.getUser.mockResolvedValue(account({ subscriptionTier: "lifetime", subscriptionStatus }));
    await expect(resolveToolostConnection("artist-1")).rejects.toBeInstanceOf(SharedDistributorAccessError);
    doubles.getUser.mockResolvedValue(account({ role: "admin", subscriptionStatus }));
    await expect(resolveToolostConnection("artist-1")).rejects.toBeInstanceOf(SharedDistributorAccessError);
  });

  it("an account that cannot be found, or whose plan cannot be read, is not served", async () => {
    doubles.getUser.mockResolvedValue(undefined);
    await expect(resolveToolostConnection("ghost")).rejects.toBeInstanceOf(SharedDistributorAccessError);
    doubles.getUser.mockRejectedValue(new Error("database offline"));
    await expect(resolveToolostConnection("artist-1")).rejects.toThrow("database offline");
    expect(doubles.forUser).not.toHaveBeenCalled();
  });

  it("an account that linked its own Too Lost account uses that one, paid or not", async () => {
    const own = { id: "connection-own", connectedByUserId: "artist-1", environment: "production" };
    doubles.own.mockResolvedValue(own);
    expect(await resolveToolostConnection("artist-1")).toEqual({ connection: own, source: "user" });
    expect(doubles.shared).not.toHaveBeenCalled();
    expect(doubles.getUser).not.toHaveBeenCalled();
  });

  it("with nobody signed in to Too Lost the answer is 'not connected', for everybody", async () => {
    doubles.shared.mockResolvedValue(undefined);
    doubles.getUser.mockResolvedValue(account());
    expect(await resolveToolostConnection("artist-1")).toBeNull();
    await expect(getDistributionToolostService("artist-1")).rejects.toThrow("Too Lost is not connected");
  });

  it("a route answers the refusal as 403 with the way to a plan, and leaves other errors alone", () => {
    const res = { status: vi.fn(), json: vi.fn() };
    res.status.mockReturnValue(res);
    expect(refusedSharedDistributor(new SharedDistributorAccessError(), res)).toBe(true);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: "Paid subscription required", code: "PAID_SUBSCRIPTION_REQUIRED", upgradeUrl: "/pricing",
    });
    res.status.mockClear();
    expect(refusedSharedDistributor(new Error("Too Lost is not connected"), res)).toBe(false);
    expect(refusedSharedDistributor("Paid subscription required", res)).toBe(false);
    expect(res.status).not.toHaveBeenCalled();
  });
});

describe("a user served by the platform's account sees only their own releases", () => {
  it("counts only the release IDs this server recorded at submission", () => {
    const ids = sharedCatalogReleaseIds([
      { metadata: { toolostReleaseId: "tl-100", upc: "111111111111" } },
      { metadata: { toolostReleaseId: "tl-200" } },
      // what a user can type proves nothing
      { metadata: { upc: "222222222222", sourceReleaseId: "tl-900", artistName: "Another Artist" } },
      { metadata: { toolostReleaseId: "" } }, { metadata: { toolostReleaseId: 300 } }, { metadata: null }, {},
    ]);
    expect([...ids].sort()).toEqual(["tl-100", "tl-200"]);
  });

  it("the catalog scanner filters the platform's catalog by those IDs before anything else", () => {
    const source = readFileSync("server/routes/artistProfiles.ts", "utf8");
    const route = source.slice(source.indexOf('"/:id/catalog"'), source.indexOf('"/:id/distribute-release"'));
    expect(route).toContain("resolveToolostConnection(req.user!.id)");
    expect(route).toContain('const shared = choice.source === "admin";');
    expect(route).toContain("fetched.filter((release) => ownSubmittedIds.has(String(release.id)))");
    // nothing is fetched from the platform's account for a user with no submitted release
    expect(route).toContain("shared && ownSubmittedIds.size === 0 ? [] : await distributor.getUserCatalog()");
    // and the platform's account is never read the old way, by artist name alone
    expect(route).not.toContain("getAdminToolostConnection");
    expect(route).toContain("refusedSharedDistributor(err, res)");
  });

  it("no route picks the platform's account by itself: the choice is made in one place", () => {
    const files: string[] = [];
    const walk = (folder: string) => {
      for (const name of readdirSync(folder)) {
        const path = join(folder, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) files.push(path);
      }
    };
    walk("server");
    const users = files.filter((file) => /getAdminToolostConnection\s*\(/.test(readFileSync(file, "utf8")))
      .map((file) => file.replaceAll("\\", "/")).sort();
    expect(users).toEqual(["server/services/toolostRuntimeConfig.ts", "server/storage.ts"]);
  });
});
