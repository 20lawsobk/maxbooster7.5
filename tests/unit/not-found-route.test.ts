import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Route, Router, Switch } from "wouter";
import { describe, expect, it, vi } from "vitest";
import NotFound from "../../client/src/pages/not-found";
import { isPublicPageRoute } from "../../client/src/lib/pageAccess";

const appSource = fs.readFileSync(
  path.resolve(process.cwd(), "client/src/App.tsx"),
  "utf8",
);

/**
 * Extract every declared <Route path="..." /> from client/src/App.tsx in order
 * and confirm the wildcard <Route component={NotFound} /> is registered last.
 */
function extractAppRoutePaths(): string[] {
  const routerBlock = appSource.match(/function Router\(\) \{[\s\S]*?<\/Switch>/);
  expect(routerBlock, "Router() Switch block must exist in client/src/App.tsx").toBeTruthy();
  const paths = [...routerBlock![0].matchAll(/<Route\s+path="([^"]+)"/g)].map((m) => m[1]);
  expect(paths.length).toBeGreaterThan(40);
  expect(routerBlock![0]).toMatch(/<Route\s+component=\{NotFound\}\s*\/>\s*<\/Switch>/);
  return paths;
}

const declaredRoutes = extractAppRoutePaths();

function renderAppSwitch(targetPath: string): string {
  return renderToStaticMarkup(
    React.createElement(
      Router,
      { ssrPath: targetPath },
      React.createElement(
        Switch,
        null,
        ...declaredRoutes.map((routePath) =>
          React.createElement(Route, {
            key: routePath,
            path: routePath,
            component: () =>
              React.createElement("div", { "data-matched-route": routePath }, routePath),
          }),
        ),
        React.createElement(Route, { key: "wildcard-not-found", component: NotFound }),
      ),
    ),
  );
}

describe("NotFound wildcard route and registered route boundaries", () => {
  it("renders the NotFound page for representative unknown URLs without false success", () => {
    for (const unknownPath of [
      "/this-page-does-not-exist",
      "/nested/unknown/route",
      "/marketplace/unknown/deep/path",
      "/admin/not-a-real-panel",
      "/storefront/a/b/c",
    ]) {
      const html = renderAppSwitch(unknownPath);
      expect(html).toContain(">404<");
      expect(html).toContain("Page Not Found");
      expect(html).toContain("Go Back");
      expect(html).toContain("Go to Dashboard");
      expect(html).toContain("Popular Pages");
      expect(html).toContain("Need Help?");
      expect(html).toContain('placeholder="Search for beats, samples, or artists..."');
      expect(html).not.toContain("data-matched-route=");
    }
  });

  it("does not let the wildcard NotFound route swallow valid parameterized or aliased routes", () => {
    const cases: Array<[string, string]> = [
      ["/store/b-lawz-beats", "/store/:slug"],
      ["/storefront/b-lawz-beats", "/storefront/:slug"],
      ["/s/promo-2026", "/s/:label"],
      ["/epk/artist-press-kit", "/epk/:slug"],
      ["/blog/how-to-release-music", "/blog/:slug"],
      ["/marketplace/beat/beat-123", "/marketplace/beat/:beatId"],
      ["/marketplace/producer/prod-456", "/marketplace/producer/:producerId"],
      ["/studio/proj-789", "/studio/:projectId"],
      ["/register/payment/pro", "/register/payment/:tier"],
      ["/subscribe/pro", "/subscribe/:tier"],
      ["/notifications/notif-1", "/notifications/:id"],
      ["/admin/beat-money-loop", "/admin/beat-money-loop"],
      ["/video-generator", "/video-generator"],
      ["/simplified-dashboard", "/simplified-dashboard"],
    ];

    for (const [url, expectedRoute] of cases) {
      const html = renderAppSwitch(url);
      expect(html).toContain(`data-matched-route="${expectedRoute}"`);
      expect(html).not.toContain("Page Not Found");
    }
  });

  it("enforces public vs protected route access boundaries for unknown vs public routes", () => {
    // Unknown URLs are NOT classified as public marketing/auth routes
    expect(isPublicPageRoute("/this-page-does-not-exist")).toBe(false);
    expect(isPublicPageRoute("/admin/not-a-real-panel")).toBe(false);
    // Registered public parameterized/aliased routes stay accessible without session wait
    expect(isPublicPageRoute("/store/b-lawz-beats")).toBe(true);
    expect(isPublicPageRoute("/storefront/b-lawz-beats")).toBe(true);
    expect(isPublicPageRoute("/s/promo-2026")).toBe(true);
    expect(isPublicPageRoute("/epk/artist-press-kit")).toBe(true);
    expect(isPublicPageRoute("/blog/how-to-release-music")).toBe(true);
    expect(isPublicPageRoute("/marketplace/beat/beat-123")).toBe(true);
    expect(isPublicPageRoute("/marketplace/producer/prod-456")).toBe(true);
  });

  it.each(["", "help@artist.example"])("keeps NotFound recovery links on safe internal routes or the support mailbox (SUPPORT_EMAIL=%j)", (address) => {
    vi.stubEnv("VITE_SUPPORT_EMAIL", address);
    const html = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/unknown-recovery-check" },
        React.createElement(NotFound),
      ),
    );
    const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs.length).toBeGreaterThanOrEqual(8);
    for (const href of hrefs) {
      const isSafeInternal = href.startsWith("/") && !href.startsWith("//");
      const isSupportMailto = href.startsWith("mailto:help@artist.example");
      expect(isSafeInternal || isSupportMailto, `unsafe href: ${href}`).toBe(true);
    }
    vi.unstubAllEnvs();
  });
});
