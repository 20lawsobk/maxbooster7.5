// MIDI. The same song the synthesizer plays, as a Standard MIDI File (type 1): drums on channel 10, then bass, chords and melody.
import { gridOf } from './sound.js';
const PPQ = 480, STEP = PPQ / 4, DRUM_NOTE = { K: 36, S: 38, C: 39, H: 42, R: 42, O: 46, P: 37, X: 49, M: 37, T: 45, U: 48, D: 51, B: 56, G: 63, V: 75, A: 70 };
const vlq = (n) => { const b = [n & 127]; while ((n >>= 7)) b.unshift((n & 127) | 128); return b; };
function track(name, events) {
  events.sort((a, b) => a.t - b.t || a.off - b.off); const out = [0, 0xff, 0x03, ...vlq(name.length), ...Buffer.from(name)]; let last = 0;
  for (const e of events) { out.push(...vlq(Math.max(0, Math.round(e.t) - last)), ...e.bytes); last = Math.max(last, Math.round(e.t)); }
  out.push(0, 0xff, 0x2f, 0); const h = Buffer.alloc(8); h.write('MTrk'); h.writeUInt32BE(out.length, 4); return Buffer.concat([h, Buffer.from(out)]);
}
const note = (ev, ch, t, len, n, v) => { n = Math.max(0, Math.min(127, n)); ev.push({ t, off: 1, bytes: [0x90 | ch, n, Math.max(1, Math.min(127, Math.round(v)))] }, { t: t + Math.max(1, len), off: 0, bytes: [0x80 | ch, n, 0] }); };
// parts: which tracks to write (default all). Returns { file: Buffer, tracks: [names] }.
export function midi(song, parts = ['drums', 'bass', 'keys', 'lead']) {
  const G = gridOf(song), K = G.K, swing = K.swing || 0, ST = G.steps, T = (bar, s) => (bar * ST + G.warp(s)) * STEP + (s % 2 && !G.compound ? swing * STEP : 0), tr = { drums: [], bass: [], keys: [], lead: [] }; let at = 0;
  for (const sec of song.sections) {
    for (let b = 0; b < sec.bars; b++) {
      const bn = at + b, two = b % 2, chord = sec.chords ? sec.chords[b % sec.chords.length] : song.chords[(b + (sec.shift || 0)) % song.chords.length], root = song.key + chord.root, last = b === sec.bars - 1, soft = sec.soft ? 0.6 : 1;
      if (sec.drums) for (const d of sec.drums[two] || []) { const k = d[0], s = +d.slice(1); if (s >= ST) continue; if (last && sec.fill && s >= ST - 4 && k !== 'K') continue; note(tr.drums, 9, T(bn, s), STEP / 2, DRUM_NOTE[k] || 42, (k === 'H' ? 70 + 20 * ((s + 1) % 2) : 105) * soft); if (k === 'R') for (const r of [1, 2]) note(tr.drums, 9, T(bn, s) + (r * STEP) / 3, STEP / 4, 42, 55); }
      if (sec.drums && last && sec.fill) for (let s = ST - 4; s < ST; s++) note(tr.drums, 9, T(bn, s), STEP / 2, 38, 50 + (s - (ST - 4)) * 18);
      if (b === 0 && sec.crash) note(tr.drums, 9, T(bn, 0), STEP * 4, 49, 90);
      if (sec.pad || sec.keys) for (const nt of chord.notes) note(tr.keys, 1, T(bn, 0), ST * STEP - 10, root + 48 + nt, 70 * soft);
      if (sec.bass) for (const [s, i, l] of (sec.ownBass || song.bass)[two] || []) { if (s < ST) note(tr.bass, 0, T(bn, s), Math.min(l, ST - s) * STEP - 5, root + 36 + i, 100); }
      if (sec.lead) for (const [s, p, l] of (sec.ownMelody || song.melody)[(b + (sec.shift || 0)) % (sec.ownMelody || song.melody).length] || []) if (s < ST) note(tr.lead, 2, T(bn, s), l * STEP * 0.92, song.key + 72 + song.scale[p % 7] + 12 * Math.floor(p / 7) - (p > 9 ? 12 : 0), 95);
    }
    at += sec.bars;
  }
  const us = Math.round(60e6 / song.bpm), tempo = track('tempo', [{ t: 0, off: 0, bytes: [0xff, 0x51, 3, (us >> 16) & 255, (us >> 8) & 255, us & 255] }, { t: 0, off: 0, bytes: [0xff, 0x58, 4, +G.M.name.split('/')[0], Math.log2(+G.M.name.split('/')[1]), G.compound ? 36 : 24, 8] }]);
  const names = { drums: 'Drums', bass: 'Bass', keys: 'Chords', lead: 'Melody' }, prog = { bass: [0xc0, 38], keys: [0xc1, 4], lead: [0xc2, 80] }, list = parts.filter((p) => tr[p]);
  const chunks = list.map((p) => track(names[p], [...(prog[p] ? [{ t: 0, off: 0, bytes: prog[p] }] : []), ...tr[p]])), head = Buffer.alloc(14);
  head.write('MThd'); head.writeUInt32BE(6, 4); head.writeUInt16BE(1, 8); head.writeUInt16BE(chunks.length + 1, 10); head.writeUInt16BE(PPQ, 12);
  return { file: Buffer.concat([head, tempo, ...chunks]), tracks: list.map((p) => names[p]) };
}
