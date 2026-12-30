# MaxCore's creative model

One trained model writes texts, paints pictures, composes music and animates
scenes. It is the owner's own model, trained from nothing on written lessons,
and it sits in the slot where MaxCore serves its trained model. MaxCore's
training loop keeps teaching it.

Folder: `external/maxcore/artifacts/ai-training-server/ai_model/studio/`

| Part | What it does |
| --- | --- |
| `core/` | The model: its numbers (`model/model.json`), lessons, own trainer, command line and server. Works without MaxCore. |
| `node/` | Turns MaxCore's requests into finished work and refuses invented claims. |
| `engine.py` | Keeps the model's processes alive. No port, no key. Replaces a process that dies or hangs. |
| `model.py` | The model in MaxCore's serving slot. |
| `media.py` | Pictures, scenes and music for MaxCore's renderers. |
| `training.py`, `train_run.py` | A training cycle, the exam and the choice of the version that serves. |

## What it makes

- **Texts:** an opening, a body and a request to the reader that belong together,
  for a platform (short video, feed, talk, professional, long video), a goal
  (streams, sales, followers, talk, awareness) and a tone. Songs, shows and beats
  each have a voice of their own. Also song words. English only.
- **Pictures:** 16 kinds of scenes and 24 objects, with the title drawn in. No photos, people or logos.
- **Music:** instrumentals in 13 styles, in the key, tempo and length asked for,
  with real stems: drums, bass and melody are each played alone and add up to the
  song. No singing.
- **Film:** moving painted scenes behind the words, with its own music.

Everything else MaxCore does (scores, mastering, search, narration,
schedules, ads planning) is unchanged.

## When it cannot

Every caller has an older way to fall back to, in the same request:

- texts: the composer writes from the customer's brief (`source: live_awareness`);
- pictures: the poster layout; music: the synthesizer; film: the still background.

A question, a support request or an assigned task is refused as "not a text to
post", so an advert is never passed off as an answer. A genre it has not
learned (jazz, country, rock ...) goes to the synthesizer.

## What it may not say

`node/maker.mjs` drops every text with a date, number, price, link, "out now" or
similar that the customer did not write, and every text that offers the same
choice twice or says one sentence twice. When the customer says that something
comes out later ("out Friday"), nobody is told to play it today. The customer's own facts go in word for
word.

## Training

The loop behind `/api/training/fast/start|stop|status` trains the model that
serves. One cycle:

1. **Gather.** MaxCore's lessons, weighted by live awareness (counts only, never
   other people's text), and texts the owner approved for training, with their
   signed receipt. Customers' work is never used.
2. **Practise.** `train_run.py` runs beside the server at low priority.
3. **Exam.** Old and new version answer the same fixed pieces, per kind of work.
4. **Choose.** The new version serves only if it is at least 1 % better (or has
   learned the owner's texts) and not more than 3 % worse at anything, and if it
   passes a practical exam: texts, a song, a picture, a moving scene.
5. **Keep.** The version is saved on disk and in PDIM storage, so it survives a
   new machine. Work planned with the version before is still finished.

Nothing new to learn means no run. A fresh round follows at least once a day.
A release that ships another `model.json` replaces what was learned before it.

Two rounds have run since the model was delivered. They added lessons for song
releases, shows, beats and requests to the reader. The same measure before and
after (lower is better), on pieces kept out of practice:

| Kind | As delivered | Round 1 | Round 2 |
| --- | --- | --- | --- |
| Posts | 0.359 | 0.315 | 0.316 |
| Posts about songs | 7.84 | 0.340 | 0.396 |
| Music | 0.431 | 0.439 | 0.436 |
| Pictures | 0.752 | 0.764 | 0.762 |
| Film | 0.716 | 0.702 | 0.697 |

Round 2 also learned shows and beats, which this measure does not contain. On its
own measure, with them, it went from 0.602 to 0.355 for songs, shows and beats.

New lessons go into `core/lessons/`. Settings: see `MAXCORE_STUDIO*` and
`MAXCORE_FAST_MODEL*` in `.env.example`.

## Switch it off

`MAXCORE_STUDIO=off` and a restart bring back the older engines for all four
kinds of work.
