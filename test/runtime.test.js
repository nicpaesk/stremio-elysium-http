import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { test } from 'node:test';
import { createRuntime } from '../src/runtime.js';
import { AddonError } from '../src/errors.js';
import { currentContext, currentSignal, runWithContext, Semaphore, shareWork, waitFor } from '../src/work.js';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function connection() {
  const req = Object.assign(new EventEmitter(), { aborted: false });
  const res = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false });
  return { req, res };
}
const hasCode = code => error => error instanceof AddonError && error.code === code;

function assertConnectionClean({ req, res }) {
  assert.equal(req.listenerCount('aborted'), 0);
  assert.equal(res.listenerCount('close'), 0);
}

test('shared work survives one caller cancelling and cleans up after the other receives its result', async () => {
  const pending = new Map(), started = deferred(), finish = deferred();
  const first = new AbortController(), second = new AbortController();
  let executions = 0, sharedSignal;
  const factory = () => {
    executions++;
    sharedSignal = currentSignal();
    started.resolve();
    return waitFor(finish.promise);
  };
  const one = runWithContext({ signal: first.signal }, () => shareWork(pending, 'same', factory));
  const two = runWithContext({ signal: second.signal }, () => shareWork(pending, 'same', factory));
  await started.promise;
  const reason = new Error('First caller left');
  const rejected = assert.rejects(one, error => error === reason);
  first.abort(reason);
  await rejected;
  assert.equal(executions, 1);
  assert.equal(sharedSignal.aborted, false);
  assert.equal(pending.size, 1);
  finish.resolve('result for remaining caller');
  assert.equal(await two, 'result for remaining caller');
  assert.equal(pending.size, 0);
  assert.equal(getEventListeners(first.signal, 'abort').length, 0);
  assert.equal(getEventListeners(second.signal, 'abort').length, 0);
});

test('the last shared-work caller cancelling aborts the underlying operation and removes its entry', async () => {
  const pending = new Map(), started = deferred(), never = deferred();
  const first = new AbortController(), second = new AbortController();
  let sharedSignal;
  const factory = () => {
    sharedSignal = currentSignal();
    started.resolve();
    return waitFor(never.promise);
  };
  const one = runWithContext({ signal: first.signal }, () => shareWork(pending, 'same', factory));
  const two = runWithContext({ signal: second.signal }, () => shareWork(pending, 'same', factory));
  await started.promise;
  const rejectionOne = assert.rejects(one, { name: 'AbortError' });
  first.abort();
  await rejectionOne;
  assert.equal(sharedSignal.aborted, false);
  const rejectionTwo = assert.rejects(two, { name: 'AbortError' });
  second.abort();
  await rejectionTwo;
  assert.equal(sharedSignal.aborted, true);
  assert.equal(sharedSignal.reason.code, 'REQUEST_CANCELLED');
  await tick();
  assert.equal(pending.size, 0);
});

test('semaphore bounds its queue, removes aborted waiters and releases each slot only once', async () => {
  const semaphore = new Semaphore(1, 1);
  const release = await semaphore.acquire();
  const controller = new AbortController();
  const waiting = semaphore.acquire(controller.signal);
  assert.equal(semaphore.active, 1);
  assert.equal(semaphore.queue.length, 1);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
  assert.throws(() => semaphore.acquire(), hasCode('SERVER_BUSY'));
  const rejected = assert.rejects(waiting, { name: 'AbortError' });
  controller.abort();
  await rejected;
  assert.equal(semaphore.queue.length, 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  const next = semaphore.acquire();
  release();
  release();
  const releaseNext = await next;
  assert.equal(semaphore.active, 1);
  releaseNext();
  releaseNext();
  assert.equal(semaphore.active, 0);
});

test('runtime deadline cancels cooperative application work and cleans up connection listeners', async () => {
  const runtime = createRuntime({ searchTimeoutMs: 25 });
  const client = connection(), started = deferred(), never = deferred();
  let context;
  const operation = runtime.run(client.req, client.res, 'search', () => {
    context = currentContext();
    started.resolve();
    return waitFor(never.promise);
  }, 'profile-one');
  await started.promise;
  assert.equal(context.runtime, runtime);
  assert.ok(Number.isFinite(context.deadlineAt));
  await assert.rejects(operation, hasCode('REQUEST_TIMEOUT'));
  assert.equal(context.signal.aborted, true);
  await tick();
  assert.equal(runtime.work.active, 0);
  assertConnectionClean(client);
  const next = connection();
  assert.equal(await runtime.run(next.req, next.res, 'search', async () => 'next', 'profile-one'), 'next');
  assertConnectionClean(next);
});

test('runtime queue admission consumes the request deadline and never starts expired work', async () => {
  const runtime = createRuntime({ workMaxConcurrent: 1, workMaxQueued: 1, playTimeoutMs: 1000, searchTimeoutMs: 25 });
  const first = connection(), queued = connection(), started = deferred(), finish = deferred();
  const occupying = runtime.run(first.req, first.res, 'play', () => {
    started.resolve();
    return waitFor(finish.promise);
  }, 'first');
  await started.promise;
  let invoked = false;
  const waiting = runtime.run(queued.req, queued.res, 'search', () => { invoked = true; }, 'second');
  assert.equal(runtime.work.queue.length, 1);
  await assert.rejects(waiting, hasCode('REQUEST_TIMEOUT'));
  assert.equal(invoked, false);
  assert.equal(runtime.work.queue.length, 0);
  assert.equal(runtime.work.active, 1);
  assertConnectionClean(queued);
  finish.resolve('finished');
  assert.equal(await occupying, 'finished');
  assert.equal(runtime.work.active, 0);
  assertConnectionClean(first);
});

test('runtime profile concurrency is independent and released after cooperative disconnect cleanup', async () => {
  const runtime = createRuntime({ profileMaxConcurrent: 1, searchTimeoutMs: 1000 });
  const first = connection(), duplicate = connection(), other = connection(), started = deferred(), never = deferred();
  const occupying = runtime.run(first.req, first.res, 'search', () => {
    started.resolve();
    return waitFor(never.promise);
  }, 'first');
  await started.promise;
  await assert.rejects(runtime.run(duplicate.req, duplicate.res, 'search', async () => 'not started', 'first'), hasCode('PROFILE_BUSY'));
  assertConnectionClean(duplicate);
  assert.equal(await runtime.run(other.req, other.res, 'search', async () => 'other', 'other'), 'other');
  assertConnectionClean(other);
  const rejected = assert.rejects(occupying, hasCode('REQUEST_CANCELLED'));
  first.res.emit('close');
  await rejected;
  await tick();
  assert.equal(runtime.work.active, 0);
  assertConnectionClean(first);
  const again = connection();
  assert.equal(await runtime.run(again.req, again.res, 'search', async () => 'again', 'first'), 'again');
});

test('runtime handles an already-disconnected request without invoking its work', async () => {
  const runtime = createRuntime();
  const client = connection();
  client.req.aborted = true;
  let invoked = false;
  await assert.rejects(runtime.run(client.req, client.res, 'search', () => { invoked = true; }), hasCode('REQUEST_CANCELLED'));
  assert.equal(invoked, false);
  assert.equal(runtime.work.active, 0);
  assertConnectionClean(client);
});


test('a disconnected uncooperative factory retains its profile slot until it actually unwinds', async () => {
  const runtime = createRuntime({ profileMaxConcurrent: 1, workMaxConcurrent: 2, searchTimeoutMs: 1000 });
  const first = connection(), denied = connection(), other = connection();
  const started = deferred(), finish = deferred();
  const operation = runtime.run(first.req, first.res, 'search', () => {
    started.resolve();
    // Deliberately ignores the request signal, as a third-party operation may.
    return finish.promise;
  }, 'same-profile');
  await started.promise;
  const rejected = assert.rejects(operation, hasCode('REQUEST_CANCELLED'));
  first.res.emit('close');
  await rejected;
  assertConnectionClean(first);
  assert.equal(runtime.work.active, 1);
  let replacementStarted = false;
  await assert.rejects(runtime.run(denied.req, denied.res, 'search', async () => {
    replacementStarted = true;
  }, 'same-profile'), hasCode('PROFILE_BUSY'));
  assert.equal(replacementStarted, false);
  assertConnectionClean(denied);
  assert.equal(await runtime.run(other.req, other.res, 'search', async () => 'other profile', 'other-profile'), 'other profile');
  finish.resolve('result for departed caller');
  await tick();
  assert.equal(runtime.work.active, 0);
  const after = connection();
  assert.equal(await runtime.run(after.req, after.res, 'search', async () => 'slot released', 'same-profile'), 'slot released');
  assertConnectionClean(after);
});
