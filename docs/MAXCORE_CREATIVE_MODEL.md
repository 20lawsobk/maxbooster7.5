# MaxCore's creative model

One trained model writes texts and ads, takes photographs with a camera of its
own, paints pictures, composes music, films scenes and speaks. It is the owner's own model, trained from nothing on written lessons,
and it sits in the slot where MaxCore serves its trained model. MaxCore's
training loop keeps teaching it.

Folder: `external/maxcore/artifacts/ai-training-server/ai_model/studio/`

| Part | What it does |
| --- | --- |
| `core/` | The model: its numbers (`model/model.json`), lessons, own trainer, command line and server. Works without MaxCore. |
| `node/` | Turns MaxCore's requests into finished work and refuses invented claims. |
| `engine.py` | Keeps the model's processes alive. No port, no key. Replaces a process that dies or hangs. |
| `model.py` | The model in MaxCore's serving slot. |
| `media.py` | Pictures, scenes, voices and music for MaxCore's renderers. |
| `supply.py` | Fetches free light, surfaces and objects for the camera. |
| `training.py`, `train_run.py` | A training cycle, the exam and the choice of the version that serves. |

## What it makes

- **Texts:** an opening, a body and a request to the reader that belong together,
  for a platform (short video, feed, talk, professional, long video), a goal
  (streams, sales, followers, talk, awareness) and a tone. Songs, shows and beats
  each have a voice of their own. Also song words. English only.
- **Campaigns:** the posts of a release rollout as one chain. Each post is
  written for its stage (announce, tease, question, first listen, words, making
  of, follow, countdown, release day, thanks, reactions, talk, discovery) and
  knows the stage of the post before it ("The wait is over." after a
  countdown). No sentence of an earlier post comes back. The campaign builder
  (`/api/generate/campaign`) hands every post its stage, the one before and the
  text so far.
- **Ads:** `/platform/ads/generate` gives every ad of a set an angle of its own
  (problem, contrast, curiosity, identity, demo, story, doubt, direct). `offer`,
  `proof` and `offer_ends` open three more and go in word for word; nothing of
  the kind is made up. `/platform/ads/record` teaches it which angles work for
  that account: send `angle` back, or just the text. A leader is named only at
  95 % certainty, and an untried angle keeps its turn.
- **Photographs:** real light calculated in a real surrounding. It takes 18 things
  (records, turntables, headphones, phones, neon signs ...), four landscapes, and
  the objects of its stock. The words of the request or a cover drawn for it
  stand in the picture. A request that names no picture gets one of these.
- **Pictures:** what the camera cannot take (streets, forests, weather) is
  painted: 16 kinds of scenes and 24 objects. No people or logos in either.
- **Music:** songs in 45 styles, in the key, tempo, bar and length asked for,
  played by a synthesizer and nine recorded instruments, sung or rapped by a
  recorded speaking voice set to pitch when words come with them, with real
  stems: every kind of sound is played alone and they add up to the song. It is
  not a band recorded together, and not a singer (see "The band" below).
- **Film:** moving scenes behind the words, with its own music. Photographed on
  servers with four cores or more, painted on smaller ones.
- **Voices:** three recorded people (CC0 recordings) read English for
  `/api/generate/speech` and for `voiceover` in videos. Other languages stay with
  the narrator program.

Everything else MaxCore does (scores, mastering, search, schedules, ads
planning) is unchanged.

## What awareness changes

The current report leads three things, by counting and never by copying: words
that several posts share become more likely in texts and ads (in our checks about one text in three then says one of them), a
photograph may take its thing, light, hour or mood from what posts show, and
posts carry hashtags. The asked platform's posts come first. Every answer says
what happened: `trends_used` is true only when the report changed something, and
`trend_use` names it. Posting times are the platform's usual hour or what an
operator states; words in posts are not read as times. The music, advertising
and culture sections of a report hold the posts of the eight platforms that
speak about them. Tempo targets are what posts state (`basis: stated_in_posts`),
because no allowed source hands out audio to measure.

## Light, surfaces and objects for the camera

`supply.py` fetches a small stock in the background, three minutes after a start
and then once a day until it is full: about 28 surroundings (Open HDRI 1K on
Hugging Face), 24 surfaces (ambientCG) and 10 scanned objects such as
instruments, radios and cameras (Smithsonian Open Access). Only CC0 material
gets in; a row without that licence is never downloaded. No people, busts,
masks, remains or weapons. Every file is checked (SHA-256 where the list has
one, brightness, size, form) and nothing half done is ever used. `CREDITS.txt`
beside the files names every maker, and an answer's `from` names what one
picture used. `/api/training/live/status` (admin) shows the stock as
`camera_supply`.

PDIM's dataset finder follows the same rules (`external/pdim`,
`datasetPolicy.ts`). Its `/api/datasets/supply` lists single CC0 files; with
`MAXCORE_DATASET_FINDER_URL` set, the stock takes from there first.

## Whole films

`/api/generate-video` and `/api/video/generate-ai` hand the request to the model's director (`media.finished_film`, `core/src/cut.js`): it writes the words (or keeps `hook`, `body`, `cta` and edited scene texts word for word), speaks them when `voiceover` is set, writes the song or cuts on the beat of `user_audio_path`, takes the photographs, sets every word on the picture while it is said and ends on a card. `instruction` is read as a change in plain words ("a woman's voice, calmer, 10 seconds"). `lighting`, `camera_motion`, `bpm`, `mood`, `genre`, `seed`, `fps` and `reference_images` are honoured; `platforms` gives the same film in every shape. A request with `media_manifest`, a first or last frame, `style_reference`, `composition`, `color_temperature` or `negative_prompt` goes the older way, and so does every request when the model cannot (`MAXCORE_STUDIO_DIRECTOR=off` switches the director off). The job answers with `scenes` (the lines), `captions`, `cuts`, `bpm`, and `left_out` or `changed` where that applies.

More can be asked of a whole film on `/api/generate-video`:

| field | |
|---|---|
| `look` | one of twenty finishes by name (`noir`, `vhs`, `cinema` ...) |
| `presenter`, `presenter_position` | a drawn person who says the words (`true`, a name, or one of the caller's own: `{ "name", "like", "skin", "hair", "top", "cut", "wears" }`), in a `corner`, at the `right` or `full` in the middle |
| `user_clip_paths` | the customer's own film clips, as `POST /api/video/upload` returned them (raw body, `video/mp4`, `video/quicktime`, `video/webm` or `video/x-matroska`, the caller's own only; `MAXCORE_VIDEO_UPLOAD_MB`, default 300, and the newest `MAXCORE_VIDEO_UPLOAD_KEEP`, default 40, stay) |
| `reference_clip_path` | an uploaded film to go by: its pace, the pattern of its cuts, its colour, whether its shots cut or melt into each other and whether its camera is restless. `reference_match` (`["pace"]`, `structure`, `style`) follows less |
| `mix`, `sound_effects`, `colour`, `titles`, `sharp` | the desk: faders, tone, ducking and target loudness; effects by name at a second, a cut or the card; the colour knobs, curves, single colours and a LUT sent as text in `colour.lut_cube`; free titles; the film drawn at its full size (`sharp: true`; `"full"` takes every photograph at the size of the frame too, minutes a shot) |
| `voiceover_path`, `script_lines` | a recording from `POST /api/audio/upload` that tells the film, in any language; with `script_lines` (its lines, word for word) its words stand on the picture as they are said. `script_lines` also gives any film more lines than `hook`, `body` and `cta` hold |
| `my_voice` | the name of a voice the caller built (below) |
| `template`, `template_fields` | one of the 62 templates (also in a design, as in `release.noir.gold`) and what it needs; `GET /api/video/options` lists them with the effects, looks, presenters and camera moves |
| `talk_clip_paths`, `talk_camera_paths`, `talk_script`, `talk_keep` | uploaded footage in which somebody talks: the first cut (silences and stumbles out; a sentence said again kept once, the last time; a broken start and a held "um" out; cameras that ran together lined up by their sound). `talk_keep: ["retakes", "fillers"]` leaves those in |
| `notes` | what is true about the subject, as a text or a list of points; without `script_lines` the script is made of them, nothing added, and the answer's `notes` names what was left out |
| `long_form` | a long film in chapters the model writes from the idea alone |
| `tape` | a mix film instead of a film: `true`, or `{ "minutes" (up to 30), "tracks", "styles", "name", "artist", "band" }`. New songs back to back, each with its own moving picture and its title; the job's answer has `tracks`, `chapters` and a `tracklist` to post. At 1280 x 720 on two cores it takes about as long to make as it plays |
| `stock` | free pictures between the film's own: `true`, a text, or `{ "words", "clips", "most" }` (see "Free stock, led by awareness") |
| `voice_language` | the language of `script_lines`; a voice model registered for it speaks them (see "One place for the models") |
| `lyrics`, `whole_song` | the words of `user_audio_path` (`[00:12.40] line`), and the whole song as the film instead of its best stretch |
| `timeline`, `edits` | the `timeline` of a finished job and a list of changes to it (`{ "op": "replace", "id": "v3", "object": "cassette" }` ...): the same film with those pieces changed |

A finished job also carries `timeline`, for a long film `chapters`, and `presenter`, `look`, `reference`, `meters` (loudness and peak of voice, music, effects and mix), `effects`, `template` and `talk` when they were used. A script of more than about a minute, or `whole_song`, is made in chapters and can be half an hour long; the chapters are kept under MaxCore's state folder for three days, so a change makes one chapter again.

## Around a finished film

| route | |
|---|---|
| `GET /api/video/options` | what a request can name: templates with what each needs, sound effects, looks, presenters, camera moves |
| `POST /api/video/scopes` `{ job_id, at }` | one frame of the caller's finished film: levels, clipping, histogram, and the three scopes as a picture |
| `POST /api/video/project` `{ job_id, name }` | a job that makes the film a project for another editor, as one `.zip`: clips without words, the sound in its parts, subtitles, Final Cut Pro XML, Final Cut 7 XML (Premiere Pro, DaVinci Resolve) and an EDL. Poll it like a video job |
| `GET /api/voice/script`, `POST /api/voice/build`, `GET /api/voice/mine`, `DELETE /api/voice/mine/{name}` | a voice of the caller's own. The script to read (its first line is the consent), then `{ name, consent: true, recordings: [{ path, text }] }` with at least 20 recordings from `/api/audio/upload`. It is built only with `consent: true`, only when the first recording is the consent line in the same voice as the rest, and it is kept under the caller's own id: nobody else can name it. In a film it is `my_voice`, in a song `vocal_voice: "mine:<name>"` |
| `GET /api/voice/like/script`, `POST /api/voice/like` `{ name, consent: true, recording_path }` | a voice like the caller's from about half a minute of them (the consent line first): the nearest built-in voice set to their pitch, pace and brightness. It is not a copy of their voice, the answer says so (`says`), and a film it speaks carries `voice_like`. Use its name as `my_voice`; `GET /api/voice/mine` lists it under `like` |
| `POST /api/video/projects` `{ job_id, name, members }` and under `/api/video/projects/{id}`: `GET`, `/timeline`, `/versions`, `/branches`, `/compare?a=&b=`, `/comments`, `/share` | a project keeps every version of a film with what changed, on branches; comments are kept at their frame; members the owner names can add versions and comment (`ai_model/studio/projects.py`, files under the private state folder) |
| `GET /api/video/review/{token}`, `POST /api/video/review/{token}/comments` | the review page of a share link, and a guest's comment through it. No key: the link is the permission, and it permits watching that one version and commenting, nothing else |

| `GET /api/video/projects/{id}/feed?after=&wait=`, `POST /api/video/projects/{id}/here` `{ name, version, at }` | what happened in a project since event number `after` (a new version, a comment, a comment settled, a branch, a share link), waiting up to `wait` seconds for the next thing; and who has the project open right now, at which version and which second of it. Somebody who has not been heard from for 20 seconds is gone |
| `POST /api/video/projects/{id}/page`, `GET /api/video/page/{token}` (with `/data`, `/feed`, `/here`, `/left`, `/comments`) | a link to the project's page for one member, and the page: the film of every version by branch, stepping by the frame, comments at their frames with a box to settle them, who is here and where, and a log. What the others do appears on it as they do it, without loading again. The link is that member's permission, so it is for them alone |
| `GET /api/video/templates?template=&look=&colour=&find=&page=&size=` | the templates in their designs, a page at a time: 62 templates in 19 looks and 7 colours, 8,246 names such as `release.noir.gold` |

Nobody edits on the project's page. A film is changed by a request and comes back as the next version, so two people do not drag the same timeline; what is live is seeing each other, the comments and the versions.

## Free stock, led by awareness

`ai_model/studio/stock.py` keeps a stock of pictures, clips and sounds that are given to everybody: CC0 1.0 or public domain, found through two open catalogues (Openverse for pictures and sounds, Wikimedia Commons for clips). A catalogue's word is not enough. Every work is checked again: its licence, a page it came from, the kind of file and that the file can be read. A picture is kept no larger than a film needs and without what the camera wrote into it, a clip without its sound and at most 20 seconds long. Each keeps its credit.

No people. A work whose title, tags or description name a person, a face, a crowd or a portrait stays out, and the stock cannot be asked for people. That is a check of words, not of the picture: a face nobody wrote down can slip through, so look at what a film shows before it goes out.

Awareness leads it. The posts of the trend report are counted for the places and things they speak of (the sea, rain, a city at night, a recording studio ... thirty in all), and b-roll for the commonest is fetched ahead of time, seven minutes after a start and then twice a day. Only counts are used; nothing of a post is kept. This is what awareness may be used for under its rights review (`ai_model/awareness/platform-rights.md`): it says what is wanted, it does not hand over anybody's pictures.

| | |
|---|---|
| a film request with `stock` | `true`: of the places and things the idea names; a text: of what it names (`"ocean, rain"`); `{ "words", "clips": true, "most": 4 }` says more. The film shows the stock in every second shot between its own pictures, and its answer has `stock: { asked, used: [{ kind, title, creator, licence, page }], credits }` |
| `GET /api/awareness/stock?q=&kind=picture|clip|sound&offered=` | what the stock holds for these words, best fit first; with `offered` also what the catalogues have right now (checked rows, not fetched) |
| `GET /api/awareness/stock/wanted` | which places and things the trend report speaks of most, and what the stock holds |
| `POST /api/awareness/stock/admin/lead?q=&kind=&most=` | fill the stock now: for these words, or without `q` for what awareness says is wanted |

`MAXCORE_STUDIO_STOCK=off` switches the fetching off; `MAXCORE_STUDIO_STOCK_MB` (600) is how large the stock may grow before the oldest goes. Without network a film is made as it always was. It is a few works for a place or a thing, not a library of millions, and nothing of it is in the repository. The catalogues are asked without a key, through the server's careful fetcher (public hosts only, no sign-in headers), and they limit how often a server without a key may ask in a day; the stock is kept and used again so that this is seldom needed. Where this was built there was no network to them: the checks were tried against stand-in answers in the shape the catalogues give, so the first fill on a server with network is the first real one.

## One place for the models

`ai_model/studio/registry.py` and `GET /api/studio/models` list in one place what serves each kind of work: the built-in models (the creative model for words, pictures, films, clips and songs; three recorded voices; the recorded band), the models you registered, and what is still open (a voice in another language, translation, pictures and clips of any subject, a singer), each with what a model for it would have to learn from.

A model you trained yourself takes over a kind of work when it is registered: `POST /api/studio/models/admin/register { "folder": "/abs/path" }`. The folder holds `model.json` with its `name`, `version`, `capability` (`speech`, `translate`, `picture`, `clip`, `singing`), for speech and translation its `languages`, `made_by: "first-party"`, what it was `trained_on` with the right to each part (`own`, `consented`, `cc0`, `public-domain`, `licensed`), the command that `runs` it (`python3` or `node` and a file of the folder) and every one of its `files` with its SHA-256. Models of other companies are not taken, nor one whose training material has no stated right, nor one whose command names an address, nor one whose files changed since. The registry cannot look inside a model, so who made it and what it learned from is the manifest's word.

A registered model is asked with one JSON request on its standard input and answers with one line of JSON; it runs in its own folder and gets none of this server's secrets. One kind of work is wired through today: a film request with `voice_language` (`de`, `es`, `pt-BR` ...) and its `script_lines` in that language is spoken by the voice registered for it, the film is cut to that recording, and the answer says under `language` which model spoke. Without one the film has no voice and says so, because the built-in voices speak English only.

No such model comes with MaxCore. Each needs recordings or pictures that are cleared for training, and the large ones need far more computing than this server or a Replit machine has.

## One shot instead of a film

`/api/generate-video` makes one shot instead of a cut film when `one_shot` is true or a `first_frame_b64` comes with the request (`media.one_shot`, `core/src/clip.js`): no cuts, nothing written on it, no card, and the sound of what is seen instead of a song. A thing the camera has is filmed in a room the model lights itself; a painted place has what moves in it; a picture of the caller's is walked into. `idea` says what the shot shows and how the camera moves, `duration` is 2 to 20 seconds, `camera_motion` names the move (`orbit`, `crane`, `handheld`, `dolly_zoom` and `reveal` are new beside the pans and zooms), `say` is one line spoken in it, and `generate_audio: false` leaves the sound out. With `first_frame_b64` the picture is the first frame, as it is, and the camera walks into it; with `last_frame_b64` as well the shot travels from one picture to the other. The finished job carries `clip` (what was made) and `timeline`.

`/api/video/extend` on such a job makes the same shot longer by `extend_duration` (up to 20 seconds at a time, 148 in all): what was there stays and the camera goes on. The first and last picture are kept beside the film for that. Any other source goes the older way, as before.

Further fields of a one-shot request (`ApiGenerateVideoRequest`), all read by `media.one_shot`:

| field | |
|---|---|
| `real_camera`, `orbit_turn` | round a thing the camera has, an orbit is a real one: the scene is lit and filmed anew twice a second. `orbit_turn` is how far round in radians (6.28 is all the way; "all the way" in the idea does the same). A turntable, a cassette, pads, a speaker, a candle and keys are always filmed in their room, because they do something meanwhile. `real_camera: false` takes one photograph and walks through it, which is five to ten times quicker |
| `hour` | `dawn`, `day`, `dusk` or `night`: the hour the shot ends in; the place is painted at both hours and one melts into the other. Words in the idea do the same ("night falls", "the sun rises") |
| `alive` | with `first_frame_b64`: `true` or `["sky", "water"]` lets the sky of the picture slide and its water glitter. Without a picture: `false` makes a painted place stand still (by default clouds, water, birds, boats and lights move in it) |
| `conversation`, `presenters` | `[{voice, text}, ...]`: two who talk, each in one of the recorded voices; `presenters: true` (or two names) draws one on the left and one on the right, each moving its lips to its own lines |
| `sound_of` | a sound by name (the 24 are under `clip.sounds` in `/api/video/options`); a sound the idea names is heard without it |
| `morph` | with a first and a last picture: `false` melts them. By default what is in both pictures travels from its place in the first to its place in the last; two pictures that share nothing melt anyway |
| `product_b64`, `product_place` | a photograph of the caller's product on a plain background: it is cut out and stands in front of the shot on a soft shadow (`{x, base, width}` in parts of the frame). A background that is not plain is refused and the job says why |
| `style_picture_b64` | a picture to take the colours from |

`/api/video/change` (`{source: job_id, insert, remove, erase, product_b64}`) makes the same shot again with a thing more or less and answers with a job like `/api/video/extend`. `insert` and `remove` are words. A thing the camera has is photographed again with a plant, a cup, books, a candle, a record or headphones beside it, or without. A painted place is painted again with or without what moves in it and without its sun, stars, clouds, tree, flowers, cactus or palms. `erase: [x0, y0, x1, y1]` takes a part of the caller's own first picture away and fills it from around it. The job's `clip.changed` says what went in, what came out, and what could not be done.

`/api/video/extend` reads the idea for what happens in the new part: "night falls", "the sun rises", rain or snow. What moves in the place goes on moving and a thing in its room goes on doing what it did.

**The mark.** Every film and clip of the creative model says, without showing it, that a machine made it: a faint pattern in the picture, a faint pattern in the sound, and words in the file's details (`core/src/mark.js`). `POST /api/video/mark` (`{source: job_id or file name}`) asks a finished film of the caller: `{made_by_machine, picture: {found, score}, sound: {found, score, cut}, says}`. The patterns are still found after a file was encoded again, made smaller or cut at the front. `STUDIO_MARK_KEY` in the server's environment sets a key of your own, so that only your server says yes to your films; `STUDIO_MARK=off` leaves the mark out. It is a mark and not a lock: a cropped copy or one filmed off a screen may have lost it.

What one shot is not: a film of whatever the sentence says. It shows only what the model has (18 things, 14 painted places) or the picture given; no people, no animals, nothing that falls, pours or breaks. `core/bench/versus/VEO.md` has the comparison with Veo, point by point.

## A voice on a song

`/api/generate/audio` takes `lyrics` (the words, as `[Hook]` and `[Verse]` blocks or plain lines), or `vocals: true` for words the model writes, with `vocal_voice` and `vocal_flow` (`rap` or `sing`). The creative model then raps or sings them on the song it composes (`media.words_for(job, ...)` before `media.track`), the finished job carries `vocals` (`voice`, `lines` with the second each starts at, `lrc`, `lyrics`), and `stems` has a `vocals` part beside drums, bass and melody. A request for one instrument alone is never sung. The voice is a recorded speaking voice set to the notes: in tune and in time, and audibly not a trained singer.

## The band, a recording of yours, your sound

`GET /api/audio/options` lists what a song request can name. `/api/generate/audio` also takes:

| field | |
|---|---|
| `genre` | forty-five styles now: the thirteen the model was taught and thirty-two that stand on one of them by rule (jazz, rock, metal, country, reggae, salsa, disco, funk, soul, gospel, blues, dnb, dubstep ... and `children`, `christmas`, `jpop`, `kpop`, `worldmusic`, also by the names a store has for them: "holiday", "children's music", "k-pop", "anime", "world"). A genre it has not (opera, polka, bachata ...) still goes the older way |
| the words of the request | "with piano and upright bass" picks instruments; "a waltz", "in six-eight" picks the bar |
| `time_signature` | `3/4`, `6/8`, `12/8`, `2/4`, `5/4`, `7/8` |
| `instruments` | `{"keys": "piano", "bass": "upright", "lead": "brass", "pad": "choir"}` |
| `band` | who plays. `"recorded"` (what is done when nothing is said): nine instruments are recordings of real ones (an upright piano, a double bass, a harp, a clean electric guitar, violins, cellos, a trumpet, a flute, a drum kit; CC0 sample sets, credited in `ai_model/studio/core/band/CREDITS.md`) and play wherever the style names them; `"synth"`: the synthesizer alone, as before. The answer's `recorded` lists what played. Needs ffmpeg on the server; without it the synthesizer plays |
| `my_sounds` | sounds of the caller's own, as `/api/audio/upload` returned them: `{"kick": "/uploads/audio-inputs/...", "bass": {"path": "/uploads/audio-inputs/...", "note": "A1"}}`. One hit of a drum plays that drum (kick, snare, clap, hat, open, crash, perc, rim, tomlo, tomhi, ride); one note of an instrument plays that part (bass, keys, lead, pad, second), its note heard when it is not said. Each is set as loud as what it replaces; the answer's `own` lists what played |
| `desk` | a strip for any stem and the master: `{"bass": {"gain": -3, "eq": {"low": 2}}, "vocals": {"reverb": 0.3}, "master": {"loud": -14}}` |
| `persona` | a name from `/api/voice/personas`, or one given whole: a voice kept the same from song to song |
| `my_sound` | `"lead"`: the caller's profile leads tempo, key and chords where the request leaves them open and finishes the song as loud and as bright as their own; `"lean"`: the model only leans toward the chords they go round on |
| `stems_fine` | every stem by itself (kick, snare, clap, hats, percussion, cymbals, bass, pad, keys, lead, second, vocals, backing) instead of drums, bass and melody |

In `media`: `words_for(job, ..., extras={...})` carries these to `track` (`SONG_EXTRAS`, where the two above are `band` and `own`), `stems(..., fine=True)` writes every stem, `song_lists()` answers the options (with `band`, `recorded`: who recorded each instrument, and `own`: the names a sound of one's own can take).

A recording of the caller's own (as `/api/audio/upload` returned it) is listened to and made again. What the caller knows about it is taken as said (`recording_bpm`, `recording_key`, `first_bar`); a voice alone has no beat to find.

| route | |
|---|---|
| `POST /api/audio/chords` | its tempo, where its bars begin, its key, the chord of every bar with how sure it is (answers at once) |
| `POST /api/audio/cover` | its chords, form, key and tempo played by the model in the style asked for, with a tune of its own; sung with `lyrics` or `vocals` (a job; poll it) |
| `POST /api/audio/band` | drums, bass and keys (or `parts`) under it, `below` dB under; `url` is the mix, `band_url` the band alone |
| `POST /api/audio/continue` | the model plays on for `seconds` from the bar line after its last full bar; the recording is kept to the sample |
| `POST /api/audio/apart` | four rough parts (`drums`, `bass`, `middle`, `rest`) that add up to it |
| `POST /api/audio/profile` `GET` `DELETE` | the caller's sound: recordings are listened to and what was heard is kept (`paths`, `replace`) |
| `GET /api/voice/personas` `POST` `DELETE /api/voice/personas/{name}` | the caller's personas: `name`, `voice` (built-in or `mine:<name>`), `flow`, `above`, `desk` for `vocals` and `backing` |

What is carried over from a recording is what can be heard reliably: tempo, bars, key and one major or minor chord to a bar. Its tune and the pattern of its drums are not; a cover has a tune of its own and what plays on is the model's band. Profiles and personas are kept for each caller under the private state folder (`studio-sound/<hash of the caller>`), never shared. These routes were compile-checked and their `media` functions tested against the model; the routes themselves were not run here.

## When it cannot

Every caller has an older way to fall back to, in the same request:

- texts: the composer writes from the customer's brief (`source: live_awareness`);
- ads: a plain script of the same model, then the composer;
- photographs: a painting, then the poster layout; music: the synthesizer;
- film: a painted scene, then the still background; voices: the narrator program.

A question, a support request or an assigned task is refused as "not a text to
post", so an advert is never passed off as an answer. A genre it has not
learned (jazz, country, rock ...) goes to the synthesizer.

## What it may not say

`node/maker.mjs` drops every text with a date, number, price, link, "out now" or
similar that the customer did not write, and every text that offers the same
choice twice or says one sentence twice. When the customer says that something
comes out later ("out Friday"), nobody is told to play it today. In a campaign,
no post before release day says that it is out; the calendar adds only what it
knows for the planned day ("One week to go.", "Out March 5."). The customer's own facts go in word for
word.

## Training

The loop behind `/api/training/fast/start|stop|status` trains the model that
serves. One cycle:

1. **Gather.** MaxCore's lessons, weighted by live awareness (counts only, never
   other people's text), and texts the owner approved for training, with their
   signed receipt. Customers' work is never used. Left out as well: texts with
   numbers, awards or "out now", and names or streets that come up in fewer than
   three texts, because they are true for one song only.
2. **Practise.** `train_run.py` runs beside the server at low priority.
   The owner's texts get a fixed share of every batch, next to known pieces for
   the same request, so they are neither lost nor take over.
3. **Exam.** Old and new version answer the same fixed pieces, per kind of work.
4. **Choose.** The new version serves only if it is at least 1 % better (or has
   learned the owner's texts) and not more than 3 % worse at anything, and if it
   passes a practical exam: texts, a song, a picture, a moving scene.
5. **Keep.** The version is saved on disk and in PDIM storage, so it survives a
   new machine. Work planned with the version before is still finished.

Nothing new to learn means no run. A fresh round follows at least once a day.
A release that ships another `model.json` replaces what was learned before it.

The owner's second version came on 2026-12-30. Two rounds have run since then.
They added voices for shows and beats, more lines for songs, and scripts for
everything that is not music. The same measure before and after (lower is
better), on pieces kept out of practice:

| Kind | As delivered | Round 1 | Round 2 |
| --- | --- | --- | --- |
| Whole scripts, all fields | 5.535 | 0.441 | 0.424 |
| Other texts | 0.696 | 0.304 | 0.299 |
| Music | 0.426 | 0.431 | 0.428 |
| Pictures | 0.761 | 0.770 | 0.763 |
| Film | 0.706 | 0.701 | 0.703 |

On the lessons it was delivered with, music, pictures, film and the other texts
stay within 5 %. Its song scripts are less predictable there (0.23 to 0.48): it now
chooses from about twice as many lines, and lines that claimed a song is out, a
store exists or something was tested were reworded.

On 2026-12-30 two more rounds taught it campaigns (`core/lessons/chain.txt`).
Campaign posts went from 6.85 to 0.29 on the same measure; posts 0.424 to 0.415,
other texts 0.299, music 0.435 to 0.431, pictures 0.742 to 0.743 and film 0.699
to 0.696 stayed where they were. A sentence with a word the model itself found
very unlikely is left out (about one sentence in a thousand).

The third version came later that day, with ads (`core/lessons/ads.txt`) and the
photographer's choices. It began from the version above, so nothing learned
was lost. On the same measure, before and after 5000 steps:

| Kind | Before | After |
| --- | --- | --- |
| Whole scripts | 0.415 | 0.416 |
| Other texts | 0.299 | 0.298 |
| Campaigns | 0.287 | 0.282 |
| Ads | 7.042 | 0.206 |
| Music | 0.427 | 0.430 |
| Pictures | 0.759 | 0.763 |
| Photographs | 14.635 | 0.793 |
| Film | 0.688 | 0.688 |

New lessons go into `core/lessons/`. Settings: see `MAXCORE_STUDIO*` and
`MAXCORE_FAST_MODEL*` in `.env.example`.

### Cores

A training run deals every batch out over half the server's cores (`MAXCORE_STUDIO_TRAIN_CORES` sets another number) at low priority. The trained model is the same on any number of cores (`tests/test_studio_train_cores.py`); on two cores a run takes a little over half the time.

## Switch it off

`MAXCORE_STUDIO=off` and a restart bring back the older engines for all four
kinds of work.
