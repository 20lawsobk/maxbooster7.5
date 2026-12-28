/**
 * What visitors do, as one list for every load test: scripts/testing/capacity.mjs
 * (one machine) and ../max-booster.js (many machines on AWS). It runs in Node and
 * in k6, so it may use neither's own functions.
 *
 * `{script}` is the start page's script file, `{n}` a number that is never repeated.
 */
export const MIX = [
  { name: "start page", weight: 20, method: "GET", address: "/", who: "stranger" },
  { name: "script file", weight: 20, method: "GET", address: "{script}", who: "stranger" },
  { name: "public data", weight: 10, method: "GET", address: "/api/csrf-token", who: "stranger" },
  { name: "who am I", weight: 15, method: "GET", address: "/api/auth/me", who: "customer" },
  { name: "my projects", weight: 15, method: "GET", address: "/api/projects", who: "customer" },
  { name: "my notifications", weight: 10, method: "GET", address: "/api/notifications", who: "customer" },
  { name: "still here", weight: 7, method: "POST", address: "/api/auth/heartbeat", who: "customer", body: {} },
  { name: "save a project", weight: 3, method: "POST", address: "/api/projects", who: "customer", body: { title: "Load {n}", metadata: { synthetic: true } } },
];

const text = "Song {n}: new single out Friday, pre-save it now and tell me your favourite line #newmusic";
const content = { caption: text, hashtags: ["#newmusic"], platform: "instagram", contentType: "video", hasAudio: true };
/** Every request is different, so that MaxCore really works on each of them. */
export const AI_MIX = [
  { name: "post text", weight: 2, method: "POST", address: "/api/social/generate-content", who: "customer", body: { platforms: ["instagram"], topic: text, tone: "energetic" } },
  { name: "viral score", weight: 2, method: "POST", address: "/api/growth/score-viral", who: "customer", body: { content } },
  { name: "viral potential", weight: 1, method: "POST", address: "/api/growth/predict-potential", who: "customer", body: { content } },
];

/** The mix as a list in which every kind stands as often as its weight, well shuffled. */
export function spread(mix) {
  const total = mix.reduce((sum, { weight }) => sum + weight, 0), owed = mix.map(() => 0);
  return Array.from({ length: total }, () => {
    mix.forEach(({ weight }, index) => { owed[index] += weight; });
    const next = owed.indexOf(Math.max(...owed));
    owed[next] -= total;
    return next;
  });
}

const BROWSER = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
/** What the browser of stranger number `index` sends. Each has an address of its own, from the range kept for tests. */
export const stranger = (index) => ({
  "user-agent": BROWSER, "accept-encoding": "br, gzip", "x-forwarded-proto": "https", "x-forwarded-for": `198.19.${(index >> 8) & 255}.${index & 255}`,
});
/** What the browser of a signed-in customer sends. */
export const signedIn = ({ address, cookie, token }, method) => ({
  "user-agent": BROWSER, "content-type": "application/json", "x-forwarded-proto": "https", "x-forwarded-for": address, cookie,
  ...(method === "GET" ? {} : { "x-csrf-token": token }),
});

/**
 * Only an address inside one's own network may be tested: this machine, a private
 * network or an internal AWS load balancer. A site that real people use is always
 * public, so no mistake can ever send this traffic to it.
 */
export function isPracticeAddress(address) {
  const found = /^https?:\/\/([a-z0-9.-]+)(?::\d{1,5})?$/.exec(address);
  if (!found) return false;
  const host = found[1];
  if (/^internal-[a-z0-9.-]+\.elb\.amazonaws\.com$/.test(host)) return true;
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !(part >= 0 && part <= 255))) return false;
  const [first, second] = parts;
  return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}
