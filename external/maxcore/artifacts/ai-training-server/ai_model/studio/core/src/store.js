// THE STORE. Small collections kept as JSON files (artists, campaigns, ad results, feedback, jobs). Written to a new file first, then swapped in.
import fs from 'fs'; import path from 'path';
export function openStore(dir) {
  fs.mkdirSync(dir, { recursive: true }); const all = new Map(), timers = new Map();
  const file = (n) => path.join(dir, n + '.json');
  const save = (n) => { clearTimeout(timers.get(n)); timers.delete(n); const f = file(n), t = f + '.new'; fs.writeFileSync(t, JSON.stringify(all.get(n))); fs.renameSync(t, f); };
  const get = (n) => { if (!all.has(n)) { let v = {}; try { v = JSON.parse(fs.readFileSync(file(n), 'utf8')); } catch (e) { if (e.code !== 'ENOENT') fs.renameSync(file(n), file(n) + '.damaged-' + Date.now()); } all.set(n, v); } return all.get(n); };
  // change(name, fn): fn edits the collection; the file follows within a quarter of a second.
  const change = (n, fn) => { const v = get(n), out = fn(v); if (!timers.has(n)) timers.set(n, setTimeout(() => save(n), 250)); return out; };
  return { get, change, flush: () => { for (const n of [...timers.keys()]) save(n); } };
}
