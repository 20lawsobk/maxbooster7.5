import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  toast: vi.fn(),
  musicVideoPoll: vi.fn(),
  states: new Map<number, unknown>(),
  refs: new Map<number, { current: unknown }>(),
  effects: [] as Array<() => void | (() => void)>,
  stateCursor: 0,
  refCursor: 0,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const idx = harness.stateCursor++;
      if (!harness.states.has(idx)) {
        harness.states.set(idx, typeof initial === "function" ? (initial as () => unknown)() : initial);
      }
      const setState = (next: unknown) => {
        const prev = harness.states.get(idx);
        const value = typeof next === "function" ? (next as (p: unknown) => unknown)(prev) : next;
        harness.states.set(idx, value);
      };
      return [harness.states.get(idx), setState];
    },
    useRef: (initial: unknown) => {
      const idx = harness.refCursor++;
      if (!harness.refs.has(idx)) {
        harness.refs.set(idx, { current: initial });
      }
      return harness.refs.get(idx)!;
    },
    useEffect: (effect: () => void | (() => void)) => {
      harness.effects.push(effect);
    },
    useCallback: (cb: unknown) => cb,
    useMemo: (cb: () => unknown) => cb(),
    useLayoutEffect: () => {},
  };
});

vi.mock("@/lib/queryClient", () => ({
  apiRequest: vi.fn(),
  getCsrfTokenFromCookie: () => "fixture-csrf-token",
}));
vi.mock("@/lib/musicVideoJobs", () => ({
  fetchMusicVideoJobStatus: vi.fn(),
  pollMusicVideoJobUntilDone: (...args: unknown[]) => harness.musicVideoPoll(...args),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: harness.toast }),
}));
vi.mock("wouter", () => ({
  useLocation: () => ["/video-generator", vi.fn()],
}));
vi.mock("@/components/ui/video-player", () => ({
  VideoPlayer: ({ src }: { src: string }) => React.createElement("video", { src }),
}));
vi.mock("@/components/content/LocalMediaRenderer", () => ({
  LocalMediaRenderer: () => null,
}));
vi.mock("@/components/content/ProductionWorkbench", () => ({
  ProductionWorkbench: () => null,
}));
vi.mock("framer-motion", () => ({
  motion: new Proxy({}, { get: (_target, name) => String(name) }),
  AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
}));

import { ServerVideoGenerator } from "../../client/src/components/content/ServerVideoGenerator";

function collectElements(node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(collectElements);
  if (!React.isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...collectElements(node.props.children as React.ReactNode)];
}

function nodeText(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (React.isValidElement<Record<string, unknown>>(node)) return nodeText(node.props.children as React.ReactNode);
  return typeof node === "string" ? node : "";
}

function renderComponent(props: Partial<Parameters<typeof ServerVideoGenerator>[0]> = {}) {
  harness.stateCursor = 0;
  harness.refCursor = 0;
  harness.effects = [];
  return ServerVideoGenerator({
    platform: "tiktok",
    topic: "Midnight drop promo",
    onVideoGenerated: vi.fn(),
    ...props,
  });
}

describe("ServerVideoGenerator UI state: duplicate submit, failure/retry, and reload survival", () => {
  beforeEach(() => {
    harness.toast.mockReset();
    harness.musicVideoPoll.mockReset();
    harness.states.clear();
    harness.refs.clear();
    harness.effects = [];
    harness.stateCursor = 0;
    harness.refCursor = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("blocks rapid double-click duplicate submits, surfaces failure without claiming success, and retries cleanly", async () => {
    const reload = vi.fn();
    vi.stubGlobal("window", {
      location: { pathname: "/social-media", reload },
    });
    let resolveFirstPost!: (resp: Response) => void;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/social/generate-video" && init?.method === "POST") {
        if (fetchMock.mock.calls.filter((c) => String(c[0]) === "/api/social/generate-video").length === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirstPost = resolve;
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              success: true,
              url: "/api/storage/hybrid/file/owner-user%2Fvideos%2Fretried.mp4",
              width: 1080,
              height: 1920,
              duration: 10,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ job: null }), { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const onVideoGenerated = vi.fn();
    const initialTree = renderComponent({ onVideoGenerated });
    const generateBtn = collectElements(initialTree).find(
      (el) => typeof el.props.onClick === "function" && nodeText(el.props.children as React.ReactNode).includes("Generate Video from Text"),
    );
    expect(generateBtn).toBeDefined();

    // Rapid double-click before first POST resolves
    const firstRun = (generateBtn!.props.onClick as () => Promise<void>)();
    const secondRun = (generateBtn!.props.onClick as () => Promise<void>)();

    const postCallsDuringFlight = fetchMock.mock.calls.filter((c) => String(c[0]) === "/api/social/generate-video");
    expect(postCallsDuringFlight).toHaveLength(1);

    // Force failure on attempt 1
    resolveFirstPost(
      new Response(JSON.stringify({ success: false, message: "MaxCore render failed" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await Promise.all([firstRun, secondRun]);

    // Must NOT claim success
    expect(onVideoGenerated).not.toHaveBeenCalled();
    expect(harness.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Generation Failed", variant: "destructive" }),
    );

    // Re-render reflects inline error alert with Retry button and no video element
    const failedTree = renderComponent({ onVideoGenerated });
    const failedElements = collectElements(failedTree);
    const alertEl = failedElements.find((el) => el.props["data-testid"] === "video-generation-error");
    expect(alertEl).toBeDefined();
    expect(nodeText(alertEl!.props.children as React.ReactNode)).toContain("MaxCore render failed");
    expect(failedElements.find((el) => el.type === "video")).toBeUndefined();

    // Click Retry — sends exactly one new POST and succeeds
    const retryBtn = failedElements.find((el) => el.props["data-testid"] === "button-retry-video-generation");
    expect(retryBtn).toBeDefined();
    await (retryBtn!.props.onClick as () => Promise<void>)();

    const totalPostCalls = fetchMock.mock.calls.filter((c) => String(c[0]) === "/api/social/generate-video");
    expect(totalPostCalls).toHaveLength(2);
    expect(onVideoGenerated).toHaveBeenCalledExactlyOnceWith(
      "/api/storage/hybrid/file/owner-user%2Fvideos%2Fretried.mp4",
      undefined,
    );

    const succeededTree = renderComponent({ onVideoGenerated });
    const succeededElements = collectElements(succeededTree);
    expect(succeededElements.find((el) => el.props["data-testid"] === "video-generation-error")).toBeUndefined();
    const videoEl = succeededElements.find((el) => el.props.src === "/api/storage/hybrid/file/owner-user%2Fvideos%2Fretried.mp4");
    expect(videoEl).toBeDefined();
    expect(reload).not.toHaveBeenCalled();
  });

  it("restores durable completed output on reload from /api/social/media-jobs/latest without firing a duplicate POST", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/social/media-jobs/latest") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              job: {
                id: "video_persisted_1",
                status: "completed",
                url: "/api/storage/hybrid/file/owner-user%2Fvideos%2Fpersisted.mp4",
                video_url: "/api/storage/hybrid/file/owner-user%2Fvideos%2Fpersisted.mp4",
                thumbnail_url: "/api/storage/hybrid/file/owner-user%2Fvideos%2Fpersisted.jpg",
                width: 160,
                height: 90,
                scenes_rendered: 1,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    const onVideoGenerated = vi.fn();
    renderComponent({ onVideoGenerated });

    // Execute the reload restoration mount effect
    const reloadEffect = harness.effects.find((fn) => fn.toString().includes("/api/social/media-jobs/latest"));
    expect(reloadEffect).toBeDefined();
    reloadEffect!();

    // Flush microtasks
    await new Promise((r) => setTimeout(r, 20));

    // Re-render after reload restoration
    const restoredTree = renderComponent({ onVideoGenerated });
    const restoredElements = collectElements(restoredTree);
    const restoredVideo = restoredElements.find(
      (el) => el.props.src === "/api/storage/hybrid/file/owner-user%2Fvideos%2Fpersisted.mp4",
    );
    expect(restoredVideo).toBeDefined();
    expect(fetchMock.mock.calls.filter((c) => String(c[0]) === "/api/social/generate-video")).toHaveLength(0);
    // Reload restore does not spam the "Video ready!" toast callback
    expect(onVideoGenerated).not.toHaveBeenCalled();
  });

  it("resumes and displays a persisted music-video job after a user reload", async () => {
    const videoUrl = "/api/storage/hybrid/file/owner-user%2Fvideos%2Frestored-music-video.mp4";
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      if (String(input) === "/api/social/media-jobs/latest") {
        return Promise.resolve(new Response(JSON.stringify({
          job: { id: "mvjob_persisted_1", kind: "music-video", status: "processing" },
        }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${String(input)}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    harness.musicVideoPoll.mockResolvedValue({ success: true, url: videoUrl });

    const onVideoGenerated = vi.fn();
    renderComponent({ onVideoGenerated });
    const reloadEffect = harness.effects.find((fn) => fn.toString().includes("/api/social/media-jobs/latest"));
    expect(reloadEffect).toBeDefined();
    reloadEffect!();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(harness.musicVideoPoll).toHaveBeenCalledWith(
      "mvjob_persisted_1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    const restoredTree = renderComponent({ onVideoGenerated });
    const restoredVideo = collectElements(restoredTree).find((el) => el.props.src === videoUrl);
    expect(restoredVideo).toBeDefined();
    expect(onVideoGenerated).toHaveBeenCalledExactlyOnceWith(videoUrl, undefined);
    expect(fetchMock.mock.calls.filter((call) => String(call[0]) === "/api/social/generate-video")).toHaveLength(0);
  });
});
