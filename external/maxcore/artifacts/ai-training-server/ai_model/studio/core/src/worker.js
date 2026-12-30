// One worker thread: holds its own copy of the model and makes one thing at a time.
import { parentPort, workerData } from 'worker_threads';
import { open } from './studio.js';
const studio = open({ ...workerData, learned: false });
studio.setLearned(workerData.learnedState || {});
const keep = new Map();
parentPort.on('message', async (m) => {
  if (m.learned) return studio.setLearned(m.learned);
  try { const out = await studio.make(m.req, { trace: true, progress: (p) => parentPort.postMessage({ job: m.job, progress: p }) }); if (out.file) out.file.data = new Uint8Array(out.file.data); parentPort.postMessage({ job: m.job, out }, out.file ? [out.file.data.buffer] : []); }
  catch (e) { parentPort.postMessage({ job: m.job, error: e.message, status: e.status || 500 }); }
});
