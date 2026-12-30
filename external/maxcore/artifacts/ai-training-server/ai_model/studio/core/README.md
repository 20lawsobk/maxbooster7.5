# Content Studio — backend

One model of its own makes **text, music, pictures and video**. It was trained here from nothing on the lessons in `lessons/`, with its own training code. No outside AI, no packages, no service in between: Node 20+ runs it; `ffmpeg` is used only to pack video frames and sound into an MP4.

Use it three ways: as an **HTTP API** (`server.js`), as a **module** you import (`src/studio.js`), or from the **command line** (`cli.js`).

```
node server.js                                   # API on :8787
node cli.js "a dark trap beat, 140 bpm, 30 seconds"
node --test tests/studio.test.mjs                # 10 checks
```

## What it makes

| type | file | from the model | made by |
|---|---|---|---|
| `text` | — | the words, in a field (music, food, fitness, fashion, tech, travel, beauty, business, home, nature, love, games, learning, art, city, life) and a tone (plain, loud, calm, funny, formal) | `src/text.js`: 4 drafts, scored for length, ending, repeats and the model's own confidence; the best goes out |
| `audio` | WAV, 44.1 kHz stereo | chords, drum patterns (soft and full), bass line, melody | `src/sound.js`: its own synthesizer (808, keys, pads, plucks, strings, bells, flute, acid), room reverb, sidechain, limiter at −1 dB |
| `image` | PNG | five colors, horizon, sun or moon, what else is in the scene, detail, where the title sits | `src/picture.js` + `src/paint.js`: painter with soft edges, gradients, glow, its own typeface (`src/letters.js`) and PNG writer |
| `video` | MP4 (H.264 + AAC) | storyboard (shots, camera move, how each moves with the beat, the cut) and the song | `src/video.js`: each shot painted once in five depth layers, moved per frame (parallax), synced to the kicks |

Text kinds: `caption hook post ad product email title article story script slogan bio poem lyrics songverse songhook`.
Music styles: `trap drill boombap lofi rnb house techno afrobeat pop ambient cinematic reggaeton synthwave`.
Scenes: `city mountains ocean desert forest space road clouds field street waves shapes flow rays portrait object`; objects for covers and icons: `vinyl headphones microphone speaker cassette heart crown star flower cup bottle phone book camera gamepad sneaker dumbbell leaf house key bulb diamond planet cake`.
Moods: `calm dark happy energetic dreamy romantic epic sad`. Times: `dawn day dusk night`. Extras (`add`): `rain snow fog birds stars boat fireflies palms grid grain balloon cactus headphones`.

Same `seed`, same result. Leave it out for something new each time.

## HTTP API

Start: `node server.js`. Everything is JSON. Send a `prompt` in plain words, settings by name, or both (settings win).

| | |
|---|---|
| `POST /v1/generate` | the prompt decides the type (`"make me a cover…"` → image) |
| `POST /v1/text` `/v1/audio` `/v1/image` `/v1/video` | the type is fixed |
| `GET /v1/jobs/:job` | status of async work: `queued`, `running` (with `progress` 0–1), `done` (with `result`), `failed` |
| `GET /v1/files/:name` | the WAV / PNG / MP4 (supports `Range`, so players can seek) |
| `POST /v1/feedback` | `{ "id": "<result id>", "rating": 1 }` more like this, `-1` less like this |
| `POST /v1/learn` | `{ "text": "your own writing", "kind": "caption", "field": "music", "tone": "loud" }` |
| `POST /v1/forget` | `{}` clears everything learned; `{ "kind": "caption" }` just that kind |
| `GET /v1/options` | every allowed value and limit |
| `GET /v1/health` | model size, workers, queue (no key needed) |

Request settings (all optional except a prompt or type):
`prompt type seed` · text: `kind tone field topic name link keyword greeting count` · audio: `style mood bpm key ("F minor" or 0–11) mode seconds` · image: `scene object mood time add[] title width height` · video: the image and audio settings plus `seconds width height fps title`.

Delivery choices: `"async": true` (or `?async=1`) answers `202` at once with a job; `"inline": true` puts the file in the JSON as `file.base64`; `?raw=1` answers with the file bytes themselves (id, seed and info in `x-studio-*` headers). Without `async`, the request waits up to `STUDIO_WAIT` seconds and then hands back the job instead.

```bash
curl -s localhost:8787/v1/generate -H 'authorization: Bearer KEY' -H 'content-type: application/json' \
  -d '{"prompt":"3 hype captions for my single \"Midnight Sleeve\"","link":"https://x.co/ms"}'
```
```json
{ "id": "NBlJC6J8tfBQ", "type": "text", "seed": "a91f…", "ms": 1165,
  "settings": { "kind": "caption", "tone": "loud", "count": 3, "topic": "Midnight Sleeve", "field": "music" },
  "text": "…\n\n---\n\n…", "items": ["…", "…", "…"], "info": { … } }
```
```bash
curl -s localhost:8787/v1/audio -H 'authorization: Bearer KEY' -d '{"style":"lofi","mood":"calm","seconds":45,"key":"F minor"}'
# → { "id", "type": "audio", "file": { "url": "/v1/files/<id>.wav", "mime": "audio/wav", "bytes": … },
#     "info": { "style", "mood", "bpm", "key", "chords", "form", "seconds" } }
curl -s localhost:8787/v1/video -H 'authorization: Bearer KEY' -d '{"prompt":"rainy city at night, synthwave, 20 seconds","title":"Night Drive","async":true}'
# → 202 { "job": "…", "status": "queued" }   then GET /v1/jobs/<job>
```
Errors: `{ "error": { "message": "scene must be one of: …", "status": 400 } }` · 401 key · 404 · 413 body over 1 MB · 429 rate · 503 queue full.

### Server settings (environment)

| | default | |
|---|---|---|
| `PORT` | 8787 | |
| `STUDIO_KEYS` | *(open)* | comma-separated API keys; `Authorization: Bearer <key>` or `x-api-key` |
| `STUDIO_WORKERS` | CPU cores − 1 | worker threads, each with its own copy of the model (about 30 MB each) |
| `STUDIO_RATE` | 120 | requests per key per minute |
| `STUDIO_QUEUE` | 200 | waiting jobs before 503 |
| `STUDIO_WAIT` | 300 | seconds a request waits before it gets the job back instead |
| `STUDIO_FILES` / `STUDIO_KEEP_HOURS` | `data/files` / 24 | where files go and how long they stay |
| `STUDIO_PUBLIC_URL` | *(empty)* | prefix for `file.url`, e.g. `https://media.example.com` |
| `STUDIO_CORS` | *(off)* | e.g. `*` or your product's origin |
| `STUDIO_MAX_VIDEO_SECONDS` / `_AUDIO_SECONDS` / `_VIDEO_SIDE` / `_IMAGE_SIDE` | 120 / 600 / 1920 / 4096 | |
| `STUDIO_MODEL` / `STUDIO_LEARNED` | `model/model.json` / `model/learned.json` | |

Jobs live in memory; files on disk. Run one server per machine (or one per `STUDIO_FILES` folder) behind your load balancer.

## As a module

```js
import { open } from './src/studio.js';
const studio = open();                       // { model, learned, limits } are optional
const r = await studio.make({ prompt: 'album cover, ocean at dusk', title: 'Low Tide', seed: 7 });
// r.file.data is a Buffer (PNG); r.info has the design; r.id is for feedback
studio.feedback({ id: r.id, rating: 1 });
studio.learn({ text: 'Stay locked in. New heat Friday.', kind: 'caption', field: 'music', tone: 'loud' });
studio.options();                            // every allowed value
```
`make` runs in the calling thread; the server puts it in worker threads so requests never block each other.

## Speed (one CPU core)

Text 0.2–1.5 s · a 60 s song 3–6 s · a 1024² picture about 1 s · video about 1–2× its length at 640×360 and 4–6× at 1280×720 (each worker one core). Lengths of music round to whole bars so songs end on the beat.

## Learning

- **Feedback** (`rating` −1…1) and **your own writing** (`learn`) shift which tokens the model prefers in that exact context (for example captions about music in a loud tone). Saved in `model/learned.json`, shared by all workers at once, cleared with `forget`.
- **Real retraining** teaches it new words, styles and your voice for good:
  1. Put your writing in `lessons/mine/*.txt`, one piece per line: `caption music loud: New drop Friday. / Link in bio.` (`/` is a new line). Add to the lists in `lessons/` for new topics, chord banks, drum patterns, palettes or scenes.
  2. `node train/lessons.mjs` builds the training data (about 230,000 pieces).
  3. `python3 train/train.py --minutes=45` trains from nothing (numpy only, 2 cores; about 1M numbers in the model: 3 layers, width 160, 4 heads). `--resume` goes on from the last run when the words did not change. `--check` compares its backward pass with small steps.
  4. Restart the server. The model file is `model/model.json` (8-bit weights).

## Limits, stated plainly

- It does not sing or speak: there is no voice in the songs, and lyrics are text. A natural voice needs many hours of recorded voice to learn from.
- Pictures are stylized illustration (flat layers, gradients, light, its own typeface), not photographs. It has no faces or brand logos.
- Its words come from its lessons. A topic it never saw (a product name, a place) is put in where the text names the topic; new vocabulary needs retraining (above). Songs use their own lines; the topic does not go into lyrics.
- Video needs `ffmpeg` on the machine (any build with libx264 and aac). Text, music and pictures need nothing but Node.

## Files

```
server.js  cli.js  src/studio.js           the three ways in
src/model.js                               the transformer, run in plain JS (matches train.py to 6 decimals)
src/understand.js                          request in plain words → settings
src/text.js  src/music.js  src/sound.js    words; songs; synthesizer and WAV
src/picture.js  src/paint.js  src/letters.js  src/color.js   pictures, painter + PNG, typeface, colors
src/video.js  src/worker.js                video; worker thread for the server
lessons/   train/lessons.mjs  train/net.py  train/train.py   what it learns and how
model/model.json  model/fields.json        the trained model
tests/studio.test.mjs
```
