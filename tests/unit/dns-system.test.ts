/**
 * Max Booster's own DNS system (a nameserver and a front door on a machine
 * with a public address) is offered to artists only while it is really
 * answering. The DNS_SERVER_IP setting says where the machine should be; it
 * never switches anything on by itself, so a wrong or early setting cannot
 * lead an artist into taking their own site offline.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

import { DnsSystem, isAnswer, soaQuestion, type DnsSystemProbe } from "../../server/services/dnsSystem";
import { platformNameservers } from "../../server/config/appAddress";

// Example values. The real domain and address are settings, never written in the code.
const DOMAIN = "stores.example";
const MACHINE = "203.0.113.10";
const ELSEWHERE = "198.51.100.7";
const APP_HOST = "app.example";
const read = (file: string) => readFileSync(file, "utf8");

/** The outside world, as plain answers that a test can change. */
function world(more: Partial<{
  nameserver: boolean; ns1: string[]; ns2: string[]; handed: string[]; front: boolean; inApp: boolean; webEntrance: boolean;
}> = {}) {
  const facts = {
    nameserver: true, ns1: [MACHINE], ns2: [MACHINE], handed: [`ns1.${DOMAIN}`, `ns2.${DOMAIN}`], front: true,
    inApp: true, webEntrance: false, ...more,
  };
  const asked: string[] = [];
  const probe: DnsSystemProbe = {
    nameserverAnswers: async (address, domain) => { asked.push(`soa ${domain} @${address}`); return facts.nameserver; },
    addressesOf: async (name) => { asked.push(`a ${name}`); return name.startsWith("ns1.") ? facts.ns1 : facts.ns2; },
    nameserversOf: async (domain) => { asked.push(`ns ${domain}`); return facts.handed; },
    reachesApp: async (host) => { asked.push(`app ${host}`); return facts.front; },
    builtInAnswers: async (domain) => { asked.push(`inside ${domain}`); return facts.inApp; },
    isAppEntrance: async (address, appHost) => { asked.push(`entrance ${appHost} @${address}`); return facts.webEntrance; },
  };
  return { facts, asked, probe };
}

function system(w: ReturnType<typeof world>, settings: { domain?: string | null; address?: string | null } = {}) {
  const given = { domain: DOMAIN as string | null, address: MACHINE as string | null, ...settings };
  const clock = { now: 1_000_000 };
  const dns = new DnsSystem({
    domain: () => given.domain,
    address: () => given.address,
    nameservers: () => (given.domain ? [`ns1.${given.domain}`, `ns2.${given.domain}`] : null),
    appHost: () => APP_HOST,
    probe: w.probe,
    now: () => clock.now,
  });
  return { dns, given, clock };
}

afterEach(() => { vi.useRealTimers(); });

describe("what counts as the DNS system answering", () => {
  it("everything answering: artists can connect their own domains", async () => {
    const w = world();
    const state = await system(w).dns.check();
    expect(state).toMatchObject({ domain: DOMAIN, addressSet: true, nameserver: true, names: true, handedOver: true, front: true, live: true });
    expect(w.asked.sort()).toEqual([
      `a ns1.${DOMAIN}`, `a ns2.${DOMAIN}`, `app address-check.${DOMAIN}`, `entrance ${APP_HOST} @${MACHINE}`,
      `inside ${DOMAIN}`, `ns ${DOMAIN}`, `soa ${DOMAIN} @${MACHINE}`,
    ]);
  });

  it.each([
    ["no nameserver answers at the address", { nameserver: false }, "nameserver"],
    ["one nameserver name leads somewhere else", { ns2: [ELSEWHERE] }, "names"],
    ["a nameserver name leads nowhere", { ns1: [] }, "names"],
    ["store names do not reach the app", { front: false }, "front"],
  ] as const)("%s: nothing is offered", async (_what, facts, part) => {
    const state = await system(world(facts)).dns.check();
    expect(state[part]).toBe(false);
    expect(state.live).toBe(false);
  });

  it("the domain not being handed over yet is reported, and does not hold artists' domains back", async () => {
    for (const handed of [[], ["ns1.host.example", "ns2.host.example"], [`ns1.${DOMAIN}`, "ns9.host.example"]]) {
      const state = await system(world({ handed })).dns.check();
      expect(state.handedOver, handed.join()).toBe(false);
      expect(state.live).toBe(true);
    }
    const state = await system(world({ handed: [`NS1.${DOMAIN}.`, `ns2.${DOMAIN}.`] })).dns.check();
    expect(state.handedOver).toBe(true);
  });

  it("an address saved where nothing of ours runs switches nothing on", async () => {
    // What a hosting provider's own address looks like from outside: no DNS answer, names unknown, no store name served.
    const state = await system(world({ nameserver: false, ns1: [], ns2: [], handed: ["ns1.host.example"], front: false })).dns.check();
    expect(state).toMatchObject({ addressSet: true, nameserver: false, names: false, handedOver: false, front: false, live: false });
  });
});

describe("why nothing answers: the two facts that explain it", () => {
  it("an address that is only the app's website entrance is reported as that, and switches nothing on", async () => {
    // What a host's own address does: the app answers there as a website, and no DNS question gets in.
    const w = world({ nameserver: false, ns1: [], ns2: [], handed: ["ns1.host.example"], front: false, webEntrance: true });
    const state = await system(w).dns.check();
    expect(state).toMatchObject({ addressSet: true, inApp: true, webEntrance: true, nameserver: false, live: false });
    expect(w.asked).toContain(`entrance ${APP_HOST} @${MACHINE}`);
  });

  it("the built-in nameserver answering inside the app is not the internet reaching it", async () => {
    const state = await system(world({ nameserver: false, inApp: true })).dns.check();
    expect(state).toMatchObject({ inApp: true, nameserver: false, live: false });
  });

  it("they are reported only: a separate nameserver machine that answers is enough", async () => {
    const state = await system(world({ inApp: false, webEntrance: false })).dns.check();
    expect(state).toMatchObject({ inApp: false, webEntrance: false, live: true });
  });

  it("with no app address to ask for, the entrance question is not asked", async () => {
    const w = world({ webEntrance: true });
    const dns = new DnsSystem({
      domain: () => DOMAIN, address: () => MACHINE, nameservers: () => [`ns1.${DOMAIN}`, `ns2.${DOMAIN}`],
      appHost: () => null, probe: w.probe,
    });
    expect((await dns.check()).webEntrance).toBe(false);
    expect(w.asked.some((question) => question.startsWith("entrance "))).toBe(false);
  });

  it("the built-in nameserver is asked a real DNS question, and only a real answer counts", () => {
    const question = soaQuestion("stores.example");
    // 12 header bytes (one question), the name as length-prefixed labels, then type SOA (6), class IN (1)
    expect([...question.subarray(4, 6)]).toEqual([0, 1]);
    expect(question.subarray(12).toString("latin1")).toBe("\x06stores\x07example\x00\x00\x06\x00\x01");
    const reply = (flags: number, rcode: number, records: number) =>
      Uint8Array.from([0x4d, 0x42, flags, rcode, 0, 1, records >> 8, records & 255, 0, 0, 0, 0]);
    expect(isAnswer(reply(0x84, 0, 1))).toBe(true);
    expect(isAnswer(reply(0x84, 3, 0))).toBe(false); // no such name
    expect(isAnswer(reply(0x84, 2, 0))).toBe(false); // server failure
    expect(isAnswer(reply(0x84, 0, 0))).toBe(false); // no record
    expect(isAnswer(reply(0x00, 0, 1))).toBe(false); // a question, not a reply
    expect(isAnswer(Uint8Array.from([1, 2, 3]))).toBe(false);
    expect(isAnswer(null)).toBe(false);
  });
});

describe("answers that do not come are a no", () => {
  it("a question that fails", async () => {
    const w = world();
    w.probe.nameserverAnswers = async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }); };
    w.probe.addressesOf = async () => { throw Object.assign(new Error("queryA ENOTFOUND"), { code: "ENOTFOUND" }); };
    w.probe.nameserversOf = () => { throw new Error("thrown before any promise"); };
    w.probe.reachesApp = async () => { throw new Error("fetch failed"); };
    const state = await system(w).dns.check();
    expect(state).toMatchObject({ nameserver: false, names: false, handedOver: false, front: false, live: false });
  });

  it("a question nobody ever answers", async () => {
    vi.useFakeTimers();
    const w = world();
    w.probe.nameserverAnswers = () => new Promise<boolean>(() => undefined);
    const checking = system(w).dns.check();
    await vi.advanceTimersByTimeAsync(4_100);
    const state = await checking;
    expect(state).toMatchObject({ nameserver: false, names: true, front: true, live: false });
  });
});

describe("without the settings nothing is asked", () => {
  it.each([
    ["no address saved", { address: null }],
    ["no store domain", { domain: null }],
    ["neither", { address: null, domain: null }],
  ])("%s", async (_what, settings) => {
    const w = world();
    const { dns } = system(w, settings);
    expect(await dns.check()).toMatchObject({ nameserver: false, names: false, handedOver: false, front: false, live: false, checkedAt: null });
    expect(dns.state().live).toBe(false);
    expect(w.asked).toEqual([]);
  });
});

describe("it never waits, and keeps itself up to date", () => {
  const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

  it("before the first answers it says no, then the answers are there", async () => {
    const w = world();
    const { dns } = system(w);
    expect(dns.state()).toMatchObject({ live: false, checkedAt: null });
    await dns.check();
    expect(dns.state().live).toBe(true);
    // asked once, though state() and check() both started it
    expect(w.asked.filter((line) => line.startsWith("soa"))).toHaveLength(1);
  });

  it("a working system is asked again after ten minutes, and switches off when it stops answering", async () => {
    const w = world();
    const { dns, clock } = system(w);
    await dns.check();
    clock.now += 9 * 60_000;
    dns.state();
    await settle();
    expect(w.asked.filter((line) => line.startsWith("soa"))).toHaveLength(1);
    w.facts.nameserver = false;
    clock.now += 2 * 60_000;
    expect(dns.state().live).toBe(true); // what it last knew; the new answer is on its way
    await dns.check();
    expect(dns.state()).toMatchObject({ nameserver: false, live: false });
  });

  it("a system that is not answering is asked again after three minutes, and switches on by itself", async () => {
    const w = world({ nameserver: false, front: false });
    const { dns, clock } = system(w);
    await dns.check();
    clock.now += 2 * 60_000;
    dns.state();
    await settle();
    expect(w.asked.filter((line) => line.startsWith("soa"))).toHaveLength(1);
    w.facts.nameserver = true;
    w.facts.front = true;
    clock.now += 2 * 60_000;
    dns.state();
    await dns.check();
    expect(dns.state().live).toBe(true);
  });

  it("what was learned for one address says nothing about another", async () => {
    const w = world();
    const { dns, given } = system(w);
    await dns.check();
    expect(dns.state().live).toBe(true);
    given.address = ELSEWHERE;
    expect(dns.state()).toMatchObject({ live: false, checkedAt: null });
    const state = await dns.check();
    expect(state).toMatchObject({ nameserver: true, names: false, live: false }); // the names still lead to the first machine
    given.address = null;
    expect(dns.state()).toMatchObject({ addressSet: false, live: false });
  });
});

describe("the nameserver names", () => {
  it("are ns1 and ns2 on the store domain, unless the NS1 and NS2 settings name others", () => {
    expect(platformNameservers({ STOREFRONT_SUBDOMAIN: "*.stores.example" })).toEqual(["ns1.stores.example", "ns2.stores.example"]);
    expect(platformNameservers({ BASE_DOMAIN: "stores.example", NS1: " NS-A.Example. ", NS2: "ns-b.example" })).toEqual(["ns-a.example", "ns-b.example"]);
    expect(platformNameservers({})).toBeNull();
    expect(platformNameservers({ NS1: "ns-a.example", NS2: "ns-b.example" })).toBeNull();
  });
});

describe("what is offered follows the answers, not the setting", () => {
  it("the settings answer and the domain routes", () => {
    const routes = read("server/routes/domainRegistrar.ts");
    const config = routes.slice(routes.indexOf('router.get("/config"'), routes.indexOf("// ── WHOIS"));
    expect(config).toContain("const system = dnsSystem.state();");
    expect(config).toContain("machineConnected: system.live,");
    expect(config).toContain("available: system.live,");
    expect(config).not.toMatch(/machineConnected: platformAddress\(\)/);
    // yes/no only: the address itself is never sent to a browser
    const reported = config.slice(config.indexOf("dnsSystem: {"), config.indexOf("// A new domain is offered"));
    expect(reported).not.toMatch(/platformAddress|address:/);
  });

  it("the check starts with the app, so the first visitor is already offered only what works", () => {
    const boot = read("server/index.ts");
    expect(boot).toMatch(/import\("\.\/services\/dnsSystem\.js"\)\s+\.then\(\(\{ dnsSystem \}\) => dnsSystem\.state\(\)\)/);
  });

  it("the probe asks the saved address itself, and a name through the front door", () => {
    const code = read("server/services/dnsSystem.ts");
    expect(code).toContain("resolver.setServers([address]);");
    expect(code).toContain("probe.reachesApp(`${WHOLE_DOMAIN_LABEL}.${domain}`)");
    expect(code).toContain("return answers.nameserver && answers.names && answers.front;");
    // the two explaining facts: the built-in nameserver through its own door, the address by a direct website request
    expect(code).toContain("await processQuery(soaQuestion(domain), \"127.0.0.1\")");
    expect(code).toContain("servername: appHost,");
  });

  it("the screens: own-domain tools behind the measured answer, the part list for the admin only", () => {
    const hook = read("client/src/hooks/usePlatformDomain.tsx");
    expect(hook).toContain("const ownDomains = storeDomain !== null && data?.machineConnected === true;");
    const tab = read("client/src/components/marketplace/StorefrontDnsZoneManager.tsx");
    const entry = tab.slice(tab.indexOf("export function StorefrontDnsZoneManager"), tab.indexOf("function DnsSystemStatus"));
    expect(entry).toContain('{user?.role === "admin" && dnsSystem && (');
    expect(entry).toContain("{domain ? (");
    const status = tab.slice(tab.indexOf("function DnsSystemStatus"), tab.indexOf("async function refusalText"));
    expect(status).toContain("const working = parts.nameserver && parts.names && parts.front;");
    // the list says why: the built-in nameserver is well, and the saved address lets only website traffic in
    expect(status).toContain("[parts.inApp,");
    expect(status).toContain("parts.webEntrance");
    expect(status).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/);
  });
});
