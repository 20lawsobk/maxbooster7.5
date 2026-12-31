// Checks for what came last: every template in a design, and what follows in this file as it is added.
// node --test tests/more.test.mjs
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'fs'; import os from 'os'; import path from 'path'; import { fileURLToPath } from 'url'; import { execFileSync, spawnSync } from 'child_process';
process.env.STUDIO_CACHE ||= path.join(os.tmpdir(), 'studio-voices'); process.env.STUDIO_SHOTS ||= path.join(os.tmpdir(), 'studio-shots-test');
import { open } from '../src/studio.js'; import { scriptFrom, WRITTEN_OUT } from '../src/notes.js'; import { isLong } from '../src/long.js'; import { narrate } from '../src/voice.js'; import { dice } from '../src/rand.js'; import { movesOf, apart, beginsLike, movement } from '../src/takes.js'; import { hearVoice, likeScript, CONSENT } from '../src/like.js'; import { phrasesOf } from '../src/spoken.js'; import { checkProject } from '../src/handoff.js'; import { shelf as peakAt } from '../src/mix.js'; import { TEMPLATES, templates, templateCount, templateNamed, fromTemplate, DESIGN_LOOKS, DESIGN_COLOURS } from '../src/templates.js'; import { lookNames } from '../src/looks.js'; import { EFFECTS } from '../src/sfx.js';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), S = open({ learned: false }), TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'more-')), at = (f) => path.join(TMP, f); process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const small = (file, t, w = 90, h = 160) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}:flags=area`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 26 }); assert.equal(r.status, 0, String(r.stderr)); return r.stdout; };
// How much colour a frame has, and how many of its points are near one colour.
const colour = (b) => { let s = 0; for (let i = 0; i < b.length; i += 3) s += Math.max(b[i], b[i + 1], b[i + 2]) - Math.min(b[i], b[i + 1], b[i + 2]); return s / (b.length / 3); }, near = (b, [r, g, bl], by = 60) => { let n = 0; for (let i = 0; i < b.length; i += 3) if (Math.abs(b[i] - r) + Math.abs(b[i + 1] - g) + Math.abs(b[i + 2] - bl) < by) n++; return n; };
// What every template needs, given: enough to make a film from each.
const GIVEN = { title: 'Midnight Sleeve', name: 'B-Lawz', date: 'June 3', days: 3, lines: ['Flat white  3.50', 'Cold brew  4', 'Oat cortado  4.20'], steps: ['Grind the beans', 'Pour the water', 'Wait four minutes'], dates: ['June 3  Detroit', 'June 5  Chicago'], figures: ['40  beats', '12  genres'], quote: 'The low end is unreal.', who: 'Dre', number: '10K', what: 'streams', place: 'Detroit', when: 'Friday 8 pm', line: 'Doors open at seven', question: 'Stems or two-track?', answer: 'Stems, every time.', problem: 'Mixes that fall apart in the car.', solution: 'A master that holds.', prize: 'A free beat', to: 'Everyone who came', guest: 'Lena', price: '$20', offer: '20% off', until: 'Sunday', options: ['Stems', 'Two-track'], myth: 'Louder is better.', fact: 'Clean is better.', goal: '$5,000', how: 'Link in bio', ingredients: ['Beans', 'Water'], art_file: 'cover.png', song_file: 'song.wav', lyrics: 'One line', clips: ['a.mp4'], voice_file: 'talk.wav', before_file: 'a.png', after_file: 'b.png' };

test('templates: sixty-two, each in nineteen looks and seven colours, a page at a time', () => {
  assert.equal(TEMPLATES.length, 62); assert.equal(templates().length, 62); assert.equal(templateCount(), 62 * 19 * 7); assert.ok(templateCount() >= 5000); assert.deepEqual(S.calls.templates().map((t) => t.id), TEMPLATES);
  for (const l of DESIGN_LOOKS) assert.ok(lookNames().includes(l), `${l} is a look a film can be finished in`); for (const c of Object.values(DESIGN_COLOURS)) assert.match(c, /^#[0-9a-f]{6}$/);
  // every one of them has a name of its own, and the pages hold them all
  const seen = new Set(); let pages = 0; for (let page = 1; ; page++) { const p = S.calls.templates({ page, size: 500 }); assert.equal(p.count, templateCount()); pages = p.pages; for (const t of p.templates) { assert.ok(!seen.has(t.id), t.id); seen.add(t.id); assert.equal(t.id, `${t.template}.${t.look}.${t.colour}`); assert.ok(t.title && t.about && Array.isArray(t.needs)); } if (page >= p.pages) break; } assert.equal(seen.size, templateCount()); assert.equal(pages, Math.ceil(templateCount() / 500));
  assert.equal(templates({ template: 'menu' }).count, 133); assert.equal(templates({ look: 'noir', colour: 'gold' }).count, 62); assert.deepEqual(templates({ look: 'noir', colour: 'gold', find: 'menu' }).templates.map((t) => t.id), ['menu.noir.gold']); assert.equal(templates({ template: 'menu', page: 3, size: 50 }).templates.length, 33); assert.equal(templates({ page: 999 }).templates.length, 0);
  assert.throws(() => templates({ template: 'nothing' }), /no template "nothing"/); assert.throws(() => templates({ look: 'purple' }), /one of these looks/); assert.throws(() => templates({ colour: 'beige' }), /one of these colours/);
  // a name is a template, or a template in a look, a colour or both, in either order
  assert.deepEqual(templateNamed('release'), { id: 'release', look: undefined, colour: undefined }); assert.deepEqual(templateNamed('Release.Noir.Gold'), { id: 'release', look: 'noir', colour: 'gold' }); assert.deepEqual(templateNamed('release.gold.noir'), { id: 'release', look: 'noir', colour: 'gold' }); assert.deepEqual(templateNamed('release.vhs'), { id: 'release', look: 'vhs', colour: undefined }); assert.throws(() => templateNamed('release.purple'), /no look and no colour/); assert.throws(() => templateNamed('nothing.noir'), /no template/);
  // each makes its request from what it is given, says what is missing, and names only sound effects there are
  for (const id of TEMPLATES) { const t = templates().find((x) => x.id === id), req = fromTemplate({ template: id, ...GIVEN }); assert.ok(req.brief && req.from_template === id, id); for (const fx of req.sfx || []) assert.ok(EFFECTS.includes(fx.name), `${id}: ${fx.name}`); for (const ti of req.titles || []) assert.ok(ti.text && ti.text.length <= 160, id); if (t.needs.length) assert.throws(() => fromTemplate({ template: id }), new RegExp(`The ${id} template needs`), id); }
  // the design goes into the request, and what the request says itself comes first
  const d = fromTemplate({ template: 'release.noir.gold', title: 'X' }); assert.equal(d.look, 'noir'); assert.equal(d.color, '#ffd23f'); assert.deepEqual(d.template_design, { look: 'noir', colour: 'gold' }); const own = fromTemplate({ template: 'release.noir.gold', title: 'X', look: 'vhs', color: '#00ff00' }); assert.equal(own.look, 'vhs'); assert.equal(own.color, '#00ff00'); assert.equal(fromTemplate({ template: 'release', title: 'X' }).look, undefined);
});

test('a film from a template in a design: the look is its look, the colour is the colour of its pills, and the words are yours', { skip: !hasFfmpeg, timeout: 600000 }, async () => {
  const lines = ['Flat white  3.50', 'Cold brew  4', 'Oat cortado  4.20'], film = async (id) => { const r = await S.calls.film({ template: id, lines, side: 160, seed: 'tpl', out: at(id + '.mp4') }); assert.equal(r.plan.template, id); return { r, f: small(at(id + '.mp4'), 1.2) }; };
  const ng = await film('menu.noir.gold'), nr = await film('menu.noir.red'), vg = await film('menu.vivid.gold'), plain = await film('menu');
  assert.deepEqual(ng.r.plan.timeline.titles.slice(1).map((t) => t.text), ['FLAT WHITE 3.50', 'COLD BREW 4', 'OAT CORTADO 4.20'], 'the dishes are the ones given');
  // black and white against full colour: the same film, another finish
  assert.ok(colour(ng.f) < 6 && colour(vg.f) > colour(plain.f) + 5 && colour(plain.f) > 15, `noir ${colour(ng.f).toFixed(1)}, as it comes ${colour(plain.f).toFixed(1)}, vivid ${colour(vg.f).toFixed(1)}`);
  // the pill is in the colour of the design, also where the picture has none
  const gold = [255, 210, 63], red = [255, 77, 77]; assert.ok(near(ng.f, gold) > 40 && near(ng.f, red) === 0, `gold: ${near(ng.f, gold)} points of gold, ${near(ng.f, red)} of red`); assert.ok(near(nr.f, red) > 40 && near(nr.f, gold) === 0, `red: ${near(nr.f, red)} points of red, ${near(nr.f, gold)} of gold`);
  // a new template that is spoken: the steps are said in the order given
  const rec = await S.calls.film({ template: 'recipe.warm.mint', title: 'Pour over', steps: ['Grind the beans', 'Pour the water', 'Wait four minutes'], ingredients: ['Beans', 'Water'], side: 160, seed: 'tpl', out: at('recipe.mp4') }); assert.deepEqual(rec.plan.lines, ['Grind the beans.', 'Pour the water.', 'Wait four minutes.']); assert.ok(rec.plan.said.length >= 9); assert.ok(rec.plan.timeline.titles.some((t) => /BEANS · WATER/.test(t.text)) && rec.plan.timeline.titles.filter((t) => /^STEP \d$/.test(t.text)).length === 3);
});

test('a tape: new songs back to back, each with its own moving picture and its title, the tracks as chapters', { skip: !hasFfmpeg }, async () => {
  const out = at('tape.mp4'), r = await S.calls.tape({ brief: 'A lofi beat tape called "Low Tide" by B-Lawz', minutes: 2.5, tracks: 3, side: 180, seed: 'a', out }), p = r.plan;
  assert.equal(p.name, 'Low Tide'); assert.equal(p.artist, 'B-Lawz'); assert.equal(p.tracks.length, 3); assert.equal(new Set(p.tracks.map((t) => t.title)).size, 3); assert.equal(new Set(p.tracks.map((t) => t.shows)).size, 3); assert.ok(p.tracks.every((t) => t.style === 'lofi' && t.bpm > 50));
  // As long as asked within a few seconds (a song ends on its outro, not in mid-bar); picture and sound are the same length.
  const probe = JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,duration', '-show_chapters', '-of', 'json', out]).stdout), v = probe.streams.find((s) => s.codec_type === 'video'), a = probe.streams.find((s) => s.codec_type === 'audio');
  assert.ok(Math.abs(p.seconds - 150) < 12, `${p.seconds} s`); assert.ok(Math.abs(Number(probe.format.duration) - p.seconds) < 0.1); assert.deepEqual([v.width, v.height], [320, 180]); assert.ok(Math.abs(Number(v.duration) - Number(a.duration)) < 0.1);
  // The tracks are the chapters of the file, and a list to paste under the film.
  assert.deepEqual(probe.chapters.map((c) => c.tags.title), p.tracks.map((t) => t.title)); assert.deepEqual(probe.chapters.map((c) => +Number(c.start_time).toFixed(2)), p.tracks.map((t) => +t.start.toFixed(2)));
  assert.deepEqual(p.tracklist.split('\n').map((l) => l.slice(6)), p.tracks.map((t) => t.title)); assert.match(p.tracklist, /^00:00 /);
  // The whole at the loudness films have, its peak held after packing.
  const told = String(spawnSync('ffmpeg', ['-v', 'info', '-i', out, '-af', 'ebur128=peak=true', '-f', 'null', '-']).stderr), last = (re) => Number(told.match(re).pop().match(/-?[\d.]+/)[0]), I = last(/I:\s+-?[\d.]+ LUFS/g), peak = last(/Peak:\s+-?[\d.]+ dBFS/g);
  assert.ok(Math.abs(I + 14) < 1, `loudness ${I}`); assert.ok(peak <= -1, `peak ${peak}`);
  // Every track comes out of black. Its picture is a loop played to and fro: a whole round later it shows the same again, in between it has moved.
  const g = (t) => small(out, t, 160, 90), mean = (b) => b.reduce((s, x) => s + x, 0) / b.length, diff = (x, y, f = () => true) => { let s = 0, n = 0; for (let i = 0; i < x.length; i++) if (f(i)) { s += Math.abs(x[i] - y[i]); n++; } return s / n; };
  for (const t of p.tracks) { const dark = mean(g(t.start + 0.05)), mid = mean(g(t.start + 21)); assert.ok(dark < mid * 0.5, `track ${t.n} starts out of black (${dark.toFixed(0)} against ${mid.toFixed(0)})`); }
  const t0 = p.tracks[1].start, round = 10, same = diff(g(t0 + 15), g(t0 + 15 + round)), moved = diff(g(t0 + 15), g(t0 + 15 + round / 4)); assert.ok(same < 2.5, `a round later ${same.toFixed(2)}`); assert.ok(moved > same * 1.5, `moved ${moved.toFixed(2)} against ${same.toFixed(2)}`);
  // The title stands large at first and small in the corner afterwards: where the large one stood, the picture a round later is without it.
  const band = (i) => { const q = Math.floor(i / 3), y = Math.floor(q / 160), x = q % 160; return y >= 56 && y < 74 && x < 120; }, large = diff(g(t0 + 3), g(t0 + 3 + round), band); assert.ok(large > same * 3 && large > 6, `the large title changes its band by ${large.toFixed(1)}`);
  // It says what it is, and what a tape cannot be made of is said plainly.
  const mark = S.calls.mark({ file: out }); if (process.env.SHOW) console.log(JSON.stringify(mark)); assert.equal(mark.sound.found, true); assert.equal(mark.picture.found, true); assert.equal(mark.made_by_machine, true);
  await assert.rejects(() => S.calls.tape({}), /needs a sentence/); await assert.rejects(() => S.calls.tape({ brief: 'a tape', styles: ['nope'] }), /style must be one of/);
});

const NOTES = `# The Roman Empire
- Rome was founded in 753 BC, according to legend
- 27 BC – Augustus becomes the first emperor
- At its height, ca. 117 AD under Trajan, the empire held approx. 5 million square km & about 60 million people
* The Romans built ~80,000 km of roads; many of them are still in use, e.g. the Via Appia near Rome, and their aqueducts carried water for 500 years
- It was governed from Rome (later also from Constantinople)
- It was governed from Rome (later also from Constantinople)
- More at https://en.wikipedia.org/wiki/Roman_Empire
Why it fell:
- The western half fell in 476 AD w/ the last emperor, Romulus Augustulus
- The eastern half lasted until 1453, when Constantinople fell to the Ottomans. That is almost 1,000 years longer.`;
const wordsOf = (t) => (String(t).toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’%-]*/gu) || []);

test('notes become a script: your points in your order, made speakable, cut to length, and not a word added', async () => {
  const all = scriptFrom(NOTES), lines = all.script.split('\n').filter((l) => l && !l.startsWith('#'));
  // Everything is used; said twice is said once; a line that only points at a link is gone and counted; headings stay headings.
  assert.equal(all.told.points, 9); assert.equal(all.told.lines, 9); assert.deepEqual(all.told.left_out, []); assert.equal(all.told.links_left_out, 1); assert.deepEqual(all.told.headings, ['The Roman Empire', 'Why it fell']);
  assert.ok(all.told.long && isLong({ script: all.script }), 'two headings make a film in chapters'); assert.deepEqual(all.script.split('\n').filter((l) => l.startsWith('# ')), ['# The Roman Empire', '# Why it fell']);
  // Shorthand is written out, a label gets its colon, brackets become commas, and a sentence too long for one breath is two.
  assert.ok(lines.includes('27 BC: Augustus becomes the first emperor.')); assert.ok(lines.includes('It was governed from Rome, later also from Constantinople.'));
  assert.ok(lines.includes('At its height, about 117 AD under Trajan, the empire held about 5 million square kilometres and about 60 million people.'));
  assert.ok(lines.includes('And their aqueducts carried water for 500 years.') && lines.some((l) => l.endsWith('for example the Via Appia near Rome.')));
  assert.ok(lines.includes('The western half fell in 476 AD with the last emperor, Romulus Augustulus.')); assert.ok(!lines.some((l) => /https?:|wikipedia|More at/.test(l)));
  // Not a word that is not in the notes, apart from what the shorthand stands for.
  const mine = new Set([...wordsOf(NOTES), ...WRITTEN_OUT]), added = [...new Set(lines.flatMap(wordsOf))].filter((w) => !mine.has(w)); assert.deepEqual(added, []);
  // A short film takes the points that carry most, in your order, and names the rest.
  const short = scriptFrom(NOTES, { seconds: 14 }); assert.deepEqual(short.script, ['Rome was founded in 753 BC, according to legend.', '27 BC: Augustus becomes the first emperor.', 'The western half fell in 476 AD with the last emperor, Romulus Augustulus.']);
  assert.ok(short.told.words <= Math.round((14 - 1.6) * 2.45)); assert.equal(short.told.left_out.length, 6); assert.equal(short.told.long, false);
  assert.deepEqual(scriptFrom(['First point', 'second point here.']).script, ['First point.', 'Second point here.']); assert.throws(() => scriptFrom('  \n- \n'), /at least one point/); assert.throws(() => scriptFrom('https://example.com'), /at least one point/);
});

test('a film from notes says them and nothing else', { skip: !hasFfmpeg }, async () => {
  const r = await S.calls.film({ brief: 'A short film about the Roman Empire', notes: NOTES, seconds: 14, side: 160, seed: 'n', out: at('rome.mp4') }), p = r.plan, said = p.captions.map((c) => c.text).join(' ');
  assert.deepEqual(p.lines, scriptFrom(NOTES, { seconds: 14 }).script); assert.equal(p.notes.left_out.length, 6); assert.match(said, /Augustus/); assert.match(said, /476/); assert.ok(p.said.length > 0, 'a voice says them');
  // Without a length the film is as long as the notes need.
  const few = await S.calls.film({ brief: 'About our studio', notes: ['We opened in 2019.', 'Two rooms, one live room.', 'Open every day from 10 to 22.', 'Book by phone.'], side: 160, seed: 'n', out: at('few.mp4') });
  assert.equal(few.plan.lines.length, 4); assert.equal(few.plan.notes.left_out.length, 0); assert.ok(few.plan.seconds >= 8 && few.plan.seconds <= 16, `${few.plan.seconds} s`);
});

// Footage as it comes out of a camera, made here: sentences by a built-in voice with pauses, a sentence said twice, a start broken off.
const VR = 24000, SAID = ['So this is the new pack.', 'Forty beats, all made after dark.', 'The drums hit hard and the low end stays clean.', 'It is twenty percent off until Friday.', 'The link is in my bio.'];
const say = (t, o = {}) => narrate([t], { voice: 'joe', speed: o.speed || 1, pitch: o.pitch || 0 }).samples, quiet = (sec) => new Float32Array(Math.round(sec * VR));
// Said again as a person says it again: the pace drifts, the pitch with it, the room hisses otherwise.
const again = (x, seed) => { const q = dice('again' + seed), out = []; let pos = 0, rate = 0.9 + q() * 0.25, aim = rate; while (pos < x.length - 2) { if (out.length % 2400 === 0) aim = 0.86 + q() * 0.32; rate += (aim - rate) * 0.0006; const i = Math.floor(pos), f = pos - i; out.push(x[i] * (1 - f) + x[i + 1] * f + (q() - 0.5) * 0.004); pos += rate; } return Float32Array.from(out); };
// A held sound, made up: a voice's hum on one note with the mouth held still (an "uh" that lasts), a little unsteady as a person's is.
const heldSound = (sec = 0.5) => { const q = dice('held'), out = new Float32Array(Math.round(sec * VR)), f0 = 118, form = [[620, 90], [1250, 120], [2500, 180]]; let ph = 0, jit = 1; for (let i = 0; i < out.length; i++) { if (i % 240 === 0) jit = 1 + (q() - 0.5) * 0.02; ph += (2 * Math.PI * f0 * jit) / VR; let v = 0; for (let h = 1; h * f0 < 4000; h++) { const f = h * f0; let g = 0.02; for (const [c, w] of form) g += Math.exp(-(((f - c) / w) ** 2)); v += (g / h ** 0.5) * Math.sin(h * ph); } out[i] = v * 0.09 * Math.min(1, i / 700, (out.length - i) / 900); } return out; };
const footageOf = (parts, file) => { const n = parts.reduce((a, p) => a + p.length, 0), x = new Float32Array(n), q = dice('room' + file); let at = 0; for (const p of parts) { x.set(p, at); at += p.length; } for (let i = 0; i < n; i++) x[i] += (q() - 0.5) * 0.003; const raw = file + '.f32'; fs.writeFileSync(raw, Buffer.from(x.buffer)); const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=160x90:r=24:d=${(n / VR).toFixed(3)}`, '-f', 'f32le', '-ar', String(VR), '-ac', '1', '-i', raw, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file]); assert.equal(r.status, 0, String(r.stderr)); return n / VR; };

test('takes: a sentence said again is told from another sentence, a broken start from a new one, a held sound from a word', async () => {
  const A = SAID.map((t) => movesOf(say(t), 0, 60, VR)), B = SAID.map((t, i) => movesOf(again(say(t, { speed: 0.93, pitch: 0.6 }), 'b' + i), 0, 60, VR)), same = SAID.map((_, i) => apart(A[i], B[i])), other = []; for (let i = 0; i < SAID.length; i++) for (let j = 0; j < SAID.length; j++) if (i !== j) other.push(apart(A[i], B[j]));
  assert.ok(Math.max(...same) < 0.8 && Math.min(...other) > 0.95, `same at most ${Math.max(...same).toFixed(2)}, another at least ${Math.min(...other).toFixed(2)}`);
  const cut = (i) => { const x = again(say(SAID[i], { speed: 0.96 }), 'f' + i); return movesOf(x.subarray(0, Math.round(x.length * 0.42)), 0, 60, VR); }, begun = [2, 3].map((i) => beginsLike(cut(i), A[i])), not = [2, 3].flatMap((i) => SAID.map((_, j) => (j === i ? null : beginsLike(cut(i), A[j]))).filter((v) => v !== null));
  assert.ok(Math.max(...begun) < 0.8 && Math.min(...not) > 0.95, `begun ${Math.max(...begun).toFixed(2)}, not ${Math.min(...not).toFixed(2)}`);
  const h = movement(movesOf(heldSound(), 0, 60, VR)), talk = movement(A[2]); assert.ok(h < talk * 0.35, `a held sound moves ${h.toFixed(2)}, talk ${talk.toFixed(2)}`);
});

test('a first cut keeps the last take of a sentence said twice, drops a start that was broken off and a held sound, and can leave them in', { skip: !hasFfmpeg }, async () => {
  const s2a = again(say(SAID[1], { speed: 0.93, pitch: 0.6 }), 'a'), s2b = again(say(SAID[1], { speed: 1.06, pitch: -0.4 }), 'b'), s3 = say(SAID[2]), start = again(say(SAID[2], { speed: 0.96 }), 's'), s3start = start.subarray(0, Math.round(start.length * 0.42));
  const parts = [quiet(0.8), say(SAID[0]), quiet(1.0), s2a, quiet(0.9), s2b, quiet(1.1), s3start, quiet(0.6), s3, quiet(0.35), heldSound(0.5), quiet(0.35), say(SAID[3]), quiet(1.0), say(SAID[4]), quiet(0.5)], file = at('raw.mp4'), len = footageOf(parts, file);
  const cutIt = async (extra, name) => (await S.calls.talk({ footage: [file], side: 120, music: false, seed: 't', out: at(name), ...extra })).plan.talk, t = await cutIt({}, 'cut.mp4'), secs = (x) => x.length / VR;
  assert.equal(t.takes.length, 5, JSON.stringify(t.takes)); assert.deepEqual([t.removed.retakes, t.removed.false_starts, t.removed.fillers], [1, 1, 1]);
  // The take of the second sentence that stays is the later one, and each take holds its whole sentence.
  const second = 0.8 + secs(parts[1]) + 1.0 + secs(s2a) + 0.9; assert.ok(Math.abs(t.takes[1].from - second) < 0.25, `the second take begins at ${t.takes[1].from}, said again at ${second.toFixed(2)}`); assert.ok(t.takes[1].to - t.takes[1].from >= secs(s2b) - 0.1);
  const kept = [parts[1], s2b, s3, parts[13], parts[15]].reduce((a, p) => a + secs(p), 0), total = t.takes.reduce((a, k) => a + k.to - k.from, 0); assert.ok(Math.abs(total - kept) < 1.2, `${total.toFixed(1)} s kept, the five sentences are ${kept.toFixed(1)} s`); assert.ok(t.removed.said_again > secs(s2a) + secs(s3start) - 0.4);
  // Left in when asked: then the two takes, the broken start and the held sound are all in the cut.
  const all = await cutIt({ retakes: false, fillers: false }, 'all.mp4'); assert.deepEqual([all.removed.retakes, all.removed.false_starts, all.removed.fillers], [0, 0, 0]); assert.ok(all.takes.length >= 6); assert.ok(all.takes.reduce((a, k) => a + k.to - k.from, 0) > total + secs(s2a) + secs(s3start) - 0.3);
  // The second take can be in a second clip.
  const one = at('one.mp4'), two = at('two.mp4'); footageOf([quiet(0.5), say(SAID[0]), quiet(1.0), s2a, quiet(0.6)], one); footageOf([quiet(0.5), s2b, quiet(1.0), s3, quiet(0.5)], two);
  const both = (await S.calls.talk({ footage: [one, two], side: 120, music: false, seed: 't', out: at('both.mp4') })).plan.talk; assert.equal(both.removed.retakes, 1); assert.deepEqual(both.takes.map((k) => k.file), ['one.mp4', 'two.mp4', 'two.mp4']);
  void len;
});

// Somebody to be like, made here: one built-in voice moved up, slowed and brightened, reading the consent line and then the script.
const somebody = (file, { voice = 'mike', pitch = 2.5, speed = 0.92, lines = likeScript(), first } = {}) => { const parts = lines.map((l, i) => narrate([l], i === 0 && first ? first : { voice, pitch, speed }).samples), n = parts.reduce((a, p) => a + p.length + VR / 2, VR / 2), x = new Float32Array(n); let o = VR / 4; for (const p of parts) { x.set(p, o); o += p.length + VR / 2; } peakAt(x, VR, 4500, 5, 0.7); const raw = file + '.f32'; fs.writeFileSync(raw, Buffer.from(x.buffer)); const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(VR), '-ac', '1', '-i', raw, file]); assert.equal(r.status, 0, String(r.stderr)); return file; };

test('a voice like yours from half a minute: a built-in voice at your pitch and pace, made only with consent, and named as what it is', { skip: !hasFfmpeg }, async () => {
  const me = somebody(at('me.wav')), out = at('likeme'), made = S.calls.voiceLike({ file: me, consent: true, name: 'mine', out });
  assert.equal(made.kind, 'like'); assert.ok(['joe', 'kathleen', 'mike'].includes(made.base)); assert.match(made.says, /It is not a copy of your voice/); assert.ok(made.heard.seconds >= 20 && made.heard.pitch > 120 && made.heard.pitch < 160, JSON.stringify(made.heard)); assert.ok(fs.existsSync(path.join(out, 'like.json')));
  // Saying the same lines, it is at the pitch of that somebody and takes about as long: nearer on both than the built-in voice it is made of.
  const lines = likeScript().slice(1, 4), mine = narrate(lines, { voice: 'mike', pitch: 2.5, speed: 0.92 }), like = narrate(lines, { voice: out }), base = narrate(lines, { voice: made.base }), hear = (v) => hearVoice(v.samples, phrasesOf(v.samples)), semis = (a, b) => Math.abs(12 * Math.log2(a / b)), [hm, hl, hb] = [mine, like, base].map(hear);
  assert.ok(semis(hl.pitch, hm.pitch) < 0.5, `like ${hl.pitch} Hz, somebody ${hm.pitch} Hz`); assert.ok(semis(hl.pitch, hm.pitch) < semis(hb.pitch, hm.pitch), `the voice itself ${hb.pitch} Hz`);
  assert.ok(Math.abs(hl.seconds / hm.seconds - 1) < 0.08, `like talks ${hl.seconds} s, somebody ${hm.seconds} s`); assert.ok(Math.abs(hl.seconds - hm.seconds) <= Math.abs(hb.seconds - hm.seconds) + 0.05); assert.equal(like.like, 'mine');
  // Not without consent; not when the recording does not begin with the consent line; not when another voice says that line; not from a few seconds.
  assert.throws(() => S.calls.voiceLike({ file: me, name: 'mine', out: at('no1') }), /consent: true/);
  assert.throws(() => S.calls.voiceLike({ file: somebody(at('other-start.wav'), { lines: [...likeScript().slice(1), likeScript()[1]] }), consent: true, out: at('no2') }), /has to begin with this line/);
  assert.throws(() => S.calls.voiceLike({ file: somebody(at('other-voice.wav'), { first: { voice: 'kathleen', pitch: 3 } }), consent: true, out: at('no3') }), /not the same voice/);
  assert.throws(() => S.calls.voiceLike({ file: somebody(at('short.wav'), { lines: likeScript().slice(0, 3) }), consent: true, out: at('no4') }), /half a minute/);
  for (const d of ['no1', 'no2', 'no3', 'no4']) assert.ok(!fs.existsSync(path.join(at(d), 'like.json')));
  // A film it speaks says what spoke it.
  const film = await S.calls.film({ brief: 'Promo for my trap beat pack "Midnight Sleeve" by B-Lawz, 20% off until Friday', voice: true, voice_dir: out, seconds: 8, side: 160, seed: 'l', out: at('like.mp4') });
  assert.ok(film.plan.said.length > 3); assert.deepEqual(film.plan.voice_like, { name: 'mine', base: made.base, says: made.says }); assert.equal(CONSENT(), likeScript()[0]);
});

test('a project for another editor is read back: what an editor would trip over is found, a moved folder is not a fault', { skip: !hasFfmpeg }, async () => {
  const made = await S.calls.film({ brief: 'Promo for my trap beat pack "Midnight Sleeve" by B-Lawz, 20% off until Friday', seed: 'p', side: 160, seconds: 6, out: at('proj.mp4') }), dir = at('project'), p = await S.calls.project({ timeline: made.plan.timeline, dir, name: 'Midnight & "Sleeve" <1>' });
  assert.deepEqual(p.checked.problems, []); assert.ok(p.checked.ok); assert.equal(p.checked.clips, p.clips.length); assert.equal(p.checked.frames, p.frames);
  // The same answer without xmllint, by the tags alone.
  const plain = checkProject(dir, { lint: false }); assert.ok(plain.ok, JSON.stringify(plain.problems)); assert.equal(plain.xml, 'its tags');
  const spoil = (n, f, a, b, lint) => { const d = at('spoiled' + n); fs.cpSync(dir, d, { recursive: true }); const was = fs.readFileSync(path.join(d, f), 'utf8'), now = was.replace(a, b); assert.notEqual(now, was, `nothing spoiled in ${f}`); fs.writeFileSync(path.join(d, f), now); return checkProject(d, lint === undefined ? {} : { lint }).problems.join(' | '); };
  assert.match(spoil(1, 'project.fcpxml', '</spine>', '', false), /closes nothing|never closed/); assert.match(spoil(2, 'project.fcpxml', 'ref="v2"', 'ref="v9"'), /points at "v9"/); assert.match(spoil(3, 'project.xml', '<start>0</start>', '<start>5</start>'), /does not sit where/);
  const first = fs.readFileSync(path.join(dir, 'project.edl'), 'utf8').match(/^001 .*$/m)[0]; assert.match(spoil(4, 'project.edl', first, first.replace(/(\d\d:\d\d:\d\d):\d\d /, '$1:31 ')), /event 001 is not right/);
  assert.match(spoil(5, 'project.xml', '&amp;', '&', false), /&amp;/); assert.match(spoil(6, 'project.fcpxml', /duration="\d+\/\d+s" tcStart/, 'duration="1/1s" tcStart'), /do not add up|same cut/);
  // A folder that was moved still has its clips beside its files; one that lost a clip does not.
  const moved = at('moved'); fs.cpSync(dir, moved, { recursive: true }); fs.rmSync(dir, { recursive: true, force: true }); const there = checkProject(moved); assert.ok(there.ok && there.moved, JSON.stringify(there)); fs.rmSync(path.join(moved, p.clips[0].file)); assert.match(checkProject(moved).problems.join(' '), /names a file that is not there/);
});

test('a picture that goes out carries the mark: in the picture, in the details of the file, and still after a small rough copy', { skip: !hasFfmpeg }, async () => {
  for (const [name, req] of [['photo', { type: 'image', prompt: 'a turntable on a wooden table, warm light', width: 512, height: 512, seed: 'pm' }], ['art', { type: 'image', look: 'art', prompt: 'the ocean at dusk', width: 640, height: 360, seed: 'pa' }]]) {
    const made = await S.make(req), file = at(name + '.png'), copy = at(name + '-copy.jpg'); fs.writeFileSync(file, made.file.data); assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', file, '-vf', 'scale=iw*0.6:ih*0.6', '-q:v', '5', copy]).status, 0);
    const whole = S.calls.mark({ file }), small = S.calls.mark({ file: copy }); assert.ok(whole.made_by_machine && whole.picture.found, `${name}: ${JSON.stringify(whole.picture)}`); assert.match(whole.says, /Made by a machine/); assert.ok(small.picture.found, `${name}, copied: ${JSON.stringify(small.picture)}`);
    assert.equal(Buffer.compare(made.file.data, (await S.make(req)).file.data), 0, 'the same picture twice');
  }
  // A picture from somewhere else is not said to be made here, and with the mark switched off none is put in.
  const other = at('other.png'); assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360', '-frames:v', '1', other]).status, 0); const not = S.calls.mark({ file: other }); assert.equal(not.made_by_machine, false); assert.equal(not.says, null);
  process.env.STUDIO_MARK = 'off'; try { const plain = at('plain.png'); fs.writeFileSync(plain, (await S.make({ type: 'image', look: 'art', prompt: 'the ocean at dusk', width: 640, height: 360, seed: 'pa' })).file.data); assert.equal(S.calls.mark({ file: plain }).made_by_machine, false); } finally { delete process.env.STUDIO_MARK; }
});

