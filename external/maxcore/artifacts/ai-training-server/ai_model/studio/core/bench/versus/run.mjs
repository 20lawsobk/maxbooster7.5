// Ours against what another maker says it can do, point by point. Every point is a claim from their own pages or from a review (with the
// address it was read at) and a test that runs here on our model; the verdict is has it / partly / does not, with what was measured.
//   node bench/versus/run.mjs invideo            prints the table
//   node bench/versus/run.mjs invideo --md       also writes bench/versus/INVIDEO.md
//   node bench/versus/run.mjs invideo --only timeline,looks
import fs from 'fs'; import os from 'os'; import path from 'path'; import { spawnSync } from 'child_process'; import { fileURLToPath } from 'url';
const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.join(HERE, '..', '..'), args = process.argv.slice(2), who = args.find((a) => !a.startsWith('--')) || 'invideo', only = args.includes('--only') ? (args[args.indexOf('--only') + 1] || '').split(',').filter(Boolean) : [];
process.env.STUDIO_CACHE ||= path.join(os.tmpdir(), 'studio-voices'); process.env.STUDIO_SHOTS ||= path.join(os.tmpdir(), 'studio-shots-versus');
const { open } = await import(path.join(ROOT, 'src/studio.js')), S = open({ learned: false }), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'versus-')), at = (n) => path.join(tmp, n);
const run = (cmd, a, o = {}) => spawnSync(cmd, a, { maxBuffer: 1 << 28, ...o });
export const ctx = {
  S, ROOT, at, cores: os.cpus().length,
  films: new Map(),
  // A film, made once and kept for the points that look at it: { plan, file, took }.
  async film(key, req) { if (!this.films.has(key)) { const t0 = Date.now(), file = at(key + '.mp4'), r = await S.calls.film({ ...req, out: file }); this.films.set(key, { plan: r.plan, file, took: (Date.now() - t0) / 1000 }); } return this.films.get(key); },
  still(file, t) { const r = run('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']); if (r.status !== 0) throw new Error(String(r.stderr)); return r.stdout; },
  probe(file) { const j = JSON.parse(run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height,r_frame_rate:format=duration', '-of', 'json', file]).stdout.toString()), v = j.streams.find((s) => s.codec_type === 'video'), a = j.streams.find((s) => s.codec_type === 'audio'); return { seconds: +j.format.duration, video: v?.codec_name, width: v?.width, height: v?.height, fps: v ? eval(v.r_frame_rate) : 0, audio: a?.codec_name }; },
  loud(file) { const l = run('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-']).stderr.toString(), n = (re) => +((l.match(re) || []).pop() || '').match(/-?[\d.]+/)?.[0]; return { lufs: n(/I:\s+(-?[\d.]+) LUFS/g), peak: n(/Peak:\s+(-?[\d.]+) dBFS/g) }; },
  apart(a, b, W, box) { let n = 0, all = 0; const H = a.length / 3 / W; for (let i = 0; i < a.length; i += 3) { const p = i / 3, x = (p % W) / W, y = Math.floor(p / W) / H; if (box && !(x >= box[0] && x < box[2] && y >= box[1] && y < box[3])) continue; all++; if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 60) n++; } return n / Math.max(1, all); },
  run,
};
const list = (await import(path.join(HERE, who + '.mjs'))).default, rows = [], t0 = Date.now();
for (const it of list.items) { if (only.length && !only.includes(it.id)) continue; const t1 = Date.now(); let r; try { r = it.test ? await it.test(ctx) : { verdict: it.verdict, ours: it.ours }; } catch (e) { r = { verdict: 'error', ours: e.message.split('\n')[0].slice(0, 200) }; } rows.push({ ...it, ...r, took: (Date.now() - t1) / 1000 }); console.log(`${{ yes: 'HAS IT ', partly: 'PARTLY ', no: 'NOT    ', error: 'ERROR  ' }[r.verdict] || r.verdict}  ${it.id.padEnd(16)} ${r.ours}${r.measured ? '  [' + r.measured + ']' : ''}`); }
// With --only and --json, the points not run again keep their rows from the file, so one point can be measured anew without the others.
if (only.length && args.includes('--json') && fs.existsSync(args[args.indexOf('--json') + 1])) { const old = JSON.parse(fs.readFileSync(args[args.indexOf('--json') + 1], 'utf8')), all = list.items.map((it) => rows.find((r) => r.id === it.id) || old.find((r) => r.id === it.id)).filter(Boolean); rows.length = 0; rows.push(...all); }
const n = (v) => rows.filter((r) => r.verdict === v).length; console.log(`\n${list.name}: ${rows.length} points; ours has ${n('yes')}, partly ${n('partly')}, not ${n('no')}${n('error') ? ', errors ' + n('error') : ''}. ${((Date.now() - t0) / 1000).toFixed(0)} s on ${ctx.cores} cores.`);
if (args.includes('--json')) fs.writeFileSync(args[args.indexOf('--json') + 1], JSON.stringify(rows.map(({ test, ...r }) => r), null, 1));
if (args.includes('--md')) { const word = { yes: 'has it', partly: 'partly', no: 'does not', error: 'test failed' }, cell = (t) => String(t ?? '').replace(/\|/g, '/').replace(/\n/g, ' ');
  const md = [`# Ours against ${list.name}`, '', list.about, '', `Run on ${new Date().toISOString().slice(0, 10)} with \`node bench/versus/run.mjs ${who} --md\` on ${ctx.cores} cores: **${rows.length} points; ours has ${n('yes')}, partly ${n('partly')}, does not ${n('no')}.**`, '', '| | what they say they can do | ours | verdict | measured here |', '|---|---|---|---|---|', ...rows.map((r, i) => `| ${i + 1} | ${cell(r.claim)} [(source)](${r.source}) | ${cell(r.ours)} | **${word[r.verdict]}** | ${cell(r.measured)} |`), '', ...(list.notes || [])].join('\n') + '\n';
  fs.writeFileSync(path.join(HERE, who.toUpperCase() + '.md'), md); console.log('written', who.toUpperCase() + '.md'); }
fs.rmSync(tmp, { recursive: true, force: true });
