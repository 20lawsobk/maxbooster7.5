# Content Studio — the base model

One model of its own makes **text, music, pictures and video**. It was trained here from nothing on the lessons in `lessons/`, with its own training code. No outside AI, no packages, no service in between: Node 20+ runs it; `ffmpeg` is used only to pack video frames and sound into an MP4.

**In this repository** the model already sits in MaxCore's model slot, and MaxCore's own trainer teaches it: see `docs/MAXCORE_CREATIVE_MODEL.md`. The folder `maxcore/` and the steps under *Under MaxCore* are the way to connect it from outside and are not needed here; the saved numbers of the trainer are in `train/saved`.

**Behind MaxCore?** Start with *Under MaxCore* below. MaxCore stays the shell (routes, logins, jobs, trends, storage, extra training); this is the model it creates with and trains further.

It also works by itself, three ways: as an **HTTP API** (`server.js`), as a **module** you import (`src/studio.js`), or from the **command line** (`cli.js`).

```
node server.js                                   # API on 127.0.0.1:8787 (STUDIO_HOST=0.0.0.0 to open it up)
node cli.js "a dark trap beat, 140 bpm, 30 seconds"
node --test tests/studio.test.mjs                # 13 checks
```

## What it makes

| type | file | from the model | made by |
|---|---|---|---|
| `text` | — | the words, in a field (sound, music, food, fitness, fashion, tech, travel, beauty, business, home, nature, love, games, learning, art, city, life) and a tone (plain, loud, calm, funny, formal) | `src/text.js`: 4 drafts, scored for length, ending, repeats and the model's own confidence; the best goes out |
| `audio` | WAV, 44.1 kHz stereo | chords, drum patterns (soft and full), bass line, melody | `src/sound.js`: its own synthesizer (808, keys, pads, plucks, strings, bells, flute, acid), room reverb, sidechain, limiter at −1 dB |
| `image` | PNG | five colors, horizon, sun or moon, what else is in the scene, detail, where the title sits | `src/picture.js` + `src/paint.js`: painter with soft edges, gradients, glow, its own typeface (`src/letters.js`) and PNG writer |
| `video` | MP4 (H.264 + AAC) | storyboard (shots, camera move, how each moves with the beat, the cut) and the song | `src/video.js`: each shot painted once in five depth layers, moved per frame (parallax), synced to the kicks |

Text kinds: `promo` (hook, body and call to action together, for a platform and a goal) `caption hook post ad product email title headline cta linkedin tiktok youtube release pitch sms article story script slogan bio poem visual lyrics songverse songhook`.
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
| `POST /v1/script` | `{ idea, platform, goal, tone, genre, target_audience, count, max_chars, avoid, prefer, seed }` → `hook`, `body`, `cta`, `caption`. Platform, goal and tone names from elsewhere ("energetic", "drive_conversion") are understood |
| `POST /v1/visual` | a picture idea in words, for a cover or a thumbnail |
| `POST /v1/judge` | the model's view of a text, a checklist, a safety screen and its mood |
| `POST /v1/uploads` | a sound file as the body → `audio_id` |
| `POST /v1/listen` | `{ audio_id }` → tempo, key, beats, sections, loudness (LUFS), balance, mix and master advice |
| `GET /v1/audio/:id/stems` `/midi` | drums, bass, keys and lead of a song it made, as WAVs; the notes as a MIDI file |
| `DELETE /v1/jobs/:job` | cancels, also while it is being made |
| `GET /v1/options` | every allowed value and limit |
| `GET /v1/model` | which model is in use (its sha256) and how training goes |
| `GET /v1/health` | model size, workers, queue (no key needed) |

Request settings (all optional except a prompt or type):
`prompt type seed` · text: `kind tone field topic name link keyword greeting count` · audio: `style mood bpm key ("F minor" or 0–11) mode seconds` · image: `scene object mood time add[] title width height` · video: the image and audio settings plus `seconds width height fps title`.

Video with a song of your own: send `audio_id`; the pictures follow its beats. `captions: [{ text, start, end }]` puts lines on the picture, `audio: false` leaves the sound out. Above 720p a video is painted at 720p scale and enlarged; `full: true` paints every pixel. `loose: true` passes over style names it does not know.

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
| `STUDIO_ADMIN_KEYS` | *(off)* | keys for training and model control, sent as `X-Admin-Key` |
| `STUDIO_QUICK_WORKERS` | a quarter of the cores | extra workers for words, pictures and MIDI only, so a long video never holds up a caption |
| `STUDIO_TRAIN_WORKERS` | all cores | how many cores training may use |
| `STUDIO_WORKERS` | CPU cores − 1 | worker threads, each with its own copy of the model (about 30 MB each) |
| `STUDIO_RATE` | 600 | requests per key per minute |
| `STUDIO_QUEUE` | 200 | waiting jobs before 503 |
| `STUDIO_WAIT` | 300 | seconds a request waits before it gets the job back instead |
| `STUDIO_FILES` / `STUDIO_KEEP_HOURS` | `data/files` / 24 | where files go and how long they stay |
| `STUDIO_PUBLIC_URL` | *(empty)* | prefix for `file.url`, e.g. `https://media.example.com` |
| `STUDIO_CORS` | *(off)* | e.g. `*` or your product's origin |
| `STUDIO_MAX_VIDEO_SECONDS` / `_AUDIO_SECONDS` / `_VIDEO_SIDE` / `_IMAGE_SIDE` | 120 / 600 / 1920 / 4096 | |
| `STUDIO_MODEL` / `STUDIO_LEARNED` | `model/model.json` / `model/learned.json` | |

Jobs live in memory; files on disk. Run one server per machine (or one per `STUDIO_FILES` folder) behind your load balancer.

## Under MaxCore

```
python3 maxcore/connect.py <repo>/external/maxcore/artifacts/ai-training-server     # --check first, --undo to take it out
MAXCORE_BASE_DIR=/path/to/content-studio                                            # then start MaxCore as always
```
`connect.py` adds one file (`ai_model/model/content_base.py`) and, in `server.py`, one block and one line. Without `MAXCORE_BASE_DIR` nothing changes. With it MaxCore starts the base on a private port with keys of its own, starts it again if it stops, and uses it here:

| MaxCore | now comes from the base |
|---|---|
| ScriptAgent, VisualSpecAgent, DistributionAgent → `/generate/content` `/generate/text` `/content/generate` `/generate/campaign` `/platform/social/*` `/platform/ads/*` `/platform/daw/generate` | every hook, body, call to action, caption and picture idea |
| `/generate/image`, campaign artwork | the picture, with its title |
| `/generate/audio`, with stems, format, sample rate and loudness | the song; what is reported as measured is measured on the finished file |
| `/generate-video` `/video/generate-ai` | the lines of each scene, the soundtrack (or the artist's own song) and the video |
| `/training/fast/start` `/stop` `/status` | extra training of the base itself, on all cores; `MAXCORE_BASE_TRAIN_CONTINUOUS=1` repeats it every `MAXCORE_BASE_TRAIN_SECONDS` (21600) |

What stays with MaxCore: owners and logins, jobs and polling, trends, profiles, campaigns, safety, scores and analysis, ad planning and measuring. Requests that send `dedicated_controls` (exact layouts, such as Beat Money Loop's) stay with MaxCore's own renderers, because their results carry a record of which renderer made them. `/training/start`, `/schedule` and `/start-from-storage` stay switched off, as MaxCore has them.

**Extra training.** MaxCore's own examples go into `lessons/extra/shell.jsonl`, as `{ platform, goal, tone, idea, hook, body, cta }` or as `{ prompt, completion }` with its stage marks; it reads them from `MAXCORE_SCRIPT_RECORDS` or `training/parallel_script_records.jsonl` (made by `scripts/generate_parallel_training.py`). Rows that state numbers, prizes or sold-out shows are left out, so the base does not learn to claim them, and so are rows with new words that come up fewer than three times. New rows get a fixed share of every batch next to known lessons for the same platform, goal and tone, so they join the old lines instead of replacing them (measured after 300 steps: 9 rows showed up in 14% of the scripts for their platform, goal and tone, 60 rows in about 60%). A new model is used only when it is no worse on lessons it has not seen; the last five stay in `model/history` with their training weights, and `POST /v1/train/undo` goes back one. A run that is stopped or refused leaves everything as it was. The base keeps answering while it trains.

By hand: `POST /v1/train/records { records, replace }`, `POST /v1/train/start { minutes | steps, records, fresh }`, `GET /v1/train/status`, `/logs`, `/runs`, `POST /v1/train/stop`, `/undo`, `/continuous/start { interval_minutes, minutes }`, `/continuous/stop`.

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

Measured on a 2-core machine: a post script or caption 0.1–0.2 s, an article 0.5 s · a 60 s song about 5 s, 150 s with four stems 37 s · a 1024² picture under 1 s · video about 2× its length at 640×360, 6–7× at 1280×720 and at 1080×1920 (painted at 720p scale). Each worker uses one core. Lengths of music round to whole bars so songs end on the beat.

## Learning

- **Feedback** (`rating` −1…1) and **your own writing** (`learn`) shift which tokens the model prefers in that exact context (for example captions about music in a loud tone). Saved in `model/learned.json`, shared by all workers at once, cleared with `forget`.
- **Real retraining** teaches it new words, styles and your voice for good:
  1. Put your writing in `lessons/mine/*.txt`, one piece per line: `caption music loud: New drop Friday. / Link in bio.` (`/` is a new line). Add to the lists in `lessons/` for new topics, chord banks, drum patterns, palettes or scenes.
  2. `node train/lessons.mjs` builds the training data (about 330,000 pieces).
  3. `python3 train/train.py --minutes=45` trains from nothing (numpy only; about 1M numbers in the model: 3 layers, width 160, 4 heads), **on every core at once**: each core works out its own examples at the same time, the results are added up, and all go on with one and the same model. `--workers=8` sets how many, `--resume` goes on from the last run and adds new words, `--steps=300` stops after that many, `--check` compares its backward pass with small steps.
  4. Restart the server. The model file is `model/model.json` (8-bit weights).

## Limits, stated plainly

- It does not sing or speak: there is no voice in the songs, and lyrics are text. A natural voice needs many hours of recorded voice to learn from.
- Pictures are stylized illustration (flat layers, gradients, light, its own typeface), not photographs. It has no faces or brand logos.
- Its words come from its lessons. It is a small model (about 1 million numbers): it mostly recombines the kinds of lines it was taught, and it does not know facts or hold a conversation. A topic it never saw (a product name, a place) is put in where the text names the topic; new vocabulary needs retraining (above). Songs use their own lines; the topic does not go into lyrics.
- Video needs `ffmpeg` on the machine (any build with libx264 and aac). Text, music and pictures need nothing but Node.

## Files

```
server.js  cli.js  src/studio.js           the three ways in
src/model.js                               the transformer, run in plain JS (matches train.py to 6 decimals)
src/understand.js  src/shell.js            request in plain words → settings; MaxCore's names → its own
src/text.js  src/music.js  src/sound.js    words; songs; synthesizer and WAV
src/picture.js  src/paint.js  src/letters.js  src/color.js   pictures, painter + PNG, typeface, colors
src/video.js  src/worker.js                video; worker thread for the server
src/analyze.js  src/midi.js                scores, safety, listening; MIDI
src/trainer.js  src/store.js               training control; small JSON store
maxcore/connect.py  maxcore/content_base.py   the MaxCore side
lessons/   train/lessons.mjs  train/net.py  train/train.py   what it learns and how
model/model.json  model/fields.json        the trained model
tests/studio.test.mjs
```
