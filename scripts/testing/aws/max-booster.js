/**
 * The visitors of Max Booster for "Distributed Load Testing on AWS"
 * (https://github.com/aws-solutions/distributed-load-testing-on-aws), Native mode, k6.
 *
 * Packed by scripts/testing/aws-load-test.mjs together with settings.json (address
 * and speed) and customers.json (test customers of the practice site). Every AWS
 * task runs this whole file, so all tasks together send `tasks` times its speed.
 *
 * It sends at a fixed speed whether or not earlier requests were answered, as real
 * visitors do, and stops by itself when the practice site no longer keeps up.
 */
import http from "k6/http";
import exec from "k6/execution";
import { SharedArray } from "k6/data";
import { AI_MIX, MIX, isPracticeAddress, signedIn, spread, stranger } from "./lib/request-mix.js";

const settings = JSON.parse(open("./settings.json"));
if (!isPracticeAddress(settings.address)) throw new Error(`${settings.address} is not a practice address. This test never runs against a public site.`);
const customers = new SharedArray("customers", () => JSON.parse(open("./customers.json")));
const mix = settings.ai ? AI_MIX : MIX;
const order = spread(mix);

const perSecond = Math.max(1, Math.round(settings.perMinute / 60));
const atOnce = Math.max(10, Math.ceil(perSecond * (settings.ai ? 10 : 1)));
export const options = {
  discardResponseBodies: true,
  scenarios: {
    visitors: {
      executor: "ramping-arrival-rate", startRate: 1, timeUnit: "1s",
      preAllocatedVUs: Math.ceil(atOnce / 4), maxVUs: atOnce,
      stages: [{ target: perSecond, duration: `${settings.rise}s` }, { target: perSecond, duration: `${settings.hold}s` }],
    },
  },
  thresholds: {
    http_req_failed: [{ threshold: "rate<0.05", abortOnFail: true, delayAbortEval: "20s" }],
    http_req_duration: [`p(95)<${settings.ai ? 10000 : 1000}`],
    dropped_iterations: ["count<100"],
  },
};

export function setup() {
  const page = http.get(`${settings.address}/`, { headers: stranger(0), responseType: "text" });
  const script = /\/assets\/[^"']+\.js/.exec(page.body || "");
  if (page.status !== 200 || !script) throw new Error(`${settings.address} does not show Max Booster (HTTP ${page.status})`);
  return { script: script[0] };
}

export default function visit({ script }) {
  const item = mix[order[exec.scenario.iterationInTest % order.length]];
  const anyone = Math.floor(Math.random() * 65536);
  const headers = item.who === "stranger" ? stranger(anyone) : signedIn(customers[Math.floor(Math.random() * customers.length)], item.method);
  const body = item.body ? JSON.stringify(item.body).split("{n}").join(`${exec.vu.idInTest}-${exec.scenario.iterationInTest}-${anyone}`) : null;
  http.request(item.method, settings.address + item.address.replace("{script}", script), body,
    { headers, redirects: 0, timeout: settings.ai ? "60s" : "15s", tags: { name: item.name } });
}
