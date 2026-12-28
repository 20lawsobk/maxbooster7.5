import { EventEmitter } from "node:events";
import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { requestLimit } from "../../external/maxcore/artifacts/api-server/src/middlewares/request-limit.js";

function visit(limit: ReturnType<typeof requestLimit>, path: string) {
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200, body: undefined as unknown, headers: {} as Record<string, string>,
    setHeader(name: string, value: string) { this.headers[name] = value; },
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.body = body; return this; },
  });
  const next = vi.fn();
  limit({ path } as never, res as never, next);
  return { res, let_in: next.mock.calls.length === 1 };
}

describe("MaxCore's front door", () => {
  it("refuses at once when full, never a health check, and opens again when a visitor leaves", () => {
    const limit = requestLimit(2);
    const first = visit(limit, "/api/measured/career"), second = visit(limit, "/api/generate/content");
    const third = visit(limit, "/api/generate/content");
    expect([first.let_in, second.let_in, third.let_in]).toEqual([true, true, false]);
    expect([third.res.statusCode, third.res.headers["Retry-After"], third.res.body]).toEqual([503, "2", expect.objectContaining({ code: "MAXCORE_BUSY" })]);
    for (const path of ["/healthz", "/api/health", "/api/ready", "/api", "/uploads/"]) expect([path, visit(limit, path).let_in]).toEqual([path, true]);
    first.res.emit("close");
    expect(visit(limit, "/api/generate/content").let_in).toBe(true);
    expect(visit(limit, "/api/generate/content").let_in).toBe(false);
  });

  it("does not count all customers of Max Booster as one visitor", () => {
    const app = fs.readFileSync("external/maxcore/artifacts/api-server/src/app.ts", "utf8");
    expect(app).toMatch(/rateLimit\(\{[^}]*skip: \(\) => process\.env\.MAXBOOSTER_EMBEDDED === "1"/);
    expect(fs.readFileSync("server/services/maxcoreLocalSupervisor.ts", "utf8")).toContain('MAXBOOSTER_EMBEDDED: "1"');
  });
});
