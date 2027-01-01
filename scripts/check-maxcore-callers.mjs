#!/usr/bin/env node
/**
 * Compare every place in the app that calls MaxCore with what MaxCore accepts.
 *
 * A call passes three doors: the app's own code, MaxCore's front layer (which
 * only forwards addresses it knows) and MaxCore's engine (which refuses a body
 * without its required fields). A mistake at any of them used to show up only
 * when a customer pressed the button. This reads the source of all three, so it
 * needs no server, database, key or network.
 *
 *   node scripts/check-maxcore-callers.mjs           report and exit 1 on a mismatch
 *   node scripts/check-maxcore-callers.mjs --json    the same as JSON
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENGINE = "external/maxcore/artifacts/ai-training-server";
const FRONT = "external/maxcore/artifacts/api-server/src/routes";
const FRONT_OWNER = "external/maxcore/artifacts/api-server/src/config/model-auth.ts";

/**
 * Fields that MaxCore's shared request base accepts on every generation call.
 * Anything else that an engine model does not declare is ignored without a
 * word, which is how narration text once reached the music renderer.
 */
const SHARED_EXTRAS = new Set([
  "userId", "user_id", "owner_id", "snapshot_id", "ready", "expires_at", "contextString",
]);

/** Calls that deliberately send more than the engine reads, with the reason. */
export const EXTRA_FIELDS_ALLOWED = Object.freeze({
  "/api/generate/content": {
    // The same facts are also written into `extra_context`, which is read.
    fields: ["album", "content_tier", "content_type", "cta", "hashtags", "headline", "label",
      "objective", "prompt", "quality", "release_date", "track_title", "tracklist"],
  },
  "/api/generate/audio": {
    // Repeated inside `instruction`; length is sent as `duration`.
    fields: ["bars", "chords", "scale"],
  },
  "/api/generate/image": {
    // Layout hints for a future painter. The card renderer picks its own size.
    fields: ["guidance_scale", "height", "negative_prompt", "platform", "quality", "steps", "tone", "width"],
  },
  "/api/generate/text": {
    // Earlier help-desk turns; the current question is in `instruction`.
    fields: ["conversation_history"],
  },
  "/api/platform/ads/generate": {
    // Peak replication is always on in the engine.
    fields: ["replicate_peak"],
  },
});

const read = (root, file) => fs.readFileSync(path.join(root, file), "utf8");
const parse = (file, text) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);

function walkFiles(root, dir, keep, out = []) {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!["node_modules", "__tests__", "simulations", "dist"].includes(entry.name)) walkFiles(root, file, keep, out);
    } else if (keep(file)) out.push(file);
  }
  return out;
}

/** "/api/video-job/${id}" → "/api/video-job/:p"; undefined when not a fixed address. */
function addressOf(node) {
  if (!node) return undefined;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    // A value glued to a word ("/logs${query}") is a query string, not a segment.
    for (const span of node.templateSpans) text += (text.endsWith("/") ? ":p" : "") + span.literal.text;
    return text;
  }
  return undefined;
}

const normalizePath = (value) => {
  const clean = value.split("?")[0].replace(/:[A-Za-z_]\w*/g, ":p").replace(/\{[^}]+\}/g, ":p").replace(/\/+$/, "");
  return clean || "/";
};

function samePath(pattern, actual) {
  const a = normalizePath(pattern).split("/"), b = normalizePath(actual).split("/");
  return a.length === b.length && a.every((part, index) => part === b[index] || part === ":p" || b[index] === ":p");
}

// ── The app's calls ─────────────────────────────────────────────────────────

const CLIENT = /^(?:await)?MaxCoreAIClient\??\.(infer|generate|get|poll)$/;
const TRANSPORT = /^maxCoreControlTransport\??\.request$/;

/** The admin console's own small HTTP helper: `peer("GET", "/api/…")`. */
const ADMIN_ROUTES = "server/routes/maxcore.ts";

/** The keys a request body will have. `open` means some could not be read. */
function bodyShape(node, source, depth = 0) {
  if (!node || depth > 5) return { keys: [], open: true };
  if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node)) {
    return bodyShape(node.expression, source, depth + 1);
  }
  if (ts.isObjectLiteralExpression(node)) {
    const keys = [], maybe = [];
    let open = false;
    for (const item of node.properties) {
      if (ts.isSpreadAssignment(item)) {
        let value = item.expression;
        while (ts.isParenthesizedExpression(value)) value = value.expression;
        const options = ts.isConditionalExpression(value) ? [value.whenTrue, value.whenFalse]
          : ts.isBinaryExpression(value) ? [value.right] : undefined;
        if (options) {
          for (const option of options) {
            const inner = bodyShape(option, source, depth + 1);
            maybe.push(...inner.keys, ...(inner.maybe ?? []));
            open ||= inner.open;
          }
        } else {
          const inner = bodyShape(value, source, depth + 1);
          keys.push(...inner.keys); maybe.push(...(inner.maybe ?? [])); open ||= inner.open;
        }
      } else if (item.name && (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name))) {
        const value = ts.isPropertyAssignment(item) ? item.initializer : undefined;
        const optional = value && ts.isIdentifier(value) && value.text === "undefined";
        (optional ? maybe : keys).push(item.name.text);
      } else open = true;
    }
    return { keys, maybe, open };
  }
  if (ts.isIdentifier(node)) {
    // Use the nearest earlier declaration in the same enclosing blocks.
    let scope = node.parent, found;
    while (scope && !found) {
      if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
        for (const statement of scope.statements) {
          if (statement.pos >= node.pos || !ts.isVariableStatement(statement)) continue;
          for (const declaration of statement.declarationList.declarations) {
            if (ts.isIdentifier(declaration.name) && declaration.name.text === node.text) found = declaration.initializer;
          }
        }
      }
      scope = scope.parent;
    }
    if (!found) return { keys: [], open: true };
    const shape = bodyShape(found, source, depth + 1);
    // Later `body.x = …` lines add keys that may or may not be there.
    const maybe = [...(shape.maybe ?? [])];
    for (const match of source.text.matchAll(new RegExp(`\\b${node.text}\\.(\\w+)\\s*=[^=]`, "g"))) maybe.push(match[1]);
    return { ...shape, maybe };
  }
  return { keys: [], open: true };
}

export function appCalls(root = ROOT) {
  const calls = [];
  const files = walkFiles(root, "server", (file) => /\.ts$/.test(file) && !/\.(test|d)\.ts$/.test(file));
  for (const file of files) {
    const text = read(root, file);
    if (!/MaxCoreAIClient|maxCoreControlTransport/.test(text) && file !== ADMIN_ROUTES) continue;
    const source = parse(file, text);
    // Small local helpers that only pass an address and a body along.
    const helpers = new Map();
    const findHelpers = (node) => {
      if (ts.isFunctionDeclaration(node) && node.name && node.body && node.parameters.length &&
          ts.isIdentifier(node.parameters[0].name)) {
        const address = node.parameters[0].name.text;
        const inner = (child) => {
          if (ts.isCallExpression(child)) {
            const name = child.expression.getText().replace(/\s/g, "");
            if ((TRANSPORT.test(name) || CLIENT.test(name)) && child.arguments[0]?.getText() === address) {
              const bodyParameter = node.parameters.findIndex((parameter) => parameter.name.getText() === "body");
              helpers.set(node.name.text, { bodyParameter });
            }
          }
          ts.forEachChild(child, inner);
        };
        inner(node.body);
      }
      ts.forEachChild(node, findHelpers);
    };
    findHelpers(source);
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const name = node.expression.getText().replace(/\s/g, "");
        if (file === ADMIN_ROUTES && name === "peer") {
          const address = addressOf(node.arguments[1]);
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          if (address) calls.push({ file, line, method: addressOf(node.arguments[0]), address, body: { keys: [], open: true } });
        }
        const client = name.match(CLIENT);
        const helper = ts.isIdentifier(node.expression) ? helpers.get(node.expression.text) : undefined;
        if (client || TRANSPORT.test(name) || helper) {
          const address = addressOf(node.arguments[0]);
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          let method = "GET", body;
          if (client) {
            method = ["infer", "generate"].includes(client[1]) ? "POST" : "GET";
            if (method === "POST") body = node.arguments[1];
          } else if (helper?.bodyParameter >= 0) {
            method = "POST";
            body = node.arguments[helper.bodyParameter];
          } else {
            const options = node.arguments.slice(1).find((item) => ts.isObjectLiteralExpression(item));
            if (options && ts.isObjectLiteralExpression(options)) {
              const get = (key) => options.properties.find((item) => item.name?.getText() === key);
              const chosen = get("method");
              if (chosen && ts.isPropertyAssignment(chosen)) method = chosen.initializer.getText().replace(/["'`]/g, "");
              const given = get("body");
              body = given && (ts.isPropertyAssignment(given) ? given.initializer : ts.isShorthandPropertyAssignment(given) ? given.name : undefined);
              if (body && ts.isCallExpression(body) && body.expression.getText() === "JSON.stringify") body = body.arguments[0];
            }
          }
          if (address) {
            calls.push({
              file, line, method,
              address: address.startsWith("/api/") ? address : `/api${address}`,
              body: method === "POST" ? bodyShape(body, source) : undefined,
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return calls;
}

/** Addresses a signed-in browser may use through the app. */
export function browserAddresses(root = ROOT) {
  const file = "server/routes/maxcoreProxy.ts";
  const source = parse(file, read(root, file));
  const lists = new Map(), aliases = new Map(), out = [];
  const strings = (node) => ts.isArrayLiteralExpression(node)
    ? node.elements.filter(ts.isStringLiteralLike).map((item) => item.text) : [];
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      let value = node.initializer;
      while (ts.isAsExpression(value)) value = value.expression;
      if (ts.isArrayLiteralExpression(value)) lists.set(node.name.getText(), strings(value));
      if (/ENDPOINT_ALIASES$/.test(node.name.getText())) {
        while (ts.isCallExpression(value)) value = value.arguments[0];
        for (const item of value.properties ?? []) {
          if (ts.isPropertyAssignment(item) && ts.isStringLiteralLike(item.initializer)) {
            aliases.set(item.name.text, item.initializer.text);
          }
        }
      }
    }
    if (ts.isCallExpression(node) && /^router\.(get|post|delete)$/.test(node.expression.getText()) &&
        node.arguments.some((item) => item.getText() === "proxyToMaxCore")) {
      const method = node.expression.getText().slice(7).toUpperCase();
      const address = addressOf(node.arguments[0]);
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      if (address) out.push({ file, line, method, address });
      else {
        let loop = node.parent;
        while (loop && !ts.isForOfStatement(loop)) loop = loop.parent;
        const listed = loop && (lists.get(loop.expression.getText()) ?? strings(loop.expression));
        for (const item of listed ?? []) out.push({ file, line, method, address: item });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out.map((item) => ({ ...item, address: aliases.get(item.address) ?? item.address }));
}

// ── MaxCore's front layer ───────────────────────────────────────────────────

export function frontRoutes(root = ROOT) {
  const routes = [];
  for (const name of fs.readdirSync(path.join(root, FRONT)).filter((item) => item.endsWith(".ts"))) {
    const file = `${FRONT}/${name}`;
    const source = parse(file, read(root, file));
    const visit = (node, loops) => {
      if (ts.isForOfStatement(node)) {
        let list = node.expression;
        while (ts.isAsExpression(list) || ts.isParenthesizedExpression(list)) list = list.expression;
        const variable = node.initializer.declarations?.[0]?.name.getText();
        if (ts.isArrayLiteralExpression(list) && variable) {
          for (const item of list.elements.filter(ts.isStringLiteralLike)) {
            visit(node.statement, { ...loops, [variable]: item.text });
          }
          return;
        }
      }
      if (ts.isCallExpression(node) && /^router\.(get|post|delete|put|patch)$/.test(node.expression.getText())) {
        const fill = (value) => value && ts.isTemplateExpression(value)
          ? value.templateSpans.reduce((text, span) =>
            text + (loops[span.expression.getText()] ?? (text.endsWith("/") ? ":p" : "")) + span.literal.text, value.head.text)
          : addressOf(value);
        const address = fill(node.arguments[0]);
        if (!address) return;
        let target; const renames = [], defaults = [];
        const inner = (child) => {
          if (ts.isCallExpression(child)) {
            const call = child.expression.getText();
            if (/^proxy(Request|Binary|BinaryStream|Page|LinkFilm)$/.test(call)) target ??= fill(child.arguments[2]);
            if (call === "normalizeBody") {
              for (const [index, out] of [[1, renames], [2, defaults]]) {
                const list = child.arguments[index];
                if (list && ts.isArrayLiteralExpression(list)) {
                  for (const pair of list.elements) {
                    if (ts.isArrayLiteralExpression(pair)) out.push(pair.elements.map((item) => ts.isStringLiteralLike(item) ? item.text : null));
                  }
                }
              }
            }
          }
          ts.forEachChild(child, inner);
        };
        for (const argument of node.arguments.slice(1)) inner(argument);
        routes.push({ file, method: node.expression.getText().slice(7).toUpperCase(), address: `/api${address}`, target, renames, defaults });
        return;
      }
      ts.forEachChild(node, (child) => visit(child, loops));
    };
    visit(source, {});
  }
  return routes;
}

// ── MaxCore's engine ────────────────────────────────────────────────────────

/** Read Python request models: declared fields, which are required, and strictness. */
function pythonModels(text) {
  const models = new Map();
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const head = lines[index].match(/^class (\w+)\(([^)]*)\):/);
    if (!head) continue;
    const model = { name: head[1], bases: head[2].split(",").map((item) => item.trim()), fields: new Map(), strict: false, open: false };
    let doc = false;
    for (index += 1; index < lines.length; index += 1) {
      const line = lines[index];
      if (/^\S/.test(line)) { index -= 1; break; }
      const quotes = (line.match(/"""/g) ?? []).length;
      if (quotes === 1) { doc = !doc; continue; }
      if (doc || quotes === 2) continue;
      if (/model_config/.test(line)) {
        if (/["']?extra["']?\s*[:=]\s*["']forbid/.test(line)) model.strict = true;
        if (/["']?extra["']?\s*[:=]\s*["']allow/.test(line)) model.open = true;
        continue;
      }
      const field = line.match(/^ {4}(\w+)\s*:\s*(.+)$/);
      if (!field) continue;
      // Join a definition that continues on the next lines.
      let rest = field[2].replace(/\s+#.*$/, "");
      let depth = (rest.match(/[([{]/g) ?? []).length - (rest.match(/[)\]}]/g) ?? []).length;
      while (depth > 0 && index + 1 < lines.length) {
        index += 1;
        const more = lines[index].replace(/\s+#.*$/, "");
        rest += ` ${more.trim()}`;
        depth += (more.match(/[([{]/g) ?? []).length - (more.match(/[)\]}]/g) ?? []).length;
      }
      const assign = splitDefault(rest);
      let required = assign === undefined;
      if (assign?.startsWith("Field(")) {
        const inside = assign.slice(6).trim();
        required = !/^(?:default\s*=|default_factory\s*=|[^,=()]+(?:[,)])|["'[{(-])/.test(inside) || /^\.\.\./.test(inside);
        if (/default(?:_factory)?\s*=/.test(inside)) required = false;
      }
      const alias = assign?.match(/(?:validation_alias|alias)\s*=\s*["'](\w+)["']/)?.[1];
      model.fields.set(field[1], { required, alias });
    }
    models.set(model.name, model);
  }
  return models;
}

/** The part after the top-level "=" in `type = default`. */
function splitDefault(value) {
  let depth = 0, quote = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote) { if (char === quote) quote = ""; continue; }
    if (char === '"' || char === "'") quote = char;
    else if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) depth -= 1;
    else if (char === "=" && depth === 0) return value.slice(index + 1).trim();
  }
  return undefined;
}

export function engineRoutes(root = ROOT) {
  const routes = [];
  // server.py is the running service; its routers live under ai_model.
  const files = walkFiles(root, ENGINE, (file) => file === `${ENGINE}/server.py` ||
    (file.startsWith(`${ENGINE}/ai_model/`) && file.endsWith(".py") && !/\/test_/.test(file)));
  const all = new Map();
  const perFile = files.map((file) => {
    const text = read(root, file);
    const models = pythonModels(text);
    for (const [name, model] of models) all.set(name, model);
    return { file, text, models };
  });
  const resolve = (name, models, seen = new Set()) => {
    const model = models.get(name) ?? all.get(name);
    if (!model || seen.has(name)) return undefined;
    seen.add(name);
    const merged = { name, fields: new Map(), strict: model.strict, open: model.open };
    for (const base of model.bases) {
      const parent = resolve(base, models, seen);
      if (parent) {
        for (const [key, field] of parent.fields) merged.fields.set(key, field);
        merged.strict ||= parent.strict; merged.open ||= parent.open;
      }
    }
    for (const [key, field] of model.fields) merged.fields.set(key, field);
    return merged;
  };
  for (const { file, text, models } of perFile) {
    if (!/@(?:app|router)\.(?:get|post|delete|put|patch)\(/.test(text)) continue;
    const prefix = text.match(/APIRouter\([^)]*prefix\s*=\s*["']([^"']+)["']/)?.[1] ?? "";
    const pattern = /@(app|router)\.(get|post|delete|put|patch)\(\s*["']([^"']+)["'][^\n]*\)\n((?:\s*@[^\n]*(?:\n[ \t]+[^\n]*)*\n)*)\s*(?:async )?def (\w+)\(([\s\S]*?)\)(?:\s*->[^:]+)?:/g;
    for (const match of text.matchAll(pattern)) {
      const parameters = match[6];
      const typed = [...parameters.matchAll(/(\w+)\s*:\s*(\w+)/g)].map((item) => item[2]);
      const model = typed.map((name) => resolve(name, models)).find(Boolean);
      routes.push({
        file, method: match[2].toUpperCase(),
        address: (match[1] === "router" ? prefix : "") + match[3],
        handler: match[5], model,
      });
      // Stacked decorators register the same handler under more addresses.
      for (const extra of match[4].matchAll(/@(app|router)\.(get|post|delete|put|patch)\(\s*["']([^"']+)["']/g)) {
        routes.push({ file, method: extra[2].toUpperCase(), address: (extra[1] === "router" ? prefix : "") + extra[3], handler: match[5], model });
      }
    }
  }
  return routes;
}

/** Addresses for which the front layer does not write the owner into the body. */
export function strictBodyPaths(root = ROOT) {
  if (!fs.existsSync(path.join(root, FRONT_OWNER))) return new Set();
  const list = read(root, FRONT_OWNER).match(/STRICT_BODY_PATHS[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/)?.[1] ?? "";
  return new Set([...list.matchAll(/"([^"]+)"/g)].map((item) => item[1]));
}

// ── Comparison ──────────────────────────────────────────────────────────────

export function compareMaxcoreCallers(root = ROOT) {
  const front = frontRoutes(root), engine = engineRoutes(root), ownerless = strictBodyPaths(root);
  const problems = [];
  const report = (kind, where, detail) => problems.push({ kind, where, detail });
  // The front layer also answers its own liveness address outside /api.
  front.push({ file: "health", method: "GET", address: "/healthz", renames: [], defaults: [] });
  const inEngine = (method, address) => engine.find((route) => route.method === method && samePath(route.address, address));

  for (const route of front) {
    if (route.target && !inEngine(route.method, route.target)) {
      report("forwarded-nowhere", route.file, `${route.method} ${route.address} forwards to ${route.target}, which the engine does not have`);
    }
    // The front layer adds the owner's id to every other body on its way through.
    const model = route.target && route.method === "POST" ? inEngine("POST", route.target)?.model : undefined;
    if (model?.strict && !ownerless.has(route.target) && !["user_id", "userId", "owner_id"].every((key) => model.fields.has(key))) {
      report("owner-refused", route.file, `${route.target} refuses the owner fields that the front layer adds (${model.name}); list it in STRICT_BODY_PATHS`);
    }
  }
  const calls = [...appCalls(root), ...browserAddresses(root).map((item) => ({ ...item, browser: true }))];
  for (const call of calls) {
    const where = `${call.file}:${call.line}`;
    const exact = front.find((route) => route.method === call.method && normalizePath(route.address) === normalizePath(call.address));
    const door = exact ?? front.find((route) => route.method === call.method && samePath(route.address, call.address));
    if (!door) {
      report("no-such-address", where, `${call.method} ${call.address} is not served by MaxCore's front layer`);
      continue;
    }
    if (call.method !== "POST" || call.browser || !door.target) continue;
    const model = inEngine("POST", door.target)?.model;
    if (!model) continue;
    const renamed = (key) => door.renames.find(([from]) => from === key)?.[1] ?? key;
    const sent = new Set(call.body.keys.map(renamed));
    const possible = new Set([...sent, ...(call.body.maybe ?? []).map(renamed)]);
    const filled = new Set(door.defaults.map(([key]) => key));
    const known = new Set([...model.fields].flatMap(([key, field]) => [key, field.alias].filter(Boolean)));
    if (!call.body.open) {
      const missing = [...model.fields].filter(([key, field]) =>
        field.required && !sent.has(key) && !(field.alias && sent.has(field.alias)) && !filled.has(key)).map(([key]) => key);
      if (missing.length) report("missing-field", where, `${call.address} needs ${missing.join(", ")} (${model.name})`);
    }
    const allowed = new Set(EXTRA_FIELDS_ALLOWED[call.address]?.fields ?? []);
    const extra = [...possible].filter((key) => !known.has(key) && !SHARED_EXTRAS.has(key) && !allowed.has(key));
    if (extra.length) {
      report(model.strict ? "refused-field" : "ignored-field", where,
        `${call.address} ${model.strict ? "refuses" : "never reads"} ${extra.join(", ")} (${model.name})`);
    }
  }
  return { calls: calls.length, frontRoutes: front.length, engineRoutes: engine.length, problems };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const result = compareMaxcoreCallers();
  if (process.argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else {
    for (const problem of result.problems) console.log(`${problem.kind}  ${problem.where}\n    ${problem.detail}`);
    console.log(`${result.calls} callers, ${result.frontRoutes} front routes, ${result.engineRoutes} engine routes, ${result.problems.length} mismatches`);
  }
  process.exitCode = result.problems.length ? 1 : 0;
}
