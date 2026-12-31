// THE SINGER. Words on a song the model wrote: rapped on the grid of the beat, or sung on the song's own melody. The voice is one of the
// recorded speaking voices; its sound is moved, pitch period by pitch period, to the place and the note the song asks for (so it sings in
// tune and in time, and sounds like a voice set to pitch, not like a trained singer). Every word comes back with the time it is sung at.
import { speak, VOICES, resample, isOwnVoice } from './voice.js'; import { reading, ways } from './say.js'; import { RATE, hz, render, room, wav, gridOf, metreOf } from './sound.js'; import { master, shelf, tune } from './mix.js'; import { dice } from './rand.js';
const clamp = (v, a, b) => Math.max(a, Math.min(b, v)), syllables = (w) => { try { return Math.max(1, reading(String(w)).flatMap((x) => (x.w ? ways(x)[0] || [] : [])).filter((p) => /\d$/.test(p)).length); } catch { return 1; } };

// ---- the words: [Hook] and [Verse] blocks, or plain lines ----
export function readLyrics(text) {
  const out = { hook: [], verses: [], bridge: [] }; let cur = null; const lines = String(text || '').split(/\n/).map((l) => l.trim());
  for (const l of lines) { const tag = l.match(/^\[\s*(hook|chorus|refrain|verse|bridge|pre-?chorus|intro|outro)[^\]]*\]$/i); if (tag) { const k = tag[1].toLowerCase(); cur = /hook|chorus|refrain/.test(k) ? (out.hook.length ? [] : out.hook) : k === 'bridge' ? out.bridge : (out.verses.push([]), out.verses[out.verses.length - 1]); continue; } if (!l || !/[\p{L}\p{N}]/u.test(l)) continue; if (!cur) { out.verses.push([]); cur = out.verses[0]; } cur.push(l.replace(/\s+/g, ' ').slice(0, 140)); }
  out.verses = out.verses.filter((v) => v.length); if (!out.hook.length && out.verses.length) out.hook = out.verses[0].slice(0, 2); if (!out.verses.length && out.hook.length) out.verses = [out.hook]; return out;
}

// ---- a spoken line taken apart: its words, its pitch, and a mark at every period of the voice ----
const heard = new Map();
function listen(line, voice, seed) {
  const key = `${voice}|${seed}|${line}`; if (heard.has(key)) return heard.get(key);
  const o = speak(line, { voice, raw: true, seed, speed: 1 }), R = o.rate, n = o.samples.length, x = new Float32Array(n); for (let i = 0; i < n; i++) x[i] = o.samples[i] / 32768;
  const units = o.marks.filter((q) => q.a !== undefined && q.b > q.a).map((q) => ({ w: q.w, a: q.a, b: q.b, syl: syllables(q.w) }));
  // pitch every 10 ms, looked for at a third of the rate
  const D = 3, m = Math.floor(n / D), y = new Float32Array(m); for (let i = 0; i < m; i++) y[i] = (x[i * D] + x[i * D + 1] + x[i * D + 2]) / 3; const r = R / D, hop = Math.round(r * 0.01), win = Math.round(r * 0.04), lo = Math.floor(r / 420), hi = Math.ceil(r / 70), frames = Math.max(1, Math.floor((m - win - hi) / hop)), f0 = new Float32Array(frames);
  for (let f = 0; f < frames; f++) { const a = f * hop; let e = 0; for (let i = 0; i < win; i++) e += y[a + i] * y[a + i]; if (e / win < 1e-5) continue; let best = 0, top = 0; for (let l = lo; l <= hi; l++) { let s = 0, e2 = 0; for (let i = 0; i < win; i++) { s += y[a + i] * y[a + i + l]; e2 += y[a + i + l] * y[a + i + l]; } const c = s / Math.sqrt(e * e2 + 1e-12); if (c > top * 1.04) { top = c; best = l; } } if (top > 0.5) f0[f] = r / best; }
  // one stray frame is not a change of voice
  for (let f = 1; f < frames - 1; f++) { if (f0[f] && !f0[f - 1] && !f0[f + 1]) f0[f] = 0; else if (!f0[f] && f0[f - 1] && f0[f + 1]) f0[f] = (f0[f - 1] + f0[f + 1]) / 2; else if (f0[f] && f0[f - 1] && f0[f + 1] && Math.abs(Math.log2(f0[f] / f0[f - 1])) > 0.45 && Math.abs(Math.log2(f0[f + 1] / f0[f - 1])) < 0.2) f0[f] = (f0[f - 1] + f0[f + 1]) / 2; }
  const at = (i) => f0[clamp(Math.floor(i / D / hop), 0, frames - 1)], smooth = new Float32Array(n), k = 1 - Math.exp((-2 * Math.PI * 900) / R); let q = 0; for (let i = 0; i < n; i++) { q += k * (x[i] - q); smooth[i] = q; }
  // marks: in voiced sound at the strongest point of every period, elsewhere every five milliseconds
  const marks = [], voiced = []; let pos = 0; while (pos < n - 1) { const f = at(pos); if (f) { const P = R / f, a = Math.round(pos + P * (marks.length && voiced[voiced.length - 1] ? 0.7 : 0)), z = Math.min(n - 1, Math.round(pos + P * 1.3)); let best = a, top = -1e9; for (let i = a; i <= z; i++) if (smooth[i] > top) { top = smooth[i]; best = i; } if (best <= pos) best = Math.round(pos + P); marks.push(best); voiced.push(1); pos = best; } else { pos += Math.round(R * 0.005); marks.push(Math.min(n - 1, pos)); voiced.push(0); } }
  const live = [...f0].filter(Boolean).sort((a, b) => a - b), got = { x, R, units, marks, voiced, at, usual: live[live.length >> 1] || 140 }; heard.set(key, got); if (heard.size > 60) heard.delete(heard.keys().next().value); return got;
}

// One word laid onto its place: from [a, b) of the spoken line to [A, B) of the song (samples at the voice's rate), on the note `pitch(t)`
// gives in Hz, or on its own speaking pitch when there is none. Vowels take up the length; consonants keep theirs.
function lay(out, sum, v, a, b, A, B, pitch) {
  const { x, R, marks, voiced } = v; let i0 = 0; while (i0 < marks.length - 1 && marks[i0] < a) i0++; let i1 = i0; while (i1 < marks.length - 1 && marks[i1 + 1] <= b) i1++; if (i1 <= i0) return;
  let V = 0, U = 0; for (let i = i0; i < i1; i++) (voiced[i] ? (V += marks[i + 1] - marks[i]) : (U += marks[i + 1] - marks[i])); const L = B - A, su = V > 0 ? clamp(L / (U + V), 0.6, 1.25) : L / Math.max(1, U), sv = V > 0 ? Math.max(0.25, (L - U * su) / V) : 1;
  const start = new Float64Array(i1 - i0 + 1); let t = A; for (let i = i0; i <= i1; i++) { start[i - i0] = t; if (i < i1) t += (marks[i + 1] - marks[i]) * (voiced[i] ? sv : su); } const k = (B - A) / Math.max(1, t - A); for (let i = 0; i < start.length; i++) start[i] = A + (start[i] - A) * k;
  let j = 0, to = A; while (to < B) { while (j < start.length - 2 && start[j + 1] <= to) j++; const i = i0 + j, vo = voiced[i], Pin = vo ? Math.max(20, ((marks[Math.min(marks.length - 1, i + 1)] - marks[Math.max(0, i - 1)]) / 2) | 0) : Math.round(R * 0.006), f = vo && pitch ? pitch(to / R) : 0, Pout = vo ? (f ? R / f : Pin) : Math.round(R * 0.005), c = marks[i] + (vo ? 0 : Math.round((((to * 2654435761) >>> 0) / 4294967296 - 0.5) * R * 0.004)), o = Math.round(to);
    for (let d = -Pin; d <= Pin; d++) { const s = c + d, p = o + d; if (s < 0 || s >= x.length || p < 0 || p >= out.length) continue; const w = 0.5 + 0.5 * Math.cos((Math.PI * d) / Pin); out[p] += x[s] * w; sum[p] += w; } to += Math.max(8, Pout); }
}

// ---- where every word goes ----
// A flow for a rapped line: its syllables on eighths when they fit the room, on sixteenths when not; the line ends with a breath.
function flow(units, room) { const S = units.reduce((a, u) => a + u.syl, 0), slot = S * 2 <= room - 2 ? 2 : S <= room - 1 ? 1 : (room - 1) / S; let s = 0; return units.map((u, i) => { const len = u.syl * slot * (i === units.length - 1 && slot >= 1 ? Math.min(1.5, (room - s) / (u.syl * slot)) : 1), o = { ...u, step: s, len }; s += u.syl * slot; return o; }); }
// A melody for a sung line: the notes of the song's own lead over these bars, one syllable to a note; long notes are shared when there are more syllables.
function tune_(units, notes, room) { const S = units.reduce((a, u) => a + u.syl, 0); let n = notes.map((x) => ({ ...x })); if (!n.length) n = [{ step: 0, len: room, note: 60 }]; const first = n.map((x) => ({ ...x })); while (n.length < S) { let k = 0; for (let i = 1; i < n.length; i++) if (n[i].len > n[k].len) k = i; if (n[k].len < 2) break; const h = n[k].len / 2; n.splice(k, 1, { ...n[k], len: h }, { ...n[k], step: n[k].step + h, len: h }); } if (n.length < S) n = Array.from({ length: S }, (_, i) => { const step = (i * room * 0.94) / S; return { step, len: (room * 0.94) / S, note: first.reduce((a, x) => (Math.abs(x.step - step) < Math.abs(a.step - step) ? x : a), first[0]).note }; }); let j = 0; const out = units.map((u) => { const mine = []; for (let q = 0; q < u.syl; q++) mine.push(n[Math.min(n.length - 1, j++)]); return { ...u, step: mine[0].step, len: Math.max(0.75, mine[mine.length - 1].step + mine[mine.length - 1].len - mine[0].step), notes: mine }; }); for (let i = 0; i < out.length - 1; i++) out[i].len = Math.max(0.75, Math.min(out[i].len, out[i + 1].step - out[i].step)); const last = out[out.length - 1]; last.len = Math.min(Math.max(last.len, 3), room - last.step); return out.filter((u) => u.step < room); }

export function vocalPlan(song, lyrics, opt = {}) {
  const words = typeof lyrics === 'string' ? readLyrics(lyrics) : lyrics, rap = ['trap', 'drill', 'boombap'].includes(song.base || song.style), ST = metreOf(song).steps, mode = opt.flow === 'rap' ? () => 'rap' : opt.flow === 'sing' ? () => 'sing' : (name) => (name === 'verse' && rap ? 'rap' : 'sing'), lines = []; let bar = 0, verse = 0;
  for (const [si, sec] of song.sections.entries()) { const block = sec.name === 'hook' ? words.hook : sec.name === 'verse' ? words.verses[verse++ % Math.max(1, words.verses.length)] : sec.name === 'break' && words.bridge.length ? words.bridge : null;
    if (block?.length && sec.bars >= 2) { const m = mode(sec.name), per = clamp(Math.floor(sec.bars / block.length), 1, 2), count = Math.floor(sec.bars / per); for (let i = 0; i < count; i++) { const text = block[i % block.length]; if (sec.name !== 'hook' && i >= block.length) break; const b0 = i * per, notes = []; if (m === 'sing') for (let q = 0; q < per; q++) for (const [s, p, l] of (song.melody[(b0 + q + (sec.shift || 0)) % song.melody.length] || [])) notes.push({ step: q * ST + s, len: l, note: song.key + 60 + song.scale[p % 7] + 12 * Math.floor(p / 7) - (p > 9 ? 12 : 0) }); lines.push({ section: si, name: sec.name, bar: bar + b0, bars: per, text, mode: m, notes }); } }
    bar += sec.bars; }
  return { lines, words };
}

// ---- the take ----
export function sing(song, lyrics, opt = {}) {
  const voice = isOwnVoice(opt.voice) ? opt.voice : VOICES().includes(opt.voice) ? opt.voice : ['pop', 'rnb', 'house', 'synthwave', 'afrobeat'].includes(song.base || song.style) && VOICES().includes('kathleen') ? 'kathleen' : VOICES()[0], plan = vocalPlan(song, lyrics, opt), K = 60 / song.bpm / 4, G = gridOf(song), ST = G.steps, W = G.warp /* where a step sounds when the song shuffles */, total = song.sections.reduce((a, s) => a + s.bars, 0), n = Math.ceil((total * K * ST + 3) * RATE), bus = { L: new Float32Array(n), R: new Float32Array(n) }, words = [], lines = []; let solo = null; // the main voice by itself, kept once a line is doubled
  // the song's melody in the voice's own register
  const centre = voice === 'kathleen' ? 240 : 150, all = plan.lines.flatMap((l) => l.notes.map((x) => x.note)).sort((a, b) => a - b), mid = all.length ? all[all.length >> 1] : 60, down = Math.round(Math.log2(hz(mid) / centre)) * 12;
  for (const [li, l] of plan.lines.entries()) { let v; try { v = listen(l.text, voice, opt.seed ?? 0); } catch { continue; } if (!v.units.length) continue; const R = v.R, room = l.bars * ST - (l.mode === 'rap' ? 0 : 0), placed = l.mode === 'rap' ? flow(v.units, room) : tune_(v.units, l.notes, room), len = Math.ceil((l.bars * ST * K + 0.6) * R), out = new Float32Array(len), sum = new Float32Array(len), t0 = l.bar * ST * K;
    const takes = l.name === 'hook' && l.mode === 'sing' ? [[1, 0, 0.5, 0.5], [2 ** (9 / 1200), 0.014, 0.42, 0.08], [2 ** (-9 / 1200), 0.022, 0.08, 0.42]] : [[1, 0, 0.5, 0.5]];
    if (takes.length > 1 && !solo) solo = { L: bus.L.slice(), R: bus.R.slice() }; for (const [ti, [det, late, gl, gr]] of takes.entries()) { out.fill(0); sum.fill(0);
      for (const u of placed) { const A = Math.round((W(u.step) * K + late) * R), B = Math.round((W(u.step + u.len) * K + late) * R), base = l.mode === 'rap' ? v.usual * (0.94 + 0.12 * ((u.step % 8) < 1 ? 1 : 0)) : 0;
        const pitch = l.mode === 'rap' ? (opt.flat === false ? null : (t) => { const f = v.at(Math.round(u.a + ((t * R - A) / Math.max(1, B - A)) * (u.b - u.a))) || v.usual; return base * (f / v.usual) ** 0.35 * det; }) : (t) => { const s = t / K - late / K; let note = u.notes[0]; for (const x of u.notes) if (W(x.step) <= s + 0.02) note = x; const into = (s - W(note.step)) * K, hold = (W(note.step + note.len) - W(note.step)) * K; return hz(note.note - down) * det * (1 + (hold > 0.32 ? 0.011 * Math.sin(2 * Math.PI * 5.4 * into) * clamp((into - 0.16) / 0.2, 0, 1) : 0)) * (into < 0.045 ? 2 ** (-0.6 * (1 - into / 0.045) / 12) : 1); };
        lay(out, sum, v, u.a, u.b, A, B, pitch); }
      for (let i = 0; i < len; i++) if (sum[i] > 1) out[i] /= sum[i]; const hi = resample(out, R, RATE), a0 = Math.round(t0 * RATE); for (let i = 0; i < hi.length && a0 + i < n; i++) { bus.L[a0 + i] += hi[i] * gl * 2; bus.R[a0 + i] += hi[i] * gr * 2; } if (solo && (ti === 0 || takes.length === 1)) for (let i = 0; i < hi.length && a0 + i < n; i++) { solo.L[a0 + i] += hi[i] * gl * 2; solo.R[a0 + i] += hi[i] * gr * 2; } }
    const first = placed[0], last = placed[placed.length - 1]; lines.push({ text: l.text, start: +(t0 + W(first.step) * K).toFixed(3), end: +(t0 + W(last.step + last.len) * K).toFixed(3), section: l.name, sung: l.mode === 'sing' });
    for (const u of placed) words.push({ t: u.w, start: +(t0 + W(u.step) * K).toFixed(3), end: +(t0 + W(u.step + u.len) * K).toFixed(3), line: li, ...(u.notes ? { note: u.notes[0].note - down } : {}) }); }
  // the voice through the desk: no rumble, presence, one level; then a little room of its own
  const through = (bus) => { for (const c of [bus.L, bus.R]) { const k = 1 - Math.exp((-2 * Math.PI * 95) / RATE); let a = 0, b = 0; for (let i = 0; i < n; i++) { a += k * (c[i] - a); const h = c[i] - a; b += k * (h - b); c[i] = h - b; } shelf(c, RATE, 380, -2, 1); tune(c, RATE); } const wet = { L: bus.L.slice(), R: bus.R.slice() }; room(wet, 0.22); for (let i = 0; i < n; i++) { bus.L[i] = bus.L[i] * 0.86 + wet.L[i] * 0.3; bus.R[i] = bus.R[i] * 0.86 + wet.R[i] * 0.3; } }; through(bus);
  // Where lines are doubled, the main voice goes through the desk once more by itself; what is left of the whole is the doubled voices.
  let back = null; if (solo) { through(solo); back = { L: new Float32Array(n), R: new Float32Array(n) }; for (let i = 0; i < n; i++) { back.L[i] = bus.L[i] - solo.L[i]; back.R[i] = bus.R[i] - solo.R[i]; } }
  const stamp = (t) => `[${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(2).padStart(5, '0')}]`;
  return { L: bus.L, R: bus.R, ...(solo ? { main: solo, back } : {}), voice, words, lines, lrc: lines.map((l) => `${stamp(l.start)} ${l.text}`).join('\n'), plan };
}

// The song with its singer: the lead instrument steps back where the voice sings its melody, the voice stands a little above the band, and
// the whole is brought to streaming loudness. Returns the mix, the two stems, and the words with their times.
export function songWithVoice(song, lyrics, opt = {}) {
  const take = sing(song, lyrics, opt), sung = new Set(take.plan.lines.filter((l) => l.mode === 'sing').map((l) => l.section)), under = { ...song, sections: song.sections.map((s, i) => (sung.has(i) ? { ...s, double: 0, quiet: 0.45 } : s)) }, band = opt.bandOf ? opt.bandOf(under) : render(under), n = Math.min(band.L.length, take.L.length);
  let sv = 0, kv = 0, sb = 0, kb = 0; for (let i = 0; i < n; i += 3) { const a = take.L[i] + take.R[i]; if (Math.abs(a) > 0.02) { sv += a * a; kv++; const q = band.L[i] + band.R[i]; sb += q * q; kb++; } } const g = kv ? clamp((Math.sqrt(sb / kb) / Math.sqrt(sv / kv)) * 10 ** ((opt.above ?? 3) / 20), 0.2, 6) : 1;
  const mix = { L: new Float32Array(n), R: new Float32Array(n) }, part = (x) => (x ? { L: Float32Array.from(x.L.subarray(0, n), (v) => v * g), R: Float32Array.from(x.R.subarray(0, n), (v) => v * g) } : null); let vox = part(take), main = part(take.main), backing = part(take.back);
  // On a desk the voice goes through its own strip, and where lines are doubled the doubles through theirs.
  if (opt.voiceThrough) { if (main) { main = opt.voiceThrough('vocals', main); backing = opt.voiceThrough('backing', backing); vox = { L: new Float32Array(n), R: new Float32Array(n) }; for (let i = 0; i < n; i++) { vox.L[i] = main.L[i] + backing.L[i]; vox.R[i] = main.R[i] + backing.R[i]; } } else vox = opt.voiceThrough('vocals', vox); }
  for (let i = 0; i < n; i++) { mix.L[i] = band.L[i] * 0.9 + vox.L[i]; mix.R[i] = band.R[i] * 0.9 + vox.R[i]; }
  const done = master(mix, n, opt.loud ?? -14);
  return { stereo: done, band: { L: band.L, R: band.R }, under, bandGain: band.gain, vocals: vox, main, backing, seconds: n / RATE, voice: take.voice, words: take.words, lines: take.lines, lrc: take.lrc, wav: () => wav(done) };
}

// A voice on a recording that is already there (your own beat): the take is laid in from the first downbeat, a little above the music,
// and the whole brought to streaming loudness. `take` is what `sing` gave for a song written to that beat's tempo and key.
export function voiceOnAudio(bed, take, from = 0, above = 2) {
  const n = bed.L.length, o = Math.round(from * RATE), vox = { L: new Float32Array(n), R: new Float32Array(n) }; for (let i = 0; i + o < n && i < take.L.length; i++) { vox.L[i + o] = take.L[i]; vox.R[i + o] = take.R[i]; }
  let sv = 0, kv = 0, sb = 0; for (let i = 0; i < n; i += 3) { const a = vox.L[i] + vox.R[i]; if (Math.abs(a) > 0.02) { sv += a * a; kv++; const q = bed.L[i] + (bed.R || bed.L)[i]; sb += q * q; } } const g = kv ? clamp((Math.sqrt(sb / kv) / Math.sqrt(sv / kv)) * 10 ** (above / 20), 0.2, 8) : 1, mix = { L: new Float32Array(n), R: new Float32Array(n) };
  for (let i = 0; i < n; i++) { vox.L[i] *= g; vox.R[i] *= g; mix.L[i] = bed.L[i] * 0.85 + vox.L[i]; mix.R[i] = (bed.R || bed.L)[i] * 0.85 + vox.R[i]; }
  const shift = (x) => ({ ...x, start: +(x.start + from).toFixed(3), end: +(x.end + from).toFixed(3) }), lines = take.lines.map(shift).filter((l) => l.start < n / RATE - 0.5), stamp = (t) => `[${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(2).padStart(5, '0')}]`;
  return { stereo: master(mix, n, -14), vocals: vox, voice: take.voice, lines, words: take.words.map(shift).filter((w) => w.start < n / RATE - 0.2), lrc: lines.map((l) => `${stamp(l.start)} ${l.text}`).join('\n') };
}
