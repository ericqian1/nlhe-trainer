// Main-thread side of the solver worker. One solve at a time; cancel() kills
// the worker (a solve can't be interrupted otherwise) and starts a fresh one.

let worker = null;
let seq = 0;
const pending = new Map();

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./solver-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (e) => {
    const job = pending.get(e.data.id);
    if (!job) return;
    const msg = e.data;
    if (msg.type === 'done' || msg.type === 'estimate') {
      pending.delete(msg.id);
      job.resolve(msg.type === 'done' ? msg.out : msg);
    } else if (msg.type === 'error') {
      pending.delete(msg.id);
      job.reject(new Error(msg.message));
    } else if (job.onEvent) job.onEvent(msg);
  };
  worker.onerror = (e) => {
    for (const job of pending.values()) job.reject(new Error(e.message || 'Solver worker failed'));
    pending.clear();
    worker = null;
  };
  return worker;
}

function send(type, spot, opts, onEvent) {
  const id = ++seq;
  const plain = { ...spot, ranges: spot.ranges.map((r) => Array.from(r)) };
  if (spot.villainRange) plain.villainRange = Array.from(spot.villainRange);
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onEvent });
    getWorker().postMessage({ id, type, spot: plain, opts });
  });
}

export const solveInWorker = (spot, opts = {}, onEvent) => send('solve', spot, opts, onEvent);
export const estimateInWorker = (spot) => send('estimate', spot, {});

export function cancelSolves() {
  if (worker) worker.terminate();
  worker = null;
  for (const job of pending.values()) job.reject(new Error('Cancelled'));
  pending.clear();
}

// Stop the running solve unless another job (the Solver tab's) shares the worker.
export function cancelIfAlone() {
  if (pending.size === 1) cancelSolves();
}
