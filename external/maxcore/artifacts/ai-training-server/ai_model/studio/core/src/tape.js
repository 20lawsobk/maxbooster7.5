// THE TAPE. A mix film from one sentence: new songs back to back, each with a moving picture of its own and its title, half an hour
// long if you like. It is what an artist posts as a beat tape or a mix: music first, a picture that moves quietly behind it.
// The model writes every song and takes every picture; ffmpeg only loops each picture under its song and joins the pieces. So half an
// hour of film costs minutes, not hours: the pictures are a few seconds each, made once and played to and fro.
import fs from 'fs'; import os from 'os'; import path from 'path'; import { spawnSync } from 'child_process';
import { word } from './type.js'; import { pngA } from './cutout.js'; import { dice } from './rand.js'; import { RATE, wav as toWav } from './sound.js';
import { loudness } from './analyze.js'; import { markSound, markTags, markOn } from './mark.js';
const clamp = (v, a, b) => Math.max(a, Math.min(b, v)), even = (v) => Math.max(2, Math.round(v) & ~1), two = (n) => String(n).padStart(2, '0');
const clock = (s) => { const t = Math.round(s), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60); return (h ? h + ':' + two(m) : two(m)) + ':' + two(t % 60); };
// What stands behind a song: things the camera has and places it paints, said so that the clip maker reads them. One list per temper.
export const SEEN = {
  calm: ['the ocean at dusk', 'a cassette on a desk at night', 'clouds at sunset', 'a cup on a wooden table by the window', 'mountains at dawn', 'a candle in a dark room', 'headphones on a desk', 'a plant by the window', 'a field in the evening', 'waves at night', 'books on a table', 'a forest in the morning'],
  dark: ['a city at night', 'a neon sign at night', 'a turntable in a dark room', 'a street at night in the rain', 'a speaker in a dark room', 'space', 'a road at night', 'a microphone in a studio', 'drum pads in the dark', 'a phone on a desk at night', 'the ocean at night', 'a vinyl record in the dark'],
  bright: ['a road in the sun', 'a vinyl record on a table', 'the ocean in the morning', 'a turntable in the sun', 'a field at noon', 'a speaker on a shelf', 'clouds at noon', 'keys in warm light', 'a desert at dawn', 'a neon sign', 'mountains in the sun', 'a record sleeve on a wall'],
};
const TEMPER = { calm: 'calm', dreamy: 'calm', sad: 'calm', romantic: 'calm', dark: 'dark', epic: 'dark', energetic: 'bright', happy: 'bright' }, DARK = ['trap', 'drill', 'phonk', 'dubstep', 'techno', 'metal', 'synthwave', 'dnb'], CALM = ['lofi', 'ambient', 'jazz', 'bossa', 'folk', 'rnb', 'soul', 'blues', 'classical', 'orchestral', 'acoustic'];
// How a track is named: two words that suit the temper of the tape.
const FIRST = { calm: ['Low', 'Slow', 'Soft', 'Late', 'Quiet', 'Blue', 'Still', 'Warm', 'Faded', 'Paper', 'Amber', 'Hollow'], dark: ['Night', 'Black', 'Cold', 'Deep', 'Neon', 'Static', 'Midnight', 'Smoke', 'Concrete', 'Silent', 'Heavy', 'After'], bright: ['Gold', 'High', 'Open', 'Sun', 'First', 'Loud', 'Bright', 'Wide', 'New', 'Summer', 'Fast', 'Clear'] };
const LAST = ['Tide', 'Room', 'Window', 'Signal', 'Avenue', 'Hours', 'Letters', 'Motion', 'Garden', 'Circuit', 'Shore', 'Echo', 'Drive', 'Glass', 'Season', 'Weather', 'Harbor', 'Static', 'Morning', 'Line'];
function ff(bin, args, what) { const r = spawnSync(bin, ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 26 }); if (r.status !== 0) { const e = new Error(`The tape could not be put together (${what}): ${String(r.stderr).trim().split('\n').pop().slice(0, 200)}`); e.status = 500; throw e; } }
// A line of text as a picture with nothing behind it, for ffmpeg to lay over the film.
function line(text, size, file, shade = 0.75) { const w = word({ text, size: Math.max(8, Math.round(size)), shade, rim: 0.02 }); fs.writeFileSync(file, pngA(w.d, w.W, w.H)); return w; }

/**
 * { brief, minutes (2..30, default 30) | seconds, tracks, styles: [..], name, artist, width, height | side, fps, seed, loop (seconds of picture per track), out }
 * -> { mp4, plan: { tape, name, artist, seconds, width, height, fps, tracks: [{ n, title, start, end, style, bpm, key, shows }], chapters, tracklist, took } }
 * `api` is what the studio gives it: song(req), clip(req), brief(text), understand(text), styles, ffmpeg.
 */
export async function makeTape(api, req = {}, run = {}) {
  const t0 = Date.now(), bin = api.ffmpeg || 'ffmpeg', text = String(req.brief || req.prompt || '').slice(0, 600), seed = String(req.seed ?? text ?? 'tape'), r = dice('tape' + seed);
  if (!text.trim() && !req.styles && !req.style) { const e = new Error('A tape needs a sentence: what kind of music, and whose it is.'); e.status = 400; throw e; }
  const u = api.understand(text), b = api.brief(text), fail = (m) => { const e = new Error(m); e.status = 400; return e; };
  const total = clamp(Number(req.minutes) ? Number(req.minutes) * 60 : Number(req.seconds) || Number(u.seconds) || 1800, 60, 1800), n = clamp(Math.round(Number(req.tracks) || total / 156), 1, 16), gap = 0.8, each = total / n;
  const wide = req.side ? (req.tall ? [req.side, (req.side * 16) / 9] : [(req.side * 16) / 9, req.side]) : [req.width || 1280, req.height || 720], W = even(clamp(wide[0], 160, 1920)), H = even(clamp(wide[1], 160, 1920)), fps = clamp(Math.round(Number(req.fps) || 24), 12, 30);
  const known = api.styles || [], styles = (Array.isArray(req.styles) && req.styles.length ? req.styles : [req.style || u.style || 'lofi']).map((s) => String(s).toLowerCase()); for (const s of styles) if (known.length && !known.includes(s)) throw fail(`style must be one of: ${known.join(', ')}.`);
  const temper = TEMPER[u.mood] || (styles.some((s) => DARK.includes(s)) ? 'dark' : styles.some((s) => CALM.includes(s)) ? 'calm' : 'bright'), name = String(req.name || b.topic || '').slice(0, 60) || null, artist = String(req.artist || b.name || '').slice(0, 40) || null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tape-')), out = req.out || path.join(dir, 'tape.mp4'), at = (f) => path.join(dir, f), seen = [...SEEN[temper]], order = []; while (order.length < n) { if (!seen.length) seen.push(...SEEN[temper]); order.push(seen.splice(r.int(0, seen.length - 1), 1)[0]); }
  const titles = new Set(), tracks = [], parts = [], sounds = []; let frames = 0, samples = 0, peak = 0;
  try {
    for (let i = 0; i < n; i++) {
      if (run.cancelled?.()) { const e = new Error('Stopped.'); e.cancelled = true; throw e; }
      // The song: as long as its share of the tape, set to the loudness of the whole, marked, with a breath of silence after it.
      const style = styles[i % styles.length], len = Math.round((each - gap) * 10) / 10, made = api.song({ style, mood: u.mood, seconds: len, seed: `${seed}:song${i}`, ...(req.band ? { band: req.band } : {}) }), s = made.stereo, m = s.L.length;
      let p = 0; for (let k = 0; k < m; k++) { const a = Math.max(Math.abs(s.L[k]), Math.abs(s.R[k])); if (a > p) p = a; } const lufs = loudness([s.L, s.R], RATE).integrated, g = Math.min(10 ** ((-14 - lufs) / 20), 0.8 / Math.max(p, 1e-6)), pad = Math.round(gap * RATE), L = new Float32Array(m + pad), R = new Float32Array(m + pad); for (let k = 0; k < m; k++) { L[k] = s.L[k] * g; R[k] = s.R[k] * g; } peak = Math.max(peak, p * g);
      // Whole frames for every track, so that picture and sound stay together to the last one.
      const f = Math.round(((samples + L.length) / RATE) * fps) - frames, secs = f / fps, keep = Math.round(((frames + f) / fps) * RATE) - samples, sound = { L: keep === L.length ? L : (() => { const x = new Float32Array(keep); x.set(L.subarray(0, Math.min(keep, L.length))); return x; })(), R: keep === R.length ? R : (() => { const x = new Float32Array(keep); x.set(R.subarray(0, Math.min(keep, R.length))); return x; })() };
      if (markOn()) markSound(sound, RATE, undefined, undefined, samples); fs.writeFileSync(at(`a${i}.wav`), toWav(sound)); sounds.push(at(`a${i}.wav`));
      // Its title: two words that suit the temper of the tape, no two tracks the same. (Drawn from lists; the model does not write titles.)
      let title = null; for (let k = 0; !title && k < 60; k++) { const t = `${r.any(FIRST[temper])} ${r.any(LAST)}`; if (!titles.has(t.toLowerCase()) && t.toLowerCase() !== String(name || '').toLowerCase()) title = t; } title = title || `Track ${i + 1}`; titles.add(title.toLowerCase());
      // Its picture: a few seconds from the clip maker, without sound, played to and fro so that it never jumps.
      const shows = order[i], loop = clamp(Number(req.loop) || 5, 3, 10); await api.clip({ prompt: shows, seconds: loop, width: W, height: H, fps, seed: `${seed}:clip${i}`, sound: false, mood: u.mood, out: at(`c${i}.mp4`) });
      ff(bin, ['-i', at(`c${i}.mp4`), '-filter_complex', '[0:v]split[a][b];[b]reverse[r];[a][r]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-g', String(fps), '-pix_fmt', 'yuv420p', at(`l${i}.mp4`)], 'a loop');
      // Over it: the title large for the first seconds, then small in the corner for as long as the song plays. Out of black, into black.
      const big = line(title, H * 0.09, at(`t${i}.png`)), sm = line(`${two(i + 1)}  ${title}${artist ? '  ·  ' + artist : ''}`, H * 0.034, at(`s${i}.png`), 0.6), mx = Math.round(W * 0.05), fade = Math.min(0.8, secs / 4), on = Math.min(7, secs / 2);
      const bx = Math.max(0, Math.min(mx, W - big.W)), by = Math.round(H * 0.8 - big.H), sx = Math.max(0, Math.min(mx, W - sm.W)), sy = Math.round(H * 0.94 - sm.H);
      ff(bin, ['-stream_loop', '-1', '-i', at(`l${i}.mp4`), '-framerate', String(fps), '-loop', '1', '-i', at(`t${i}.png`), '-framerate', String(fps), '-loop', '1', '-i', at(`s${i}.png`), '-filter_complex',
        `[1:v]format=rgba,fade=t=in:st=0.5:d=0.6:alpha=1,fade=t=out:st=${(on - 0.8).toFixed(2)}:d=0.8:alpha=1[t];[2:v]format=rgba,fade=t=in:st=${on.toFixed(2)}:d=0.8:alpha=1[s];[0:v]fps=${fps},setpts=N/${fps}/TB[b];[b][t]overlay=${bx}:${by}:enable='lt(t,${on.toFixed(2)})'[x];[x][s]overlay=${sx}:${sy}:enable='gte(t,${on.toFixed(2)})',fade=t=in:st=0:d=${fade},fade=t=out:st=${(secs - fade).toFixed(3)}:d=${fade}[v]`,
        '-map', '[v]', '-frames:v', String(f), '-r', String(fps), '-c:v', 'libx264', '-preset', req.preset || 'veryfast', '-crf', String(req.crf || 26), '-maxrate', `${Math.round((W * H * 2.6) / 1000)}k`, '-bufsize', `${Math.round((W * H * 5.2) / 1000)}k`, '-g', String(fps * 2), '-pix_fmt', 'yuv420p', '-video_track_timescale', '12288', at(`v${i}.mp4`)], 'a track');
      parts.push(at(`v${i}.mp4`)); for (const x of [`c${i}.mp4`, `l${i}.mp4`]) fs.rmSync(at(x), { force: true });
      tracks.push({ n: i + 1, title, start: +(frames / fps).toFixed(3), end: +((frames + f) / fps - gap).toFixed(3), style: made.info?.style || style, bpm: made.info?.bpm, key: made.info?.key, shows }); frames += f; samples += keep; run.progress?.((i + 1) / (n + 1));
    }
    // Joined without making the picture again; the sound packed once; the tracks written into the file as chapters.
    const esc = (f) => `file '${f.replace(/'/g, "'\\''")}'`; fs.writeFileSync(at('v.txt'), parts.map(esc).join('\n')); fs.writeFileSync(at('a.txt'), sounds.map(esc).join('\n'));
    const meta = [';FFMETADATA1', ...(name ? [`title=${name}`] : []), ...(artist ? [`artist=${artist}`] : []), ...tracks.flatMap((t, i) => ['[CHAPTER]', 'TIMEBASE=1/1000', `START=${Math.round(t.start * 1000)}`, `END=${Math.round((tracks[i + 1]?.start ?? frames / fps) * 1000)}`, `title=${t.title.replace(/[=;#\\\n]/g, ' ')}`])].join('\n'); fs.writeFileSync(at('m.txt'), meta);
    ff(bin, ['-f', 'concat', '-safe', '0', '-i', at('a.txt'), '-c:a', 'aac', '-b:a', '192k', at('a.m4a')], 'the sound');
    ff(bin, ['-f', 'concat', '-safe', '0', '-i', at('v.txt'), '-i', at('a.m4a'), '-i', at('m.txt'), '-map', '0:v', '-map', '1:a', '-map_metadata', '2', '-map_chapters', '2', '-c', 'copy', ...(markOn() ? markTags() : []), '-movflags', '+faststart', out], 'the film');
    const seconds = +(frames / fps).toFixed(3), chapters = tracks.map((t, i) => ({ title: t.title, start: t.start, end: +(tracks[i + 1]?.start ?? seconds).toFixed(3) }));
    return { mp4: req.out ? out : fs.readFileSync(out), plan: { tape: true, name, artist, seconds, width: W, height: H, fps, mood: u.mood || null, temper, tracks, chapters, tracklist: tracks.map((t) => `${clock(t.start)} ${t.title}`).join('\n'), peak: +(20 * Math.log10(Math.max(peak, 1e-6))).toFixed(1), took: +((Date.now() - t0) / 1000).toFixed(1) } };
  } finally { if (req.out) fs.rmSync(dir, { recursive: true, force: true }); else for (const f of fs.readdirSync(dir)) if (f !== 'tape.mp4') fs.rmSync(at(f), { force: true }); }
}
