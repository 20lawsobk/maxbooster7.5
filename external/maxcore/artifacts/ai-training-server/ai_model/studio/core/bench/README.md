# The scorecard

`node bench/run.mjs` makes a finished film for each of five briefs (`--held`: five others that were never used while improving) and judges the MP4 files from outside: it looks at the frames, listens to the sound and compares both with the plan the film was cut from. `--old` makes them the way it was done before the director (a script read over a drawn video).

17 marks, each 0 to 100:

| mark | what is measured |
|---|---|
| opening | sound and words within the first half second, a clear first picture, a first change within two seconds, a short first line, big first words |
| pace | nothing stands longer than four seconds (six when the mood is calm) |
| beat | every cut within 30 ms of a beat |
| reacts | brightness and movement follow the drums; a cut where the music opens up |
| captions | every spoken word written, at the moment it is said (within 50 ms), at most 20 characters a second, contrast, clear of the app's buttons, the word being said standing out |
| variety, unity | no picture comes back; one world of colour |
| movement | smooth inside a shot, never a still |
| picture, rich, framing | contrast, detail, clean lights and darks; many tones (flat shapes have few); how much of the frame is the thing itself |
| sound | −14 LUFS, true peak under −1 dB, no clipping, voice 3 to 20 dB above the music |
| script | names the thing early, says every fact of the brief, invents no number or claim, repeats nothing, short sentences, words that fit the thing |
| voice | pace of speech, the words of the trade said right (`bench/words.mjs`, 86 known and 40 never used while tuning), few joins |
| ending | the ask stands on the picture long enough, with the name, readable; the sound closes softly |
| asked | length, shape, tempo, style and voice are what the brief asked for |
| speed | seconds of work per second of film |

The targets are the published ones where there are any: about −14 LUFS and −1 dB true peak for short video, the first three seconds as the place most viewers leave, a change every three to five seconds, captions on from the first frame. The rest are our own and written down in `judge.mjs`.

## Where it stands

The same ten briefs, made the old way (a script read over a drawn video) and by the director, on two cores:

| mark | before | now |
|---|---|---|
| opening | 49 | 100 |
| pace | 68 | 100 |
| beat | 13 | 100 |
| reacts | 18 | 84 |
| captions | 77 | 98 |
| variety | 66 | 97 |
| unity | 100 | 92 |
| movement | 92 | 83 |
| picture | 79 | 95 |
| rich | 56 | 92 |
| framing | 47 | 83 |
| sound | 80 | 99 |
| script | 94 | 100 |
| voice | 81 | 94 |
| ending | 37 | 99 |
| asked | 97 | 100 |
| speed | 63 | 59 |
| **all** | **65.0** | **92.5** |

Practice briefs 64.1 → 93.2, briefs never used while improving 66.0 → 91.8. Three marks are lower than before: unity and movement (drawn scenes were all one colour and always moving; photographs are not) and speed (photographs take longer than drawings).

What it is not: it has not seen a film from any other maker, so it says how a film stands against these targets, not against a competitor. `ROUNDS.md` lists every round that was tried, kept or put back.
