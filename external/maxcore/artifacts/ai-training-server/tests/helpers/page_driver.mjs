// Opens the page of a project in a real browser, twice, as two of its people, and says what each of them sees of the other.
//   node page_driver.mjs <chrome> <url of the first> <url of the second> <url that adds a version>
// Prints one line of JSON: { presence, comment, log, version, settled, left }.
import { spawn } from 'node:child_process'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const [, , chrome, urlA, urlB, commitUrl] = process.argv, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'page-'));
const browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--disable-background-networking', '--disable-component-update', '--no-proxy-server', '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const done = (out) => { try { browser.kill('SIGKILL'); } catch { /* gone already */ } try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* still held */ } console.log(JSON.stringify(out)); process.exit(out.error ? 1 : 0); };
setTimeout(() => done({ error: 'the browser took too long' }), 110000);
const ws = await new Promise((ok, no) => { let seen = ''; browser.stderr.on('data', (d) => { seen += d; const m = seen.match(/DevTools listening on (ws:\/\/\S+)/); if (m) ok(m[1]); }); browser.on('exit', () => no(new Error('the browser did not start: ' + seen.slice(-300)))); }).catch((e) => done({ error: e.message }));
const sock = new WebSocket(ws), waiting = new Map(); let next = 0; await new Promise((ok) => sock.addEventListener('open', ok));
sock.addEventListener('message', (m) => { const o = JSON.parse(m.data); if (o.id && waiting.has(o.id)) { waiting.get(o.id)(o); waiting.delete(o.id); } });
const send = (method, params = {}, sessionId) => new Promise((ok) => { const id = ++next; waiting.set(id, (o) => ok(o.result || { error: o.error })); sock.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
const open = async (url) => { const { targetId } = await send('Target.createTarget', { url }), { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }); return { targetId, sessionId }; };
const see = async (page, expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, page.sessionId); return r.result ? r.result.value : undefined; };
const until = async (page, expression, ms) => { const t0 = Date.now(); for (;;) { if (await see(page, expression)) return Date.now() - t0; if (Date.now() - t0 > ms) return -1; await new Promise((r) => setTimeout(r, 200)); } };
const text = (id) => `document.getElementById('${id}').textContent`, out = {};
try {
  const A = await open(urlA), B = await open(urlB);
  // each sees the other on the list of who is here
  out.presence = (await until(A, `${text('here')}.includes('ben') && ${text('here')}.includes('ann (you)')`, 15000)) >= 0 && (await until(B, `${text('here')}.includes('ann') && ${text('here')}.includes('ben (you)')`, 15000)) >= 0;
  // what one writes, the other reads without loading the page again
  await see(B, `document.getElementById('text').value = 'Too loud at the start'; document.getElementById('say').requestSubmit(); true`);
  out.comment = await until(A, `${text('comments')}.includes('Too loud at the start')`, 10000); out.log = await see(A, `${text('log')}`);
  // a version that is added appears on both
  await fetch(commitUrl, { method: 'POST' }); out.version = await until(A, `[...document.querySelectorAll('#versions button')].some((b) => b.textContent.startsWith('v2'))`, 10000);
  // one settles the comment, the other sees it settled
  await see(A, `document.querySelector('#comments input').click(); true`); out.settled = await until(B, `(document.querySelector('#comments li') || {}).className === 'done'`, 10000);
  // one closes the page and is off the other's list
  await send('Target.closeTarget', { targetId: B.targetId }); out.left = await until(A, `!${text('here')}.includes('ben')`, 30000);
  out.reloads = await see(A, `performance.getEntriesByType('navigation').length`);
} catch (e) { out.error = String(e && e.message || e); }
done(out);
