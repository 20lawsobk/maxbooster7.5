import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { askStudio, mediaLink, uploadRecording, type StudioResult } from "@/lib/maxcoreStudio";

type Tool = "chords" | "apart" | "band" | "continue" | "cover";

const TOOLS: { id: Tool; label: string; help: string }[] = [
  { id: "chords", label: "Find the chords", help: "Its tempo, key and the chord of every bar." },
  { id: "band", label: "Add a band", help: "Drums, bass and keys written to its bars, a little under it." },
  { id: "continue", label: "Play on", help: "MaxCore keeps playing after it, in its key and tempo." },
  { id: "cover", label: "Cover it", help: "Its chords and form played in another style." },
  { id: "apart", label: "Take it apart", help: "Roughly: what hits, what is low, the middle, the rest." },
];

const STYLES = ["", "pop", "rnb", "trap", "house", "lofi", "rock", "jazz", "soul", "country", "afrobeat", "cinematic"];

export interface RecordingResult { url: string; label: string; seconds?: number }

/**
 * MaxCore's tools for a recording of the artist's own: upload it once, then
 * find its chords, put a band under it, let the model play on after it, cover
 * it in another style, or take it roughly apart. What comes back can be played
 * here and added to the project.
 */
export function RecordingTools({ tempo, onResult }: { tempo?: number; onResult?: (result: RecordingResult) => void }) {
  const id = useId();
  const [path, setPath] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [bpm, setBpm] = useState<number | "">(tempo ?? "");
  const [style, setStyle] = useState("");
  const [busy, setBusy] = useState<Tool | "upload" | null>(null);
  const [waited, setWaited] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [chords, setChords] = useState<StudioResult | null>(null);
  const [made, setMade] = useState<RecordingResult[]>([]);
  const active = useRef<AbortController | null>(null);

  async function upload(file: File | undefined) {
    if (!file || active.current) return;
    const controller = new AbortController(); active.current = controller;
    setBusy("upload"); setError(null); setChords(null); setMade([]);
    try {
      setPath(await uploadRecording(file, controller.signal));
      setFileName(file.name);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "The recording could not be uploaded");
    } finally {
      if (active.current === controller) active.current = null;
      setBusy(null);
    }
  }

  async function run(tool: Tool) {
    if (!path || active.current) return;
    const controller = new AbortController(); active.current = controller;
    setBusy(tool); setError(null); setWaited(0);
    try {
      const answer = await askStudio("POST", `/api/audio/${tool}`, {
        path,
        ...(typeof bpm === "number" && bpm > 0 ? { recording_bpm: bpm } : {}),
        ...(style ? { genre: style } : {}),
        ...(tool === "continue" ? { seconds: 30 } : {}),
      }, { signal: controller.signal, onWaiting: setWaited });
      if (tool === "chords") {
        setChords(answer);
        return;
      }
      const label = TOOLS.find((item) => item.id === tool)?.label ?? tool;
      const seconds = typeof answer.seconds === "number" && answer.seconds > 0 ? answer.seconds : undefined;
      const results: RecordingResult[] = [];
      const main = mediaLink(answer.url);
      if (main) results.push({ url: main, label, seconds });
      const band = mediaLink(answer.band_url);
      if (band) results.push({ url: band, label: "The band alone", seconds });
      const parts = answer.parts && typeof answer.parts === "object" ? answer.parts as Record<string, unknown> : {};
      for (const [part, url] of Object.entries(parts)) {
        const link = mediaLink(url);
        if (link) results.push({ url: link, label: `Part: ${part}`, seconds });
      }
      if (!results.length) throw new Error("The studio finished without a file to play");
      setMade(results);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "The studio could not do that");
    } finally {
      if (active.current === controller) active.current = null;
      setBusy(null);
    }
  }

  // One chord per bar, each with how sure MaxCore is of it.
  const perBar = Array.isArray(chords?.chords) ? chords.chords as Record<string, unknown>[] : [];
  const field = "w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm text-white";
  return <section className="space-y-4" aria-label="Your recording">
    <div>
      <h3 className="font-semibold text-white">Your recording</h3>
      <p className="text-sm text-zinc-400">Upload something you played or sang, and let MaxCore work with it.</p>
    </div>
    <div className="space-y-1">
      <label htmlFor={`${id}-file`} className="text-sm text-zinc-300">Recording (audio, up to 100 MB)</label>
      <input id={`${id}-file`} type="file" accept="audio/*" disabled={busy !== null} className={field}
        onChange={(event) => void upload(event.target.files?.[0])} />
      {busy === "upload" && <p className="text-sm text-zinc-400">Uploading…</p>}
      {path && <p className="text-sm text-zinc-400">Ready: {fileName}</p>}
    </div>
    {path && <>
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1">
          <label htmlFor={`${id}-bpm`} className="text-sm text-zinc-300">Its tempo, if you know it</label>
          <input id={`${id}-bpm`} type="number" min={40} max={240} className={field} value={bpm}
            onChange={(event) => setBpm(Number.isFinite(event.target.valueAsNumber) ? event.target.valueAsNumber : "")} />
        </div>
        <div className="space-y-1">
          <label htmlFor={`${id}-style`} className="text-sm text-zinc-300">Style</label>
          <select id={`${id}-style`} className={field} value={style} onChange={(event) => setStyle(event.target.value)}>
            {STYLES.map((item) => <option key={item || "any"} value={item}>{item || "Its own"}</option>)}
          </select>
        </div>
      </div>
      <div className="grid grid-cols-1 gap-2">
        {TOOLS.map((tool) => <Button key={tool.id} type="button" variant="outline" disabled={busy !== null}
          onClick={() => void run(tool.id)} title={tool.help} className="justify-start">
          {busy === tool.id ? `Working… ${waited ? `${waited}s` : ""}` : tool.label}
          <span className="ml-2 text-xs text-zinc-500">{tool.help}</span>
        </Button>)}
      </div>
    </>}
    {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
    {chords && <div className="space-y-1 text-sm text-zinc-300" aria-label="Chords of your recording">
      <p>{[chords.key && `Key ${String(chords.key)}`, chords.bpm && `${Number(chords.bpm).toFixed(0)} BPM`].filter(Boolean).join(" · ")}</p>
      {perBar.length > 0 && <p className="font-mono">{perBar.map((bar) => String(bar.name ?? "?")).join(" | ")}</p>}
    </div>}
    {made.map((item) => <div key={item.url} className="space-y-1">
      <p className="text-sm text-zinc-300">{item.label}</p>
      <audio controls src={item.url} className="w-full" />
      <div className="flex gap-3">
        <a className="text-sm underline text-zinc-300" href={item.url} download>Download</a>
        {onResult && <button type="button" className="text-sm underline text-zinc-300"
          onClick={() => onResult(item)}>Add to project</button>}
      </div>
    </div>)}
  </section>;
}
