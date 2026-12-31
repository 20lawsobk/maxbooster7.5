// A SCRIPT OUT OF YOUR NOTES. The model writes the lines of a promo itself, but it knows nothing of the world and invents no fact. For
// any other subject you give it what is true (a list of points, a rough paragraph, headings if you like) and it makes the script of
// that: each point a line that can be spoken, shorthand written out, long sentences cut where they breathe, said twice only once, and,
// when the film is short, the points that carry most kept in your order and the rest named as left out. It adds no word of its own
// beyond what the shorthand stands for.
const WORDS = [[/\s&\s/g, ' and '], [/\bw\/o\b/gi, 'without'], [/\bw\/(?=\s|\w)/gi, 'with '], [/\bb\/c\b/gi, 'because'], [/\be\.g\.,?/gi, 'for example'], [/\bi\.e\.,?/gi, 'that is'], [/\betc\.?(?=\s|$|[,;)])/gi, 'and so on'], [/\bapprox\.?\s/gi, 'about '], [/(^|\s)~\s?(?=\d)/g, '$1about '], [/\bvs\.?(?=\s)/gi, 'versus'], [/\s@\s/g, ' at '], [/\s\+\s/g, ' plus '], [/\s=\s/g, ' is '], [/\s(?:->|=>|→)\s/g, ', then '], [/\bca?\.\s(?=\d)/gi, 'about '], [/\bno\.\s?(?=\d)/gi, 'number '], [/(\d)\s?-\s?(\d)/g, '$1 to $2'], [/(\d)\s?[–—]\s?(\d)/g, '$1 to $2'], [/(\d)\s?km\/h\b/g, '$1 kilometres per hour'], [/(\d)\s?mph\b/g, '$1 miles per hour'], [/(\d|\bsquare)\s?km\b/g, '$1 kilometres'], [/(\d)\s?kg\b/g, '$1 kilograms'], [/(\d)\s?cm\b/g, '$1 centimetres'], [/(\d)\s?mm\b/g, '$1 millimetres']];
/** The words that writing shorthand out may add. Nothing else in a script made here is new. */
export const WRITTEN_OUT = ['and', 'without', 'with', 'because', 'for', 'example', 'that', 'is', 'so', 'on', 'about', 'versus', 'at', 'plus', 'then', 'number', 'to', 'kilometres', 'kilograms', 'centimetres', 'millimetres', 'miles', 'per', 'hour'];
const ABBR = /\b(?:Mr|Mrs|Ms|Dr|St|Jr|Sr|Prof|Inc|Ltd|Co|vs|No|approx|ca|c|e\.g|i\.e|U\.S|U\.K|a\.m|p\.m|B\.C|A\.D)\.$/i, count = (t) => (String(t).match(/[\p{L}\p{N}][\p{L}\p{N}'’%.-]*/gu) || []).length;
const tidy = (t) => { let x = String(t).replace(/https?:\/\/\S+|www\.\S+/gi, ' ').replace(/[*_`]+/g, '').replace(/\s*\(([^()]{1,80})\)/g, ', $1,').replace(/\s+/g, ' ').trim(); for (const [re, to] of WORDS) x = x.replace(re, to); x = x.replace(/^([^:–—-]{2,40}?)\s+[–—-]\s+(?=\S)/, '$1: ').replace(/\s+[–—]\s+/g, ', ').replace(/,\s*,/g, ',').replace(/,\s*([.!?])/g, '$1').replace(/\s+([,.;:!?])/g, '$1').replace(/\s+/g, ' ').trim().replace(/[,;:]+$/, ''); if (!x) return ''; x = x[0].toUpperCase() + x.slice(1); return /[.!?]["”']?$/.test(x) ? x : x + '.'; };
// Sentences of a line, not cut at "e.g.", "Dr." or "3.5".
function sentences(t) { const out = []; let from = 0; const re = /[.!?]+["”']?(?=\s+["“]?[\p{Lu}\p{N}])/gu; for (let m; (m = re.exec(t)); ) { const upTo = t.slice(from, m.index + m[0].length); if (ABBR.test(upTo.trimEnd()) || /\d\.$/.test(upTo) && /^\s*\d/.test(t.slice(m.index + m[0].length))) continue; out.push(upTo.trim()); from = m.index + m[0].length; } const rest = t.slice(from).trim(); if (rest) out.push(rest); return out; }
// A sentence too long to say in one breath, cut at a semicolon or before "and" or "but" when both halves can stand.
function breathe(t, most = 26) { if (count(t) <= most) return [t]; const cuts = [...t.matchAll(/;\s+|,\s+(?=(?:and|but|so|while|because)\s)/gi)].map((m) => [m.index, m.index + m[0].length]), mid = t.length / 2; let best = null; for (const [a, z] of cuts) { const l = t.slice(0, a), r = t.slice(z); if (count(l) >= 5 && count(r) >= 5 && (!best || Math.abs(a - mid) < Math.abs(best[0] - mid))) best = [a, z]; } if (!best) return [t]; const l = tidy(t.slice(0, best[0])), r = tidy(t.slice(best[1])); return [...breathe(l, most), ...breathe(r, most)]; }
const weight = (it, i, all) => { const t = it.text, n = count(t); let s = 0; if (i === 0) s += 3; if (it.first) s += 2; if (/\d/.test(t)) s += 2; s += Math.min(2, (t.slice(1).match(/\b\p{Lu}[\p{L}'’-]+/gu) || []).length); if (n >= 6 && n <= 18) s += 1; if (n > 26) s -= 2; if (/^(?:It|This|That|They|These|Those|He|She|And|But|So|Then|Also)\b/.test(t) && i > 0) s -= 3; return s + (all - i) / (all * 100); };

/**
 * notes: text or a list of points; headings are lines that begin with # or short lines that end in a colon.
 * { seconds } of a short film sets how many words fit; without it everything is used (a long script keeps its headings).
 * -> { script: [lines] | "# heading\n…", told: { points, lines, words, left_out: [texts], long, headings } }
 */
export function scriptFrom(notes, { seconds, words } = {}) {
  const raw = (Array.isArray(notes) ? notes.map((x) => String(x ?? '')).join('\n') : String(notes ?? '')).slice(0, 40000), items = [], seen = new Set(); let head = null, first = true, links = 0;
  for (const line0 of raw.split(/\r?\n/)) {
    const line = line0.trim(); if (!line) continue; links += (line.match(/https?:\/\/\S+|www\.\S+/gi) || []).length;
    const h = line.match(/^#{1,3}\s+(.+)$/) || (line.length <= 60 && /^[^.!?;,]{2,58}:$/.test(line) && [null, line.slice(0, -1)]); if (h) { head = tidy(h[1]).replace(/[.!?]$/, ''); first = true; continue; }
    if (/https?:\/\/\S+|www\.\S+/i.test(line) && count(line.replace(/https?:\/\/\S+|www\.\S+/gi, ' ')) <= 4) continue; /* a line that only points at a link */
    for (const s of sentences(line.replace(/^(?:[-*•–·▪◦]+|\d{1,2}[.)]|\[[ x]?\])\s+/i, ''))) for (const t of breathe(tidy(s))) { const key = t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim(); if (!key || count(t) < 2 || seen.has(key)) continue; seen.add(key); items.push({ text: t, head, first }); first = false; }
  }
  if (!items.length) { const e = new Error('Notes need at least one point that can be said: a sentence, or a list of them.'); e.status = 400; throw e; }
  const total = items.reduce((s, it) => s + count(it.text), 0), heads = [...new Set(items.map((it) => it.head).filter(Boolean))], short = Number(seconds) > 0 && Number(seconds) <= 75, room = Number(words) > 0 ? Math.round(Number(words)) : short ? Math.max(6, Math.round((Number(seconds) - 1.6) * 2.45)) : Infinity;
  let kept = items; if (total > room || (short && items.length > 12)) { const order = items.map((it, i) => [weight(it, i, items.length), i]).sort((a, b) => b[0] - a[0]), take = new Set(); let used = 0; for (const [, i] of order) { const n = count(items[i].text); if (take.size < 12 && used + n <= room) { take.add(i); used += n; } } if (!take.size) take.add(0); kept = items.filter((_, i) => take.has(i)); }
  const left = items.filter((it) => !kept.includes(it)).map((it) => it.text), long = !short && (total > 150 || heads.length > 1);
  const script = long ? (() => { const out = []; let at = null; for (const it of kept) { if (it.head !== at && it.head) out.push((out.length ? '\n' : '') + '# ' + it.head); else if (it.head !== at && out.length) out.push(''); at = it.head; out.push(it.text); } return out.join('\n'); })() : kept.map((it) => it.text.slice(0, 220));
  return { script, told: { points: items.length, lines: kept.length, words: kept.reduce((s, it) => s + count(it.text), 0), left_out: left.slice(0, 60), ...(links ? { links_left_out: links } : {}), long, headings: heads } };
}
