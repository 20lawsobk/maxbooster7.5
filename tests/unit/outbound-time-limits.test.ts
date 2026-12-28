import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const server = path.resolve(process.cwd(), "server");
const sources = (folder: string): string[] => fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(folder, entry.name);
  if (entry.isDirectory()) return ["node_modules", "__tests__", "tests"].includes(entry.name) ? [] : sources(full);
  return /\.ts$/.test(entry.name) && !/\.(?:test|d)\.ts$/.test(entry.name) ? [full] : [];
});

describe("outside services", () => {
  it("can never keep a request waiting for ever", () => {
    const unlimited: string[] = [];
    for (const file of sources(server)) {
      const text = fs.readFileSync(file, "utf8");
      if (!text.includes("fetch(")) continue;
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && /^(?:globalThis\.)?fetch$/.test(node.expression.getText())) {
          let options = node.arguments[1]?.getText() ?? "";
          // `fetch(url, options)`: look at where the options are made.
          if (/^\w+$/.test(options)) options = text.match(new RegExp(`${options}\\b[^=\\n]*=\\s*\\{[^;]*;`))?.[0] ?? options;
          if (!/signal|\.\.\./.test(options)) {
            unlimited.push(`${path.relative(server, file)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(unlimited, "add signal: AbortSignal.timeout(ms)").toEqual([]);
  });
});
