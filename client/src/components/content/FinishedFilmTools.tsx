import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { askStudio, mediaLink, reviewLink, type StudioResult } from "@/lib/maxcoreStudio";

type Tool = "mark" | "project" | "review";

/**
 * What MaxCore's studio can do with a finished film: hand it to another editor
 * (clips, sound in parts, subtitles, FCPXML, Premiere/Resolve XML, EDL), open a
 * review link that anyone with it can watch and comment on frame by frame, and
 * check the mark that says a machine made it.
 */
export function FinishedFilmTools({ jobId, name }: { jobId: string; name?: string }) {
  const [busy, setBusy] = useState<Tool | null>(null);
  const [waited, setWaited] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [zip, setZip] = useState<string | null>(null);
  const [review, setReview] = useState<string | null>(null);
  const [mark, setMark] = useState<StudioResult | null>(null);
  const active = useRef<AbortController | null>(null);

  async function run(tool: Tool) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(tool); setError(null); setWaited(0);
    try {
      if (tool === "project") {
        const made = await askStudio("POST", "/api/video/project", { job_id: jobId, name: name || undefined },
          { signal: controller.signal, onWaiting: setWaited });
        const link = mediaLink(made.url);
        if (!link) throw new Error("The editor project came back without a file");
        setZip(link);
      } else if (tool === "review") {
        const project = await askStudio("POST", "/api/video/projects", { job_id: jobId, name: name || undefined },
          { signal: controller.signal });
        const id = project.id ?? project.project_id;
        if (typeof id !== "string" || !id) throw new Error("The project could not be started");
        const shared = await askStudio("POST", `/api/video/projects/${encodeURIComponent(id)}/share`, {},
          { signal: controller.signal });
        const link = reviewLink(shared);
        if (!link) throw new Error("The review link could not be made");
        setReview(link);
      } else {
        setMark(await askStudio("POST", "/api/video/mark", { source: jobId }, { signal: controller.signal }));
      }
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "The studio could not do that");
    } finally {
      if (active.current === controller) active.current = null;
      setBusy(null);
    }
  }

  return <div className="space-y-2 rounded-md border p-3" aria-label="Finished film tools">
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void run("project")}>
        {busy === "project" ? `Making editor project… ${waited ? `${waited}s` : ""}` : "Project for Premiere, Resolve or Final Cut"}
      </Button>
      <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void run("review")}>
        {busy === "review" ? "Making review link…" : "Review link"}
      </Button>
      <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void run("mark")}>
        {busy === "mark" ? "Checking…" : "Check the AI mark"}
      </Button>
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {zip && <a className="block text-sm font-medium underline" href={zip} download>Download the editor project (.zip)</a>}
    {review && <p className="text-sm break-all">Anyone with this link can watch and comment at a frame:{" "}
      <a className="font-medium underline" href={review} target="_blank" rel="noreferrer">{review}</a></p>}
    {mark && <p className="text-sm text-muted-foreground">
      {mark.made_by_machine === true ? "This film carries the mark that says a machine made it"
        : mark.made_by_machine === false ? "No machine mark was found in this film" : "The mark could not be read"}
      {typeof mark.says === "string" && mark.says ? ` (“${mark.says}”)` : ""}.
    </p>}
  </div>;
}
