const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const vm = require("node:vm");

const schema = Object.fromEntries(
  ["listings", "listingStems", "orders"].map((table) => [
    table,
    Object.fromEntries(
      ["id", "userId", "listingId", "status", "fileUrl", "audioUrl", "previewUrl", "metadata"]
        .map((column) => [column, { table, column }]),
    ),
  ]),
);

const rows = {
  listings: [],
  listingStems: [],
  orders: [],
};
const media = new Map();

const eq = (field, value) => (row) => row[field.column] === value;
const and = (...checks) => (row) => checks.every((check) => check(row));
const or = (...checks) => (row) => checks.some((check) => check(row));
const sql = (strings, ...values) => {
  const source = strings.join(" ");
  if (source.includes("->>'source'")) {
    return (row) => row.metadata?.source === "beat-money-loop";
  }
  if (source.includes("regexp_replace")) {
    return { normalizedAudioKey: true };
  }
  if (values[0]?.normalizedAudioKey) {
    const expectedKey = values.at(-1);
    return (row) => {
      if (typeof row.audioUrl !== "string") return false;
      try {
        const pathname = new URL(row.audioUrl, "https://marketplace.invalid").pathname;
        const prefix = "/api/marketplace/audio/";
        if (!pathname.startsWith(prefix)) return false;
        const storedKey = decodeURIComponent(pathname.slice(prefix.length));
        return (storedKey.startsWith("uploads/") ? storedKey.slice("uploads/".length) : storedKey) === expectedKey;
      } catch {
        return false;
      }
    };
  }
  throw new Error(`Unexpected SQL predicate in route test: ${source}`);
};

const db = {
  select: () => ({
    from(table) {
      let result = [...rows[table === schema.listings ? "listings" : table === schema.orders ? "orders" : "listingStems"]];
      const query = {
        where(predicate) {
          result = result.filter(predicate);
          return query;
        },
        limit(count) {
          result = result.slice(0, count);
          return query;
        },
        then(resolve, reject) {
          return Promise.resolve(result).then(resolve, reject);
        },
      };
      return query;
    },
  }),
};

function transpileFile(file) {
  const source = fs.readFileSync(file, "utf8");
  return ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  }).outputText;
}

function loadModule(file, requireOverrides = {}) {
  const exports = {};
  vm.runInNewContext(transpileFile(file), {
    exports,
    require(name) {
      if (requireOverrides[name]) return requireOverrides[name];
      if (name === "drizzle-orm") return { eq, and };
      if (name === "../db") return { db };
      if (name === "../../shared/schema") return schema;
      throw new Error(`Unexpected import in ${file}: ${name}`);
    },
  });
  return exports;
}

const audioAccess = loadModule("server/services/beatMoneyLoopAudioAccess.ts");
const stemAccess = loadModule("server/services/marketplaceStemAccess.ts");
const delivery = loadModule("server/services/marketplaceAudioDelivery.ts");
const sending = loadModule("server/lib/sendStored.ts", {
  "../logger.js": { logger: { warn() {} } }, "../services/marketplaceAudioDelivery.js": delivery,
});

function getAudioRouteHandler() {
  const file = "server/routes/marketplace.ts";
  const source = fs.readFileSync(file, "utf8");
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  let route;
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(ast) === "router.get" &&
      node.arguments[0]?.text === "/audio/*path"
    ) {
      route = node.getText(ast);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(route, "Marketplace audio route exists");

  let handlers;
  vm.runInNewContext(transpileSource(route), {
    router: { get(_path, ...callbacks) { handlers = callbacks; } },
    require(name) {
      if (name.includes("beatMoneyLoopAudioAccess")) return audioAccess;
      if (name.includes("marketplaceAudioDelivery")) return delivery;
      if (name.includes("marketplaceStemAccess")) return stemAccess;
      if (name.includes("schema")) return schema;
      if (name === "drizzle-orm") return { eq, and, or, sql };
      throw new Error(`Unexpected route import: ${name}`);
    },
    db,
    path,
    logger: { warn() {} },
    storageService: {
      async fileExists(key) { return media.has(key); },
      async openFile(key) {
        if (!media.has(key)) throw new Error("Missing fixture");
        const data = media.get(key);
        return { size: data.length, async *pieces(start = 0, end = data.length) {
          for (let at = start; at < end; at += 7) yield data.subarray(at, Math.min(at + 7, end));
        } };
      },
    },
    stemAssetAccess: stemAccess.stemAssetAccess,
    canAccessBeatMoneyLoopSourceAudio: audioAccess.canAccessBeatMoneyLoopSourceAudio,
    getMarketplaceAudioFileKey: audioAccess.getMarketplaceAudioFileKey,
    getDistinctBeatMoneyLoopPreviewUrl: audioAccess.getDistinctBeatMoneyLoopPreviewUrl,
    getMarketplaceAudioContentType: delivery.getMarketplaceAudioContentType,
    sendStored: sending.sendStored,
    ...schema,
    eq,
    and,
    or,
    sql,
  });
  return async ({ key, user, range } = {}) => {
    const req = {
      params: { path: key.split("/") },
      headers: range ? { range } : {},
      user: user ? { id: user.id, role: user.role } : undefined,
    };
    const res = {
      code: 200,
      headers: {},
      status(code) { this.code = code; return this; },
      setHeader(name, value) { this.headers[name] = value; },
      json(body) { this.body = body; return this; },
      getHeader(name) { return this.headers[name]; },
      write(piece) { this.body = Buffer.concat([this.body ?? Buffer.alloc(0), piece]); return true; },
      end() { this.ended = true; },
    };
    await handlers[0](req, res);
    return res;
  };
}

function transpileSource(source) {
  return ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  }).outputText;
}

const audioRoute = getAudioRouteHandler();
const fullAudio = Buffer.from("full-master-audio-fixture");
const previewAudio = Buffer.from("short-preview-audio-fixture");
const stemAudio = Buffer.from("purchased-stem-fixture");

function resetFixtures() {
  rows.listings.splice(0, rows.listings.length, {
    id: "bml-listing",
    userId: "seller",
    audioUrl: "https://marketplace.example/api/marketplace/audio/source.wav?version=1",
    previewUrl: "https://marketplace.example/api/marketplace/audio/preview.wav",
    metadata: { source: "beat-money-loop" },
  });
  rows.listingStems.splice(0, rows.listingStems.length, {
    id: "stem",
    listingId: "bml-listing",
    fileUrl: "/api/storage/file/users%2Fseller%2Fstem.wav",
  });
  rows.orders.splice(0, rows.orders.length, {
    id: "paid-order",
    listingId: "bml-listing",
    userId: "buyer",
    status: "completed",
  });
  media.clear();
  media.set("source.wav", fullAudio);
  media.set("preview.wav", previewAudio);
  media.set("users/seller/stem.wav", stemAudio);
}

resetFixtures();

test("public beat preview returns fixture bytes and correct audio MIME type", async () => {
  const response = await audioRoute({ key: "preview.wav" });
  assert.equal(response.code, 200);
  assert.equal(response.body.toString(), previewAudio.toString());
  assert.equal(response.headers["Content-Type"], "audio/wav");
  assert.equal(response.headers["Accept-Ranges"], "bytes");
});

test("audio route supports open, bounded, and suffix byte ranges", async () => {
  for (const [range, expectedStatus, expectedBytes, expectedContentRange] of [
    ["bytes=0-3", 206, previewAudio.subarray(0, 4), `bytes 0-3/${previewAudio.length}`],
    ["bytes=4-", 206, previewAudio.subarray(4), `bytes 4-${previewAudio.length - 1}/${previewAudio.length}`],
    ["bytes=-5", 206, previewAudio.subarray(-5), `bytes ${previewAudio.length - 5}-${previewAudio.length - 1}/${previewAudio.length}`],
    ["bytes=999-", 416, undefined, `bytes */${previewAudio.length}`],
  ]) {
    const response = await audioRoute({ key: "preview.wav", range });
    assert.equal(response.code, expectedStatus, range);
    assert.equal(response.headers["Content-Range"], expectedContentRange, range);
    if (expectedBytes) assert.deepEqual(response.body, expectedBytes, range);
  }
});

test("missing preview media returns 404 instead of an empty audio response", async () => {
  const response = await audioRoute({ key: "missing.wav" });
  assert.equal(response.code, 404);
});

test("absolute and uploads-prefixed source URLs remain purchase-protected", async () => {
  for (const storedUrl of [
    "https://marketplace.example/api/marketplace/audio/source.wav?version=1",
    "https://marketplace.example/api/marketplace/audio/uploads/source.wav",
  ]) {
    rows.listings[0].audioUrl =
      storedUrl;
    for (const key of ["source.wav", "uploads/source.wav"]) {
      const anonymous = await audioRoute({ key });
      const stranger = await audioRoute({ key, user: { id: "stranger" } });
      const owner = await audioRoute({ key, user: { id: "seller" } });
      const buyer = await audioRoute({ key, user: { id: "buyer" } });
      assert.equal(anonymous.code, 401, `${storedUrl} via ${key}`);
      assert.equal(stranger.code, 403, `${storedUrl} via ${key}`);
      assert.equal(owner.code, 200, `${storedUrl} via ${key}`);
      assert.equal(owner.body.toString(), fullAudio.toString(), `${storedUrl} via ${key}`);
      assert.equal(buyer.code, 200, `${storedUrl} via ${key}`);
    }
  }
});

test("public preview key remains distinct while stem assets stay entitlement-protected", async () => {
  rows.listings[0].audioUrl = "/api/marketplace/audio/source.wav";
  rows.listings[0].previewUrl =
    "https://marketplace.example/api/marketplace/audio/preview.wav?cache=2";
  assert.equal((await audioRoute({ key: "preview.wav" })).code, 200);

  for (const [user, expected] of [
    [undefined, 401],
    [{ id: "stranger" }, 403],
    [{ id: "buyer" }, 200],
    [{ id: "seller" }, 200],
  ]) {
    assert.equal(
      (await audioRoute({ key: "users/seller/stem.wav", user })).code,
      expected,
    );
  }

  rows.listingStems[0].fileUrl =
    "/api/storage/file/uploads%2Fusers%2Fseller%2Fstem.wav";
  for (const [user, expected] of [
    [undefined, 401],
    [{ id: "stranger" }, 403],
    [{ id: "buyer" }, 200],
    [{ id: "seller" }, 200],
  ]) {
    assert.equal(
      (await audioRoute({ key: "uploads/users/seller/stem.wav", user })).code,
      expected,
    );
  }
});

