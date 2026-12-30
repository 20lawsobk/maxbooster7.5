// Text in, tokens out, and back again. Small letters inside, capitals come back where a sentence begins.
const KEEP = new Set(['I', "I'm", "I'd", "I'll", 'DJs', 'Friday', 'Monday', 'Sunday', 'Sundays', 'July', 'Mars', 'HOOK', 'SHOW', 'SAY', 'END', 'POV']);
const PIECE = /\{[A-Z]\}|a\.m\.|[A-Za-z0-9]+(?:['-][A-Za-z0-9]+)*|\n|[.,!?:;"]/g;
export function toTokens(text) { const out = []; let start = true; for (const m of text.matchAll(PIECE)) { let w = m[0]; if (/^[A-Z]/.test(w) && start && !KEEP.has(w)) w = w[0].toLowerCase() + w.slice(1); out.push(w === '\n' ? '¶' : w); start = /^[.!?\n"]$/.test(w) || w === ':'; } return out; }
const big = (w) => w.replace(/^[a-z]/, (c) => c.toUpperCase());
export function toText(tokens) {
  let s = '', start = true, open = false; for (const [i, w] of tokens.entries()) {
    if (w === '¶') { s = s.trimEnd() + '\n'; start = true; continue; } if (w === '"') { s += open ? '"' : (s && !/\s$/.test(s) ? ' ' : '') + '"'; open = !open; if (open) start = true; continue; }
    if (/^[.,!?:;]$/.test(w)) { s = s.trimEnd() + w; if (/[.!?]/.test(w)) start = true; else if (w === ':' && /^(?:HOOK|SAY|SHOW|END|subject|Subject)$/.test(tokens[i - 1] || '')) start = true; continue; }
    s += (s && !/[\s"]$/.test(s) ? ' ' : s.endsWith('"') && !open ? ' ' : '') + (start ? big(w) : w); start = false; }
  return s.replace(/[ \t]+\n/g, '\n').trim();
}
