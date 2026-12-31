// TEXT. The model writes every piece word by word; the topic, name, greeting and link are put in where it left a place for them.
// Longer kinds are built from shorter ones: an article is a title, an opening, points and a close; lyrics are a hook and two verses.
import { write } from './model.js';
import { toText } from './words.js';
import { dice } from './rand.js';
import { groupOf, goalOf, toneOf, ROOM, fit } from './shell.js';

export const KINDS = ['caption', 'hook', 'post', 'ad', 'product', 'email', 'title', 'open', 'point', 'close', 'story', 'script', 'slogan', 'bio', 'poem', 'headline', 'cta', 'linkedin', 'tiktok', 'youtube', 'release', 'pitch', 'sms', 'promo', 'visual', 'article', 'lyrics', 'songverse', 'songhook'];
const ONE_LINE = new Set(['title', 'slogan', 'headline', 'cta', 'sms', 'visual']);
const NEEDS_TOPIC = new Set(['caption', 'ad', 'product', 'email', 'title', 'slogan', 'linkedin', 'tiktok', 'youtube', 'release', 'pitch', 'sms']);
const LEN = { title: 20, slogan: 24, hook: 40, open: 50, close: 50, point: 70, caption: 70, post: 70, bio: 70, ad: 90, product: 90, poem: 90, story: 110, script: 110, email: 120, songhook: 70, songverse: 120, headline: 20, cta: 16, linkedin: 110, tiktok: 70, youtube: 90, release: 80, pitch: 110, sms: 30 };
// Words only: no music, picture or film tokens, no heads.
const wordy = (t) => t === '<e>' || /^\{[TNGLKOFD]\}$/.test(t) || (!/^[<@#~%&*$^+=]/.test(t) && !t.includes('_') && !/^!\w/.test(t) && !/^[a-z]+\d/i.test(t) && t !== '|');
// The same few thousand words are asked about at every step, so each answer is kept.
const answers = new Map(), isWord = (t) => { let a = answers.get(t); if (a === undefined) answers.set(t, (a = wordy(t))); return a; };

// What only the advertiser can say: an offer, a fact, an end date. It goes in letter for letter.
const given = (s, k) => String({ O: s.offer, F: s.fact, D: s.until }[k] || '').trim().replace(/[.\s]+$/, ''), cap = (t) => t.replace(/^\p{Ll}/u, (c) => c.toUpperCase());
function fill(text, s) {
  const lines = text.split('\n').filter((l) => s.link || !l.includes('{L}')).map((l) => (s.link ? l : l.replace(/\s*\{L\}/g, '')));
  // A name or a title stays exactly as it was written. Only a subject taken from a sentence ("a new single") gets a capital where a sentence begins.
  const T = s.topic || 'this', plain = !s.exact;
  return lines.join('\n').replace(/(^|[.!?]\s+|\n)\{T\}/g, (_, a) => a + (plain ? T[0].toUpperCase() + T.slice(1) : T)).replace(/\{T\}/g, T).replace(/\{N\}/g, s.name || 'the team').replace(/\{G\}/g, s.greeting || 'there').replace(/\{L\}/g, s.link || '').replace(/\{K\}/g, s.keyword || s.topic || 'it').replace(/(^|[.!?:]\s+|\n)\{([OFD])\}/g, (_, a, k) => a + cap(given(s, k))).replace(/\{([OFD])\}/g, (_, k) => given(s, k)).replace(/([.!?])\.(?=\s|$)/g, '$1').replace(/[ \t]+([.,!?:;])/g, '$1').replace(/\n{3,}/g, '\n\n').replace(/([a-z]\.m\.)\.(?!\.)/g, '$1').trim();
}

// One piece of one kind. Tries a few times when a kind should name the topic and the model left no place for it.
function one(M, seed, kind, s, field) {
  const tone = s.tone || 'plain', head = ['<s>', 'text', '@' + kind, '#' + (kind.startsWith('song') ? 'music' : field), '~' + tone];
  let best = null;
  for (let k = 0; k < 8; k++) {
    const toks = write(M, head, dice(seed + ':' + kind + (k ? '.' + k : '')), { allow: ONE_LINE.has(kind) ? (t) => t !== '¶' && isWord(t) : isWord, heat: s.heat ?? 0.85, max: LEN[kind] || 90, ban: s.ban || [], boost: s.boost || [] });
    const t = toText(toks); if (!best) best = t;
    if (!NEEDS_TOPIC.has(kind) || !s.topic || /\{T\}/.test(t)) return fill(t, s);
  }
  const t = fill(best, s); return kind === 'title' || kind === 'slogan' ? `${s.topic}: ${t}` : `${s.topic}. ${t}`;
}

// A whole post script in one go: hook, body and call to action that belong together, for a platform, a goal and a tone.
// Up to five are written; the first that holds together wins, otherwise the one with the fewest faults.
// s.judge(p) may mend a try or refuse it (MaxCore refuses what the customer never said), s.tries allows more than five.
const words = (t) => t.split(/\s+/).filter(Boolean).length;
function faults(p, s) { let n = 0; const [h, b, c] = [p.hook, p.body, p.cta]; if (words(h) < 4 || h.length < 14 || words(h) > 30) n += 2; if (words(b) < 9 || words(b) > 85) n += 2; if (words(c) < 3 || c.length < 14 || words(c) > 22) n += 2; const w = (h + ' ' + b + ' ' + c).toLowerCase().replace(/[^\p{L}\p{N}' ]/gu, ' ').split(/\s+/), seen = {}; for (let i = 0; i + 2 < w.length; i++) { const k = w.slice(i, i + 3).join(' '); seen[k] = (seen[k] || 0) + 1; if (seen[k] > 1) n += 1; } if (s.topic && !(h + b + c).toLowerCase().includes(String(s.topic).toLowerCase())) n += 2; if (!/[.!?]$/.test(h) || !/[.!?]$/.test(b) || !/[.!?]$/.test(c)) n += 1; return n; }
// A sentence with a word the model itself found very unlikely is a slip, not writing: it is left out of the body,
// and in the opening or the request it spoils the whole try. Measured on 2,000 sentences: about one in a thousand.
const unsure = (low, mean) => low < 1e-3 || (low < 1e-2 && mean < -0.95);
function sure(toks, odds) {
  const lines = [[]], out = []; let cur = [], low = 1, sum = 0;
  const close = () => { if (cur.length) lines[lines.length - 1].push({ toks: cur, unsure: unsure(low, sum / cur.length) }); cur = []; low = 1; sum = 0; };
  toks.forEach((t, k) => { if (t === '¶') { close(); lines.push([]); return; } cur.push(t); low = Math.min(low, odds[k] ?? 1); sum += Math.log(Math.max(1e-12, odds[k] ?? 1)); if (/^[.!?]$/.test(t)) close(); });
  close();
  const full = lines.filter((l) => l.length);
  if (full.length < 3 || full[0].some((x) => x.unsure) || full[full.length - 1].some((x) => x.unsure)) return null;
  full.forEach((l, i) => { let gone = false; const keep = i === 0 || i === full.length - 1 ? l : l.filter((x) => { const k = !x.unsure && !(gone && /^(?:that|then|now)$/i.test(x.toks[0])); gone = !k; return k; }); if (!keep.length) return; if (out.length) out.push('¶'); for (const x of keep) out.push(...x.toks); });
  return out;
}
// A post of a campaign knows its stage and the stage of the post before it (lessons/chain.txt). A model that never learned campaigns writes a plain script.
const knows = (M, t) => (M.known || (M.known = new Set(M.vocab))).has(t);
const chained = (M, s) => Boolean(s.stage) && knows(M, '^' + s.stage) && knows(M, '<' + (s.after || 'none'));
export function script(M, seed, s = {}) {
  const group = groupOf(s.platform), goal = goalOf(s.goal), tone = ['plain', 'loud', 'calm', 'funny', 'formal'].includes(s.tone) ? s.tone : toneOf(s.tone), field = s.field || 'sound', head = chained(M, s) ? ['<s>', 'text', '@chain', '#' + field, '~' + tone, '^' + s.stage, '<' + (s.after || 'none')] : ['<s>', 'text', '@promo', '#' + field, '~' + tone, '+' + group, '!' + goal]; let best = null, low = 1e9;
  for (let k = 0; k < (s.tries || 5); k++) {
    const odds = [], toks = sure(write(M, head, dice(seed + ':promo' + (k ? '.' + k : '')), { allow: isWord, heat: s.heat ?? 0.7, max: 110, ban: s.ban || [], boost: s.boost || [], odds }), odds); if (!toks) continue;
    const raw = toText(toks).split('\n').map((x) => x.trim()).filter(Boolean); if (raw.length < 3) continue;
    const p = { hook: fill(raw[0], s), body: fill(raw.slice(1, -1).join(' '), s), cta: fill(raw[raw.length - 1], s) }; if (s.judge && !s.judge(p)) continue; const n = faults(p, s); if (n < low) { low = n; best = p; } if (!n) break;
  }
  if (!best) throw new Error('The model did not finish a script.');
  const room = s.max || ROOM[String(s.platform || '').toLowerCase()]; if (room && best.hook.length + best.body.length + best.cta.length + 4 > room) best.body = fit(best.body, Math.max(40, room - best.hook.length - best.cta.length - 4));
  const caption = [best.hook, best.body, best.cta].join('\n\n'); return { ...best, caption, characters: caption.length, platform_group: group, goal, tone, field };
}

// One ad on one angle: a headline, an opening, the reason and the ask.
export const ANGLES = ['problem', 'contrast', 'curious', 'identity', 'demo', 'story', 'doubt', 'direct', 'offer', 'proof', 'clock'], NEED = { offer: 'O', proof: 'F', clock: 'D' };
export function paid(M, seed, s = {}) {
  const group = groupOf(s.platform), goal = goalOf(s.goal), tone = ['plain', 'loud', 'calm', 'funny', 'formal'].includes(s.tone) ? s.tone : toneOf(s.tone), field = s.field || 'sound', head = ['<s>', 'text', '@paid', '#' + field, '~' + tone, '+' + group, '!' + goal, '^' + s.angle], bad = Object.entries(NEED).filter(([a]) => a !== s.angle).map(([, k]) => `{${k}}`); let best = null, low = 99, trace = null; const mark = M.trace?.length;
  for (let k = 0; k < (s.tries || (['sound', 'music'].includes(field) ? 6 : 14)); k++) { if (M.trace && mark !== undefined) M.trace.length = mark; const raw = toText(write(M, head, dice(seed + ':paid' + (k ? '.' + k : '')), { allow: isWord, heat: s.heat ?? 0.75, max: 116, ban: [...(s.ban || []), ...bad], boost: s.boost || [] })).split('\n').map((x) => x.trim()).filter(Boolean); if (raw.length < 4) continue; const p = Object.fromEntries(Object.entries({ headline: fill(raw[0], s).replace(/\.$/, ''), hook: fill(raw[1], s), body: fill(raw.slice(2, -1).join(' '), s), cta: fill(raw[raw.length - 1], s) }).map(([a, t]) => [a, t.replace(/\b([Aa]) (?=[aeio][a-z])(?!one\b)/g, '$1n ')])); if (s.judge && !s.judge(p)) continue; let n = faults(p, { ...s, topic: undefined }); if (s.topic && !(p.headline + p.hook + p.body).toLowerCase().includes(String(s.topic).toLowerCase())) n += 3; if (p.headline.length > 40) n += 1; if (NEED[s.angle] && !raw.join(' ').includes(`{${NEED[s.angle]}}`)) n += 3; if (p.hook.length > 90) n += 1; if (!['sound', 'music'].includes(field) && /\b(?:listen|hear|sound on|volume|louder|headphones|turn(?:ed)? (?:it )?up|press play|and play this|scales of|five seconds of)\b/i.test(`${p.headline} ${p.hook} ${p.body} ${p.cta}`)) n += 3; if (n < low) { low = n; best = p; trace = M.trace?.slice(mark); } if (!n) break; }
  if (!best) throw new Error('The model did not finish an ad.'); if (M.trace && trace) { M.trace.length = mark; M.trace.push(...trace); }
  return { angle: s.angle, ...best, text: [best.hook, best.body, best.cta].join('\n\n'), platform_group: group, goal, tone, field };
}

// The words of a finished film: an opening, a few reasons and one ask, each a whole line (lessons/spots.txt).
export const SPOTS = ['release', 'beats', 'service', 'show', 'goods', 'food', 'app', 'learn', 'brand'];
export const writesSpots = (M) => knows(M, '@spot');
export function spot(M, seed, s = {}) {
  const tone = ['plain', 'loud', 'calm', 'funny', 'formal'].includes(s.tone) ? s.tone : toneOf(s.tone), odds = [], toks = sure(write(M, ['<s>', 'text', '@spot', '^' + s.kind, '~' + tone], dice(seed + ':spot'), { allow: isWord, heat: s.heat ?? 0.85, max: 112, ban: s.ban || [], boost: s.boost || [], odds }), odds); if (!toks) return null;
  const l = [...new Set(toText(toks).split('\n').map((x) => fill(x.trim(), s)).filter(Boolean))]; /* a line said twice is said once */ if (l.length < 4 || !l.every((x) => /[.!?]$/.test(x))) return null; return { hook: l[0], lines: l.slice(1, -1), body: l.slice(1, -1).join(' '), cta: l[l.length - 1], tone, kind: s.kind, field: 'spot' };
}

export function compose(M, seed, s = {}) {
  const kind = s.kind || 'caption', field = s.field || 'life', at = (k, i = '') => one(M, seed + i, k, s, field);
  let text;
  if (kind === 'article') {
    const title = (s.title || at('title')).replace(/[.!]+$/, ''), points = [1, 2, 3].map((i) => at('point', '#' + i));
    text = `# ${title}\n\n${at('open')}\n\n${points.join('\n\n')}\n\n${at('close')}`;
  } else if (kind === 'lyrics') text = `[Hook]\n${at('songhook')}\n\n[Verse 1]\n${at('songverse', '#1')}\n\n[Hook]\n${at('songhook')}\n\n[Verse 2]\n${at('songverse', '#2')}`;
  else if (kind === 'promo') text = script(M, seed, s).caption;
  else text = at(kind);
  return { text, kind, field, tone: s.tone || 'plain', words: text.split(/\s+/).filter(Boolean).length };
}
