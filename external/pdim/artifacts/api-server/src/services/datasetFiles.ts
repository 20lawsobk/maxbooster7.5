/**
 * THE FILES BEHIND A DATASET
 *
 * A dataset's address leads to a page. This finds its real files: pictures,
 * sound, film, scans, light and tables, never a README, a catalogue file or a
 * web page. `ask` fetches JSON, so everything here can be tested without a
 * network.
 */

import { licenceOf } from "./datasetPolicy.js";

export type Ask = (url: string) => Promise<any>;

export interface DatasetFile {
  url: string;
  name: string;
  bytes: number;
  sha256?: string;
}

export interface Resolved {
  files: DatasetFile[];
  /** How many usable files the dataset has in all. */
  total: number;
  /** The licence as its owner states it today, when the source says. */
  licence?: string;
}

const LIGHT = /\.(?:exr|hdr)$/i;
const MODEL = /\.(?:glb|ply|usdz)$/i;
const IMAGE = /\.(?:png|jpe?g|webp|tiff?|exr|hdr|avif)$/i;
const VIDEO = /\.(?:mp4|mkv|mov|webm|m4v|ogv)$/i;
const AUDIO = /\.(?:wav|flac|mp3|ogg|opus|m4a|aiff?|mid|midi)$/i;
const PACK = /\.(?:parquet|arrow|tar|tgz|tar\.gz|zip|7z|webdataset|npz|npy|h5|hdf5|tfrecords?)$/i;
const TABLE = /\.(?:csv|tsv|jsonl)(?:\.gz)?$/i;
/** Catalogue files, previews and papers that stand beside the data. */
const BESIDE =
  /(?:^|\/)(?:readme|license|licence|changelog|citation|dataset_infos?|dataset_card|\.git\w*)(?:\.\w+)?$|_(?:meta|files|reviews|archive|events)\.(?:xml|sqlite|torrent)$|__ia_thumb|_thumb\w*\.\w+$|\.(?:torrent|sqlite|xml|md|txt|pdf|html?)$/i;

const WANTED: Record<string, RegExp[]> = {
  music: [AUDIO, PACK],
  "visual-image": [IMAGE, PACK],
  video: [VIDEO, PACK],
  "depth-3d": [MODEL, PACK, IMAGE],
  "text-image": [PACK, IMAGE],
  "synthetic-render": [PACK, IMAGE, MODEL],
  "texture-material": [LIGHT, PACK, IMAGE],
};

/** The dataset's best kind of file for what it is wanted for, biggest promise first. */
export function choose(all: DatasetFile[], category: string, most: number): { files: DatasetFile[]; total: number } {
  const real = all.filter((file) => !BESIDE.test(file.name));
  for (const kind of [...(WANTED[category] ?? [PACK, IMAGE, AUDIO]), TABLE]) {
    const fit = real.filter((file) => kind.test(file.name));
    if (fit.length) return { files: fit.slice(0, most), total: fit.length };
  }
  return { files: [], total: 0 };
}

const path = (name: string): string => name.split("/").map(encodeURIComponent).join("/");
const number = (value: unknown): number => (Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0);

/** The files of one dataset. Throws with a plain reason when there are none. */
export async function resolveFiles(
  dataset: { source: string; externalId: string; category: string },
  ask: Ask,
  most = 5,
): Promise<Resolved> {
  const id = dataset.externalId.replace(/^[a-z]+:/, "");
  let all: DatasetFile[] = [];
  let licence: string | undefined;

  if (dataset.source === "huggingface") {
    if (!/^[\w.-]+\/[\w.-]+$/.test(id)) throw new Error("not a Hugging Face dataset name");
    const info = await ask(`https://huggingface.co/api/datasets/${id}?blobs=true`);
    if (info?.private || info?.gated) throw new Error("its owner lets only approved people in");
    const tags = (info?.tags ?? []).filter((tag: unknown) => typeof tag === "string" && tag.startsWith("license:"));
    licence = licenceOf(info?.cardData?.license, tags).id;
    all = (info?.siblings ?? []).map((file: any) => ({
      url: `https://huggingface.co/datasets/${id}/resolve/main/${path(String(file.rfilename))}`,
      name: String(file.rfilename),
      bytes: number(file.size),
      sha256: file.lfs?.sha256,
    }));
  } else if (dataset.source === "archive.org") {
    const item = await ask(`https://archive.org/metadata/${encodeURIComponent(id)}`);
    licence = licenceOf(item?.metadata?.licenseurl, item?.metadata?.rights).id;
    all = (item?.files ?? [])
      .filter((file: any) => file.source === "original")
      .map((file: any) => ({
        url: `https://archive.org/download/${encodeURIComponent(id)}/${path(String(file.name))}`,
        name: String(file.name),
        bytes: number(file.size),
      }));
  } else if (dataset.source === "zenodo") {
    const record = await ask(`https://zenodo.org/api/records/${encodeURIComponent(id)}`);
    licence = licenceOf(record?.metadata?.license).id;
    all = (record?.files ?? []).map((file: any) => ({
      url: String(file.links?.self ?? ""),
      name: String(file.key ?? ""),
      bytes: number(file.size),
    }));
  } else if (dataset.source === "figshare") {
    const article = await ask(`https://api.figshare.com/v2/articles/${encodeURIComponent(id)}`);
    licence = licenceOf(article?.license).id;
    all = (article?.files ?? [])
      .filter((file: any) => !file.is_link_only)
      .map((file: any) => ({ url: String(file.download_url ?? ""), name: String(file.name ?? ""), bytes: number(file.size) }));
  } else {
    throw new Error(`no way to read files from ${dataset.source}`);
  }

  all = all.filter((file) => file.name && /^https:\/\//.test(file.url));
  const { files, total } = choose(all, dataset.category, most);
  if (!files.length) throw new Error("it holds no usable files, only descriptions");
  return { files, total, licence };
}

/** What a single file is for MaxCore's camera, by its name. */
export function cameraKind(name: string): "light" | "object" | null {
  if (LIGHT.test(name)) return "light";
  return /\.glb$/i.test(name) ? "object" : null;
}

/** The first bytes of a web page, which some sites send instead of a file. */
export function isWebPage(contentType: string | undefined, head: Uint8Array): boolean {
  if (/^(?:text\/html|application\/xhtml)/i.test(contentType ?? "")) return true;
  const start = Buffer.from(head.subarray(0, 256)).toString("latin1").trimStart().toLowerCase();
  return start.startsWith("<!doctype html") || start.startsWith("<html");
}
