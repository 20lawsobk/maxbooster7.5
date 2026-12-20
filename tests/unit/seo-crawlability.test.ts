import { readFileSync } from "node:fs";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import { isPublicPageRoute } from "../../client/src/lib/pageAccess";
import { PUBLIC_SEO_PAGES } from "../../shared/publicSeoPages";
import { getMetaForPath } from "../../server/static";
import seoRouter, { STATIC_SITEMAP_PAGES } from "../../server/routes/seo";

vi.mock("../../server/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({ limit: async () => [] }),
          limit: async () => [],
        }),
        limit: async () => [],
      }),
    }),
  },
}));

const marketingPaths = ["/", "/features", "/pricing"] as const;

describe("public marketing page crawlability", () => {
  it("allows the requested pages in both robots.txt rule groups", () => {
    const robots = readFileSync("client/public/robots.txt", "utf8");

    expect(robots.match(/^User-agent:/gm)).toHaveLength(3);
    for (const path of marketingPaths) {
      expect(robots).toContain(`Allow: ${path === "/" ? "/" : path}`);
      expect(isPublicPageRoute(path)).toBe(true);
    }
  });

  it("includes the landing, features, and pricing pages in the sitemap", () => {
    for (const path of marketingPaths) {
      expect(PUBLIC_SEO_PAGES[path]).toBeDefined();
      expect(STATIC_SITEMAP_PAGES.some((page) => page.loc === path)).toBe(true);
    }
  });

  it("serves a real XML sitemap response containing the public marketing pages", async () => {
    const app = express();
    app.use(seoRouter);
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve) => server.once("listening", resolve));
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Test HTTP server did not receive a TCP port");
      }

      const response = await fetch(`http://127.0.0.1:${address.port}/sitemap.xml`);
      const xml = await response.text();

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/xml");
      expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
      for (const path of marketingPaths) {
        expect(xml).toContain(`<loc>https://maxbooster.replit.app${path}</loc>`);
      }

      const robotsResponse = await fetch(`http://127.0.0.1:${address.port}/robots.txt`);
      const robots = await robotsResponse.text();
      expect(robotsResponse.status).toBe(200);
      expect(robotsResponse.headers.get("content-type")).toContain("text/plain");
      expect(robots).toContain("Allow: /features");
      expect(robots).toContain("Allow: /pricing");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("serves distinct titles, descriptions, and canonicals for each page", async () => {
    for (const path of marketingPaths) {
      const metadata = await getMetaForPath(path);

      expect(metadata).not.toBeNull();
      expect(metadata?.title.length).toBeGreaterThan(10);
      expect(metadata?.description.length).toBeGreaterThan(40);
      expect(metadata?.url).toBe(`https://maxbooster.replit.app${path}`);
    }
    expect(PUBLIC_SEO_PAGES["/features"].title).toContain("Features");
    expect(PUBLIC_SEO_PAGES["/pricing"].title).toContain("Pricing");
  });
});
