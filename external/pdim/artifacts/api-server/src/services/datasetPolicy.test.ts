// node --test src/services/datasetPolicy.test.ts   (Node 22.18 or newer; needs nothing installed)
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve: (name, context, next) =>
    next(name.startsWith(".") && name.endsWith(".js") ? name.replace(/\.js$/, ".ts") : name, context),
});
const { credit, licenceOf, refusal } = await import("./datasetPolicy.js");
const { cameraKind, isWebPage, resolveFiles } = await import("./datasetFiles.js");

test("a licence is read in every form the sources use", () => {
  const id = (...v: unknown[]) => licenceOf(...v).id;
  assert.equal(id(undefined, ["license:cc0-1.0"]), "cc0-1.0");
  assert.equal(id("https://creativecommons.org/publicdomain/zero/1.0/"), "cc0-1.0");
  assert.equal(id("http://creativecommons.org/publicdomain/mark/1.0/"), "public-domain");
  assert.equal(id({ id: "cc-by-4.0" }), "cc-by");
  assert.equal(id({ name: "CC BY 4.0", value: 1 }), "cc-by");
  assert.equal(id("https://creativecommons.org/licenses/by/4.0/"), "cc-by");
  assert.equal(id("CC0"), "cc0-1.0");
  assert.equal(id("apache-2.0"), "permissive");
  for (const bad of ["cc-by-nc-4.0", "https://creativecommons.org/licenses/by-nc-sa/3.0/", "cc-by-nd-4.0", "cc-by-sa-4.0", "openrail", "research only"]) {
    assert.equal(licenceOf(bad).free, false, bad);
  }
  for (const nothing of [undefined, null, "", "unknown", "other", [], {}]) assert.equal(licenceOf(nothing).free, false);
  // The stricter of two licences counts.
  assert.equal(licenceOf(["license:cc0-1.0", "license:cc-by-nc-4.0"]).free, false);
});

test("free sets of things pass; people, private posts and unknown licences do not", () => {
  const set = (name: string, license = "cc0-1.0", tags: string[] = [], description = "") => refusal({ name, license, tags, description });
  for (const good of ["leodriesch/open-hdri-1k", "nyuuzyou/cc0-textures", "codepawl/smithsonian-3d-glb", "Drum loops recorded in my studio", "Surface textures of wood"]) {
    assert.equal(set(good), null, good);
  }
  for (const bad of ["laion/laion5B-index", "LAION-Aesthetics", "ffhq-256", "CelebA-HQ", "MS-Celeb-1M", "my_face_dataset", "human-pose-images", "Reddit comments 2024", "voxceleb2", "WebVid-10M", "selfies", "nsfw images"]) {
    assert.notEqual(set(bad), null, bad);
  }
  assert.match(String(set("wood textures", "unknown")), /no licence/);
  assert.match(String(set("wood textures", "cc-by-nc-4.0")), /not a free licence/);
  assert.notEqual(set("pictures", "cc0-1.0", ["face-recognition"]), null);
  // "Surface" holds the letters of "face" and stays welcome.
  assert.equal(set("surface-normals", "mit", ["surface"]), null);
  assert.equal(credit({ name: "A", author: "B", url: "https://x", license: "cc0-1.0" }), "A by B (cc0-1.0) https://x");
});

const answers: Record<string, unknown> = {
  "https://huggingface.co/api/datasets/a/light?blobs=true": {
    tags: ["license:cc0-1.0"],
    siblings: [{ rfilename: "README.md", size: 9 }, { rfilename: "train.csv", size: 9 }, { rfilename: "data/x y.exr", size: 5, lfs: { sha256: "ab" } }, { rfilename: "data/z.exr", size: 6 }],
  },
  "https://huggingface.co/api/datasets/a/closed?blobs=true": { gated: "manual", siblings: [] },
  "https://huggingface.co/api/datasets/a/words?blobs=true": { siblings: [{ rfilename: "README.md" }, { rfilename: ".gitattributes" }] },
  "https://archive.org/metadata/reel": {
    metadata: { licenseurl: "https://creativecommons.org/licenses/by-nc/4.0/" },
    files: [{ name: "reel_meta.xml", source: "original" }, { name: "reel.mp4", source: "original", size: "77" }, { name: "reel.ogv", source: "derivative" }, { name: "__ia_thumb.jpg", source: "original" }],
  },
  "https://zenodo.org/api/records/7": { metadata: { license: { id: "cc-by-4.0" } }, files: [{ key: "paper.pdf", size: 1, links: { self: "https://zenodo.org/p" } }, { key: "a.wav", size: 2, links: { self: "https://zenodo.org/a" } }, { key: "b.wav", size: 3, links: { self: "https://zenodo.org/b" } }] },
  "https://api.figshare.com/v2/articles/3": { license: { name: "CC0" }, files: [{ name: "t.zip", size: 4, download_url: "https://ndownloader.figshare.com/files/1" }, { name: "l.zip", is_link_only: true, download_url: "https://x" }] },
};
const ask = async (url: string) => {
  if (!(url in answers)) throw new Error("HTTP 404");
  return answers[url];
};

test("real files are found, never a README, a catalogue file or a page", async () => {
  const get = (source: string, externalId: string, category: string, most?: number) => resolveFiles({ source, externalId, category }, ask, most);
  const light = await get("huggingface", "hf:a/light", "texture-material");
  assert.deepEqual(light.files.map((f) => f.url), ["https://huggingface.co/datasets/a/light/resolve/main/data/x%20y.exr", "https://huggingface.co/datasets/a/light/resolve/main/data/z.exr"]);
  assert.equal(light.licence, "cc0-1.0");
  assert.equal(light.files[0].sha256, "ab");
  assert.equal((await get("huggingface", "hf:a/light", "texture-material", 1)).total, 2);
  await assert.rejects(get("huggingface", "hf:a/closed", "music"), /approved people/);
  await assert.rejects(get("huggingface", "hf:a/words", "music"), /no usable files/);
  await assert.rejects(get("huggingface", "hf:../../etc", "music"), /not a Hugging Face/);
  const film = await get("archive.org", "archive:reel", "video");
  assert.deepEqual(film.files.map((f) => f.name), ["reel.mp4"]);
  assert.match(String(refusal({ name: "reel", license: film.licence })), /not a free licence \(cc-by-nc/);
  assert.deepEqual((await get("zenodo", "zenodo:7", "music")).files.map((f) => f.name), ["a.wav", "b.wav"]);
  assert.deepEqual((await get("figshare", "figshare:3", "texture-material")).files.map((f) => f.name), ["t.zip"]);
  await assert.rejects(get("paperswithcode", "pwc:1", "video"), /no way to read/);
});

test("files for the camera, and web pages that pose as files", () => {
  assert.equal(cameraKind("a/b.exr"), "light");
  assert.equal(cameraKind("violin.glb"), "object");
  assert.equal(cameraKind("a.zip"), null);
  const bytes = (text: string) => new TextEncoder().encode(text);
  assert.equal(isWebPage("text/html; charset=utf-8", bytes("x")), true);
  assert.equal(isWebPage("application/octet-stream", bytes("\n<!DOCTYPE html><html>")), true);
  assert.equal(isWebPage("application/zip", bytes("PK\u0003\u0004")), false);
});
