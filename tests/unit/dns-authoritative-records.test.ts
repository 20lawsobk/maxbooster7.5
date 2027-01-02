import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  records: [] as Array<Record<string, unknown>>,
  databaseError: false,
  select: vi.fn(),
  resolveGeoIP: vi.fn(),
}));

vi.mock("../../server/db.js", () => ({
  db: { select: mocks.select },
}));

vi.mock("../../server/services/geoDns.js", () => ({
  resolveGeoIP: mocks.resolveGeoIP,
  getGeoDnsStatus: () => ({ enabled: false, regionMap: {} }),
  lookupGeo: async () => null,
}));

import net from "node:net";
import { platformZone } from "../../server/config/appAddress.js";
import dns2 from "dns2";
import {
  askedFrom,
  getDNSInfo,
  handleDnsRequest,
  isDNSRunning,
  resolveDnsBindHost,
  resolveDnsUdpOptions,
  startDNSServer,
  stopDNSServer,
} from "../../server/services/dnsServer.js";

const Packet = (dns2 as any).Packet;
const BASE_DOMAIN = platformZone();

function dnsRequest(name: string, type: number) {
  return {
    header: { id: 71, opcode: 0, rd: 1 },
    questions: [{ name, type, class: Packet.CLASS.IN }],
  };
}

async function ask(name: string, type: number) {
  let response: Record<string, any> | undefined;
  await handleDnsRequest(dnsRequest(name, type), (value) => {
    response = value;
  });
  if (!response) throw new Error("The authoritative DNS handler did not reply.");
  return response;
}

describe("authoritative DNS configured records", () => {
  beforeEach(() => {
    mocks.records = [];
    mocks.databaseError = false;
    mocks.resolveGeoIP.mockReset().mockResolvedValue("192.0.2.200");
    mocks.select.mockReset().mockImplementation(() => ({
      from: () => {
        const query = {
          innerJoin: () => query,
          where: () =>
            mocks.databaseError
              ? Promise.reject(new Error("database unavailable"))
              : Promise.resolve(mocks.records),
        };
        return query;
      },
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("serves stored A records before applying GeoDNS", async () => {
    mocks.records = [
      { value: "192.0.2.10", ttl: 120 },
      { value: "192.0.2.11", ttl: 240 },
    ];

    const response = await ask(`media.${BASE_DOMAIN}`, Packet.TYPE.A);

    expect(response.header.rcode).toBe(0);
    expect(response.answers).toEqual([
      expect.objectContaining({
        name: `media.${BASE_DOMAIN}`,
        type: Packet.TYPE.A,
        address: "192.0.2.10",
        ttl: 120,
      }),
      expect.objectContaining({
        name: `media.${BASE_DOMAIN}`,
        type: Packet.TYPE.A,
        address: "192.0.2.11",
        ttl: 240,
      }),
    ]);
    expect(mocks.resolveGeoIP).not.toHaveBeenCalled();
  });

  it("keeps GeoDNS as the answer only when no explicit A record exists", async () => {
    const response = await ask(`media.${BASE_DOMAIN}`, Packet.TYPE.A);

    expect(response.answers[0]).toMatchObject({
      name: `media.${BASE_DOMAIN}`,
      address: "192.0.2.200",
    });
    expect(mocks.resolveGeoIP).toHaveBeenCalledOnce();
  });

  it("knows who asked, over UDP and over TCP", async () => {
    expect(askedFrom({ address: "198.51.100.7" })).toBe("198.51.100.7");
    // a TCP socket: address is a method, and IPv4 comes in IPv6 clothing
    expect(askedFrom({ address: () => ({}), remoteAddress: "::ffff:198.51.100.7" })).toBe("198.51.100.7");
    expect(askedFrom(undefined)).toBeUndefined();
    expect(askedFrom({ address: () => ({}) })).toBeUndefined();
    await handleDnsRequest(dnsRequest(`media.${BASE_DOMAIN}`, Packet.TYPE.A), () => undefined, { address: "198.51.100.7" });
    expect(mocks.resolveGeoIP.mock.calls[0][1]).toBe("198.51.100.7");
  });

  it("returns SERVFAIL rather than masking malformed A records with GeoDNS", async () => {
    mocks.records = [{ value: "invalid.example", ttl: 60 }];

    const response = await ask(`media.${BASE_DOMAIN}`, Packet.TYPE.A);

    expect(response.header.rcode).toBe(2);
    expect(response.answers).toHaveLength(0);
    expect(mocks.resolveGeoIP).not.toHaveBeenCalled();
  });

  it("returns SERVFAIL rather than masking a zone-store read failure", async () => {
    mocks.databaseError = true;

    const response = await ask(`media.${BASE_DOMAIN}`, Packet.TYPE.A);

    expect(response.header.rcode).toBe(2);
    expect(response.answers).toHaveLength(0);
    expect(mocks.resolveGeoIP).not.toHaveBeenCalled();
  });

  it("serves stored SRV records with RFC priority, weight, port, and target", async () => {
    mocks.records = [
      {
        value: "media-us.example.test.",
        ttl: 60,
        priority: 10,
        weight: 20,
        port: 4443,
      },
    ];

    const response = await ask(
      `_maxcore-media._tcp.${BASE_DOMAIN}`,
      Packet.TYPE.SRV,
    );
    const encoded = Packet.Resource.encode(response.answers[0]);
    const decoded = Packet.Resource.decode(new Packet.Reader(encoded));

    expect(decoded).toMatchObject({
      name: `_maxcore-media._tcp.${BASE_DOMAIN}`,
      type: Packet.TYPE.SRV,
      priority: 10,
      weight: 20,
      port: 4443,
      target: "media-us.example.test",
    });
  });

  it("fails closed for malformed SRV records and database errors", async () => {
    mocks.records = [
      {
        value: "bad host.example.test",
        ttl: 60,
        priority: 0,
        weight: 0,
        port: 443,
      },
    ];
    const malformed = await ask(
      `_maxcore-media._tcp.${BASE_DOMAIN}`,
      Packet.TYPE.SRV,
    );
    expect(malformed.header.rcode).toBe(2);
    expect(malformed.answers).toHaveLength(0);

    mocks.databaseError = true;
    const unavailable = await ask(
      `_maxcore-media._tcp.${BASE_DOMAIN}`,
      Packet.TYPE.SRV,
    );
    expect(unavailable.header.rcode).toBe(2);
    expect(unavailable.answers).toHaveLength(0);
  });

  it("restricts authoritative DNS bind host to 127.0.0.1 by default and gates public bind behind DNS_ALLOW_PUBLIC_BIND=1", () => {
    expect(resolveDnsBindHost({})).toBe("127.0.0.1");
    expect(resolveDnsBindHost({ DNS_BIND_HOST: "localhost" })).toBe("127.0.0.1");
    expect(resolveDnsBindHost({ DNS_BIND_HOST: "::1" })).toBe("::1");
    // Fail closed when wildcard/non-loopback bind is requested without opt-in
    expect(resolveDnsBindHost({ DNS_BIND_HOST: "0.0.0.0" })).toBe("127.0.0.1");
    expect(resolveDnsBindHost({ DNS_BIND_HOST: "192.0.2.10" })).toBe("127.0.0.1");
    // Explicit opt-in allows wildcard or specific interface bind
    expect(resolveDnsBindHost({ DNS_ALLOW_PUBLIC_BIND: "1" })).toBe("0.0.0.0");
    expect(
      resolveDnsBindHost({ DNS_ALLOW_PUBLIC_BIND: "true", DNS_BIND_HOST: "192.0.2.10" }),
    ).toBe("192.0.2.10");
    expect(getDNSInfo().bindHost).toBe("127.0.0.1");
  });

  it("binds both UDP and TCP sockets cleanly on 127.0.0.1 and ::1 (when IPv6 loopback is available)", async () => {
    // Deterministic check: IPv6 hosts select udp6, IPv4 hosts keep default udp4
    expect(resolveDnsUdpOptions("::1")).toEqual({ type: "udp6" });
    expect(resolveDnsUdpOptions("fe80::1")).toEqual({ type: "udp6" });
    expect(resolveDnsUdpOptions("127.0.0.1")).toBe(true);
    expect(resolveDnsUdpOptions("0.0.0.0")).toBe(true);

    const pickEphemeralPort = (host: string): Promise<number | null> =>
      new Promise((resolve) => {
        const probe = net.createServer();
        probe.once("error", () => resolve(null));
        probe.listen(0, host, () => {
          const addr = probe.address();
          const port = typeof addr === "object" && addr ? addr.port : null;
          probe.close(() => resolve(port));
        });
      });

    const { UDPClient, TCPClient } = dns2 as any;

    // 1. IPv4 loopback (127.0.0.1) — always required
    const ipv4Port = await pickEphemeralPort("127.0.0.1");
    expect(ipv4Port).toBeGreaterThan(1024);
    try {
      await startDNSServer(ipv4Port!, "127.0.0.1");
      expect(isDNSRunning()).toBe(true);
      const udp4Res = await UDPClient({ dns: "127.0.0.1", port: ipv4Port! })(BASE_DOMAIN, "A");
      const tcp4Res = await TCPClient({ dns: "127.0.0.1", port: ipv4Port! })(BASE_DOMAIN, "A");
      expect(udp4Res.answers.length).toBeGreaterThan(0);
      expect(tcp4Res.answers.length).toBeGreaterThan(0);
    } finally {
      await stopDNSServer();
    }

    // 2. IPv6 loopback (::1) — exercises udp6 + tcp6 when host supports IPv6 loopback
    const ipv6Port = await pickEphemeralPort("::1");
    if (ipv6Port) {
      try {
        await startDNSServer(ipv6Port, "::1");
        expect(isDNSRunning()).toBe(true);
        const udp6Res = await UDPClient({ dns: "::1", port: ipv6Port, socketType: "udp6" })(
          BASE_DOMAIN,
          "A",
        );
        const tcp6Res = await TCPClient({ dns: "::1", port: ipv6Port })(BASE_DOMAIN, "A");
        expect(udp6Res.answers.length).toBeGreaterThan(0);
        expect(tcp6Res.answers.length).toBeGreaterThan(0);
      } finally {
        await stopDNSServer();
      }
    }
  });
});
