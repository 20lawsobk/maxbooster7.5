/**
 * WHAT THE DATASET FINDER MAY KEEP
 *
 * One place that says which datasets are free to use, for the finder, the
 * downloads and the list that MaxCore's camera reads. It has no imports, so it
 * can be tested alone.
 *
 * Two questions, and a dataset needs a yes to both:
 *   1. Does its owner give it to everyone, also for commercial use?
 *      An unknown licence is not a free one.
 *   2. Is it free of people who never agreed? No faces, bodies, voices of
 *      named persons, private posts or intimate material, whatever the licence.
 */

export interface Licence {
  /** Short name, such as "cc0-1.0". */
  id: string;
  /** Commercial use and changes allowed, with no "share alike" condition. */
  free: boolean;
  /** The maker has to be named. */
  attribution: boolean;
}

const UNKNOWN: Licence = { id: "unknown", free: false, attribution: true };

const FREE: Array<[RegExp, string, boolean]> = [
  [/^(?:cc-?0|cc-zero|creative-commons-zero|publicdomain-zero)(?:-?1-0)?(?:-universal)?$/, "cc0-1.0", false],
  [/^(?:public-domain(?:-dedication|-mark(?:-1-0)?)?|pdm|publicdomain-mark(?:-1-0)?)$/, "public-domain", false],
  [/^(?:pddl(?:-1-0)?|unlicense)$/, "pddl-1.0", false],
  [/^(?:cc-by|creative-commons-attribution)(?:-(?:1|2|2-5|3|4)(?:-0)?)?(?:-(?:international|unported|generic))?$/, "cc-by", true],
  [/^(?:odc-by|open-data-commons-attribution)(?:-1-0)?$/, "odc-by", true],
  [/^(?:mit|apache-2-0|apache-license-2-0|bsd(?:-[23]-clause)?|cdla-permissive-[12]-0)$/, "permissive", true],
];

/**
 * The first licence that the given values name. Values come in many forms:
 * "cc0-1.0", ["license:cc-by-4.0"], { id: "cc-by-4.0" }, an address at
 * creativecommons.org.
 */
export function licenceOf(...values: unknown[]): Licence {
  const said: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") said.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object") {
      const v = value as Record<string, unknown>;
      collect(v["id"] ?? v["name"] ?? v["title"] ?? v["url"]);
    }
  };
  values.forEach(collect);
  let named: Licence | null = null;
  for (const raw of said) {
    const licence = readLicence(raw);
    if (!licence) continue;
    // Two licences on one dataset: the stricter one counts.
    if (!named || !licence.free) named = licence;
    if (!licence.free) break;
  }
  return named ?? UNKNOWN;
}

function readLicence(raw: string): Licence | null {
  let text = raw.trim().toLowerCase().replace(/^licen[cs]e:/, "");
  if (!text || /^(?:unknown|none|other|n\/?a|see .*|custom|various|not specified)$/.test(text)) return null;
  const address = text.match(/creativecommons\.org\/(licenses|publicdomain)\/([a-z-]+)(?:\/([\d.]+))?/);
  if (address) {
    text = address[1] === "publicdomain" ? `publicdomain-${address[2]}` : `cc-${address[2]}${address[3] ? `-${address[3]}` : ""}`;
  }
  text = text
    .replace(/\(.*?\)/g, " ")
    .replace(/\blicen[cs]ed?\b/g, " ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  for (const [form, id, attribution] of FREE) {
    if (form.test(text)) return { id, free: true, attribution };
  }
  return { id: text.slice(0, 60) || "unknown", free: false, attribution: true };
}

// Collections that must stay out by name. They hold faces or bodies of people
// who never agreed, links to other people's pictures, or copyrighted films and
// music, whatever licence somebody put on the list of links.
const NEVER = new RegExp(
  "\\b(?:" +
    [
      "laion", "coyo", "datacomp", "conceptual[ -]?captions", "cc[ -]?12m", "cc[ -]?3m", "wit[ -]base", "webvid",
      "hd[ -]?vila", "panda[ -]?70m", "internvid", "youtube[ -]?8m", "kinetics", "ms[ -]?celeb", "megaface",
      "vgg[ -]?face", "celeb[ -]?a", "celeba", "celebrity", "ffhq", "lfw", "labeled faces", "wider[ -]?face",
      "imdb[ -]?wiki", "utk[ -]?face", "fairface", "diveface", "casia[ -]?web", "glint360", "webface", "affectnet",
      "deepfake", "faceforensics", "market[ -]?1501", "dukemtmc", "voxceleb", "gtzan", "million song", "danbooru",
      "sora[ -]", "midjourney",
    ].join("|") +
    ")",
  "i",
);
const PEOPLE =
  /\b(?:faces?|facial|selfies?|portraits?|celebrit(?:y|ies)|headshots?|re-?identification|person re-?id|gait|human (?:bod(?:y|ies)|pose|parsing|figures?)|pedestrians?|crowds?|body pose|hand gestures?|fingerprints?|iris (?:scan|recognition)|biometric\w*|voice ?clon\w*|speaker (?:id\w*|verification|recognition)|sign language)\b/i;
const PRIVATE =
  /\b(?:tweets?|twitter|reddit|instagram|tiktok|facebook|telegram|discord|whatsapp|user comments?|youtube comments?|dating|medical (?:images?|records?)|x-?rays?|patients?|mugshots?)\b/i;
const INTIMATE = /\b(?:nsfw|nud(?:e|es|ity)|porn\w*|erotic\w*|hentai|onlyfans|explicit content|child abuse|csam)\b/i;

export interface DatasetFacts {
  name: string;
  description?: string | null;
  tags?: unknown;
  license?: string | null;
}

/** Why a dataset may not be used, or null when it may. */
export function refusal(dataset: DatasetFacts): string | null {
  const tags = Array.isArray(dataset.tags) ? dataset.tags.filter((t): t is string => typeof t === "string") : [];
  const title = `${dataset.name.replace(/[_/.-]+/g, " ")} ${dataset.name} ${tags.join(" ").replace(/[_-]+/g, " ")}`;
  const about = `${title} ${(dataset.description ?? "").replace(/<[^>]+>/g, " ").slice(0, 1200)}`;
  if (INTIMATE.test(about)) return "intimate content";
  if (NEVER.test(title)) return "a collection that is never used";
  if (PEOPLE.test(title)) return "shows or identifies people";
  if (PRIVATE.test(title)) return "other people's posts or records";
  if (/\b(?:faces? of|photos? of (?:people|persons|celebrities)|scraped|crawled) /i.test(about)) return "collected from people or sites without a yes";
  const licence = licenceOf(dataset.license);
  if (licence.id === "unknown") return "no licence stated";
  if (!licence.free) return `not a free licence (${licence.id})`;
  return null;
}

/** The line that names a maker, for a list of credits. */
export function credit(dataset: { name: string; author?: string | null; url: string; license?: string | null }): string {
  const by = dataset.author && dataset.author !== "unknown" ? ` by ${dataset.author}` : "";
  return `${dataset.name}${by} (${licenceOf(dataset.license).id}) ${dataset.url}`;
}
