/**
 * Reads what a detected change actually says, so an upgrade follows from the
 * source instead of from the mere fact that an article was published.
 * Pure functions: no network, storage or clock.
 */

export interface EvidenceInput {
  title: string;
  description: string;
  sourceUrl?: string;
}

export interface LoudnessClaim {
  platform: string;
  targetLUFS: number;
  /** Published on the platform's own domain. */
  official: boolean;
  host: string;
}

export interface Evidence {
  loudness: LoudnessClaim | null;
  /** Posting hours (0-23) the source recommends. */
  hours: number[];
  /** Content formats in the order the source names them. */
  formats: string[];
}

const PLATFORMS: ReadonlyArray<{
  key: string;
  name: RegExp;
  hosts: readonly string[];
}> = [
  { key: "spotify", name: /\bspotify\b/i, hosts: ["spotify.com"] },
  { key: "applemusic", name: /\bapple music\b/i, hosts: ["apple.com"] },
  {
    key: "youtubemusic",
    name: /\byoutube(?: music)?\b/i,
    hosts: ["youtube.com", "youtube.googleblog.com", "blog.youtube"],
  },
  {
    key: "amazonmusic",
    name: /\bamazon music\b/i,
    hosts: ["amazon.com", "aboutamazon.com"],
  },
  { key: "tidal", name: /\btidal\b/i, hosts: ["tidal.com"] },
  { key: "deezer", name: /\bdeezer\b/i, hosts: ["deezer.com"] },
];

const LUFS = /([-\u2212\u2013]\s?\d{1,2}(?:\.\d)?)\s*LUFS/gi;
const CHANGE_WORDS =
  /\b(?:now|new|chang\w*|updat\w*|switch\w*|mov(?:es|ed|ing)|lower\w*|rais(?:es|ed|ing)|adopt\w*|will normali[sz]e)\b/i;

function hostOf(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

const toNumber = (raw: string): number =>
  Number(raw.replace(/\s/g, "").replace(/[\u2212\u2013]/, "-"));

/** The one new target a text states, or null when it is absent or ambiguous. */
function statedTarget(text: string): number | null {
  const moved = text.match(
    /from\s+[-\u2212\u2013]\s?\d{1,2}(?:\.\d)?\s*(?:LUFS\s*)?to\s+([-\u2212\u2013]\s?\d{1,2}(?:\.\d)?)\s*LUFS/i,
  );
  if (moved) return toNumber(moved[1]);
  const values = new Set(
    Array.from(text.matchAll(LUFS), (match) => toNumber(match[1])),
  );
  return values.size === 1 ? [...values][0] : null;
}

export function extractLoudness(input: EvidenceInput): LoudnessClaim | null {
  const text = `${input.title}. ${input.description}`;
  if (!CHANGE_WORDS.test(text)) return null;
  // An article naming several platforms does not say whose target moved.
  const named = PLATFORMS.filter((platform) => platform.name.test(text));
  if (named.length !== 1) return null;
  const targetLUFS = statedTarget(text);
  if (targetLUFS === null || targetLUFS < -24 || targetLUFS > -8) return null;
  const host = hostOf(input.sourceUrl);
  return {
    platform: named[0].key,
    targetLUFS,
    official: named[0].hosts.some(
      (owned) => host === owned || host.endsWith(`.${owned}`),
    ),
    host,
  };
}

/** Hours such as "6pm" or "7:30 am", only where the text is about posting. */
export function extractPostingHours(text: string): number[] {
  if (!/\b(?:post(?:s|ing)?|publish\w*|upload\w*)\b/i.test(text)) return [];
  const hours = Array.from(
    text.matchAll(/\b(1[0-2]|[1-9])(?::[0-5]\d)?\s?([ap])\.?m\b/gi),
    (match) =>
      (Number(match[1]) % 12) + (match[2].toLowerCase() === "p" ? 12 : 0),
  );
  return [...new Set(hours)].slice(0, 6);
}

export function extractFormats(text: string): string[] {
  const patterns: Array<[string, RegExp]> = [
    ["reel", /\breels?\b/i],
    ["video", /\b(?:videos?|shorts)\b/i],
    ["carousel", /\bcarousels?\b/i],
    ["story", /\b(?:instagram|facebook) stories\b/i],
    ["image", /\b(?:images?|photos?)\b/i],
  ];
  return patterns
    .map(([format, pattern]) => ({ format, at: text.search(pattern) }))
    .filter((found) => found.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map((found) => found.format);
}

export function classifyEvidence(input: EvidenceInput): Evidence {
  const text = `${input.title}. ${input.description}`;
  return {
    loudness: extractLoudness(input),
    hours: extractPostingHours(text),
    formats: extractFormats(text),
  };
}
