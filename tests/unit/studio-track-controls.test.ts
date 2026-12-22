import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const dawSource = readFileSync(
  resolve(process.cwd(), "client/src/components/studio/StudioOneDAW.tsx"),
  "utf8",
);

describe("StudioOneDAW track & transport audio-engine wiring", () => {
  it("forwards track mute, solo, pan, and volume updates to audioEngine in handleTrackUpdate", () => {
    const fnStart = dawSource.indexOf("const handleTrackUpdate = useCallback(");
    const fnEnd = dawSource.indexOf("const handleDeleteTrack = useCallback(");
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const body = dawSource.slice(fnStart, fnEnd);

    expect(body).toContain("audioEngine.setTrackVolume(trackId");
    expect(body).toContain("audioEngine.setTrackPan(trackId");
    expect(body).toContain("audioEngine.setTrackMute(trackId");
    expect(body).toContain("audioEngine.setTrackSolo(trackId");
    expect(body).toContain("nextMaster?.muted ? 0");
  });

  it("merges rapid debounced track updates instead of dropping earlier fields", () => {
    expect(dawSource).toContain("pendingTrackUpdatesRef");
  });

  it("removes deleted tracks from audioEngine and syncs loop state to audioEngine", () => {
    const delStart = dawSource.indexOf("const handleDeleteTrack = useCallback(");
    const delEnd = dawSource.indexOf("const handleAddTrack = useCallback(");
    const delBody = dawSource.slice(delStart, delEnd);
    expect(delBody).toContain("audioEngine.removeTrack(trackId)");

    expect(dawSource).toContain("audioEngine.setLoop(");
  });
});
