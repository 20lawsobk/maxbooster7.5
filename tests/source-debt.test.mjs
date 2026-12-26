import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { compare } from "../scripts/check-source-debt.mjs";

test("new unreachable files, new unchecked files and woken money code all fail", () => {
  const ledger = { fenced: ["pay.ts"], unreachable: ["old.ts", "gone.ts", "pay.ts"], unchecked: ["a.ts"] };
  assert.deepEqual(compare(ledger, { reachable: ["app.ts", "pay.ts"], unreachable: ["old.ts", "new.ts"], unchecked: ["a.ts", "b.ts"] }),
    { newUnreachable: ["new.ts"], newUnchecked: ["b.ts"], wokenFenced: ["pay.ts"], settled: 2 });
});

test("registrar commands escape customer text and use unguessable transfer codes", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "epp-"));
  try {
    const outfile = path.join(dir, "epp.mjs");
    await build({ entryPoints: ["server/services/epp/EppCommands.ts"], outfile, format: "esm", platform: "node" });
    const { EppCommands } = await import(pathToFileURL(outfile).href);
    const contact = { name: "A & B</contact:name><evil/>", email: "a@b.c",
      address: { street: "1 <Main>", city: "X", state: "MI", postalCode: "48201", country: "US" } };
    const xml = EppCommands.contactCreate("c1", contact, "t");
    assert.ok(!xml.includes("<evil/>"));
    assert.match(xml, /A &amp; B&lt;\/contact:name&gt;/);
    assert.ok(!xml.includes("contact:voice"), "a made-up phone number is not sent");
    const code = (text) => /<(?:contact|domain):pw>([^<]+)</.exec(text)[1];
    assert.notEqual(code(xml), code(EppCommands.contactCreate("c1", contact, "t")));
    assert.ok(code(xml).length >= 16);
    assert.throws(() => EppCommands.contactCreate("c1", { ...contact, email: undefined }, "t"), /required registry field/);
    assert.match(EppCommands.domainCreate({ fqdn: "x.com", years: 1, nameservers: ["n1", "n2"], registrantId: "r", adminId: "a", techId: "t" }, "t"),
      /<domain:hostObj>n1<\/domain:hostObj><domain:hostObj>n2<\/domain:hostObj>/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
