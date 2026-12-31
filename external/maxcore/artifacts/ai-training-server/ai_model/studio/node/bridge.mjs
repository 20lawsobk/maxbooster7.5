// The line between MaxCore (Python) and the model: one JSON request per line in, one JSON answer per line out.
// No port and no key: only the process that started this one can talk to it, and it ends when that process does.
import { createInterface } from "node:readline";
import { statSync } from "node:fs";
import * as maker from "./maker.mjs";

const open = new Map();
function version(file) {
  const stamp = `${file}:${statSync(file).mtimeMs}`, known = open.get(stamp);
  if (known) return known;
  const S = maker.load(file);
  open.set(stamp, S);
  // The version in use and the one before it: work that began before a change of version ends as it began.
  while (open.size > 2) open.delete(open.keys().next().value);
  return S;
}
const JOBS = {
  hello: (S) => ({ ...S.info, kinds: S.options().text.kinds.length }),
  script: maker.script,
  ad: maker.ad,
  words: maker.songWords,
  plan: maker.planPicture,
  picture: maker.picture,
  shot: maker.shot,
  film: maker.film,
  voice: maker.voice,
  song: maker.song,
  stems: maker.stems,
  lists: maker.lists,
  project: maker.project,
  scopes: maker.scopes,
  voice_from: maker.voiceFrom,
  voice_like: maker.voiceLike,
  song_lists: (S) => maker.songLists(),
  chords: maker.chords,
  cover: maker.cover,
  band: maker.band,
  play_on: maker.playOn,
  apart: maker.apart,
  profile: maker.profile,
  mark: maker.markOf,
  cutout: maker.cutoutOf,
  clip_lists: maker.clipLists,
  templates: maker.templatePage,
  tape: maker.tape,
  exam: maker.exam,
};
const answer = (o) => process.stdout.write(JSON.stringify(o) + "\n");
let queue = Promise.resolve();
createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  if (!line.trim()) return;
  queue = queue.then(async () => {
    let id = null;
    try {
      const { id: n, job, model, ...rest } = JSON.parse(line); id = n;
      if (!Object.hasOwn(JOBS, job)) throw new Error(`Unknown job: ${job}`);
      answer({ id, ok: true, result: await JOBS[job](version(model), rest) });
    } catch (e) {
      answer({ id, ok: false, kind: e instanceof maker.NotCopy ? "not_copy" : "failed", error: String(e?.message || e).slice(0, 500) });
    }
  });
}).on("close", () => { queue.finally(() => process.exit(0)); });
