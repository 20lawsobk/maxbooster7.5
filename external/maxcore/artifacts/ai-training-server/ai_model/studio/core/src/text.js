// TEXT. The model writes every piece word by word; the topic, name, greeting and link are put in where it left a place for them.
// Longer kinds are built from shorter ones: an article is a title, an opening, points and a close; lyrics are a hook and two verses.
import { write } from './model.js';
import { toText } from './words.js';
import { dice } from './rand.js';

export const KINDS = ['caption', 'hook', 'post', 'ad', 'product', 'email', 'title', 'open', 'point', 'close', 'story', 'script', 'slogan', 'bio', 'poem', 'article', 'lyrics', 'songverse', 'songhook', 'cta'];
const ONE_LINE = new Set(['title', 'slogan', 'cta']);
const NEEDS_TOPIC = new Set(['caption', 'ad', 'product', 'email', 'title', 'slogan']);
const LEN = { title: 20, slogan: 24, cta: 24, hook: 40, open: 50, close: 50, point: 70, caption: 70, post: 70, bio: 70, ad: 90, product: 90, poem: 90, story: 110, script: 110, email: 120, songhook: 70, songverse: 120 };
// Words only: no music, picture or film tokens, no heads.
const wordy = (t) => t === '<e>' || /^\{[TNGLK]\}$/.test(t) || (!/^[<@#~%&*$^+]/.test(t) && !/^[a-z]+\d+$/i.test(t) && !/^[KSCHOPR]\d+$/.test(t) && t !== '|');

// The same few thousand words are asked about at every step, so each answer is kept.
const answers = new Map(), isWord = (t) => { let a = answers.get(t); if (a === undefined) answers.set(t, (a = wordy(t))); return a; };
function fill(text, s) {
  const lines = text.split('\n').filter((l) => s.link || !l.includes('{L}')).map((l) => (s.link ? l : l.replace(/\s*\{L\}/g, '')));
  return lines.join('\n').replace(/\{T\}/g, s.topic || 'this').replace(/\{N\}/g, s.name || 'the team').replace(/\{G\}/g, s.greeting || 'there').replace(/\{L\}/g, s.link || '').replace(/\{K\}/g, s.keyword || s.topic || 'it').replace(/[ \t]+([.,!?:;])/g, '$1').replace(/\n{3,}/g, '\n\n').trim();
}

// One piece of one kind. Tries a few times when a kind should name the topic and the model left no place for it.
function one(M, seed, kind, s, field) {
  const tone = s.tone || 'plain', head = ['<s>', 'text', '@' + kind, '#' + (kind.startsWith('song') ? 'music' : field), '~' + tone];
  let best = null;
  for (let k = 0; k < 8; k++) {
    const toks = write(M, head, dice(seed + ':' + kind + (k ? '.' + k : '')), { allow: ONE_LINE.has(kind) ? (t) => t !== '¶' && isWord(t) : isWord, heat: s.heat ?? 0.85, max: LEN[kind] || 90 });
    const t = toText(toks); if (!best) best = t;
    if (!NEEDS_TOPIC.has(kind) || !s.topic || /\{T\}/.test(t)) return fill(t, s);
  }
  const t = fill(best, s); return kind === 'title' || kind === 'slogan' ? `${s.topic}: ${t}` : `${s.topic}. ${t}`;
}

export function compose(M, seed, s = {}) {
  const kind = s.kind || 'caption', field = s.field || 'life', at = (k, i = '') => one(M, seed + i, k, s, field);
  let text;
  if (kind === 'article') {
    const title = (s.title || at('title')).replace(/[.!]+$/, ''), points = [1, 2, 3].map((i) => at('point', '#' + i));
    text = `# ${title}\n\n${at('open')}\n\n${points.join('\n\n')}\n\n${at('close')}`;
  } else if (kind === 'lyrics') text = `[Hook]\n${at('songhook')}\n\n[Verse 1]\n${at('songverse', '#1')}\n\n[Hook]\n${at('songhook')}\n\n[Verse 2]\n${at('songverse', '#2')}`;
  else text = at(kind);
  return { text, kind, field, tone: s.tone || 'plain', words: text.split(/\s+/).filter(Boolean).length };
}
