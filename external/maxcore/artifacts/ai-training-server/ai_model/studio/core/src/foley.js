// THE SOUND OF WHAT IS SEEN. A room has a tone, a record crackles, a tape hisses, neon buzzes, the sea comes and goes: for every shot of a
// film, the sound that the thing or the place in it makes, made here from noise and sines (nothing recorded). It lies under the music, or
// is all there is when a shot has no music.
import { dice } from './rand.js';
const RATE = 44100, TAU = Math.PI * 2;
// How loud each is when nothing else plays, set by measurement: a room near -40 LUFS, the sea near -25.
const LEVEL = { room: 1.7, crackle: 2.9, tape: 0.83, hum: 1.07, taps: 3.3, buzz: 1.6, fire: 2.1, city: 1.65, sea: 1.2, wind: 2.7, birds: 2, drone: 0.6 };
const KIND = { vinyl: 'crackle', turntable: 'crackle', cassette: 'tape', speaker: 'hum', headphones: 'room', microphone: 'room', sleeve: 'room', phone: 'room', frame: 'room', cup: 'room', bottle: 'room', books: 'room', plant: 'room', ring: 'room', yours: 'room', clip: null, keys: 'taps', pads: 'taps', neon: 'buzz', candle: 'fire', city: 'city', street: 'city', road: 'city', ocean: 'sea', waves: 'sea', mountains: 'wind', desert: 'wind', clouds: 'wind', field: 'birds', forest: 'birds', space: 'drone' };
const SPOT = { vinyl: 'needle', turntable: 'needle', cassette: 'clunk', phone: 'blip', neon: 'strike' };
export const SOUNDS = ['room', 'crackle', 'tape', 'hum', 'taps', 'buzz', 'fire', 'city', 'sea', 'wind', 'birds', 'drone'];
export const soundOf = (what) => (what in KIND ? KIND[what] : 'room');
export const lp = (x, f) => { const k = 1 - Math.exp((-TAU * f) / RATE); let y = 0; for (let i = 0; i < x.length; i++) x[i] = y += k * (x[i] - y); return x; }, hp = (x, f) => { const k = 1 - Math.exp((-TAU * f) / RATE); let y = 0; for (let i = 0; i < x.length; i++) { y += k * (x[i] - y); x[i] -= y; } return x; };
export const band = (x, f, q = 2) => { const w = (TAU * f) / RATE, al = Math.sin(w) / (2 * q), a0 = 1 + al, b0 = al / a0, a1 = (-2 * Math.cos(w)) / a0, a2 = (1 - al) / a0; let x1 = 0, x2 = 0, y1 = 0, y2 = 0; for (let i = 0; i < x.length; i++) { const v = x[i], y = b0 * v - b0 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = v; y2 = y1; y1 = y; x[i] = y; } return x; };
export const white = (n, r) => { const x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = r() * 2 - 1; return x; }, scale = (x, g) => { for (let i = 0; i < x.length; i++) x[i] *= g; return x; }, add = (to, x, g = 1, at = 0) => { for (let i = 0; i < x.length && at + i < to.length; i++) if (at + i >= 0) to[at + i] += x[i] * g; return to; };
export const tick = (r, ms, f) => { const n = Math.round((RATE * ms) / 1000), x = white(n, r); for (let i = 0; i < n; i++) x[i] *= Math.exp((-5 * i) / n); return f ? band(x, f, 1.5) : hp(x, 1500); };
// One side of the sound of a place or a thing, n samples long. `beats` are the moments of the song in this shot, for sounds made by hands.
function bed(kind, n, r, beats) {
  const room = () => scale(lp(white(n, r), 320), 0.05), o = room();
  if (kind === 'crackle') { add(o, scale(lp(white(n, r), 70), 0.12)); for (let t = 0; t < n; t += Math.round(RATE * (0.02 + r() * 0.16))) add(o, tick(r, 1 + r() * 2), 0.03 + r() * r() * 0.2, t); }
  else if (kind === 'tape') { const h = hp(white(n, r), 3500); for (let i = 0; i < n; i++) h[i] *= 0.022 * (1 + 0.25 * Math.sin((TAU * 0.7 * i) / RATE)); add(o, h); }
  else if (kind === 'hum') { for (let i = 0; i < n; i++) o[i] += 0.012 * Math.sin((TAU * 60 * i) / RATE) + 0.007 * Math.sin((TAU * 120 * i) / RATE) + 0.003 * Math.sin((TAU * 180 * i) / RATE); }
  else if (kind === 'taps') { for (const b of beats.filter((_, i) => i % 2 === 0).slice(0, 6)) add(o, tick(r, 14, 1400 + r() * 1600), 0.12 + r() * 0.08, Math.round((b + 0.004 * r()) * RATE)); }
  else if (kind === 'buzz') { const z = new Float32Array(n); let flick = 1; for (let i = 0; i < n; i++) { if (i % 2205 === 0) flick = r() < 0.06 ? 0.3 : 1; z[i] = ((((i * 120) / RATE) % 1) * 2 - 1) * flick; } add(o, scale(band(hp(z, 200), 2400, 0.8), 0.05)); for (let t = Math.round(RATE * r()); t < n; t += Math.round(RATE * (0.6 + r() * 2))) add(o, tick(r, 3), 0.05, t); }
  else if (kind === 'fire') { add(o, scale(lp(white(n, r), 140), 0.2)); for (let t = 0; t < n; t += Math.round(RATE * (0.05 + r() * 0.5))) add(o, lp(tick(r, 4 + r() * 8), 2500), 0.05 + r() * 0.16, t); }
  else if (kind === 'city') { add(o, scale(lp(white(n, r), 160), 0.3)); for (let k = 0; k < Math.max(1, Math.round(n / RATE / 5)); k++) { const len = Math.round(RATE * (2.5 + r() * 2)), w = band(white(len, r), 500 + r() * 400, 0.7), at = Math.round(r() * Math.max(1, n - len)); for (let i = 0; i < len; i++) w[i] *= Math.sin((Math.PI * i) / len) ** 2; add(o, w, 0.1, at); } }
  else if (kind === 'sea') { const w = lp(white(n, r), 1400), per = 6 + r() * 3, ph = r() * TAU; for (let i = 0; i < n; i++) w[i] *= 0.05 + 0.2 * (0.5 + 0.5 * Math.sin((TAU * i) / RATE / per + ph)) ** 2; add(o, w); add(o, scale(lp(white(n, r), 90), 0.25)); }
  else if (kind === 'wind' || kind === 'birds') { const w = white(n, r), m = lp(white(n, r), 0.4); band(w, 520, 0.9); for (let i = 0; i < n; i++) w[i] *= 0.12 * (0.5 + Math.min(1.5, Math.abs(m[i]) * 60)); add(o, w, kind === 'birds' ? 0.5 : 1); if (kind === 'birds') for (let t = Math.round(RATE * r()); t < n; t += Math.round(RATE * (0.5 + r() * 2.2))) for (let c = 0, q = 1 + Math.floor(r() * 3); c < q; c++) { const len = Math.round(RATE * (0.04 + r() * 0.05)), f0 = 2600 + r() * 2200, up = 0.7 + r() * 0.8, x = new Float32Array(len); let p = 0; for (let i = 0; i < len; i++) { p += (TAU * f0 * (1 + (up - 1) * (i / len))) / RATE; x[i] = Math.sin(p) * Math.sin((Math.PI * i) / len); } add(o, x, 0.03 + r() * 0.03, t + c * Math.round(RATE * 0.11)); } }
  else if (kind === 'drone') { for (let i = 0; i < n; i++) o[i] += 0.05 * Math.sin((TAU * 55 * i) / RATE) + 0.04 * Math.sin((TAU * 55.6 * i) / RATE) + 0.02 * Math.sin((TAU * 110.3 * i) / RATE); }
  return o;
}
const rain = (n, r) => { const x = band(white(n, r), 5200, 0.5), m = lp(white(n, r), 0.6); for (let i = 0; i < n; i++) x[i] *= 0.3 * (0.8 + Math.min(0.6, Math.abs(m[i]) * 40)); add(x, scale(lp(white(n, r), 400), 0.5)); for (let t = 0; t < n; t += Math.round(RATE * (0.004 + r() * 0.03))) add(x, tick(r, 2 + r() * 3, 2500 + r() * 5000), 0.02 + r() * 0.05, t); return x; };
function spot(kind, r) {
  if (kind === 'needle') { const n = Math.round(RATE * 0.5), x = scale(lp(white(n, r), 110), 1.4); for (let i = 0; i < n; i++) x[i] *= Math.exp((-9 * i) / n); add(x, tick(r, 30, 2200), 0.5, Math.round(RATE * 0.02)); return scale(x, 0.2); }
  if (kind === 'clunk') { const x = lp(tick(r, 40), 900); add(x, tick(r, 8, 1800), 0.5, 600); return scale(x, 0.5); }
  if (kind === 'blip') { const n = Math.round(RATE * 0.22), x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = Math.sin((TAU * (i < n / 2 ? 880 : 1320) * i) / RATE) * Math.sin((Math.PI * ((i % (n / 2)) / (n / 2)))) * 0.08; return x; }
  if (kind === 'strike') { const x = tick(r, 60, 3000); add(x, tick(r, 20, 5000), 0.6, 2500); return scale(x, 0.25); }
  return null;
}
// The sound of a whole film: every shot its own, crossing over at the cuts. plan: { shots: [{ a, b, what, d }], fps, frames, grid }.
export function foley(plan, seed, gain = 1) {
  const n = Math.round((plan.frames / plan.fps) * RATE), L = new Float32Array(n), R = new Float32Array(n), cross = Math.round(RATE * 0.05), heard = new Set();
  plan.shots.forEach((s, i) => { const what = s.what || s.d?.scene, kind = (s.hear && SOUNDS.includes(s.hear) ? s.hear : soundOf(what)) || (s.weather ? 'room' : null); if (!kind) return; const a = Math.round((s.a / plan.fps) * RATE), z = Math.min(n, Math.round((s.b / plan.fps) * RATE)), len = z - a + cross; if (len < RATE * 0.1) return; const beats = (plan.grid || []).filter((t) => t >= s.a / plan.fps && t < s.b / plan.fps).map((t) => t - s.a / plan.fps);
    for (const [out, side] of [[L, 'l'], [R, 'r']]) { const x = scale(bed(kind, len, dice(`foley${seed}:${s.seed ?? i}:${s.a}:${side}`), beats), (LEVEL[kind] || 1) * (s.weather === 'snow' ? 0.6 : 1)); if (s.weather === 'rain') add(x, rain(len, dice(`rain${seed}:${s.a}:${side}`)), 0.26); for (let k = 0; k < cross && k < len; k++) { x[k] *= k / cross; x[len - 1 - k] *= k / cross; } add(out, x, gain, a - (i ? cross >> 1 : 0)); }
    const sp = SPOT[what]; if (sp && !heard.has(what)) { heard.add(what); const x = spot(sp, dice(`spot${seed}:${i}`)); if (x) { add(L, x, gain, a + Math.round(RATE * 0.06)); add(R, x, gain * 0.85, a + Math.round(RATE * 0.06) + 40); } } });
  return { L, R };
}
