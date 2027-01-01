/**
 * Store links on the screens and on the server come from one rule each:
 * a store's own address on the store domain ({name}.{domain}) when the server
 * says it is live, otherwise the store's page on the app. Nothing else builds
 * a link from a name, a saved address or a custom domain.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

/** The screens' link helper, run as it is written (it imports nothing). */
function linkRule() {
  const source = fs.readFileSync("client/src/lib/storeAddress.ts", "utf8");
  assert.doesNotMatch(source, /^import /m);
  const javascript = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  vm.runInNewContext(javascript, { exports, encodeURIComponent });
  return exports;
}

// An example domain; the real one is the server's BASE_DOMAIN setting.
const DOMAIN = "stores.example";
const PAGE = "https://maxbooster.replit.app/storefront/";

test("a store's own address is used only when the server sent exactly it", () => {
  const { storeLink, storeOwnAddress, storePageLink } = linkRule();
  // a store as it is created: its name is its slug, and the name is switched on
  const store = { slug: "artist-store", subdomain: "artist-store", isSubdomainActive: true };

  // live: the server hands the store's own address out
  assert.equal(storeLink({ ...store, publicUrl: "https://artist-store.stores.example" }, DOMAIN), "https://artist-store.stores.example");
  assert.equal(storeLink({ ...store, publicUrl: "https://artist-store.stores.example/" }, DOMAIN), "https://artist-store.stores.example");
  assert.equal(storeLink({ slug: "artist-store", subdomain: "b-side", isSubdomainActive: true, publicUrl: "https://b-side.stores.example" }, DOMAIN),
    "https://b-side.stores.example");

  // not connected, not answering, off: the page on the app
  assert.equal(storeLink({ ...store, publicUrl: `${PAGE}artist-store` }, DOMAIN), `${PAGE}artist-store`);
  assert.equal(storeLink({ ...store }, DOMAIN), `${PAGE}artist-store`);
  assert.equal(storeLink({ ...store, publicUrl: "https://artist-store.stores.example" }, null), `${PAGE}artist-store`);

  // anything else that may be saved on a store is never passed on
  for (const other of ["https://old.former.example", "https://artist.example", "http://artist-store.stores.example",
    "https://artist-store.stores.example/elsewhere", "https://someone-else.stores.example", "https://artist-store.stores.example.evil.example",
    "javascript:alert(1)", "//artist-store.stores.example"]) {
    assert.equal(storeLink({ ...store, customDomain: "artist.example", isCustomDomainActive: true, publicUrl: other }, DOMAIN), `${PAGE}artist-store`, other);
  }
  // a subdomain that is not switched on is not the store's name
  assert.equal(storeLink({ slug: "artist-store", subdomain: "b-side", isSubdomainActive: false, publicUrl: "https://b-side.stores.example" }, DOMAIN),
    `${PAGE}artist-store`);

  // the page link encodes the slug
  assert.equal(storeLink({ slug: "artist/a", publicUrl: "https://old.former.example" }, DOMAIN), `${PAGE}artist%2Fa`);
  assert.equal(storePageLink("artist name"), `${PAGE}artist%20name`);
  // a store with no name has no own address: its slug is not one, whatever the server sent
  assert.equal(storeOwnAddress({ slug: "artist-store" }, DOMAIN), null);
  assert.equal(storeOwnAddress({ slug: "artist-store", subdomain: "b-side", isSubdomainActive: false }, DOMAIN), null);
  assert.equal(storeLink({ slug: "artist-store", publicUrl: "https://artist-store.stores.example" }, DOMAIN), `${PAGE}artist-store`);
  // a name that cannot be a host name is not an address either
  for (const bad of ["artist/a", "under_score", "-lead", "dot.ted", ""]) {
    assert.equal(storeOwnAddress({ slug: "artist-store", subdomain: bad, isSubdomainActive: true }, DOMAIN), null, bad);
  }
  assert.equal(storeOwnAddress(store, ""), null);
  assert.equal(storeOwnAddress({ slug: "artist-store", subdomain: " Artist-Store ", isSubdomainActive: true }, " Stores.Example "),
    "https://artist-store.stores.example");
});

test("the builder takes every store link from that rule", () => {
  const builder = fs.readFileSync("client/src/components/marketplace/StorefrontBuilder.tsx", "utf8");
  assert.match(builder, /const linkFor = \(storefront: Storefront\) => storeLink\(storefront, storeDomain\);/);
  assert.equal((builder.match(/linkFor\(/g) ?? []).length, 5); // four links and the note under the store's address
  // no link is put together from a name and a domain on the screen
  assert.doesNotMatch(builder, /https:\/\/\$\{[^}]*\}\.\$\{/);
  assert.doesNotMatch(builder, /href=\{`https:\/\/\$\{/);
  assert.doesNotMatch(builder, /window\.open\(\s*(?:selectedStorefront|storefront)\.publicUrl/);
});

test("the server and the DNS screens cannot hand out an address that was not checked", () => {
  const service = fs.readFileSync("server/services/storefrontService.ts", "utf8");
  const method = service.slice(service.indexOf("  getStorefrontUrl("));
  assert.match(method, /return storefrontPublicUrl\(storefront\)/);
  assert.doesNotMatch(method, /return `https:/);
  // the rule itself: the own address only while it is serving
  const rule = fs.readFileSync("server/services/storeAddress.ts", "utf8");
  assert.match(rule, /return label && domain && this\.serving\(label\)\s*\? `https:\/\/\$\{label\}\.\$\{domain\}`\s*: getStorefrontPathUrl\(store\.slug\);/);
  const ui = fs.readFileSync("client/src/components/marketplace/StorefrontDnsZoneManager.tsx", "utf8");
  assert.doesNotMatch(ui, /href=\{`https:\/\/\$\{label\}/);
  assert.doesNotMatch(ui, /href=\{`https:\/\/\$\{zone.domain\}/);
  assert.match(ui, /linkData\?\.linked \?\? null/);
  // the page link comes from the one helper; no app address is written out in the tab
  assert.match(ui, /href=\{storePageLink\(storefrontSlug\)\}/);
  assert.doesNotMatch(ui, /replit\.app/);
  assert.doesNotMatch(ui, /Your store is live at https:\/\/\$\{label\}/);
});
