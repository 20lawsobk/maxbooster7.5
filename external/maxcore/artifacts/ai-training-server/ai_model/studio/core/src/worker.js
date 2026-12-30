// One worker thread: holds its own copy of the model and does one thing at a time.
import { parentPort, workerData } from 'worker_threads';
import { open } from './studio.js'; import { load } from './model.js';
const studio = open({ ...workerData, learned: false }); studio.setLearned(workerData.learnedState || {});
const buffers = (o, l = []) => { if (o instanceof Uint8Array) l.push(o.buffer); else if (o && typeof o === 'object') for (const v of Object.values(o)) buffers(v, l); return l; };
parentPort.on('message', async (m) => {
  if (m.learned) return studio.setLearned(m.learned);
  if (m.reload) { try { studio.setModel(load(m.reload)); studio.setLearned(m.learnedState || {}); } catch (e) { console.error('a worker could not load the new model:', e.message); } return; }
  try {
    let out; if (m.call) out = await studio.calls[m.call](m.req);
    else { out = await studio.make(m.req, { trace: true, extra: true, progress: (p) => parentPort.postMessage({ job: m.job, progress: p }) }); if (out.file) out.file.data = new Uint8Array(out.file.data); }
    parentPort.postMessage({ job: m.job, out }, [...new Set(buffers(out))]);
  } catch (e) { parentPort.postMessage({ job: m.job, error: e.message, status: e.status || 500 }); }
});
