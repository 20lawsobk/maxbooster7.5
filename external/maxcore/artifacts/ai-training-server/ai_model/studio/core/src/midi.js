// MIDI. The same song the synthesizer plays, as a Standard MIDI File (type 1): drums on channel 10, then bass, chords and melody.
import { KIT } from './sound.js';
const PPQ = 480, STEP = PPQ / 4, DRUM_NOTE = { K: 36, S: 38, C: 39, H: 42, R: 42, O: 46, P: 37, X: 49 };
const vlq = (n) => { const b = [n & 127]; while ((n >>= 7)) b.unshift((n & 127) | 128); return b; };
function track(name, events) {
  events.sort((a, b) => a.t - b.t || a.off - b.off); const out = [0, 0xff, 0x03, ...vlq(name.length), ...Buffer.from(name)]; let last = 0;
  for (const e of events) { out.push(...vlq(Math.max(0, Math.round(e.t) - last)), ...e.bytes); last = Math.max(last, Math.round(e.t)); }
  out.push(0, 0xff, 0x2f, 0); const h = Buffer.alloc(8); h.write('MTrk'); h.writeUInt32BE(out.length, 4); return Buffer.concat([h, Buffer.from(out)]);
}
const note = (ev, ch, t, len, n, v) => { n = Math.max(0, Math.min(127, n)); ev.push({ t, off: 1, bytes: [0x90 | ch, n, Math.max(1, Math.min(127, Math.round(v)))] }, { t: t + Math.max(1, len), off: 0, bytes: [0x80 | ch, n, 0] }); };
// parts: which tracks to write (default all). Returns { file: Buffer, tracks: [names] }.
export function midi(song, parts = ['drums', 'bass', 'keys', 'lead']) {
  const K = KIT[song.style], swing = K.swing || 0, T = (bar, s) => bar * 16 * STEP + s * STEP + (s % 2 ? swing * STEP : 0), tr = { drums: [], bass: [], keys: [], lead: [] }; let at = 0;
  for (const sec of song.sections) {
    for (let b = 0; b < sec.bars; b++) {
      const bn = at + b, two = b % 2, chord = song.chords[(b + (sec.shift || 0)) % song.chords.length], root = song.key + chord.root, last = b === sec.bars - 1, soft = sec.soft ? 0.6 : 1;
      if (sec.drums) for (const d of sec.drums[two] || []) { const k = d[0], s = +d.slice(1); if (last && sec.fill && s >= 12 && k !== 'K') continue; note(tr.drums, 9, T(bn, s), STEP / 2, DRUM_NOTE[k] || 42, (k === 'H' ? 70 + 20 * ((s + 1) % 2) : 105) * soft); if (k === 'R') for (const r of [1, 2]) note(tr.drums, 9, T(bn, s) + (r * STEP) / 3, STEP / 4, 42, 55); }
      if (sec.drums && last && sec.fill) for (let s = 12; s < 16; s++) note(tr.drums, 9, T(bn, s), STEP / 2, 38, 50 + (s - 12) * 18);
      if (b === 0 && sec.crash) note(tr.drums, 9, T(bn, 0), STEP * 4, 49, 90);
      if (sec.pad || sec.keys) for (const nt of chord.notes) note(tr.keys, 1, T(bn, 0), 16 * STEP - 10, root + 48 + nt, 70 * soft);
      if (sec.bass) for (const [s, i, l] of song.bass[two] || []) note(tr.bass, 0, T(bn, s), Math.min(l, 16 - s) * STEP - 5, root + 36 + i, 100);
      if (sec.lead) for (const [s, p, l] of song.melody[(b + (sec.shift || 0)) % song.melody.length] || []) note(tr.lead, 2, T(bn, s), l * STEP * 0.92, song.key + 72 + song.scale[p % 7] + 12 * Math.floor(p / 7) - (p > 9 ? 12 : 0), 95);
    }
    at += sec.bars;
  }
  const us = Math.round(60e6 / song.bpm), tempo = track('tempo', [{ t: 0, off: 0, bytes: [0xff, 0x51, 3, (us >> 16) & 255, (us >> 8) & 255, us & 255] }, { t: 0, off: 0, bytes: [0xff, 0x58, 4, 4, 2, 24, 8] }]);
  const names = { drums: 'Drums', bass: 'Bass', keys: 'Chords', lead: 'Melody' }, prog = { bass: [0xc0, 38], keys: [0xc1, 4], lead: [0xc2, 80] }, list = parts.filter((p) => tr[p]);
  const chunks = list.map((p) => track(names[p], [...(prog[p] ? [{ t: 0, off: 0, bytes: prog[p] }] : []), ...tr[p]])), head = Buffer.alloc(14);
  head.write('MThd'); head.writeUInt32BE(6, 4); head.writeUInt16BE(1, 8); head.writeUInt16BE(chunks.length + 1, 10); head.writeUInt16BE(PPQ, 12);
  return { file: Buffer.concat([head, tempo, ...chunks]), tracks: list.map((p) => names[p]) };
}
