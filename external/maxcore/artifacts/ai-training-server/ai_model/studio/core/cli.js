#!/usr/bin/env node
// THE COMMAND LINE.  node cli.js "a dark trap beat, 30 seconds"   or   node cli.js image --scene ocean --mood dreamy --title "Low Tide"
import fs from 'fs'; import path from 'path';
import { open, TYPES } from './src/studio.js';
const a = process.argv.slice(2), req = {}, words = []; let outDir = '.', json = false;
// Films from the command line, and changes to them:  node cli.js film "<brief>" -o a.mp4   |   node cli.js edit a.timeline.json '[{"op":"move","id":"v1","move":"orbit"}]' -o b.mp4
//   node cli.js clip "<what the shot shows>" --seconds 6   |   node cli.js talk take1.mp4 take2.mp4   |   node cli.js project a.timeline.json --dir project --zip project.zip
if (['film', 'edit', 'clip', 'talk', 'project'].includes(a[0])) { const cmd = a[0], o = {}, rest = []; for (let i = 1; i < a.length; i++) { if (a[i] === '-o' || a[i] === '--out') o.out = a[++i]; else if (a[i].startsWith('--')) { const k = a[i].slice(2).replace(/-/g, '_'), v = a[i + 1] === undefined || a[i + 1].startsWith('--') ? true : a[++i]; o[k] = v === true || v === 'true' ? true : v === 'false' ? false : /^-?\d+(\.\d+)?$/.test(v) ? +v : /^[[{]/.test(v) ? JSON.parse(v) : v; } else rest.push(a[i]); }
  try { const S = open(), out = o.out || `${cmd}-${Date.now()}.mp4`, save = (made) => { const t = out.replace(/\.mp4$/, '') + '.timeline.json'; if (made.plan?.timeline) fs.writeFileSync(t, JSON.stringify(made.plan.timeline)); console.log(JSON.stringify({ file: out, timeline: made.plan?.timeline ? t : undefined, seconds: made.plan?.seconds, changed: made.plan?.changed })); };
    if (cmd === 'film') save(await S.calls.film({ ...(rest.length ? { brief: rest.join(' ') } : {}), ...o, out })); else if (cmd === 'clip') save(await S.calls.clip({ ...(rest.length ? { prompt: rest.join(' ') } : {}), ...o, out })); else if (cmd === 'edit') save(await S.calls.edit({ timeline: JSON.parse(fs.readFileSync(rest[0], 'utf8')), ops: JSON.parse(rest[1] || '[]'), out })); else if (cmd === 'talk') save(await S.calls.talk({ footage: rest, ...o, out })); else console.log(JSON.stringify(await S.calls.project({ timeline: JSON.parse(fs.readFileSync(rest[0], 'utf8')), dir: o.dir || 'project', zip: o.zip, name: o.name }))); process.exit(0); } catch (e) { console.error('error:', e.message); process.exit(1); } }
for (let i = 0; i < a.length; i++) { const x = a[i]; if (x === '-h' || x === '--help') { help(); process.exit(0); } if (x === '-o' || x === '--out') outDir = a[++i]; else if (x === '--json') json = true; else if (x.startsWith('--')) { const [k, v] = x.slice(2).split('='); const val = v !== undefined ? v : a[++i]; if (k === 'add') (req.add = req.add || []).push(...val.split(',')); else if (k === 'feedback') { req._feedback = val; } else if (k === 'rating') req._rating = val; else if (k === 'learn') req._learn = val; else req[k] = val; } else words.push(x); }
if (TYPES.includes(words[0]) || ['music', 'picture'].includes(words[0])) req.type = words.shift(); if (words.length) req.prompt = words.join(' ');
function help() { console.log(`Makes text, music (WAV), pictures (PNG) and videos (MP4) with the studio's own model.

  node cli.js "<what you want>"                  the prompt says what to make
  node cli.js text|audio|image|video|voice [prompt] [--setting value ...]

Settings: --kind --tone --topic --name --link --count   --style --mood --bpm --key --seconds
          --scene --object --time --add rain,fog --title --width --height --fps   --seed
          --look photo|art --on --light --angle --grade --prop --quality   --cover <your picture>   --voice --speed --speech "<said in the video>"
Other:    -o <folder> (default here)   --json (print everything as JSON)
          --learn "<your own text>" --kind caption --field music --tone loud
Examples: node cli.js "3 hype captions for my single \\"Midnight Sleeve\\""
          node cli.js audio --style lofi --mood calm --seconds 45 --key "F minor"
          node cli.js video "rainy city at night, synthwave, 20 seconds" --title "Night Drive"`); }
if (!req.prompt && !req.type && !req._learn) { help(); process.exit(1); }
if (req.cover) { req.art_file = req.cover; delete req.cover; }
const studio = open();
try {
  if (req._learn) { console.log(JSON.stringify(studio.learn({ text: req._learn, kind: req.kind, field: req.field, tone: req.tone }), null, 2)); process.exit(0); }
  const out = await studio.make(req, { progress: (p) => process.stderr.write(`\r${Math.round(p * 100)}%  `) }); if (req.type === 'video') process.stderr.write('\r     \r');
  let saved; if (out.file) { fs.mkdirSync(outDir, { recursive: true }); saved = path.join(outDir, `${out.type}-${out.seed}.${out.file.ext}`); fs.writeFileSync(saved, out.file.data); }
  if (json) console.log(JSON.stringify({ ...out, file: saved }, null, 2)); else { if (out.text) console.log(out.text + '\n'); if (saved) console.log('saved', saved); console.error(`${out.type}  seed ${out.seed}  ${out.ms} ms  ${JSON.stringify(out.info || {})}`); }
} catch (e) { console.error('error:', e.message); process.exit(1); }
