// MORE STYLES, AND BARS THAT ARE NOT FOUR-FOUR. The model was taught thirteen styles. Each style here stands on one of those for what
// the model writes (the chords and the tune), and brings what makes it itself: its beat, its bass line, its instruments, its tempo. A
// beat here is written by rule, the way a drummer knows what a bossa or a one-drop is; the dice only choose between its variations.
// Nothing here was learned from anybody's recordings.
import { KIT, METRES } from './sound.js';

// A beat in short: "K:0,10 S:4,12 H:0-14/2" is kicks on steps 0 and 10, snares on 4 and 12, hats on every second step from 0 to 14.
// K kick, S snare, C clap, H hat, O open hat, R hat roll, P percussion, X crash, M rim, T low tom, U high tom, D ride, B cowbell, G conga, V clave, A shaker.
export const beat = (text) => { const out = []; for (const part of String(text).trim().split(/\s+/).filter(Boolean)) { const [k, list] = part.split(':'); for (const x of list.split(',')) { const m = x.match(/^(\d+)-(\d+)\/(\d+)$/); if (m) for (let s = +m[1]; s <= +m[2]; s += +m[3]) out.push(k + s); else out.push(k + +x); } } return out; };
const two = (a, b) => [beat(a), beat(b ?? a)];
// Bass lines by rule: [step, half steps above the root, length in sixteenths]. Only tones that fit a major and a minor chord alike.
const LINES = {
  walk: [[[0, 0, 4], [4, 7, 4], [8, 12, 4], [12, 10, 4]], [[0, 0, 4], [4, 5, 4], [8, 7, 4], [12, 11, 4]]],
  octaves: [[[0, 0, 2], [2, 12, 2], [4, 0, 2], [6, 12, 2], [8, 0, 2], [10, 12, 2], [12, 0, 2], [14, 12, 2]], [[0, 0, 2], [2, 12, 2], [4, 0, 2], [6, 12, 2], [8, 0, 2], [10, 12, 2], [12, 7, 2], [14, 10, 2]]],
  eighths: [[0, 2, 4, 6, 8, 10, 12, 14].map((s) => [s, 0, 2]), [[0, 0, 2], [2, 0, 2], [4, 0, 2], [6, 0, 2], [8, 0, 2], [10, 0, 2], [12, 7, 2], [14, 7, 2]]],
  offbeat: [[2, 6, 10, 14].map((s) => [s, 0, 2]), [[2, 0, 2], [6, 0, 2], [10, 0, 2], [14, 12, 2]]],
  rolling: [[1, 2, 3, 5, 6, 7, 9, 10, 11, 13, 14, 15].map((s) => [s, 0, 1]), [1, 2, 3, 5, 6, 7, 9, 10, 11, 13, 14, 15].map((s) => [s, s === 15 ? 12 : 0, 1])],
  fifths: [[[0, 0, 4], [8, 7, 4]], [[0, 0, 4], [8, 7, 4], [14, 5, 2]]],
  funk: [[[0, 0, 2], [3, 0, 1], [6, 12, 2], [10, 10, 1], [11, 12, 1], [14, 7, 2]], [[0, 0, 2], [4, 7, 1], [6, 10, 2], [10, 12, 2], [13, 10, 1], [14, 7, 2]]],
  drop: [[[0, 0, 3], [3, 0, 1], [6, 7, 2], [10, 0, 2], [12, 5, 2]], [[0, 0, 2], [4, 7, 2], [6, 5, 2], [10, 0, 3], [14, 7, 2]]],
  tumbao: [[[0, 0, 3], [6, 7, 4], [12, 12, 4]], [[6, 7, 4], [12, 12, 4]]],
  log: [[[0, 0, 3], [6, 0, 2], [10, 12, 2], [14, 7, 2]], [[0, 0, 2], [3, 0, 2], [8, 12, 2], [11, 7, 2], [14, 0, 2]]],
  bossa: [[[0, 0, 6], [6, 7, 2], [8, 0, 6], [14, 7, 2]], [[0, 0, 6], [6, 7, 2], [8, 7, 6], [14, 0, 2]]],
  half: [[[0, 0, 8], [8, 0, 4], [12, 3, 4]], [[0, 0, 6], [6, 7, 2], [8, 0, 8]]],
  breaks: [[[0, 0, 6], [10, 0, 4]], [[0, 0, 4], [6, 7, 2], [10, 0, 6]]],
  long: [[[0, 0, 8], [8, 7, 8]], [[0, 0, 8], [8, 7, 4], [12, 5, 4]]],
};
const E8 = [0, 2, 4, 6, 8, 10, 12, 14], ALL16 = Array.from({ length: 16 }, (_, i) => i);
export const MORE = {
  phonk: { base: 'trap', tempo: [128, 150], kit: { lead: 'cowbell', pad: 'choir', room: 0.22 }, low: two('K:0,10 S:4,12 H:0-14/2', 'K:0,7,10 S:4,12 H:0-14/2'), high: two('K:0,6,10 S:4,12 H:0-14/2 H:3,11 B:2,6,10,14', 'K:0,3,10 S:4,12 R:14 H:0-12/2 B:2,6,11,14') },
  dnb: { base: 'techno', tempo: [168, 176], kit: { kick: 'punch', snare: 'tight', bass: 'sub808', keys: 'pad', lead: 'bell', pad: 'pad', room: 0.25, pump: false, glide: true }, low: two('K:0,10 S:4,12 H:0-14/2', 'K:0,10 S:4,12,15 H:0-14/2'), high: two('K:0,10 S:4,12 H:0-15/1 P:7', 'K:0,6,10 S:4,12,14 H:0-15/1'), bass: 'breaks' },
  dubstep: { base: 'trap', tempo: [136, 142], kit: { snare: 'snare', bass: 'wobble', keys: 'supersaw', lead: 'supersaw', room: 0.3, glide: false }, low: two('K:0 S:8 H:0-12/4', 'K:0,6 S:8 H:0-12/4'), high: two('K:0,10 S:8 H:0-14/2 H:3', 'K:0,3,11 S:8 H:0-12/2 R:14'), bass: 'half' },
  garage: { base: 'house', tempo: [128, 134], kit: { snare: 'tight', keys: 'organ', lead: 'bell', swing: 0.18, room: 0.22, pump: false }, low: two('K:0,10 S:4,12 H:2,6,10,14', 'K:0,11 S:4,12 H:2,6,10,14'), high: two('K:0,10 S:4,12 H:2,6,10,14 A:1,5,9,13 O:7', 'K:0,3,10 S:4,12 H:2,6,10,14 A:1,5,9,13 O:15') },
  jersey: { base: 'trap', tempo: [134, 142], kit: { kick: 'punch', lead: 'pluck', room: 0.2 }, low: two('K:0,4,8,11,14 C:4,12 H:0-14/2'), high: two('K:0,4,8,11,14 C:4,12 H:0-15/1 P:6', 'K:0,4,8,11,14 C:4,12,15 H:0-15/1 P:6,13'), bass: 'offbeat' },
  disco: { base: 'house', tempo: [112, 124], kit: { keys: 'clav', lead: 'strings', pad: 'strings', hits: [2, 6, 10, 14], hold: 1.4, room: 0.28 }, low: two('K:0,4,8,12 C:4,12 H:2,6,10,14'), high: two('K:0,4,8,12 C:4,12 O:2,6,10,14 A:0-15/1', 'K:0,4,8,12 C:4,12 O:2,6,10,14 A:0-15/1 T:13 U:15'), bass: 'octaves' },
  funk: { base: 'boombap', tempo: [96, 114], kit: { snare: 'tight', keys: 'clav', lead: 'brass', pad: 'organ', swing: 0.06, room: 0.18, hits: [0, 3, 6, 9, 11, 14], hold: 1.2, dust: false }, low: two('K:0,10 S:4,12 H:0-14/2', 'K:0,7,10 S:4,12 H:0-14/2'), high: two('K:0,6,10 S:4,12 H:0-15/1 M:7,9', 'K:0,3,10 S:4,12,15 H:0-13/1 O:14'), bass: 'funk' },
  soul: { base: 'rnb', tempo: [68, 96], kit: { snare: 'snare', bass: 'pluckbass', lead: 'brass', pad: 'organ', swing: 0.1, room: 0.3 }, sevenths: true },
  gospel: { base: 'rnb', tempo: [72, 108], kit: { snare: 'snare', bass: 'pluckbass', keys: 'organ', lead: 'choir', pad: 'choir', swing: 0.12, room: 0.4, hits: [0, 6, 8, 14], hold: 4 }, sevenths: true },
  jazz: { base: 'lofi', tempo: [112, 168], kit: { snare: 'tight', bass: 'upright', keys: 'piano', lead: 'brass', nopad: true, swing: 0, shuffle: 0.62, room: 0.28, hits: [0, 6, 11], hold: 2, dust: false, muffle: 0 }, low: two('D:0,4,6,8,12,14 H:4,12', 'D:0,4,6,8,12,14 H:4,12 M:10'), high: two('D:0,4,6,8,12,14 H:4,12 K:0 M:14', 'D:0,4,6,8,12,14 H:4,12 K:0,10 S:6'), bass: 'walk', sevenths: true },
  blues: { base: 'boombap', tempo: [84, 118], kit: { bass: 'upright', keys: 'piano', lead: 'steel', pad: 'organ', swing: 0, shuffle: 0.66, room: 0.25, hits: E8, hold: 1.6, dust: false }, low: two('K:0,8 S:4,12 H:0-14/2', 'K:0,8,10 S:4,12 H:0-14/2'), high: two('K:0,8 S:4,12 D:0-14/2', 'K:0,6,8 S:4,12,14 D:0-14/2'), bass: 'walk', form: 'blues' },
  rock: { base: 'pop', tempo: [112, 148], kit: { snare: 'snare', keys: 'dist', lead: 'steel', nopad: true, power: true, hits: E8, hold: 1.9, room: 0.2 }, low: two('K:0,8 S:4,12 H:0-14/2', 'K:0,8,10 S:4,12 H:0-14/2'), high: two('K:0,6,8 S:4,12 O:0-14/2', 'K:0,8,11 S:4,12 O:0-12/2 T:13,14 U:15'), bass: 'eighths' },
  metal: { base: 'pop', tempo: [128, 176], kit: { kick: 'punch', snare: 'snare', bass: 'pluckbass', keys: 'dist', lead: 'dist', nopad: true, power: true, hits: ALL16, hold: 0.9, room: 0.14 }, low: two('K:0,2,8,10 S:4,12 H:0-14/2', 'K:0,2,8,10,14 S:4,12 H:0-14/2'), high: two('K:0-14/2 S:4,12 O:0-12/4 K:1,9', 'K:0-15/1 S:4,12 O:0-12/4'), bass: 'eighths' },
  punk: { base: 'pop', tempo: [164, 186], kit: { snare: 'snare', keys: 'dist', lead: 'dist', nopad: true, power: true, hits: E8, hold: 1.9, room: 0.15 }, low: two('K:0,8 S:4,12 H:0-14/2'), high: two('K:0,2,8,10 S:4,12 O:0-14/2', 'K:0,2,8,10 S:4,12,14 O:0-14/2'), bass: 'eighths' },
  indie: { base: 'pop', tempo: [100, 132], kit: { snare: 'snare', keys: 'steel', lead: 'bell', arp: true, hits: E8, hold: 3, room: 0.32 } },
  country: { base: 'pop', tempo: [92, 128], kit: { snare: 'tight', bass: 'upright', keys: 'steel', lead: 'steel', nopad: true, strum: 0.014, hits: [0, 4, 6, 8, 12, 14], hold: 3, swing: 0.04, room: 0.2 }, low: two('K:0,8 M:4,12 A:0-14/2', 'K:0,8 M:4,12 A:0-14/2 K:14'), high: two('K:0,8 S:4,12 A:0-15/1', 'K:0,8,14 S:4,12 A:0-15/1'), bass: 'fifths' },
  folk: { base: 'pop', tempo: [84, 118], kit: { bass: 'upright', keys: 'guitar', lead: 'flute', nopad: true, arp: true, hits: E8, hold: 5, room: 0.3 }, low: two('A:2,6,10,14'), high: two('K:0 M:8 A:0-14/2', 'K:0,10 M:8 A:0-14/2'), bass: 'fifths' },
  reggae: { base: 'afrobeat', tempo: [66, 84], kit: { snare: 'tight', keys: 'organ', lead: 'brass', nopad: true, hits: [2, 6, 10, 14], hold: 1, swing: 0.08, room: 0.3 }, low: two('K:8 M:8 H:0-14/2', 'K:8 M:8 H:0-14/2 H:3,11'), high: two('K:8 S:8 H:0-14/2 O:14', 'K:8 S:8 H:0-14/2 H:3,11 T:13 U:15'), bass: 'drop' },
  dancehall: { base: 'reggaeton', tempo: [90, 104], kit: { lead: 'brass', keys: 'organ', hits: [3, 6, 11, 14], hold: 1.2, room: 0.2 }, low: two('K:0,8 M:3,6,11,14 H:0-14/2'), high: two('K:0,8 S:3,6,11,14 H:0-14/2 A:1,5,9,13', 'K:0,8,10 S:3,6,11,14 H:0-14/2 A:1,5,9,13') },
  amapiano: { base: 'house', tempo: [108, 116], kit: { bass: 'logdrum', keys: 'epiano', lead: 'marimba', swing: 0.08, room: 0.3, pump: false }, low: two('K:0,8 A:0-15/1 M:6,14', 'K:0,8 A:0-15/1 M:6,11,14'), high: two('K:0,6,8,14 C:4,12 A:0-15/1 M:3,10', 'K:0,6,8 C:4,12 A:0-15/1 M:3,10,13'), bass: 'log' },
  salsa: { base: 'afrobeat', tempo: [88, 104], kit: { bass: 'upright', keys: 'piano', lead: 'brass', nopad: true, arp: true, hits: [0, 2, 3, 5, 6, 8, 10, 11, 13, 14], hold: 1.2, swing: 0, room: 0.22 }, low: two('V:0,3,6,10,12 G:2,6,7,10,14,15 A:0-14/2'), high: two('V:0,3,6,10,12 G:2,6,7,10,14,15 A:0-14/2 B:0,4,8,12 K:0,10', 'V:0,3,6,10,12 G:2,6,7,10,14,15 A:0-14/2 B:0,4,8,12 K:0,10 U:13 T:15'), bass: 'tumbao' },
  bossa: { base: 'lofi', tempo: [62, 74], kit: { snare: 'tight', bass: 'upright', keys: 'guitar', lead: 'flute', nopad: true, hits: [0, 3, 6, 10, 13], hold: 2, swing: 0, room: 0.3, dust: false, muffle: 0 }, low: two('M:0,3,6,10,13 K:0,8 A:0-15/1', 'M:0,3,6,10,13 K:0,8,14 A:0-15/1'), high: two('M:0,3,6,10,13 K:0,6,8,14 A:0-15/1'), bass: 'bossa', sevenths: true },
  edm: { base: 'house', tempo: [124, 130], kit: { bass: 'acid', keys: 'supersaw', lead: 'supersaw', pad: 'supersaw', room: 0.3, hits: [0, 3, 6, 8, 11, 14], hold: 2 }, low: two('K:0,4,8,12 H:2,6,10,14'), high: two('K:0,4,8,12 C:4,12 O:2,6,10,14 A:0-15/1', 'K:0,4,8,12 C:4,12,15 O:2,6,10,14 A:0-15/1'), bass: 'offbeat' },
  trance: { base: 'techno', tempo: [134, 140], kit: { bass: 'pluckbass', keys: 'pluck', lead: 'supersaw', pad: 'supersaw', room: 0.4, arp: true, hits: ALL16, hold: 1 }, low: two('K:0,4,8,12 H:2,6,10,14'), high: two('K:0,4,8,12 C:4,12 O:2,6,10,14', 'K:0,4,8,12 C:4,12 O:2,6,10,14 S:13,14,15'), bass: 'rolling' },
  orchestral: { base: 'cinematic', tempo: [66, 104], kit: { lead: 'brass', pad: 'choir', second: 'flute', room: 0.55 }, low: two('T:0', 'T:0,12,14'), high: two('T:0,8 U:12', 'T:0,6,8 U:12,14') },
  piano: { base: 'ambient', tempo: [60, 96], kit: { bass: 'piano', keys: 'piano', lead: 'piano', nopad: true, arp: true, hits: E8, hold: 6, room: 0.4 }, low: [[], []], high: [[], []], bass: 'long' },
  waltz: { base: 'cinematic', tempo: [84, 132], metre: '3/4', kit: { kick: 'punch', snare: 'tight', bass: 'upright', keys: 'piano', lead: 'strings', pad: 'strings', room: 0.4 } },
};
for (const [name, m] of Object.entries(MORE)) KIT[name] = { ...KIT[m.base], ...m.kit };
export const MORE_STYLES = Object.keys(MORE);
// The words people use for them, read before the thirteen so that "soul" is soul and not the nearest thing the model was taught.
export const MORE_WORDS = { phonk: ['phonk', 'drift phonk', 'cowbell'], dnb: ['dnb', 'drum and bass', 'drum & bass', "drum'n'bass", 'jungle', 'liquid'], dubstep: ['dubstep', 'brostep', 'wobble'], garage: ['garage', 'uk garage', 'ukg', '2-step', '2 step', 'two-step'], jersey: ['jersey', 'jersey club'], disco: ['disco', 'nu disco', 'nu-disco'], funk: ['funk', 'funky'], soul: ['soul', 'motown', 'neo soul', 'neo-soul'], gospel: ['gospel', 'worship', 'praise', 'christian'], jazz: ['jazz', 'swing', 'bebop', 'big band'], blues: ['blues', 'bluesy', 'twelve bar', '12 bar', '12-bar'], rock: ['rock', 'hard rock', 'alt rock', 'alternative rock', 'grunge'], metal: ['metal', 'heavy metal', 'metalcore', 'thrash', 'death metal'], punk: ['punk', 'pop punk', 'pop-punk'], indie: ['indie', 'indie pop', 'bedroom pop', 'dream pop', 'alternative'], country: ['country', 'americana', 'bluegrass', 'honky tonk'], folk: ['folk', 'acoustic', 'singer songwriter', 'singer-songwriter', 'campfire'], reggae: ['reggae', 'dub', 'roots', 'ska'], dancehall: ['dancehall'], amapiano: ['amapiano', 'piano house', 'log drum'], salsa: ['salsa', 'latin jazz', 'mambo', 'cumbia', 'son cubano'], bossa: ['bossa', 'bossa nova', 'samba'], edm: ['edm', 'big room', 'festival', 'future bass', 'electronic'], trance: ['trance', 'psytrance', 'uplifting'], orchestral: ['orchestral', 'orchestra', 'symphonic', 'classical'], piano: ['piano', 'solo piano', 'piano ballad', 'ballad'], waltz: ['waltz'] };

// ---- bars that are not four-four ----
// Said as "3/4", "6/8", "12/8", "2/4", "5/4", "7/8", or in words.
// The instruments the words of a request name, as the part each plays: "a ballad with piano and upright bass" -> { keys: 'piano',
// bass: 'upright' }. Only voices the band has; the first one named for a part keeps it.
const NAMED = [[/\b(?:electric piano|e-?piano|rhodes|wurli(?:tzer)?)\b/, 'keys', 'epiano'], [/\bpiano\b/, 'keys', 'piano'], [/\b(?:organ|hammond)\b/, 'keys', 'organ'], [/\b(?:distorted|electric|overdriven) guitars?\b|\bpower chords?\b/, 'keys', 'dist'], [/\b(?:steel|slide) guitars?\b|\bpedal steel\b/, 'lead', 'steel'], [/\bguitars?\b/, 'keys', 'guitar'], [/\bmarimba\b/, 'keys', 'marimba'], [/\bclav(?:inet)?\b/, 'keys', 'clav'], [/\bbells?\b/, 'keys', 'bell'],
  [/\bstrings\b/, 'pad', 'strings'], [/\bchoirs?\b/, 'pad', 'choir'], [/\b(?:brass|horns|trumpets?|trombones?)\b/, 'lead', 'brass'], [/\bflutes?\b/, 'lead', 'flute'], [/\bsuper ?saws?\b/, 'lead', 'supersaw'], [/\b(?:upright|double|stand-?up) bass\b/, 'bass', 'upright'], [/\b808s?\b/, 'bass', 'sub808'], [/\bwobble\b/, 'bass', 'wobble'], [/\blog ?drums?\b/, 'bass', 'logdrum']];
export function instrumentsOfWords(text, have) { const t = String(text || '').toLowerCase(), out = {}; for (const [re, part, voice] of NAMED) if (!out[part] && (!have || have.includes(voice)) && re.test(t)) out[part] = voice; return Object.keys(out).length ? out : null; }
export function metreOfWords(text) { const t = ' ' + String(text || '').toLowerCase() + ' ', m = t.match(/\b(3|6|12|2|5|7|4)\s*\/\s*(4|8)\b/); if (m && METRES[`${m[1]}/${m[2]}`]) return `${m[1]}/${m[2]}`; if (/\bwaltz|three[- ]four|in three\b/.test(t)) return '3/4'; if (/\bsix[- ]eight\b/.test(t)) return '6/8'; if (/\btwelve[- ]eight\b/.test(t)) return '12/8'; if (/\bfive[- ]four\b/.test(t)) return '5/4'; if (/\bseven[- ]eight\b/.test(t)) return '7/8'; return null; }
const RULE = {
  '3/4': { low: two('K:0 H:4,8', 'K:0 H:4,8,10'), high: two('K:0 S:4,8 H:0-10/2', 'K:0,10 S:4,8 H:0-10/2'), bass: [[[0, 0, 4], [4, 7, 4], [8, 7, 4]], [[0, 0, 4], [4, 12, 4], [8, 7, 4]]] },
  '6/8': { low: two('K:0 M:6 H:0-10/2', 'K:0,10 M:6 H:0-10/2'), high: two('K:0,10 S:6 H:0-10/2', 'K:0,8,10 S:6 H:0-10/2'), bass: [[[0, 0, 6], [6, 7, 4], [10, 12, 2]], [[0, 0, 6], [6, 7, 6]]] },
  '12/8': { low: two('K:0,12 M:6,18 H:0-22/2', 'K:0,10,12 M:6,18 H:0-22/2'), high: two('K:0,10,12 S:6,18 H:0-22/2', 'K:0,12,16 S:6,18 H:0-22/2 K:22'), bass: [[[0, 0, 6], [6, 7, 6], [12, 12, 6], [18, 7, 4], [22, 10, 2]], [[0, 0, 6], [6, 5, 6], [12, 7, 6], [18, 10, 6]]] },
  '2/4': { low: two('K:0 M:4 H:0-6/2'), high: two('K:0 S:4 H:0-6/2', 'K:0,6 S:4 H:0-6/2'), bass: [[[0, 0, 4], [4, 7, 4]], [[0, 0, 4], [4, 12, 4]]] },
  '5/4': { low: two('K:0 M:12 H:0-18/2', 'K:0,10 M:12 H:0-18/2'), high: two('K:0,10 S:12 M:4 H:0-18/2', 'K:0,10 S:12,18 M:4 H:0-18/2'), bass: [[[0, 0, 8], [8, 7, 4], [12, 12, 4], [16, 7, 4]], [[0, 0, 8], [8, 5, 4], [12, 7, 4], [16, 10, 4]]] },
  '7/8': { low: two('K:0 M:8 H:0-12/2', 'K:0,4 M:8 H:0-12/2'), high: two('K:0,4 S:8 H:0-12/2', 'K:0,4 S:8,12 H:0-12/2'), bass: [[[0, 0, 4], [4, 7, 4], [8, 12, 6]], [[0, 0, 4], [4, 7, 4], [8, 10, 6]]] },
};
// A tune written for sixteen steps, laid into a bar of another length: the same shape, on that bar's own grid.
const refit = (bars, steps, even) => bars.map((bar) => { const f = steps / 16, seen = new Set(), out = []; for (const [s, p, l] of bar) { let at = Math.min(steps - 1, Math.round(s * f)); if (even) at -= at % 2; if (seen.has(at)) continue; seen.add(at); out.push([at, p, Math.max(even ? 2 : 1, Math.round(l * f))]); } out.sort((a, b) => a[0] - b[0]); out.forEach((n, i) => { n[2] = Math.min(n[2], (out[i + 1]?.[0] ?? steps) - n[0]); }); return out; });
// The beat and the bass line a style or a metre has by rule; null for what the model writes itself.
export function beatOf(style, metre, r) { const m = MORE[style], rule = metre && metre !== '4/4' ? RULE[metre] : null, pick = (pair) => (r.yes(0.5) ? pair : [pair[1], pair[0]]); if (rule) return { drums: { soft: pick(rule.low), full: pick(rule.high) }, bass: rule.bass }; return { drums: m?.low ? { soft: m.low, full: m.high } : null, bass: m?.bass ? LINES[m.bass] : null }; }
// What a style or a metre brings to a song the model has written: its beat, bass line, chords with sevenths, twelve bars of blues.
// `song` has the model's own drums, bass, melody and chords; what the rule replaces is replaced, the rest stays.
export const withSevenths = (style, chords) => (MORE[style]?.sevenths ? chords.map((c) => (c.notes.length === 3 && c.notes[2] === 7 && (c.notes[1] === 3 || c.notes[1] === 4) ? { ...c, name: c.name + (c.notes[1] === 4 ? 'maj7' : '7'), notes: [...c.notes, c.notes[1] === 4 ? 11 : 10] } : c)) : chords);
export function dress(song, r, tone) {
  const m = MORE[song.style], odd = song.metre && song.metre !== '4/4', b = beatOf(song.style, song.metre, r); if (b.drums) song.drums = b.drums; if (b.bass) song.bass = b.bass;
  if (odd) song.melody = refit(song.melody, METRES[song.metre].steps, METRES[song.metre].groups[0] === 6);
  song.chords = withSevenths(song.style, song.chords);
  if (m?.form === 'blues' && !song.given) { const seven = (deg, name) => ({ name: tone[(song.key + deg) % 12] + '7', root: deg > 6 ? deg - 12 : deg, notes: [0, 4, 7, 10] }), I = seven(0), IV = seven(5), V = seven(7); song.chords = [I, I, I, I, IV, IV, I, I, V, IV, I, V]; }
  return song;
}
