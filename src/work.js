import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { AddonError } from './errors.js';

const contexts = new AsyncLocalStorage();
export const currentContext = () => contexts.getStore() || {};
export const currentSignal = () => currentContext().signal;
export const runWithContext = (context, factory) => contexts.run(context, factory);
export const cancelled = () => new AddonError('REQUEST_CANCELLED', 'The request was cancelled.', 503);
export const timedOut = () => new AddonError('REQUEST_TIMEOUT', 'The request took too long. Try again shortly.', 503);

// Track the underlying factories as well as their cancellable caller promises.
// A profile must not be discarded while a submitted job is still being saved.
export class WorkTracker {
  constructor() { this.pending = new Set(); }
  track(promise) {
    const task = Promise.resolve(promise);
    this.pending.add(task);
    const settled = () => this.pending.delete(task);
    task.then(settled, settled);
    return task;
  }
  async whenIdle() {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}

export function trackWork(promise) {
  const context = currentContext();
  for (const tracker of new Set([context.instanceTracker, context.taskTracker])) tracker?.track(promise);
  return promise;
}

export function chargeResponseBytes(bytes) {
  const budget = currentContext().responseBudget;
  if (!budget) return;
  budget.used += bytes;
  if (budget.used > budget.max) throw new AddonError('WORK_RESPONSE_LIMIT', 'This lookup exceeded the server response budget. Narrow the search or language filter.', 503);
}

// Every listener is removed on settlement; losing a waiter does not lose the
// underlying promise's rejection handler or cancel somebody else's request.
export function waitFor(promise, signal = currentSignal()) {
  if (!signal) return Promise.resolve(promise);
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason || cancelled()); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    Promise.resolve(promise).then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
  });
}

export async function abortableWait(ms, customWait, signal = currentSignal()) {
  signal?.throwIfAborted();
  if (customWait) return waitFor(customWait(ms, undefined, { signal }), signal);
  try { await sleep(ms, undefined, { signal }); }
  catch (error) { if (signal?.aborted) throw signal.reason || cancelled(); throw error; }
}

export function shareWork(map, key, factory) {
  const caller = currentSignal();
  if (caller?.aborted) return Promise.reject(caller.reason || cancelled());
  let work = map.get(key);
  if (!work) {
    const controller = new AbortController();
    const context = currentContext();
    const timer = context.deadlineAt ? setTimeout(() => controller.abort(timedOut()), Math.max(0, context.deadlineAt - Date.now())) : null;
    work = { controller, waiters: 0 };
    map.set(key, work);
    work.promise = Promise.resolve().then(() => runWithContext({ ...context, signal: controller.signal }, factory))
      .finally(() => { clearTimeout(timer); if (map.get(key) === work) map.delete(key); });
    trackWork(work.promise);
  }
  work.waiters++;
  return waitFor(work.promise, caller).finally(() => {
    if (--work.waiters === 0 && map.get(key) === work) work.controller.abort(cancelled());
  });
}

// Only job-creation transactions use this: finish reading and saving a returned
// job ID even if the player leaves. It still has a deadline and upstream budget.
export async function detachedWork(factory, { timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(timedOut()), timeoutMs);
  try { return await runWithContext({ ...currentContext(), signal: controller.signal, deadlineAt: Date.now() + timeoutMs }, factory); }
  finally { clearTimeout(timer); }
}

export class Semaphore {
  constructor(maxConcurrent, maxQueued) {
    this.maxConcurrent = maxConcurrent;
    this.maxQueued = maxQueued;
    this.active = 0;
    this.queue = [];
  }
  acquire(signal = currentSignal()) {
    signal?.throwIfAborted();
    if (this.active < this.maxConcurrent) { this.active++; return Promise.resolve(this.releaseHandle()); }
    if (this.queue.length >= this.maxQueued) throw new AddonError('SERVER_BUSY', 'The server is busy. Try again shortly.', 503);
    return new Promise((resolve, reject) => {
      const task = { resolve, reject, signal };
      task.abort = () => {
        const index = this.queue.indexOf(task);
        if (index >= 0) this.queue.splice(index, 1);
        signal.removeEventListener('abort', task.abort);
        reject(signal.reason || cancelled());
      };
      this.queue.push(task);
      signal?.addEventListener('abort', task.abort, { once: true });
    });
  }
  releaseHandle() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      const next = this.queue.shift();
      if (next) {
        next.signal?.removeEventListener('abort', next.abort);
        this.active++;
        next.resolve(this.releaseHandle());
      }
    };
  }
  async run(factory, signal = currentSignal()) {
    const release = await this.acquire(signal);
    try { signal?.throwIfAborted(); return await factory(); }
    finally { release(); }
  }
}
