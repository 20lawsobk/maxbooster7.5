import { describe, expect, it } from "vitest";
import { applyVisit, campaignTotals, ownerCampaign, publicCampaign } from "../../server/services/hyperFollowPublic.js";

const page = {
  id: "p1", userId: "owner-1", title: "New Single", slug: "new-single", imageUrl: "/api/storage/file/cover.png",
  links: {
    artistName: "Artist", description: "Out soon", releaseId: "r1", collectEmails: true, emailList: ["fan@mail.example"],
    analytics: { pageViews: 10, preSaves: 0, emailSignups: 1, platformClicks: { spotify: 3 } },
    platforms: [
      { id: "spotify", name: "Spotify", enabled: true, url: "https://open.spotify.com/x" },
      { id: "tidal", name: "TIDAL", enabled: false, url: "https://tidal.com/x" },
      { id: "bad", name: "Bad", enabled: true, url: "javascript:alert(1)" },
    ],
    socialLinks: [{ platform: "x", url: "https://x.com/a" }, { platform: "bad", url: "data:text/html,1" }],
    theme: { primaryColor: "red; background: url(x)", backgroundColor: "#000", textColor: "#fff", buttonStyle: "pill" },
  },
};

describe("public pre-save page", () => {
  it("never shows fan emails, statistics or the owner", () => {
    const shown = JSON.stringify(publicCampaign(page));
    for (const secret of ["fan@mail.example", "owner-1", "emailList", "analytics", "pageViews", "\"p1\""]) expect(shown).not.toContain(secret);
  });

  it("shows only chosen platforms and ordinary web links", () => {
    const shown = publicCampaign(page);
    expect(shown.platforms).toEqual([
      { id: "spotify", name: "Spotify", url: "https://open.spotify.com/x" },
      { id: "bad", name: "Bad", url: null },
    ]);
    expect(shown.socialLinks).toEqual([{ platform: "x", url: "https://x.com/a" }]);
    expect(shown.theme.primaryColor).toBe("#6366f1");
    expect(publicCampaign({ title: "T", slug: "t", imageUrl: "//evil.example/x.png" }).imageUrl).toBeNull();
  });

  it("counts visits, and each fan once, without changing the stored copy", () => {
    const before = JSON.stringify(page);
    expect(applyVisit(page.links, { eventType: "pageView" }).analytics.pageViews).toBe(11);
    expect(applyVisit(page.links, { eventType: "platformClick", platform: "spotify" }).analytics.platformClicks).toEqual({ spotify: 4 });
    for (const platform of ["tidal", "made-up", "__proto__"]) {
      expect(applyVisit(page.links, { eventType: "platformClick", platform }).analytics.platformClicks).toEqual({ spotify: 3 });
    }
    expect(applyVisit(page.links, { eventType: "emailSignup", email: "New@Mail.example" }).emailList).toEqual(["fan@mail.example", "new@mail.example"]);
    const repeat = applyVisit(page.links, { eventType: "emailSignup", email: "FAN@mail.example" });
    expect([repeat.emailList.length, repeat.analytics.emailSignups]).toEqual([1, 1]);
    expect(applyVisit({ ...page.links, collectEmails: false }, { eventType: "emailSignup", email: "b@mail.example" }).emailList).toEqual(["fan@mail.example"]);
    expect(JSON.stringify(page)).toBe(before);
  });

  it("gives the owner the real numbers", () => {
    const owner = ownerCampaign(page, "https://app.example");
    expect(owner).toMatchObject({ releaseId: "r1", url: "https://app.example/pre-save/new-single", pageViews: 10, clicks: 3, fanEmails: ["fan@mail.example"] });
    expect(campaignTotals([owner])).toEqual({ totalClicks: 3, totalPresaves: 0, conversionRate: 40, topPlatforms: [{ platform: "spotify", clicks: 3 }] });
    expect(campaignTotals([]).conversionRate).toBe(0);
  });
});
