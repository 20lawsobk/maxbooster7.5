# Content Studio — the base model

One model of its own makes **text, ads, music, voices, pictures and video**, realistic or drawn. It was trained here from nothing on the lessons in `lessons/`, with its own training code. No outside AI, no packages, no service in between: Node 20+ runs it; `ffmpeg` packs video files and unpacks the voices and your cover art.

**In this repository** the model already sits in MaxCore's model slot, and MaxCore's own trainer teaches it: see `docs/MAXCORE_CREATIVE_MODEL.md`. The folder `maxcore/` and the steps under *Under MaxCore* are the way to connect it from outside and are not needed here; the saved numbers of the trainer are in `train/saved`.

**Behind MaxCore?** Start with *Under MaxCore* below. MaxCore stays the shell (routes, logins, jobs, trends, storage, extra training); this is the model it creates with and trains further.

It also works by itself, three ways: as an **HTTP API** (`server.js`), as a **module** you import (`src/studio.js`), or from the **command line** (`cli.js`).

```
node server.js                                   # API on 127.0.0.1:8787 (STUDIO_HOST=0.0.0.0 to open it up)
node cli.js "a dark trap beat, 140 bpm, 30 seconds"
node cli.js "realistic photo of a turntable, warm evening light"
node --test tests/studio.test.mjs                # 25 checks
node bench/run.mjs                               # makes five finished films and prints the scorecard (bench/README.md)
node --test tests/films.test.mjs                 # the timeline, your clips, long films, the presenter, the looks
node --test tests/songs.test.mjs                 # the singer, a song as pieces, long songs, the ear for tempo
node --test tests/clips.test.mjs                 # one shot: from a sentence, from your picture, made longer; depth; the sound of what is seen
node bench/versus/run.mjs invideo                # ours against what another maker says it can do, point by point (bench/versus/); also: suno, veo
```

## What it makes

| type | file | from the model | made by |
|---|---|---|---|
| `text` | — | the words, in a field (sound, music, food, fitness, fashion, tech, travel, beauty, business, home, nature, love, games, learning, art, city, life) and a tone (plain, loud, calm, funny, formal) | `src/text.js`: 4 drafts, scored for length, ending, repeats and the model's own confidence; the best goes out |
| `audio` | WAV, 44.1 kHz stereo | chords, drum patterns (soft and full), bass line, melody | `src/sound.js`: its own synthesizer (808, keys, pads, plucks, strings, bells, flute, acid) and nine recorded instruments (`band/`), room reverb, sidechain, limiter at −1 dB |
| `image`, photograph | PNG | what it stands on, the light, the angle, the grade, what else is in the picture | `src/photo.js` + `src/sets.js` + `photo/core.c`: a camera that follows light through the scene (see *Photographs*) |
| `voice` | WAV | how long, how high and with what color each sound is said | `src/say.js` + `src/voice.js`: real recorded people (see *Voices*) |
| `ads` | — | headline, opening, reason and ask, on one of eleven angles | `src/ads.js` (see *Ads*) |
| `image`, drawn | PNG | five colors, horizon, sun or moon, what else is in the scene, detail, where the title sits | `src/picture.js` + `src/paint.js`: painter with soft edges, gradients, glow, its own typeface (`src/letters.js`) and PNG writer |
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
| `POST /v1/voice` | `{ text, voice, speed, pitch, music }` → a WAV, with the time of every line |
| `POST /v1/ads` | `{ product, platforms, goal, count, account, offer, fact, until }` → a set of ads on different angles |
| `POST /v1/ads/results` | `{ account, results: [{ id, impressions, clicks, engagements, conversions }] }` → what they taught |
| `GET /v1/ads/learned?account=&goal=` | what works for this account so far, and how sure that is |
| `POST /v1/visual` | a picture idea in words, for a cover or a thumbnail |
| `POST /v1/judge` | the model's view of a text, a checklist, a safety screen and its mood |
| `POST /v1/uploads` | a sound or a picture as the body → `audio_id`, `art_id` |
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
| `STUDIO_LOOK` | auto | `photo`, `art` or `auto` when a request does not say |
| `STUDIO_VOICE` | joe | the voice when a request does not say |
| `STUDIO_SUPPLY_DIR` | `supply/` | the stock of light, surfaces and objects for the camera |
| `STUDIO_PHOTO_CORES` | all cores | cores one photograph may use |
| `STUDIO_CACHE` | `data/voices` | where the unpacked voices are kept (about 0.5 GB for all three), and the recorded band (27 MB) |
| `STUDIO_BAND` | on | `off`: the synthesizer plays everything, as before the recordings |
| `STUDIO_EXTRA` | `lessons/extra/shell.jsonl` | where the examples a shell sends in are written |
| `STUDIO_MARK` / `STUDIO_MARK_KEY` / `STUDIO_MARK_STRENGTH` | on / a built-in key / 1.6 | the mark in every film and clip that says a machine made it: `off` leaves it out; a key of your own makes it yours alone; the strength of the picture's pattern, 0.5 to 3 |
| `STUDIO_MODEL` / `STUDIO_LEARNED` | `model/model.json` / `model/learned.json` | |

Jobs live in memory; files on disk. Run one server per machine (or one per `STUDIO_FILES` folder) behind your load balancer.

## Finished films from one sentence

`studio.calls.film({ brief })` reads the sentence, writes the words, has them spoken, writes the song, takes the photographs, cuts on the beat of that song, sets every word on the picture at the moment it is said and ends on a card that says what to do. `src/cut.js` is the director, `src/brief.js` the reader, `stage/stage.c` puts each frame together, `src/type.js` sets the type (Anton and Archivo Black, SIL Open Font License, in `type/`).

```js
const { plan } = await studio.calls.film({ brief: 'TikTok promo for my trap beat pack "Midnight Sleeve", 20% off until Friday, 15 seconds', out: 'film.mp4', srt: 'film.srt', poster: 'film.jpg' });
```

| setting | |
|---|---|
| `brief` | the sentence. Name, maker ("by …"), offer, end date, release date, price, platform, length, style, tempo and mood are read from it; nothing else is ever claimed |
| `seconds` `width` `height` `fps` `platform` `mood` `style` `bpm` `name` | say it by setting instead |
| `voice` | `false` for none, or `joe`, `kathleen`, `mike`. Without a voice the film tells it in signs on the beat |
| `script` | your own lines, kept word for word. Too many for the length: read faster first, then whole lines are left out and named in `plan.left_out` |
| `song_file` | your own song: the film takes its best stretch and cuts on its beat. `song_start` picks the place yourself |
| `lyrics` | `[00:12.40] line` per line (or `[{ text, start, end }]`), in seconds of the whole song. Lines without times stand on the bars |
| `pictures` | your own pictures (files); the first is also the cover on sleeves, labels and screens |
| `logo` `color` | your logo on the end card, your colour (`#rrggbb`) for the word being said |
| `clips` | your own film clips (files): cut into the film on the beat, each at its liveliest stretch, a stretch never twice |
| `look` | one of twenty finishes: `film`, `noir`, `mono`, `sepia`, `duotone`, `teal`, `warm`, `cold`, `golden`, `neon`, `pastel`, `bleach`, `vivid`, `dream`, `vhs`, `super8`, `cinema`, `poster` (and `natural`, `art`). `calls.looks()` lists them; with `look: 'art'` name the finish in `finish` |
| `presenter` | `true` or a name (`kai`, `dre`, `mira`, `june`, `sol`, `noor`): a drawn person says the words, the mouth in the shape of every sound. `presenter_at`: `corner` (a round badge), `right`, or `full` (head and shoulders in the middle). `calls.presenters()` lists them. One of your own: `{ name, like: 'mira', skin, hair, top: '#rrggbb', cut: 'short' … , wears: 'glasses' … }` |
| `reference_file` | a film to go by: this one takes its pace, the pattern of its cuts, and its style as far as that can be measured: its colour, whether its shots cut or melt into each other, and whether its camera is restless. `reference_match: ['pace']` (or `structure`, `style`) to follow less |
| `card` | `false` for no end card, or `{ title, name, tag, ask }` to write it yourself |
| `change` | a change in plain words to the same request: "shorter, a woman's voice, other music, bigger captions, open with \"…\"". What is not named stays |
| `look` | `art` for painted scenes only |
| `voice_file` | a recording of you that tells the film (any language): cleaned, set over the music, the film cut to it; with `script` its lines stand on the picture as they are said. `clean: false` leaves it as recorded |
| `voice_dir` | a voice of your own, built with `calls.voiceFrom` (below) |
| `template` | one of the templates, with what it needs (below) |
| `mix` `sfx` `colour` `titles` `layers` `sharp` | the desk (below) |
| `long` | `true` with `seconds`: a long film from the sentence alone, in chapters the model writes |
| `srt` `poster` `stems_dir` | also write subtitles, a still, and the sound in its parts (`voice.wav`, `music.wav`, `effects.wav`, `mix.wav`) |

`plan` says what was made: `lines`, `captions` (with the time of every word), `cuts`, `beats`, `bpm`, `shots`, `meters` (how loud each track and the mix came out), `took`. The sound is at −14 LUFS with peaks under −1 dB, the voice ten decibels above the music. A shot the camera cannot take is painted, so a film always comes. Set `STUDIO_SHOTS` to a folder and photographs are kept there (the newest 120): a change to a film then takes about half the time.

## Songs with a voice, and songs as pieces

`calls.song({ prompt | style, mood, bpm, key, seconds, lyrics | vocals: true, voice, flow, seed })` writes a song and, with words, puts a voice on it (`src/sing.js`): your `lyrics` (`[Hook]` and `[Verse]` blocks, or plain lines) or, with `vocals: true`, words the model writes. Verses of trap, drill and boom bap are rapped on the grid of the beat, everything else is sung on the song's own melody (`flow: 'rap' | 'sing'` decides otherwise). The voice is one of the recorded speaking voices, moved pitch period by pitch period to the place and the note the song asks for: it is in tune and in time by construction, and it sounds like a voice set to pitch, not like a trained singer. The answer has the WAV (at -14 LUFS when there is a voice), `lrc` and `words` (every line and word with the second it is sung at), `stems()` (drums, bass, keys, lead, vocals) and a `timeline`.

`calls.songEdit({ timeline, ops })` plays the song again with pieces changed (`src/songedit.js`); what was not touched sounds exactly as it did, because a song is notes and not a recording:

| op | |
|---|---|
| `tempo` `key` | `bpm`; `key: 'A'` or `semitones: 2` |
| `style` | the same chords and melody in another style: its drums, bass, sounds and tempo |
| `mute` `unmute` | a `part` (`drums`, `bass`, `keys`, `lead`, `vocals`), in the whole song or in one `section` |
| `again` | `drums`, `bass` or `melody` written again by the model, in the whole song or in one `section` |
| `repeat` `remove` `move` `bars` | a section twice, gone, somewhere else (`before`, `after`), or another length |
| `extend` | `bars` or `seconds` more: verses and hooks in turn before the ending |
| `lyrics` `voice` | other words (`text`), another voice (`name`, `flow`) |
| `level` `pan` `eq` `reverb` `echo` `drive` `filter` `moves` `solo` | one stem (or a group: `drums`, `keys`, `lead`) on the desk: `gain` in dB; `pan` -1 to 1; `low` `mid` `high` in dB; `amount`; `time` (`eighth`, `quarter` … or seconds), `feedback`, `mix`; `amount`; `lowpass`, `highpass` in Hz; `moves: [{ bar | at, gain }]`, a level that moves; `solo` |
| `desk` `instrument` | several strips at once; a `part` (`bass`, `keys`, `lead`, `pad`, `second`) played by another instrument (`name`) |

### The band: styles, bars, instruments, stems, a desk

- **Styles.** Forty-five: the thirteen the model was taught (trap, drill, boombap, lofi, rnb, house, techno, afrobeat, pop, ambient, cinematic, reggaeton, synthwave) and thirty-two that stand on one of them by rule (`src/styles.js`): phonk, dnb, dubstep, garage, jersey, disco, funk, soul, gospel, jazz, blues, rock, metal, punk, indie, country, folk, reggae, dancehall, amapiano, salsa, bossa, edm, trance, orchestral, piano, waltz, and five kinds the stores list that had none: children, christmas (the stores' Holiday), jpop (also anime), kpop, worldmusic. In a request's words a longer name that holds a taught one is the longer one: "indie pop" is indie, "pop punk" punk, "k-pop" kpop. The model writes chords and tune as it would for the style underneath; the rule brings the beat, the bass line, the instruments, the tempo, sevenths where the style has them, twelve bars for a blues. Nothing was retrained. A genre outside the forty-five gets the nearest.
- **Bars.** `metre: '3/4' | '6/8' | '12/8' | '2/4' | '5/4' | '7/8'` (or the words: "a waltz", "in six-eight"). Drums, bass and tune are laid on the grid of that bar; the MIDI file says the bar.
- **Instruments.** `instruments: { keys: 'piano', bass: 'upright', lead: 'brass', pad: 'choir', second: 'bell' }`, or the words of the prompt ("with piano and upright bass"). `options().audio.instruments` lists them; a name it has not is refused with those it has.
- **The recorded band.** Nine instruments are recordings, not the synthesizer (`src/band.js`, `band/`): an upright piano, a double bass, a harp, a clean electric guitar (and the same guitar driven hard), violins, cellos, a trumpet, a flute and a drum kit. Some notes of each were taken from sample sets their makers released under CC0 1.0 (`band/CREDITS.md` names them; `band/index.json` the files and the commit; `train/band.mjs` builds it: each note cut, set to one loudness and measured for its true pitch). A note is played from the nearest recorded one, moved to its pitch; a held note goes round inside the recording for as long as it is held; the kit has two or three takes of the drums that are hit again and again, and they take turns. A song written now says `band: 'recorded'`: where its style names a piano, an upright bass, strings, brass, a flute, a steel or distorted guitar, the recording plays, and in the styles a drummer plays (`DRUMMER` in `src/sound.js`) the recorded kit; each is set as loud as the voice it replaces (`train/band-levels.mjs`). `info.recorded` lists what played. `band: 'synth'` is the synthesizer alone, and a song kept from before (no `band` in it) is played as it was, to the sample. By name: `uprightpiano`, `doublebass`, `harp`, `cleanguitar`, `overdriven`, `violins`, `cellos`, `sections` (cellos below the violins' lowest string, violins from there), `trumpet`, `concertflute`. An instrument is unpacked the first time it plays (ffmpeg, into `STUDIO_CACHE`, 27 MB for all nine); without ffmpeg, or with `STUDIO_BAND=off`, the synthesizer plays in its place.
- **Sounds of your own.** `own: { kick: 'mykick.wav', snare: …, bass: { file: 'my808.wav', note: 'A1' }, lead: 'mysynth.wav' }`: one hit of a drum of yours plays that drum in the song (kick, snare, clap, hat, open, crash, perc, rim, tomlo, tomhi, ride), and one note of an instrument of yours plays that part (bass, keys, lead, pad, second) over its whole range. The file is any sound ffmpeg reads; its beginning is found and it is cut to three seconds (a note to six). The note is heard when it is not said (`pitchOf` in `src/band.js`; of the 97 recorded notes of the band it finds 93 without their names, the others an octave off or not at all, so say the note when it is a low or an odd one). A note that holds its level goes round for as long as it is held; one that dies away is played as it is. Each is set as loud as what it replaces. `info.own` lists what played; they go into their own stems. A song kept with a sound of yours whose file is gone is played by the band's own again. The band does not learn a sound out of a finished song: it plays the hit or the note it is given.
- **Stems.** `stems({ fine: true })` gives every kind of sound by itself: kick, snare, clap, hats, percussion, cymbals, bass, pad, keys, lead, second, and with words the voice and its doubles (`vocals`, `backing`): as many as sound in the song. They are played from the notes, so nothing of one is in another, and added up they are the band before the limiter of the master, to the sample (a plucked string and the crackle of a record are the same alone as in the whole).
- **A desk.** `desk: { bass: { gain: -3, eq: { low: 2 } }, hats: { pan: -0.4 }, snare: { reverb: 0.3, echo: { time: 'eighth', feedback: 0.4, mix: 0.3 } }, kick: { moves: [{ bar: 0, gain: 0 }, { bar: 8, gain: -6 }] }, vocals: { highpass: 120 }, master: { loud: -14, eq: { high: 1 } } }` (`src/desk.js`): for every stem a fader, a place between left and right, three bands of tone, a room, an echo, drive, two filters, a level that moves, mute and solo. A group (`drums`, `keys`, `lead`) sets each of its stems. The same settings are `songEdit` ops, one at a time.

### A recording of yours, made again

Every one of these listens to the recording first (`src/hear.js`, `src/remake.js`): its tempo to a hundredth, where its bars begin (the beat on which the chords change and the low end comes in), its key, the chord of every bar. On songs of the model itself, where the answer is known, sixty recordings in thirty styles gave the tempo and the first beat of the bar right for 56 each, and forty recordings in twenty styles the chord right in 454 of 521 bars (a minor chord with its seventh is the usual miss: it is heard as the major chord a third above, which is three of its four notes); nothing here was measured on records. What you know about the recording is taken as said: `recording_bpm`, `recording_key: 'A minor'`, `first_bar` (the second its first bar begins at). A voice alone has no beat to find, so say them for one.

| call | |
|---|---|
| `chords({ audio_file })` | `{ bpm, key, first, bar, bars, round, sure, chords: [{ bar, start, end, name, sure }] }`; up to 30 minutes |
| `cover({ audio_file, style | prompt, bpm, metre, instruments, lyrics | vocals, voice })` | its chords, form, key and tempo played by the model in the style asked for, with drums, bass and a tune of its own; sung when words come with it. Comes back as any song does (timeline, stems, `songEdit`). Up to 10 minutes |
| `band({ audio_file, parts, style, below, loud })` | drums, bass and keys (or `parts`: any of `drums`, `bass`, `keys`, `lead`) written to its bars and chords, coming in on its first bar, `below` dB under it (3); `stems()` gives `{ recording, band }` |
| `playOn({ audio_file, seconds, style })` | the model plays on for `seconds` (30) from the bar line after the last full bar, in its key and tempo, on the chords it went round on. The recording is kept to the sample up to the join |
| `apart({ audio_file })` | four rough parts that add up to the recording again: `drums` (what hits), `bass` (what is low and holds), `middle` (what holds in the middle of the stereo picture), `rest` |

Two things are left out on purpose, because they were tried and did not hold: the tune of a recording (heard from a mix it came out right about half the time) and the pattern of its drums (every true kick was found, and three times as many that were none). So a cover has a tune of its own, and what plays on after a recording is the model's band, not the band that was recorded. Only major and minor chords are named, one to a bar, in bars of four beats.

### Your sound and your voices

`profile({ files })` listens to recordings of yours and returns `{ profile, traits }` (`src/yours.js`): your tempos (the middle half of them), your keys, major or minor, the rounds of chords you go round on, how loud and how bright you finish. Keep `traits` and send them with new `files` and the profile grows. `song({ profile, ... })` is then led by it wherever the request leaves things open (a tempo of yours inside the style's own range, one of your keys, one of your rounds) and finished as loud and as bright as your own; `info.led` says what was taken. `learnSound({ profile | rounds, strength })` makes the model itself lean toward the chords of your rounds when it writes in your mode (`forget({ kind: 'chords' })` undoes it). A style cannot be heard reliably, so a profile never picks one, and none of this is the sound of your recordings.

`calls.voiceLike({ file, consent: true, name, out })` is for when there is only half a minute of you (`voiceLikeScript()` is what to read; its first line is the consent). No voice can be made of half a minute, and none is: `src/like.js` hears how high you speak, how fast and how bright, picks the built-in voice nearest to that and sets it there. The folder it returns goes where a voice of your own goes (`voice_dir`), and a film it speaks carries `plan.voice_like` with the words "It is not a copy of your voice." It is refused without consent, when the recording does not begin with the consent line, when that line is in another voice than the rest, and when there are fewer than 20 seconds of talk. It moves a voice four semitones at most; further away it says how far short it stopped.

A persona is a voice kept the same from song to song: `song({ persona: { name, voice, flow, above, desk: { vocals: { reverb: 0.3 } } } })`. `voice` is a built-in voice or the folder of a voice of your own (`voiceFrom`); `desk` may set `vocals` and `backing` only. What the request says itself comes first. MaxCore keeps personas by name for each caller.

`calls.voiceOn({ audio_file, lyrics | vocals: true, voice, flow })` puts a voice on a beat of yours: the beat is listened to for its tempo, its bars and its key, and the words are rapped or sung to it. `calls.film({ brief, sing: true })` (or `sing: 'your words'`) makes a film on a song that did not exist: the model writes and sings it, and every word is on the picture as it is sung. A song of more than about two minutes gets a form of its own (verses and hooks in turn, breaks between, a hook last), up to ten minutes.

## Changing a finished film piece by piece

Every film comes back with `plan.timeline`: its shots (`video`), spoken lines (`voice`), captions, music and card, each with an id and its times. `calls.edit({ timeline, ops, out })` makes the same film with those pieces changed; what is not named stays as it was, photograph for photograph.

```js
const { plan } = await studio.calls.film({ brief, out: 'a.mp4' });
await studio.calls.edit({ timeline: plan.timeline, out: 'b.mp4', ops: [
  { op: 'replace', id: 'v3', object: 'cassette' },        // or clip: file (from: seconds), picture: file, painted: 'city'
  { op: 'cut', id: 'v4', at: 6.5 },                       // where shot v4 starts, to the frame
  { op: 'say', id: 's1', text: 'Midnight Sleeve is here.' },
  { op: 'card', ask: 'Link in bio' } ] });
```

| op | |
|---|---|
| `replace` | what a shot shows: `object` (a thing the camera knows), `clip`, `picture`, `painted` (a scene) |
| `swap` | two shots change places (`id`, `with`) |
| `cut` `split` `join` | move the start of a shot (`at`), add a cut (`at`), take a shot out |
| `move` `turn` | the camera in a shot (`push`, `pull`, `left`, `right`, `rise`, `fall`, `still`); how a shot comes in (`cut`, `melt`, `whip`, `push`, `flash`, `wipe`, `lift`) |
| `say` `add` `drop` | change, add (`after`) or remove a spoken line or a sign |
| `card` | `title`, `name`, `tag`, `ask`, or `show: false` |
| `keys` | the camera of a shot on keyframes: `keys: [{ t: 0, zoom: 1 }, { t: 1, zoom: 1.6, x: 0.05, ease: 'out' }]` (`t` 0 to 1 through the shot, or `at` in seconds; `zoom`, `x`, `y`, `bright`; `ease`: `linear`, `in`, `out`, `inout`, `hold`) |
| `speed` | your own clip faster, slower or backwards: `speed` 0.1 to 8, `reverse`, `smooth` (in-between frames when slowed) |
| `title` `layer` | a title or a picture laid over the film: `text` or `picture`, `start`, `end`, `x`, `y`, `size` or `width`, `keys`; with `id` and `remove` it goes |
| `effect` | a sound effect by name at a second, a cut or the card; with `id`: moved or removed |
| `mix` `colour` | the faders and the colour of the whole film, as in a request |
| `length` `music` `voice` `look` `presenter` `captions` | the whole film: `seconds`; `style`, `bpm`, `other: true`; `name`; `look`; `name`, `at`; `show`, `size`, `color` |

A change of length or music plans the cuts anew (the shots keep their pictures, in order); every other change leaves the cuts where they are.

## The desk: sound, colour, titles, size

Left alone, every film is mixed, graded and lettered for you. Each of these can also be set, in the request or later on the timeline.

```js
await studio.calls.film({ brief, out: 'film.mp4',
  mix: { voice: 2, music: -6, effects: 0, duck: 14, loud: -16, eq: { voice: { high: 2 }, music: { low: 3 } } },
  sfx: [{ name: 'riser', at: 'cut 2' }, { name: 'cash', at: 'card', gain: -3 }, { name: 'ding', at: 4.25, pan: -0.5 }],
  colour: { temperature: 20, contrast: 1.15, saturation: 0.9, lift: [0.02, 0.02, 0.04], curve: [[0.25, 0.2], [0.75, 0.8]], hues: [{ hue: 'green', saturation: 0.4 }], lut_file: 'mine.cube', lut_mix: 0.6 },
  titles: [{ text: 'OUT FRIDAY', start: 1, end: 3, y: 0.2, size: 0.09, color: '#ffe14d' }],
  layers: [{ picture: 'logo.png', start: 0, end: 6, x: 0.85, y: 0.1, width: 0.2 }],
  sharp: true });
```

| | |
|---|---|
| `mix` | three tracks, `voice`, `music` and `effects`: a fader each (dB), three bands of tone each (`eq.<track>.low`, `mid`, `high`), `duck` (how many dB the music stays under the voice; `false` for not at all) and `loud` (the loudness the film aims at, −14 LUFS left alone). `plan.meters` has loudness and peak of each track and of the mix |
| `sfx` | 26 effects the model makes itself: `boom cash chime clap click ding downer error glitch heartbeat impact notification pop rewind riser scratch shutter snap static sub success swish tapestop tick typing whoosh`. `at` is a second, `'start'`, `'end'`, `'card'` or `'cut 3'`; a whoosh, swish, riser and rewind arrive at their moment. `calls.effects()` lists them, `calls.effect({ name })` gives one alone as a WAV |
| `colour` | `exposure` (stops), `temperature` and `tint` (−100 to 100), `lift`, `gamma`, `gain` (a number, or one for each of red, green, blue: what colour wheels set), `contrast` around `pivot`, `saturation`, `curve` for all and `curves: { r, g, b }` (points from 0 to 1), up to eight `hues` (`hue` by name or degrees, `width`, then `shift` round the wheel, `saturation`, `lightness` for that colour alone), and a LUT of your own (`lut_file`, a 3D `.cube`; `lut_mix`). It comes after the look |
| `titles` `layers` | text or a picture over the film from `start` to `end` at `x`, `y` (0 to 1), with `keys` to move, grow or fade it. A title has `size`, `font` (`anton`, `archivo`), `color`, `back` (`shade`, `pill`, `none`). On a timeline they can also be put by place: `on: 'card'`, `on: 3` (shot 3), `line: 2` (while line 2 is said) |
| `sharp` | the film is made at 1280 × 720 points and enlarged, which is quick. With `sharp: true` it is drawn at its full size, up to 4K: paintings at every point, photographs at four times the points. `sharp: 'full'` takes every photograph at the size of the frame: minutes a shot. It is the same picture either way, at any size |

`calls.scopes({ video_file, at } | { image_file })` reads a frame: `levels` (black, middle, white, mean, saturation, the mean of each colour), `clipped` (the share burnt out or crushed), `histogram`, `waveform`, `vectorscope`; with `picture: 'scopes.png'` it draws the three.

In plain words too: `change: 'warmer, more contrast, the music quieter, voice louder'` turns the same knobs a step each.

## Templates

`calls.templates()` lists 62, each with what it `needs` and what it `takes`: a release, a pre-save, a countdown, a cover reveal, a lyric teaser, a beat pack, tour dates, a show, a playlist, a milestone, merch, a sale, a restock, a menu, a recipe, opening hours, a job, a class, a product, a testimonial, a quote, a list, a how-to, before and after, an event, a podcast clip, a course, a giveaway, a poll, myth and fact, a question and its answer, a product ad spoken to camera, and more.

```js
await studio.calls.film({ template: 'tour', name: 'B-Lawz', dates: ['June 3  Detroit', 'June 5  Chicago'], out: 'tour.mp4' });
```

A template is a plan the model fills, not a drawn design: it sets the length, the titles and where they stand, what is spoken (nothing, unless the template is one that talks or you send `voice`), and which of your pictures and clips go where. Everything a film request takes can be sent along.

Every template can be had in a design: one of 19 looks and one of 7 colours, named after it as in `tour.noir.gold`. The look is the finish of the film, the colour is the colour of its pills, its card and the word being said; a look or a colour the request names itself wins. That gives 62 x 19 x 7 = 8,246 names. `calls.templates({ template, look, colour, find, page, size })` lists them by the page. They are 62 plans in 133 coats of paint, not 8,246 layouts.

```js
await studio.calls.film({ template: 'menu.warm.mint', lines: ['Flat white  3.50', 'Cold brew  4'], out: 'menu.mp4' });
studio.calls.templates({ find: 'tour', colour: 'gold' });   // { count, page, pages, size, templates: [{ id: 'tour.noir.gold', … }] }
```

### B-roll between the film's own pictures

`broll: [files]` are pictures and clips that fill in between: every second shot that is neither yours nor the card shows one, framed like a picture of yours. The film opens on its own picture, b-roll is never the art on a thing, and a film made again from its timeline keeps what its shots show. Under MaxCore a film asks for free stock with `stock` and gets the credits back (see docs/MAXCORE_CREATIVE_MODEL.md).

## A first cut of footage in which somebody talks

```js
await studio.calls.talk({ footage: ['take1.mp4', 'take2.mp4'], script: ['So this is the new pack.', '…'], music: true, out: 'cut.mp4' });
await studio.calls.talk({ cameras: [['a1.mp4'], ['b1.mp4']], out: 'cut.mp4' });   // two cameras that ran together
```

`src/footage.js` listens for where the talking is: the silences go, and so do the short blips alone between two pauses (most "ums" and false starts are those); what is left is put end to end with the footage's own sound, cleaned (`clean: false` leaves it). A sentence that is said again within the next few stretches is kept once, the last time; a start that was broken off and begun again goes; so does a short held sound between two breaths, an "um" that lasts (`retakes: false` and `fillers: false` leave them in, and `plan.talk.removed` counts what went). `src/takes.js` hears this without knowing a word: it compares how two stretches move through time. So it keeps the last take, not the better one. It was tried on a built-in voice saying sentences again at a drifting pace and on a made-up held sound, not on recordings of people. Cameras that ran at the same time are lined up by their sound, to a few hundredths of a second, and cut between; it refuses cameras whose sound is not the same moment. With `script` the lines stand on the picture as they are said. `plan.talk` has the `takes`, what was `removed` and the `offsets` found. Nothing is recognised: it does not know what was said, so it cannot pick the better of two takes of a sentence, and it finds no person or action.

## For another editor, and for agents

`calls.project({ timeline, dir, zip, name })` makes a folder another editor opens: every shot as a clip without words on it (`clips/`), voice, music and effects by themselves (`sound/`), `captions.srt`, the finished film, and the cut as `project.fcpxml` (Final Cut Pro), `project.xml` (Final Cut 7 XML, which Premiere Pro and DaVinci Resolve import) and `project.edl`. The clips add up to the film to the frame. Every project is read back before it is handed over (`checked` in the answer, `checkProject(dir)` for a folder you have): each of the two XML files is whole (read with `xmllint` where the machine has it, otherwise by its tags), every clip and sound they name is there, what points at something finds it, and the cut adds up to the frame and is the same cut in all three files. The Final Cut file was also held against Apple's own definition of FCPXML 1.9 here and is valid (`xmllint --dtdvalid`; the definition is Apple's and is not in this repository). None of this is the same as opening the project: that has not been done in any of the three editors. The files name their clips by the folder they were written in, so after moving or unzipping it elsewhere an editor asks once where the clips are.

`node mcp.js` is an MCP server (JSON-RPC on standard input and output) with 24 tools: `film`, `tape`, `film_edit`, `timeline`, `clip`, `clip_change`, `clip_extend`, `mark_check`, `cutout`, `talk_cut`, `project`, `song`, `song_edit`, `song_stems`, `recording_chords`, `recording_cover`, `recording_band`, `recording_continue`, `recording_apart`, `sound_profile`, `voice_on_beat`, `scopes`, `templates`, `options`. An agent makes a film, reads its pieces by id and changes them. It reads the files it is given and writes only into `STUDIO_MCP_DIR`. The command line does the same from a terminal: `node cli.js film "<brief>" -o a.mp4`, `edit a.timeline.json '[{"op":"move","id":"v1","move":"orbit"}]' -o b.mp4`, `clip`, `talk`, `project`.

## Long films

A request for more than 75 seconds, a whole song (`whole: true` with `song_file`), a script with `# headings` or one of more than about a minute goes to `src/long.js`: the film is made in chapters of about half a minute, each by the director, with one ground, one light and one set of colours for all of them, the music running through, and the sound brought to one loudness for the whole film. It can be half an hour long and needs no more memory than a short one.

```js
await studio.calls.film({ brief: 'Lyric video for my single "Night Bus" by B-Lawz', song_file: 'song.mp3', whole: true, lyrics: lrc, out: 'film.mp4', work: 'kept/' });
await studio.calls.film({ brief: 'How to release a single, by Max Booster', script: '# Why release day matters\nRelease day is ...', voice: 'kathleen', out: 'film.mp4' });
```

`plan.chapters` has every chapter with its own timeline, `plan.sections` the headings with their times. With `work` (or `STUDIO_LONG`) the chapters are kept for three days: a film that was stopped goes on where it was, and `edits: { 2: [ops] }` makes chapter 2 again and nothing else. From one sentence alone (`long: true` with `seconds`) the model writes the chapters itself, each on another angle of the same thing (what it is, who it is for, the offer, how to get it …). It has about ten angles: past some two minutes it says things again, so a longer film wants your words or your song.

Known limits: the built-in voices speak English only (in another language, record the voiceover yourself: `voice_file`); the beat of your own song is found to within a frame in most styles, but in some (trap and reggaeton in our checks) the cuts can sit on the half beat; no people and no faces.

### A tape: half an hour from one sentence

`calls.tape({ brief, minutes, tracks, styles, name, artist, side | width, height, seed, out })` makes a mix film, what an artist posts as a beat tape: new songs back to back (twelve for half an hour), each with a picture of its own that moves, its title large at first and then small in the corner, out of black and into black between them. The whole is at -14 LUFS with its peak held, and it carries the mark.

```js
const made = await studio.calls.tape({ brief: 'A lofi beat tape called "Low Tide" by B-Lawz', minutes: 30, out: 'tape.mp4' });
made.plan.tracklist;   // "00:00 Warm Garden\n02:31 Blue Shore\n…": the list to post under it; the tracks are also the chapters of the file
```

The model writes every song and takes every picture. The picture of a track is a clip of five seconds played to and fro for as long as its song lasts, and ffmpeg joins the pieces, which is why half an hour costs minutes instead of hours: at 1280 x 720 on two cores about as long as the tape plays, at a small `side` a minute or two. The titles are two words drawn from lists that suit the temper of the tape; the model does not write them. It is music with pictures, not a film that tells something for half an hour: a spoken film from one sentence still runs out of new things to say after about two minutes.

## One shot: a clip

A film is cut from many shots, with words and a card. A clip (`src/clip.js`) is one shot and nothing else, with the sound of what is seen: a thing the camera has, filmed in its room; a painted place in which things move; or a picture of yours the camera walks into.

```js
await studio.calls.clip({ prompt: 'a vinyl record on a turntable in a dark room, the camera slowly pushes in', seconds: 6, out: 'a.mp4' });
await studio.calls.clip({ image_file: 'cover.png', prompt: 'the camera orbits', seconds: 8, out: 'b.mp4' });       // your picture is the first frame
await studio.calls.clip({ first_file: 'dawn.png', last_file: 'night.png', seconds: 8, out: 'c.mp4' });            // from one picture to another
const more = await studio.calls.clip({ extend: clip.plan.timeline, seconds: 7, prompt: 'night falls and it starts to rain', out: 'd.mp4' });
await studio.calls.clip({ prompt: 'a cup on a table, the camera orbits around it all the way', seconds: 6, out: 'e.mp4' });   // a real camera, all the way round
await studio.calls.clip({ change: clip.plan.timeline, insert: 'a plant', remove: 'the clouds', out: 'f.mp4' });               // the same clip, a thing more or less
await studio.calls.clip({ prompt: 'a city street at night', say: [{ text: 'Did you hear it?' }, { text: 'Twice.' }], presenters: true, out: 'g.mp4' });
studio.calls.mark({ file: 'a.mp4' });   // { made_by_machine: true, picture: { found, score }, sound: { found, score }, says }
```

| field | |
|---|---|
| `prompt` | what the shot shows: one of the things the camera has (a photograph) or one of the places it paints; and, in plain words, how the camera moves, rain or snow, a look |
| `image_file` | your picture as the first frame, as it is (`grade: true` lays the film's grade over it). The camera walks into it by a guess of how near everything is (`src/depth.js`) |
| `first_file`, `last_file` | the clip starts on one and ends on the other while the camera travels. What is in both pictures is looked for and travels from its place in the first to its place in the last (`src/morph.js`); two pictures that share nothing melt (`morph: false` melts always). `plan.morph` says which it was |
| `art_file` | a picture of yours on the sleeve, the phone or the frame in a photographed shot |
| `seconds` | 2 to 20 (8 when left out) |
| `move` | `push pull left right rise fall still orbit crane dolly reveal handheld`, or said in the prompt ("zoom out", "handheld", "a crane shot") |
| `turn`, `real` | round a thing the camera has, an orbit is a real one: the scene is lit and filmed anew twice a second and the frames between are developed from the two beside them. `turn` is how far round, in radians (1.2 when left out, passing the front in its middle; "all the way" or 6.28 is a full circle that begins and ends at the front). A turntable, a cassette, pads, a speaker, a candle and keys are always filmed this way, because they do something meanwhile (the record and the reels turn, pads light, the cone moves with the kick, the flame flickers, keys go down with the taps). `real: false` takes one photograph and walks through it instead, which is five to ten times quicker; `real: true` films any thing in its room |
| `hour` | the hour passes while the camera moves: `dawn`, `day`, `dusk` or `night` is the hour the clip ends in. Words do the same ("night falls", "the sun rises", "time-lapse"). The same place is painted at both hours and one melts into the other; `plan.clip.hour` says from when to when |
| `alive` | with `image_file`: `true` (or `['sky', 'water']`, or words such as "the clouds drift and the water shimmers") lets the sky of your picture slide and its water glitter (`src/living.js`). `plan.alive` says how much of the picture was taken for each. With a sentence: `alive: false` makes a painted place stand still |
| `hear` | a sound by name instead of the one that belongs to what is seen (the list is in `options().clip.sounds`); a sound the prompt names ("a stream", "crickets", "applause") is heard without it |
| `product` | `{ file, x, base, width }`: your product, photographed on a plain background, is cut out (`src/cutout.js`) and stands in front of the shot on a soft shadow. A background that is not plain is refused |
| `style_picture` | a picture to take the colours from: how light, how strong, how warm |
| `sound`, `music` | the sound of what is seen is on unless `sound: false`; `music: true` adds a song the model writes |
| `say`, `voice`, `presenter` | one line spoken in the shot, by whom, and a drawn presenter whose mouth says it. Two who talk: `say: [{ voice, text }, ...]` (or lines like `Sam: ...` one under the other); who is not named by a voice takes turns with the other. `presenters: true` (or two names) puts one on the left and one on the right, each moving its lips to its own lines |
| `shape`, `side`, `width`, `height`, `look`, `seed` | `16:9`, `9:16` or `1:1`; the size; one of the looks; the same seed is the same clip |
| `extend` | the `plan.timeline` of a clip: the same clip, longer by `seconds` (1 to 20, 7 when left out), up to 148 seconds. What moves goes on moving, a thing in its room goes on doing what it did and the camera goes on from the very place it stopped; the prompt says what happens meanwhile ("night falls", "it starts to rain") |
| `change` | the `plan.timeline` of a clip: the same clip with a thing more or less. `insert` and `remove` say what, in words. A thing the camera has is photographed again with a plant, a cup, books, a candle, a record or headphones beside it, or without. A painted place is painted again with or without what moves in it (birds, a boat, a balloon, mist, clouds, car lights, a plane, a shooting star) and without its sun, stars, clouds, tree, flowers, cactus or palms; everything else stands where it stood. `erase: [x0, y0, x1, y1]` (parts of the picture, 0 to 1) takes a part of your own picture away and fills it from around it. `plan.clip.changed` says what went in, what came out, and what could not be done |

`plan.clip` says what was made (`kind`: `text`, `image` or `travel`; `shows`; `move`; `weather`; `hour`; `hear`; `voices`; `alive`; `changed`), `plan.room` which shots were filmed in their room and whether the thing acts, `plan.timeline` is what `extend` and `change` take. A longer clip keeps what was there and the camera goes on from where it stopped.

**What moves by itself.** In a painted place (`src/alive.js`): clouds drift, light glitters on water, birds cross, a boat sails, a balloon rises, mist drifts, car lights run along a road at dusk and at night, a plane's light crosses over a city, stars twinkle and now and then one falls. Each is a small painted piece with a path through time, laid between the layers of the place at its own distance, so the camera passes it like everything else. Which pieces a place has depends on the place and the hour; the same seed gives the same ones. In a room: the six things above. In a picture of yours: its sky and its water, when asked.

**The mark.** Every film and clip says, without showing it, that a machine made it (`src/mark.js`): a faint pattern in the picture (squares a little lighter or darker, the same in every frame, stronger where the picture is busy), a faint pattern in the sound (32 bands between 500 and 8000 Hz a little louder or softer, changing three times a second), and plain words in the file's details. `calls.mark({ file })` asks a file; the patterns are still found after the file was encoded again, made smaller or cut at the front (the picture needs about a second, the sound about six). The patterns come from a key: `STUDIO_MARK_KEY` sets your own, so only your server says yes to your films; `STUDIO_MARK_STRENGTH` (1.6; 0.5 to 3) sets how strong the picture's pattern is: stronger is found in rougher copies, and at 3 it can be seen in a smooth sky; `STUDIO_MARK=off` leaves the mark out. It is not a lock: whoever has the key can take the mark off, and a copy that was cropped or filmed off a screen may have lost it.

The sound (`src/foley.js`) is made from noise and tones, nothing recorded, 24 kinds: a room, the crackle of a record, tape hiss, the hum of a speaker, taps on keys, a neon tube, a flame, a city, the sea, wind, birds, deep space, a stream, a crowd, a cafe, traffic, an engine, a train, crickets, thunder, a clock, footsteps, chimes, applause, and rain on top. After dark the birds of a field or a forest give way to crickets. A film can have it under its music with `foley: true`.

What a clip is not: a film of whatever the sentence says. It shows the 18 things and 14 places the model has, or your picture, and nothing else; nobody walks, no animal moves, nothing falls, pours or breaks. What moves is what is listed above. A morph finds movement between two pictures and does not invent any; the sky and the water of your picture are found by plain rules and can be found wrong; your product is a flat cut-out that the scene does not light. `bench/versus/VEO.md` sets this against Veo point by point.

## Photographs and realistic film

`look: "photo"` takes a photograph, `look: "art"` draws, `auto` (the default) photographs what the camera can and draws the rest. `info.look` says which it was.

| | |
|---|---|
| `object` | `vinyl sleeve turntable headphones microphone speaker cassette phone keys pads neon frame cup bottle candle books plant ring` |
| `scene` | `mountains desert ocean clouds` (`time`: dawn, day, dusk, night) |
| `on` | `walnut oak ash marble blackmarble concrete darkconcrete terrazzo linen velvet denim leather asphalt sand sweep` (`sweep` is a studio backdrop) |
| `light` | `window soft sunset gel spot sun night` |
| `angle` | `front three top low close` |
| `grade` | `clean warm cool film noir teal` |
| `prop`, `place` | what stands behind it; which surrounding lights it (`GET /v1/options` lists them) |
| `quality` | `draft normal high best`, or `budget: 30` for as much light as fits in 30 seconds |

**Your cover in the picture:** upload it (`POST /v1/uploads`), then send `art_id`. It goes on the sleeve, the record's label, the cassette, the framed print or the phone's player. Without one, the model draws a cover with the title. A scene the camera cannot photograph (a city, a forest) becomes the artwork on a sleeve when you insist on `look: "photo"`.

How it works: no picture is copied from anywhere. The objects are built to size, the materials (wood, marble, brushed metal, record grooves, glass) are worked out from what gives them their look, and `photo/core.c` follows light rays through the scene, through a lens with a real aperture. The surroundings are photographs of real places, free for any use (`photo/light/CREDITS.txt`). The camera runs as WebAssembly (`photo/photo.wasm`, already built); `photo/build.sh` rebuilds it after a change.

**A stock of real light, surfaces and objects:** put a folder in `STUDIO_SUPPLY_DIR` (MaxCore fills one by itself, see `../supply.py`) with a `manifest.json` and the camera uses it: photographed surroundings (Radiance HDR), photographed surfaces at their real size, and scanned objects. A request that names one of the objects gets it ("an old violin at dusk"); `info.from` names what was used and who made it. Without a stock everything works as before.

**Trends:** `trends` (MaxCore's current report, or a list of `{ text, platform }`) may lead a photograph where the request leaves things open. Only counts are taken from the posts: how many speak of candles, of neon, of rooftops at night. `settings.trends.gave` says what the report decided.

**Film:** the same scenes with a moving camera, several shots, cuts and light on the beat. Two full pictures are taken for each second and the frames between them are worked out point by point. Ocean and clouds move, so films of those are drawn.

## Voices

`voice`: `joe`, `kathleen`, `mike` (US English). `speed` 0.6–1.7, `pitch` −6…6 half steps, `music: true` or `{ "style": "lofi" }` puts a song under it that steps back while somebody speaks. In a video, `speech: "…"` (or `{ text, voice, speed }`) adds the voice, its length sets the length of the film, and its lines appear on the picture at their time (`captions: []` turns that off).

They are real people: `train/voice.py` lines up about an hour of recordings each with its text, learns how that person says each sound in its place, and `src/voice.js` puts new sentences together from the person's own sounds. Numbers, prices, times, dates and initials are read as a person would. New names are sounded out; if one comes out wrong, write it the way it sounds.

**Your own voice.** Read `voice/SCRIPT.txt` (50 lines that hold every sound of English several times; more of your own text is better), one line per file, then `calls.voiceFrom({ name, items: [{ file, text }], out: 'voices/me', consent: true })`. The first recording has to be the first line of the script, which is the consent itself ("I am recording my own voice, and I agree that it is used to speak for me."); it is checked to be in the same voice as the rest, and it is kept with the voice. Without `consent: true`, without that line, or with that line in another voice, nothing is built. The folder is then a voice: `voice_dir` in a film, `voice` in a song. It is your recordings cut and joined, not a voice learned from them: about 20 minutes of you sounds connected, the 50 lines alone sound pieced together (`enough: false` says so). Needs python3 with numpy (numba makes it much faster). Only ever a voice of yourself, or of someone who agreed in that first line.

## Ads

`POST /v1/ads` writes ads that differ in the one thing that matters most, the angle: `problem contrast curious identity demo story doubt direct`, and `offer proof clock` when you give it an `offer`, a `fact` or an `until`. Nothing about numbers, reviews, prizes or deadlines is ever made up: those go in letter for letter from what you send. Each ad comes with `image`, `video` and `voice` requests ready to send back as they are.

Send the measured totals to `/v1/ads/results` under the same `account`. From then on:

- the next set leans toward the angles that work for this account and goal, and still gives an untried one its turn;
- small samples are pulled toward the account's own average, and a `leader` is named only at 95% certainty; until then `more_impressions_needed` says how far off that is;
- ads that clearly did better or worse move the wording too, and clear winners join the extra training.

What counts as success follows the goal: clicks for streams and follows, conversions for sales, engagements for talk and awareness. It cannot know how an ad will do before people have seen it, and it comes with no results of anybody else.

## Under MaxCore

```
python3 maxcore/connect.py <repo>/external/maxcore/artifacts/ai-training-server     # --check first, --undo to take it out
MAXCORE_BASE_DIR=/path/to/content-studio                                            # then start MaxCore as always
```
`connect.py` adds one file (`ai_model/model/content_base.py`) and, in `server.py`, one block and one line. Without `MAXCORE_BASE_DIR` nothing changes. With it MaxCore starts the base on a private port with keys of its own, starts it again if it stops, and uses it here:

| MaxCore | now comes from the base |
|---|---|
| ScriptAgent, VisualSpecAgent, DistributionAgent → `/generate/content` `/generate/text` `/content/generate` `/generate/campaign` `/platform/social/*` `/platform/ads/*` `/platform/daw/generate` | every hook, body, call to action, caption and picture idea |
| `/platform/ads/generate`, `/platform/ads/autopilot` | each ad of a set on another angle; `/platform/ads/record` teaches the base what worked for that account |
| `/generate/image`, campaign artwork | the picture, with its title: a photograph where the camera can take it |
| `/api/generate/speech`, `voiceover` in videos | a recorded person instead of the robot narrator (English; other languages stay with the narrator) |
| `/generate/audio`, with stems, format, sample rate and loudness | the song; what is reported as measured is measured on the finished file |
| `/generate-video` `/video/generate-ai` | the lines of each scene, the soundtrack (or the artist's own song) and the video |
| `/training/fast/start` `/stop` `/status` | extra training of the base itself, on all cores; `MAXCORE_BASE_TRAIN_CONTINUOUS=1` repeats it every `MAXCORE_BASE_TRAIN_SECONDS` (21600) |

`MAXCORE_BASE_LOOK` (auto, photo, art), `MAXCORE_BASE_IMAGE_SECONDS` (40), `MAXCORE_BASE_VIDEO_QUALITY` (draft, normal, high) and `MAXCORE_BASE_VOICE` (joe, kathleen, mike) set how it looks and sounds.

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

## Speed

Measured on a 2-core machine: a post script or caption 0.1–0.2 s, an ad 0.2 s, an article 0.5 s · speech about 0.1 s for each second said (the first time a voice is used it is unpacked, 5–10 s) · a 60 s song about 5 s, 150 s with four stems 37 s · a drawn 1024² picture under 1 s · a **photograph** 1024² about 60 s at `normal`, or as long as `budget` says · a drawn video about 2× its length at 640×360, 6–7× at 1280×720 and 1080×1920 · a **realistic film** about 12 s for each second at `draft`, 38 s at `normal`. Photographs and films use every core, so eight cores take about a quarter of that. Everything else uses one core each. Lengths of music round to whole bars so songs end on the beat.

## Learning

- **Feedback** (`rating` −1…1) and **your own writing** (`learn`) shift which tokens the model prefers in that exact context (for example captions about music in a loud tone). Saved in `model/learned.json`, shared by all workers at once, cleared with `forget`.
- **Real retraining** teaches it new words, styles and your voice for good:
  1. Put your writing in `lessons/mine/*.txt`, one piece per line: `caption music loud: New drop Friday. / Link in bio.` (`/` is a new line). Add to the lists in `lessons/` for new topics, chord banks, drum patterns, palettes or scenes.
  2. `node train/lessons.mjs` builds the training data (about 380,000 pieces).
  3. `python3 train/train.py --minutes=45` trains from nothing (numpy only; about 1M numbers in the model: 3 layers, width 160, 4 heads), **on every core at once**: each core works out its own examples at the same time, the results are added up, and all go on with one and the same model. `--workers=8` sets how many, `--resume` goes on from the last run and adds new words, `--steps=300` stops after that many, `--check` compares its backward pass with small steps.
  4. Restart the server. The model file is `model/model.json` (8-bit weights).

## Limits, stated plainly

- **No realistic people or faces, and no photographs of just anything.** That takes a model trained on millions of photographs with serious GPUs. The camera photographs the things and landscapes listed above; everything else is drawn. Landscapes look more like fine computer graphics than like photographs; the things look real.
- **Voices are put together from recordings,** so now and then a seam can be heard, most of all in unusual names. The three built-in ones speak English only; captions are drawn in Latin, Cyrillic and Greek letters, not in Chinese, Japanese, Korean or joined Arabic.
- **A voice like yours is not your voice.** From half a minute it is a built-in voice at your pitch, pace and brightness. Your own voice takes about twenty minutes of you reading (`voiceFrom`).
- **Notes in, script out: nothing added.** On a subject you tell it nothing about it has nothing to say. A script from notes is your points, made speakable.
- **Stock, tape, takes.** The free stock is a few works for a place or a thing and its check for people is a check of words. A tape's titles come from lists. Takes said again are told by how they sound, tried on a built-in voice and not on recordings of people, and the last take is kept, not the better one.
- **The desk has no screen.** Mixer, colour, titles, keyframes, versions and comments are requests and answers: the backend an editor would call, not an editor.
- **Ads are not a promise.** The lines follow what strong ads have in common; whether they work, only your results can tell.
- Its words come from its lessons. It is a small model (about 1 million numbers): it mostly recombines the kinds of lines it was taught, and it does not know facts or hold a conversation. A topic it never saw (a product name, a place) is put in where the text names the topic; new vocabulary needs retraining (above). Songs use their own lines; the topic does not go into lyrics.
- **Nine instruments of the band are recordings; the rest is a synthesizer, and the singer a speaking voice set to pitch.** A recorded instrument is single notes played one after another: every time a note comes it is the same take of it (the drums have two or three), at one loudness, with nobody's phrasing, and a guitar or a bowed string does not slide from one note to the next. It is not a band recorded playing together. Forty-five styles are forty-five ways of playing, not forty-five recorded bands. A recording of yours is heard for tempo, bars, key and chords, one major or minor chord to a bar of four beats; its tune, its drum pattern and its sound are not taken from it, and taking it apart is rough.
- **A clip shows the model's own things and places, or your picture.** Six things do something, places have clouds, water, birds, boats and lights that move, and the hour can pass; no people, no animals, nothing outside those sets, and no physics. The camera truly goes round a thing; through a place or your picture it moves through one picture.
- **The mark is a mark, not a lock.** Films, clips, tapes and the pictures that go out carry it (a picture also says so in the details of its file). It says a machine made them to whoever asks with the key. It survives encoding, scaling and a cut at the front; cropping or filming a screen can remove it, and so can anyone who has the key.
- Video needs `ffmpeg` on the machine (any build with libx264 and aac). Text, music and pictures need nothing but Node.

## Files

```
server.js  cli.js  src/studio.js           the three ways in
src/model.js                               the transformer, run in plain JS (matches train.py to 6 decimals)
src/understand.js  src/shell.js            request in plain words → settings; MaxCore's names → its own
src/text.js  src/music.js  src/sound.js    words; songs; synthesizer and WAV
src/picture.js  src/paint.js  src/letters.js  src/color.js   pictures, painter + PNG, typeface, colors
src/video.js  src/worker.js                video; worker thread for the server
src/cut.js  src/brief.js  src/stage.js  stage/   finished films: the director, the brief, the frame stage (C to wasm)
src/timeline.js  src/long.js  src/presenter.js  src/looks.js   a film as pieces; long films; drawn presenters; looks
src/sfx.js  src/colour.js  src/keys.js  src/templates.js   sound effects by name; the colour desk and scopes; keyframes, titles, layers; templates
src/spoken.js  src/footage.js  src/handoff.js  mcp.js   a recording that tells the film; a first cut of footage; projects for other editors; the MCP server
src/clip.js  src/depth.js  src/foley.js     one shot; how near things are in your picture; the sound of what is seen
src/alive.js  src/living.js  src/morph.js   what moves in a place and the hour passing; your picture's sky and water; from one picture to another
src/mark.js  src/cutout.js                  the mark that says a machine made it; your product off its background, a part of a picture filled in
src/tape.js  src/notes.js                   a mix film of new songs back to back; a script out of your notes
src/takes.js  src/like.js                   a sentence said again, a broken start, a held sound; a built-in voice set towards yours
src/sing.js  src/songedit.js  src/mix.js    the singer; a song as pieces; loudness and tone
src/styles.js  src/desk.js                  the styles that stand on a taught one, bars that are not four-four; the stems and their desk
src/band.js  band/  train/band.mjs  train/band-levels.mjs   the recorded instruments: playing them; the recordings and who made them; how they are built and set
src/hear.js  src/remake.js  src/yours.js    a recording listened to; covered, played on, given a band; your sound and personas
src/photo.js  src/sets.js  src/shapes.js  src/camera.js  src/film.js  src/reel.js   photographs: the choice, the things, their shapes, the camera; film
photo/core.c  photo/photo.wasm  photo/light/   the camera itself; surroundings
src/supply.js  src/trends.js                the camera's stock; what a trend report changes
src/say.js  src/voice.js  voice/           writing to sounds; the voices
src/ads.js                                 which angles to try, what the results say
src/analyze.js  src/midi.js                scores, safety, listening; MIDI
src/trainer.js  src/store.js               training control; small JSON store
maxcore/connect.py  maxcore/content_base.py   the MaxCore side
lessons/   train/lessons.mjs  train/net.py  train/train.py   what it learns and how
train/voice.py  train/align.py  train/phones.mjs  train/words.mjs  train/spell.py   how the voices are made
model/model.json  model/fields.json        the trained model
tests/studio.test.mjs  tests/films.test.mjs  tests/songs.test.mjs  tests/clips.test.mjs  tests/desk.test.mjs  tests/band.test.mjs  tests/veo.test.mjs  tests/recorded.test.mjs  tests/more.test.mjs
bench/  bench/versus/                      the scorecard; ours against Invideo, Suno and Veo, point by point
```
