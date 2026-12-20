import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const checker = resolve("scripts/check-port-contract.ts");
const temporaryDirectories: string[] = [];
const portEnvironment: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: tmpdir(),
  PORT: "5000",
  LOCAL_PDIM_PORT: "5556",
  VIDEO_DIFFUSION_PORT: "8008",
  MAXCORE_LOCAL_PORT: "8090",
  BOOSTERSTATE_SIDECAR_PORT: "9877",
  MODEL_API_PORT: "9878",
  MODEL_API_HEALTH_PORT: "9879",
  PYTHON_AI_PORT: "9880",
  MAXBOOSTER_DEV_PORTS: "1",
};

function checkPortConfig(
  replitConfig: string,
  extraEnvironment: Record<string, string> = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "port-contract-"));
  temporaryDirectories.push(directory);
  const configPath = extraEnvironment.MAXBOOSTER_DEV_PORTS === "0"
    ? join(directory, "dist", "deployment", "ports.replit")
    : join(directory, ".replit");
  if (extraEnvironment.MAXBOOSTER_DEV_PORTS === "0") {
    mkdirSync(join(directory, "dist", "deployment"), { recursive: true });
  }
  writeFileSync(configPath, replitConfig);

  return spawnSync(
    process.execPath,
    ["--import", resolve("node_modules/tsx/dist/loader.mjs"), checker],
    {
      cwd: directory,
      encoding: "utf8",
      env: { ...portEnvironment, ...extraEnvironment },
      timeout: 10_000,
    },
  );
}

function expectPublicMappingRejected(
  result: ReturnType<typeof checkPortConfig>,
  localPort: number,
  externalPort: number,
) {
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    `exposes localPort ${localPort} on externalPort ${externalPort}`,
  );
  expect(result.stderr).toContain(
    "only localPort 5000 on externalPort 80 is allowed",
  );
  expect(result.stderr).toContain("All other ports must omit externalPort");
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("Replit public port contract", () => {
  it("does not let blank lines hide a public sidecar mapping", () => {
    const result = checkPortConfig(`
[[ports]]
localPort = 5000
externalPort = 80
[[ports]]
localPort = 8090

# Blank lines do not terminate a TOML table.
externalPort = 3002
`);
    expectPublicMappingRejected(result, 8090, 3002);
  });

  it("rejects explicitly enabling localhost exposure for private services", () => {
    const result = checkPortConfig(`
[[ports]]
localPort = 5000
externalPort = 80
[[ports]]
localPort = 6379
exposeLocalhost = true
`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("set exposeLocalhost = false");
  });

  it("accepts explicit private mappings with whitespace and comments", () => {
    const result = checkPortConfig(`
[[ports]]
localPort = 5000
externalPort = 80
[[ports]]
localPort = 9878

exposeLocalhost = false # model API is loopback-only
`);
    expect(result.status).toBe(0);
  });
  it("accepts the application mapped from local 5000 to public 80", () => {
    const result = checkPortConfig(`
[[ports]]
localPort = 5000
externalPort = 80
`);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "localPort 5000 → externalPort 80",
    );
  });

  it("requires service mappings and accepts a private DNS health mapping", () => {
    const result = checkPortConfig(`
[[ports]]
localPort = 53
[[ports]]
localPort = 5000
externalPort = 80
[[ports]]
localPort = 5353
[[ports]]
localPort = 8080
[[ports]]
localPort = 5380
[[ports]]
localPort = 5556
[[ports]]
localPort = 8008
[[ports]]
localPort = 8090
[[ports]]
localPort = 9877
[[ports]]
localPort = 9878
[[ports]]
localPort = 9879
[[ports]]
localPort = 9880
`, { PORT_CONTRACT_REQUIRE_ALL: "1" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("12 entries");
  });

  it("keeps workspace DNS mappings private and matches the unprivileged dev port", () => {
    const workspaceConfig = readFileSync(resolve(".replit"), "utf8");
    const result = checkPortConfig(workspaceConfig, {
      PORT_CONTRACT_REQUIRE_ALL: "1",
      DNS_AUTHORITY_PORT: "1053",
      DNS_NODE_LOCAL_PORT: "5353",
      DNS_NODE_LOCAL_HEALTH_PORT: "5380",
      DNS_API_PORT: "8080",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("12 entries");
    expect(result.stderr).not.toContain("3001");
  });

  it("keeps the production listener map private except for the web app", () => {
    const productionConfig = readFileSync(
      resolve("scripts/deployment/ports.replit"),
      "utf8",
    );
    const result = checkPortConfig(productionConfig, {
      PORT_CONTRACT_REQUIRE_ALL: "1",
      MAXBOOSTER_DEV_PORTS: "0",
      DNS_AUTHORITY_PORT: "53",
      DNS_NODE_LOCAL_PORT: "5353",
      DNS_NODE_LOCAL_HEALTH_PORT: "5380",
      DNS_API_PORT: "8080",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("12 entries");
  });

  it("does not require a separate Replit map for the supervised DNS health listener", () => {
    const result = checkPortConfig(`
[[ports]]
localPort = 53
[[ports]]
localPort = 5000
externalPort = 80
[[ports]]
localPort = 5353
[[ports]]
localPort = 8080
[[ports]]
localPort = 5556
[[ports]]
localPort = 8008
[[ports]]
localPort = 8090
[[ports]]
localPort = 9877
[[ports]]
localPort = 9878
[[ports]]
localPort = 9879
[[ports]]
localPort = 9880
`, { PORT_CONTRACT_REQUIRE_ALL: "1" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("11 entries");
  });

  it("rejects a strict runtime mapping with any configured service port missing", () => {
    const result = checkPortConfig(`
[[ports]]
localPort = 5000
externalPort = 80
[[ports]]
localPort = 5353
`, { PORT_CONTRACT_REQUIRE_ALL: "1" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("missing mappings:");
    expect(result.stderr).toContain("53");
    expect(result.stderr).toContain("8080");
    expect(result.stderr).not.toContain("5380");
  });

  it("accepts local-only Redis 6379 as a private entry", () => {
    const result = checkPortConfig(`
[[ports]]
localPort = 5000
externalPort = 80

[[ports]]
localPort = 6379
`);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("1 private");
  });

  it("rejects a port entry missing localPort", () => {
    const result = checkPortConfig(`
[[ports]]
externalPort = 3000
`);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Port table block starting at line 2 is missing localPort",
    );
  });

  it("rejects the former exact Redis 6379 to public 80 mapping", () => {
    const result = checkPortConfig(`
[[ports]]
localPort = 6379
externalPort = 80
`);

    expectPublicMappingRejected(result, 6379, 80);
  });

  it("rejects adding Redis beside the application on public 80", () => {
    const result = checkPortConfig(`
[[ports]]
localPort = 5000
externalPort = 80

[[ports]]
localPort = 6379
externalPort = 80
`);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "maps externalPort 80 more than once",
    );
  });

  it("rejects moving default Redis to a different public external port", () => {
    const result = checkPortConfig(`
[[ports]]
localPort = 5000
externalPort = 80

[[ports]]
localPort = 6379
externalPort = 3001
`);

    expectPublicMappingRejected(result, 6379, 3001);
  });

  it("rejects publishing the configured non-default loopback Redis port", () => {
    const previous = portEnvironment.REDIS_URL;
    portEnvironment.REDIS_URL = "redis://127.0.0.1:6380";
    try {
      const result = checkPortConfig(`
[[ports]]
localPort = 5000
externalPort = 80

[[ports]]
localPort = 6380
externalPort = 3001
`);

      expectPublicMappingRejected(result, 6380, 3001);
    } finally {
      if (previous === undefined) delete portEnvironment.REDIS_URL;
      else portEnvironment.REDIS_URL = previous;
    }
  });

  it("rejects publishing a known internal service on any external port", () => {
    const result = checkPortConfig(`
[[ports]]
localPort = 5000
externalPort = 80

[[ports]]
localPort = 5556
externalPort = 3000
`);

    expectPublicMappingRejected(result, 5556, 3000);
  });

  it("rejects non-loopback DNS_BIND_HOST without explicit DNS_ALLOW_PUBLIC_BIND=1", () => {
    const config = `
[[ports]]
localPort = 5000
externalPort = 80

[[ports]]
localPort = 1053
`;
    const blocked = checkPortConfig(config, {
      DNS_AUTHORITY_PORT: "1053",
      DNS_BIND_HOST: "0.0.0.0",
    });
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain("DNS_ALLOW_PUBLIC_BIND=1");

    const loopback = checkPortConfig(config, {
      DNS_AUTHORITY_PORT: "1053",
      DNS_BIND_HOST: "127.0.0.1",
    });
    expect(loopback.status).toBe(0);

    const optedIn = checkPortConfig(config, {
      DNS_AUTHORITY_PORT: "1053",
      DNS_BIND_HOST: "0.0.0.0",
      DNS_ALLOW_PUBLIC_BIND: "1",
    });
    expect(optedIn.status).toBe(0);
  });

  it("rejects non-loopback DNS_API_HOST without explicit DNS_API_ALLOW_PUBLIC_BIND=1 and defaults built dns-api to 127.0.0.1", async () => {
    const config = `
[[ports]]
localPort = 5000
externalPort = 80

[[ports]]
localPort = 8080
`;
    const blocked = checkPortConfig(config, {
      DNS_API_PORT: "8080",
      DNS_API_HOST: "0.0.0.0",
    });
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain("DNS_API_ALLOW_PUBLIC_BIND=1");

    const loopback = checkPortConfig(config, {
      DNS_API_PORT: "8080",
      DNS_API_HOST: "127.0.0.1",
    });
    expect(loopback.status).toBe(0);

    const optedIn = checkPortConfig(config, {
      DNS_API_PORT: "8080",
      DNS_API_HOST: "0.0.0.0",
      DNS_API_ALLOW_PUBLIC_BIND: "1",
    });
    expect(optedIn.status).toBe(0);

    const builtDnsApi = await import("../../dns-os/services/dns-api/dist/index.js");
    expect(builtDnsApi.resolveDnsApiBindHost({})).toBe("127.0.0.1");
    expect(builtDnsApi.resolveDnsApiBindHost({ DNS_API_HOST: "localhost" })).toBe("127.0.0.1");
    expect(builtDnsApi.resolveDnsApiBindHost({ DNS_API_HOST: "::1" })).toBe("::1");
    expect(builtDnsApi.resolveDnsApiBindHost({ DNS_API_HOST: "0.0.0.0" })).toBe("127.0.0.1");
    expect(
      builtDnsApi.resolveDnsApiBindHost({ DNS_API_ALLOW_PUBLIC_BIND: "1" }),
    ).toBe("0.0.0.0");
    expect(
      builtDnsApi.resolveDnsApiBindHost({
        DNS_API_ALLOW_PUBLIC_BIND: "true",
        DNS_API_HOST: "192.0.2.25",
      }),
    ).toBe("192.0.2.25");
  });
});