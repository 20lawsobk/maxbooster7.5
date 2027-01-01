/**
 * Is Max Booster's own DNS system really running?
 *
 * The system is a nameserver and a front door that accepts any name. Both
 * have to be reachable from the open internet at one address, and the
 * DNS_SERVER_IP setting says which address. A setting can be wrong, or ahead
 * of what it names, so nothing here trusts it: these questions are asked of
 * the outside world, and the answers decide what is offered.
 *
 *   nameserver  a nameserver at that address answers for the store domain
 *   names       the nameserver names (ns1, ns2) lead to that address
 *   handedOver  the world's DNS sends the store domain itself to those names
 *   front       any name on the store domain reaches this app
 *
 * Two more are asked to say why, when the first is "no":
 *
 *   inApp        the nameserver built into this app answers for the store
 *                domain (asked inside the app: it has the records and is well)
 *   webEntrance  the saved address is the app's own website entrance. A host
 *                lets only website traffic in there, so DNS questions sent to
 *                it never arrive and the built-in nameserver is never asked.
 *
 * An artist is told "move your domain to Max Booster" only while nameserver,
 * names and front all hold. With nothing answering, following those steps
 * would take the artist's own site offline. handedOver is reported, not
 * required for that: it is what frees store names from whoever hosts the app,
 * because then every name on the store domain is answered here.
 *
 * Nothing waits on these checks. A part that has not been asked about yet
 * counts as "no" and is asked in the background; everything switches on by
 * itself when the answers turn good, and off again when they stop.
 */
import { Resolver, promises as dns } from "node:dns";
import https from "node:https";
import { appOrigin, platformAddress, platformDomain, platformNameservers } from "../config/appAddress.js";
import { logger } from "../logger.js";
import { STORE_ADDRESS_CHECK_PATH, WHOLE_DOMAIN_LABEL, askThroughAddress } from "./storeAddress.js";

const GOOD_FOR_MS = 10 * 60_000;
const RETRY_AFTER_MS = 3 * 60_000;
const ASK_TIMEOUT_MS = 4_000;

export interface DnsSystemState {
  /** The store domain, or null when store addresses are off. */
  domain: string | null;
  /** True when DNS_SERVER_IP names an address. The address itself is never reported. */
  addressSet: boolean;
  nameserver: boolean;
  names: boolean;
  handedOver: boolean;
  front: boolean;
  /** The nameserver built into this app answers for the store domain. */
  inApp: boolean;
  /** The saved address is the app's own website entrance, where no DNS question gets in. */
  webEntrance: boolean;
  /** Everything an artist's own domain needs is answering. */
  live: boolean;
  checkedAt: string | null;
}

/** How the outside world is asked. The app uses the network; tests use plain answers. */
export interface DnsSystemProbe {
  /** Does a nameserver at this address answer for this domain? */
  nameserverAnswers(address: string, domain: string): Promise<boolean>;
  /** The IPv4 addresses a name leads to, as the world sees it. */
  addressesOf(name: string): Promise<string[]>;
  /** The nameservers the world is sent to for a domain. */
  nameserversOf(domain: string): Promise<string[]>;
  /** Does this name reach this very app? */
  reachesApp(host: string): Promise<boolean>;
  /** Does the nameserver built into this app answer for this domain? Asked inside the app, not over the network. */
  builtInAnswers(domain: string): Promise<boolean>;
  /** Does a website request sent straight to this address, for the app by its own name, reach this very app? */
  isAppEntrance(address: string, appHost: string): Promise<boolean>;
}

/** A DNS question in wire form: "who is in charge of this domain?" (SOA). */
export function soaQuestion(domain: string): Buffer {
  const labels = domain.split(".").filter(Boolean).map((label) => {
    const text = Buffer.from(label, "ascii");
    return Buffer.concat([Buffer.from([text.length]), text]);
  });
  return Buffer.concat([
    Buffer.from([0x4d, 0x42, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
    ...labels,
    Buffer.from([0x00, 0x00, 0x06, 0x00, 0x01]),
  ]);
}

/** True when a DNS reply in wire form is a real answer: no error, and at least one record. */
export function isAnswer(reply: Uint8Array | null | undefined): boolean {
  if (!reply || reply.length < 12) return false;
  const answered = (reply[2] & 0x80) !== 0;
  const noError = (reply[3] & 0x0f) === 0;
  const records = (reply[6] << 8) | reply[7];
  return answered && noError && records > 0;
}

const bare = (name: string) => name.trim().toLowerCase().replace(/\.$/, "");

/** Gives up on an answer that does not come in time: no answer is "no". */
function inTime<T>(work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no answer in time")), ASK_TIMEOUT_MS);
    timer.unref?.();
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export const networkProbe: DnsSystemProbe = {
  nameserverAnswers(address, domain) {
    // Asked of that one address and nobody else: the question is whether our
    // own nameserver is there, not whether somebody knows the domain.
    return new Promise<boolean>((resolve) => {
      const resolver = new Resolver({ timeout: ASK_TIMEOUT_MS - 1_000, tries: 1 });
      try {
        resolver.setServers([address]);
        resolver.resolveSoa(domain, (error, record) => resolve(!error && Boolean(record?.nsname)));
      } catch {
        resolve(false);
      }
    });
  },
  addressesOf: (name) => dns.resolve4(name),
  nameserversOf: (domain) => dns.resolveNs(domain),
  reachesApp: (host) => askThroughAddress(host),
  async builtInAnswers(domain) {
    // The same door the nameserver's own listeners and its HTTPS route use.
    const { processQuery } = await import("./dnsServer.js");
    const reply = await processQuery(soaQuestion(domain), "127.0.0.1");
    return isAnswer(reply?.buffer);
  },
  isAppEntrance(address, appHost) {
    return new Promise<boolean>((resolve) => {
      const request = https.get({
        host: address,
        servername: appHost,
        path: STORE_ADDRESS_CHECK_PATH,
        headers: { host: appHost, accept: "application/json" },
        timeout: ASK_TIMEOUT_MS - 1_000,
        agent: false,
      }, (reply) => {
        const parts: Buffer[] = [];
        let size = 0;
        reply.on("data", (part: Buffer) => { size += part.length; if (size <= 4_096) parts.push(part); });
        reply.on("error", () => resolve(false));
        reply.on("end", () => {
          try {
            const answer = JSON.parse(Buffer.concat(parts).toString("utf8")) as { app?: unknown; host?: unknown };
            resolve(reply.statusCode === 200 && answer?.app === "max-booster" && answer.host === appHost);
          } catch {
            resolve(false);
          }
        });
      });
      request.on("timeout", () => request.destroy(new Error("no answer in time")));
      request.on("error", () => resolve(false));
    });
  },
};

/** The app's own host name, as its address setting has it. */
function ownHost(): string | null {
  try {
    return new URL(appOrigin()).hostname || null;
  } catch {
    return null;
  }
}

interface Answers {
  nameserver: boolean; names: boolean; handedOver: boolean; front: boolean;
  inApp: boolean; webEntrance: boolean; at: number;
}

export class DnsSystem {
  private answers: Answers | null = null;
  private askedFor = "";
  private asking: Promise<DnsSystemState> | null = null;

  constructor(private readonly given: {
    domain?: () => string | null;
    address?: () => string | null;
    nameservers?: () => [string, string] | null;
    appHost?: () => string | null;
    probe?: DnsSystemProbe;
    now?: () => number;
  } = {}) {}

  private settings() {
    const domain = (this.given.domain ?? platformDomain)();
    const address = (this.given.address ?? platformAddress)();
    const names = domain ? (this.given.nameservers ?? platformNameservers)() : null;
    return { domain, address, names };
  }

  private now(): number {
    return (this.given.now ?? Date.now)();
  }

  /** What is known right now. Never waits; asks again in the background when what it knows is old. */
  state(): DnsSystemState {
    const { domain, address } = this.settings();
    const key = `${domain ?? ""}|${address ?? ""}`;
    // What was learned for other settings says nothing about these.
    if (key !== this.askedFor) {
      this.answers = null;
      this.askedFor = key;
    }
    if (domain && address) {
      const goodFor = this.answers && this.live(this.answers) ? GOOD_FOR_MS : RETRY_AFTER_MS;
      if (!this.answers || this.now() - this.answers.at >= goodFor) {
        void this.check().catch(() => undefined);
      }
    }
    return this.describe(domain, address, domain && address ? this.answers : null);
  }

  /** Asks everything now and waits for the answers (start-up, and tests). */
  check(): Promise<DnsSystemState> {
    this.asking ??= this.ask().finally(() => { this.asking = null; });
    return this.asking;
  }

  private live(answers: Answers): boolean {
    return answers.nameserver && answers.names && answers.front;
  }

  private describe(domain: string | null, address: string | null, answers: Answers | null): DnsSystemState {
    return {
      domain,
      addressSet: address !== null,
      nameserver: answers?.nameserver === true,
      names: answers?.names === true,
      handedOver: answers?.handedOver === true,
      front: answers?.front === true,
      inApp: answers?.inApp === true,
      webEntrance: answers?.webEntrance === true,
      live: answers !== null && this.live(answers),
      checkedAt: answers ? new Date(answers.at).toISOString() : null,
    };
  }

  private async ask(): Promise<DnsSystemState> {
    const { domain, address, names } = this.settings();
    const key = `${domain ?? ""}|${address ?? ""}`;
    if (!domain || !address || !names) {
      this.answers = null;
      this.askedFor = key;
      return this.describe(domain, address, null);
    }
    const probe = this.given.probe ?? networkProbe;
    // Any failure to get an answer is a "no": no such name, nothing listening, no reply in time.
    const yes = (work: () => Promise<boolean>) => inTime(Promise.resolve().then(work)).catch(() => false);
    const appHost = (this.given.appHost ?? ownHost)();
    const [nameserver, namesLead, handedOver, front, inApp, webEntrance] = await Promise.all([
      yes(() => probe.nameserverAnswers(address, domain)),
      yes(async () => {
        const found = await Promise.all(names.map((name) => probe.addressesOf(name)));
        return found.every((addresses) => addresses.includes(address));
      }),
      yes(async () => {
        const world = (await probe.nameserversOf(domain)).map(bare);
        return world.length > 0 && world.every((name) => names.includes(name));
      }),
      yes(() => probe.reachesApp(`${WHOLE_DOMAIN_LABEL}.${domain}`)),
      yes(() => probe.builtInAnswers(domain)),
      yes(async () => appHost !== null && probe.isAppEntrance(address, appHost)),
    ]);
    const current = this.settings();
    if (current.domain !== domain || current.address !== address) {
      return this.describe(current.domain, current.address, null); // the settings changed while asking
    }
    const before = this.answers;
    const next: Answers = { nameserver, names: namesLead, handedOver, front, inApp, webEntrance, at: this.now() };
    this.answers = next;
    this.askedFor = key;
    if (!before || this.live(before) !== this.live(next) || before.handedOver !== next.handedOver ||
        before.inApp !== next.inApp || before.webEntrance !== next.webEntrance) {
      const said = (ok: boolean) => (ok ? "yes" : "no");
      logger.info(
        `[DnsSystem] ${domain}: nameserver answers ${said(nameserver)}, nameserver names lead to it ${said(namesLead)}, ` +
        `domain handed over ${said(handedOver)}, any name reaches the app ${said(front)}. ` +
        `The built-in nameserver answers inside the app ${said(inApp)}. ` +
        (this.live(next) ? "Artists can connect their own domains." : "Own-domain steps stay hidden until the first, second and fourth are yes.") +
        (!nameserver && webEntrance
          ? " The saved address is the app's own website entrance: only website traffic gets in there, so DNS questions never arrive. The DNS system needs an entrance of its own."
          : ""),
      );
    }
    return this.describe(domain, address, next);
  }
}

export const dnsSystem = new DnsSystem();
