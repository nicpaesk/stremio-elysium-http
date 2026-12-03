import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { test } from 'node:test';
import { createRequester } from '../src/http.js';
import { createRuntime } from '../src/runtime.js';
import { AddonError } from '../src/errors.js';
import { detachedWork, runWithContext, shareWork } from '../src/work.js';

const hasCode = code => error => error instanceof AddonError && error.code === code;
const bytes = value => new TextEncoder().encode(value);
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function inRuntime(runtime, operation) { return runWithContext({ runtime }, operation); }

function controlledBody({ cancelNeverResolves = false } = {}) {
  let controller, cancellations = 0;
  const body = new ReadableStream({
    start(value) { controller = value; },
    cancel() {
      cancellations++;
      if (cancelNeverResolves) return new Promise(() => {});
    },
  });
  return { body, get controller() { return controller; }, get cancellations() { return cancellations; } };
}

test('upstream concurrency slot stays occupied through body completion, not just response headers', async () => {
  const runtime = createRuntime({ upstreamMaxConcurrent: 1, upstreamMaxQueued: 1 });
  const firstBody = controlledBody(), started = deferred();
  let calls = 0;
  const request = createRequester(async (_url, options) => {
    calls++;
    assert.equal(options.redirect, 'manual');
    if (calls === 1) { started.resolve(); return new Response(firstBody.body); }
    return new Response('second response');
  }, 1000);
  const first = inRuntime(runtime, () => request('https://upstream.invalid/first'));
  await started.promise;
  const second = inRuntime(runtime, () => request('https://upstream.invalid/second'));
  await tick();
  assert.equal(calls, 1);
  assert.equal(runtime.upstream.active, 1);
  assert.equal(runtime.upstream.queue.length, 1);
  firstBody.controller.enqueue(bytes('first response'));
  firstBody.controller.close();
  assert.equal(await (await first).text(), 'first response');
  assert.equal(await (await second).text(), 'second response');
  assert.equal(calls, 2);
  assert.equal(runtime.upstream.active, 0);
  assert.equal(runtime.upstream.queue.length, 0);
});

test('body budget rejects oversized declared lengths without waiting for the body', async () => {
  const runtime = createRuntime({ upstreamMaxResponseBytes: 8 });
  const stream = controlledBody({ cancelNeverResolves: true });
  const request = createRequester(async () => new Response(stream.body, { headers: { 'content-length': '9' } }), 1000);
  await assert.rejects(inRuntime(runtime, () => request('https://upstream.invalid/')), hasCode('UPSTREAM_RESPONSE_TOO_LARGE'));
  assert.equal(stream.cancellations, 1);
  assert.equal(runtime.upstream.active, 0);
});

test('body budget counts actual chunks when Content-Length is missing or underreported', async () => {
  for (const headers of [{}, { 'content-length': '1' }]) {
    const runtime = createRuntime({ upstreamMaxResponseBytes: 8 });
    const stream = controlledBody();
    stream.controller.enqueue(bytes('12345'));
    stream.controller.enqueue(bytes('6789'));
    const request = createRequester(async () => new Response(stream.body, { headers }), 1000);
    await assert.rejects(inRuntime(runtime, () => request('https://upstream.invalid/')), hasCode('UPSTREAM_RESPONSE_TOO_LARGE'));
    assert.equal(stream.cancellations, 1);
    assert.equal(runtime.upstream.active, 0);
  }
});

test('an exact-budget body and a bodyless redirect preserve response status and headers', async () => {
  const runtime = createRuntime({ upstreamMaxResponseBytes: 8 });
  const request = createRequester(async url => url.endsWith('/redirect')
    ? new Response(null, { status: 302, headers: { location: 'https://media.invalid/file' } })
    : new Response('12345678', { status: 201, headers: { 'content-length': '8', 'x-upstream': 'retained' } }));
  const response = await inRuntime(runtime, () => request('https://upstream.invalid/exact'));
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('x-upstream'), 'retained');
  assert.equal(await response.text(), '12345678');
  const redirect = await inRuntime(runtime, () => request('https://upstream.invalid/redirect'));
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), 'https://media.invalid/file');
  assert.equal(await redirect.text(), '');
  assert.equal(runtime.upstream.active, 0);
});

test('a stalled response body times out, is cancelled, and releases its upstream slot', async () => {
  const runtime = createRuntime({ upstreamMaxConcurrent: 1 });
  const stream = controlledBody({ cancelNeverResolves: true });
  let suppliedSignal;
  const request = createRequester(async (_url, options) => {
    suppliedSignal = options.signal;
    return new Response(stream.body);
  }, 25);
  await assert.rejects(inRuntime(runtime, () => request('https://upstream.invalid/')), hasCode('UPSTREAM_TIMEOUT'));
  assert.equal(suppliedSignal.aborted, true);
  assert.equal(stream.cancellations, 1);
  assert.equal(runtime.upstream.active, 0);
  const next = createRequester(async () => new Response('recovered'));
  assert.equal(await (await inRuntime(runtime, () => next('https://upstream.invalid/next'))).text(), 'recovered');
});

test('caller cancellation while reading a body cancels it and frees the upstream slot', async () => {
  const runtime = createRuntime({ upstreamMaxConcurrent: 1 });
  const stream = controlledBody(), started = deferred(), controller = new AbortController();
  const request = createRequester(async () => { started.resolve(); return new Response(stream.body); }, 1000);
  const pending = inRuntime(runtime, () => request('https://upstream.invalid/', { signal: controller.signal }));
  await started.promise;
  await tick();
  const rejected = assert.rejects(pending, hasCode('REQUEST_CANCELLED'));
  controller.abort(new AddonError('REQUEST_CANCELLED', 'Cancelled by caller.', 503));
  await rejected;
  assert.equal(stream.cancellations, 1);
  assert.equal(runtime.upstream.active, 0);
});

test('upstream queue waiting counts toward its deadline and timed-out work never calls fetch', async () => {
  const runtime = createRuntime({ upstreamMaxConcurrent: 1, upstreamMaxQueued: 1 });
  const stream = controlledBody(), started = deferred(), controller = new AbortController();
  let calls = 0;
  const fetchImpl = async () => { calls++; started.resolve(); return new Response(stream.body); };
  const longRequest = createRequester(fetchImpl, 1000), shortRequest = createRequester(fetchImpl, 25);
  const occupying = inRuntime(runtime, () => longRequest('https://upstream.invalid/first', { signal: controller.signal }));
  await started.promise;
  const queued = inRuntime(runtime, () => shortRequest('https://upstream.invalid/second'));
  assert.equal(runtime.upstream.queue.length, 1);
  await assert.rejects(queued, hasCode('UPSTREAM_TIMEOUT'));
  assert.equal(calls, 1);
  assert.equal(runtime.upstream.queue.length, 0);
  assert.equal(runtime.upstream.active, 1);
  const rejected = assert.rejects(occupying, hasCode('REQUEST_CANCELLED'));
  controller.abort(new AddonError('REQUEST_CANCELLED', 'Cancelled by caller.', 503));
  await rejected;
  assert.equal(runtime.upstream.active, 0);
});

test('a late response from an uncooperative fetch is cancelled after timeout', async () => {
  const runtime = createRuntime({ upstreamMaxConcurrent: 1 });
  const late = deferred(), stream = controlledBody();
  const request = createRequester(() => late.promise, 25);
  await assert.rejects(inRuntime(runtime, () => request('https://upstream.invalid/')), hasCode('UPSTREAM_TIMEOUT'));
  assert.equal(runtime.upstream.active, 0);
  late.resolve(new Response(stream.body));
  await tick();
  assert.equal(stream.cancellations, 1);
});


test('application deadline aborts an in-progress upstream body before the longer HTTP timeout', async () => {
  const runtime = createRuntime({ searchTimeoutMs: 25, upstreamMaxConcurrent: 1 });
  const stream = controlledBody();
  const req = Object.assign(new EventEmitter(), { aborted: false });
  const res = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false });
  let suppliedSignal;
  const request = createRequester(async (_url, options) => {
    suppliedSignal = options.signal;
    return new Response(stream.body);
  }, 1000);
  await assert.rejects(runtime.run(req, res, 'search', () => request('https://upstream.invalid/'), 'profile-one'), hasCode('REQUEST_TIMEOUT'));
  await tick();
  assert.equal(suppliedSignal.aborted, true);
  assert.equal(stream.cancellations, 1);
  assert.equal(runtime.upstream.active, 0);
  assert.equal(runtime.work.active, 0);
  assert.equal(req.listenerCount('aborted'), 0);
  assert.equal(res.listenerCount('close'), 0);
});


test('cumulative response budget rejects small bodies across nested shared and detached work', async () => {
  const runtime = createRuntime({ workMaxResponseBytes: 8, upstreamMaxResponseBytes: 8 });
  const req = Object.assign(new EventEmitter(), { aborted: false });
  const res = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false });
  const pending = new Map();
  const rejectedBody = controlledBody();
  rejectedBody.controller.enqueue(bytes('x'));
  let requests = 0;
  const request = createRequester(async () => {
    requests++;
    return requests < 3 ? new Response('1234') : new Response(rejectedBody.body);
  });
  await assert.rejects(runtime.run(req, res, 'search', async () => {
    const first = await shareWork(pending, 'metadata', () => request('https://upstream.invalid/metadata'));
    assert.equal(await first.text(), '1234');
    const second = await detachedWork(() => request('https://upstream.invalid/page-one'));
    assert.equal(await second.text(), '1234');
    // Each body is below the per-response cap, but this byte exceeds the
    // original operation's cumulative budget even after crossing contexts.
    await request('https://upstream.invalid/page-two');
    assert.fail('Cumulative overflow must reject the operation');
  }, 'profile-one'), hasCode('WORK_RESPONSE_LIMIT'));
  assert.equal(requests, 3);
  assert.equal(rejectedBody.cancellations, 1);
  assert.equal(pending.size, 0);
  assert.equal(runtime.upstream.active, 0);
  assert.equal(runtime.work.active, 0);
});

test('separate runtime invocations have independent response budgets, including concurrent requests', async () => {
  const runtime = createRuntime({ workMaxResponseBytes: 8, upstreamMaxResponseBytes: 8 });
  const request = createRequester(async () => new Response('123456'));
  async function operation(scope) {
    const req = Object.assign(new EventEmitter(), { aborted: false });
    const res = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false });
    return runtime.run(req, res, 'search', async () => {
      const response = await request('https://upstream.invalid/');
      return response.text();
    }, scope);
  }
  assert.deepEqual(await Promise.all([operation('first'), operation('second')]), ['123456', '123456']);
  assert.equal(await operation('first'), '123456');
  assert.equal(runtime.upstream.active, 0);
  assert.equal(runtime.work.active, 0);
});
