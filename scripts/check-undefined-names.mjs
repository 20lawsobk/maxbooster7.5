#!/usr/bin/env node
/**
 * Fails when source code uses a name that does not exist, or uses a block-scoped
 * variable before it is declared. Both throw ReferenceError at runtime.
 *
 * `npm run check` cannot see these in files marked `// @ts-nocheck`, so this
 * check reads every file with that directive neutralised in memory. Ordinary
 * type errors in those files are deliberately not reported.
 *
 * Usage: node scripts/check-undefined-names.mjs [server|client ...]
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const RUNTIME_ERRORS = new Set([
  2304, // Cannot find name
  2552, // Cannot find name; did you mean
  18004, // No value exists for shorthand property
  2448, // Block-scoped variable used before its declaration
]);

export function neutralizeNoCheck(text) {
  // Same length, so reported line and column numbers stay correct.
  return text.replace(/@ts-nocheck/g, "ts--nocheck");
}

export function findUndefinedNames({ rootNames, options, host }) {
  const readFile = host.readFile.bind(host);
  host.getSourceFile = (fileName, languageVersion) => {
    const text = readFile(fileName);
    if (text === undefined) return undefined;
    const ours = !fileName.includes("/node_modules/");
    return ts.createSourceFile(
      fileName,
      ours ? neutralizeNoCheck(text) : text,
      languageVersion,
      true,
    );
  };
  const program = ts.createProgram({ rootNames, options, host });
  const problems = [];
  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile || file.fileName.includes("/node_modules/")) continue;
    for (const diagnostic of program.getSemanticDiagnostics(file)) {
      if (!RUNTIME_ERRORS.has(diagnostic.code)) continue;
      const { line, character } = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
      problems.push({
        file: file.fileName,
        line: line + 1,
        column: character + 1,
        code: diagnostic.code,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
      });
    }
  }
  return { problems, fileCount: program.getSourceFiles().length };
}

function run(root, projects) {
  let failures = 0;
  for (const project of projects) {
    const configPath = path.join(root, `tsconfig.${project}.json`);
    const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
    if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, " "));
    const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root);
    const options = {
      ...parsed.options,
      noEmit: true,
      incremental: false,
      tsBuildInfoFile: undefined,
      // Reported by `npm run check`; irrelevant to undefined names.
      noUnusedLocals: false,
      noUnusedParameters: false,
    };
    const { problems, fileCount } = findUndefinedNames({
      rootNames: parsed.fileNames,
      options,
      host: ts.createCompilerHost(options, true),
    });
    for (const p of problems) {
      console.error(
        `${path.relative(root, p.file)}:${p.line}:${p.column} TS${p.code} ${p.message}`,
      );
    }
    console.log(`[undefined-names] ${project}: ${problems.length} problem(s) in ${fileCount} files`);
    failures += problems.length;
  }
  return failures;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const requested = process.argv.slice(2);
  process.exitCode = run(root, requested.length ? requested : ["server", "client"]) ? 1 : 0;
}
