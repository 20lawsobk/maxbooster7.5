// Turns type checking back on in every file that already passes it.
// Removing the switch from one file only reveals that file's own errors, so one
// compile finds the failures; a second proves the result.
import fs from "node:fs";
import path from "node:path";

const SWITCH = /^[ \t]*(?:\/\/|\/\*)[ \t]*@ts-nocheck\b[^\n]*(?:\r?\n|$)/m;

/** compile() returns the compiler's text output, or throws if it could not run. */
export async function unlockTypes({ root, files, compile }) {
  const originals = new Map();
  const restore = (list) => { for (const file of list) fs.writeFileSync(path.join(root, file), originals.get(file)); };
  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    if (!SWITCH.test(text)) continue;
    originals.set(file, text);
  }
  let open = [...originals.keys()];
  try {
    for (const file of open) fs.writeFileSync(path.join(root, file), originals.get(file).replace(SWITCH, ""));
    for (let round = 0; round < 4; round++) {
      const output = await compile();
      const failing = new Set([...output.matchAll(/^(.+?)\(\d+,\d+\): error TS\d+/gm)].map((match) => match[1].replaceAll("\\", "/")));
      if (!failing.size && /error TS\d+/.test(output)) throw new Error("The type checker reported a problem that belongs to no file");
      const close = open.filter((file) => failing.has(file));
      if (!close.length) {
        if (failing.size) throw new Error(`${failing.size} file(s) that were already checked have type errors; fix those first`);
        return { unlocked: open, stillOff: [...originals.keys()].filter((file) => !open.includes(file)) };
      }
      restore(close);
      open = open.filter((file) => !failing.has(file));
    }
    throw new Error("The type check did not settle");
  } catch (error) {
    restore(originals.keys());
    throw error;
  }
}
