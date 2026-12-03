import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { ScopedCache } from '../src/scoped-cache.js';
import { Cache, CacheBudget } from '../src/cache.js';
import { currentSignal, runWithContext } from '../src/work.js';

const unexpected = () => assert.fail('Unexpected cache factory');
const boundedScopes = cache => assert.ok(cache.scopeCount <= cache.size + cache.pendingCount,
  'scope bookkeeping must be bounded by retained entries and actual pending work');

function observedBudget(bytes = 100000) {
  const budget = new CacheBudget(bytes);
  const retain = budget.retain.bind(budget);
  const keys = [];
  budget.retain = (...args) => { keys.push(args[1]); return retain(...args); };
  return { budget, keys };
}

test('scope and key identity isolate values while concurrent identical work coalesces', async () => {
  const { budget, keys } = observedBudget();
  const cache = new ScopedCache({ budget });
  const gate = Promise.withResolvers();
  const scope = 'private-account-secret', key = 'private-query-secret';
  const value = { names: ['first'] };
  let calls = 0;
  const first = cache.load(scope, key, 1000, () => { calls++; return gate.promise; });
  const second = cache.load(scope, key, 1000, unexpected);
  assert.equal(cache.pendingCount, 1);
  gate.resolve(value);
  assert.equal(await first, value);
  assert.equal(await second, value);
  assert.equal(calls, 1);
  assert.equal(cache.get(scope, key, 1000), value);
  assert.equal(cache.get('other-account', key, 1000), undefined);
  assert.equal(cache.get(scope, 'other-query', 1000), undefined);
  await cache.load('other-account', key, 1000, async () => ['other-account']);
  await cache.load(scope, 'other-query', 1000, async () => ['other-query']);
  assert.equal(cache.size, 3);
  assert.equal(cache.scopeCount, 2);
  assert.equal(cache.pendingCount, 0);
  for (const retainedKey of keys) {
    assert.match(retainedKey, /^[a-f0-9]{64}:[a-f0-9]{64}$/);
    assert.equal(retainedKey.includes(scope) || retainedKey.includes(key), false);
  }
  boundedScopes(cache);
});

test('freshness starts when fetching completes and a later longer TTL never restarts it', async () => {
  let now = 100;
  const cache = new ScopedCache({ now: () => now, maxAgeMs: 2000 });
  const gate = Promise.withResolvers();
  const pending = cache.load('account', 'title', 100, () => gate.promise);
  now = 300;
  gate.resolve(['title']);
  await pending;
  now = 399;
  assert.deepEqual(cache.get('account', 'title', 100), ['title']);
  now = 400;
  assert.equal(cache.get('account', 'title', 100), undefined);
  assert.deepEqual(cache.get('account', 'title', 1000), ['title']);
  now = 1299;
  assert.deepEqual(await cache.load('account', 'title', 1000, unexpected), ['title']);
  now = 1300;
  assert.equal(cache.get('account', 'title', 1000), undefined);
  assert.deepEqual(cache.get('account', 'title', 2000), ['title']);
  now = 2300;
  assert.equal(cache.get('account', 'title', 2000), undefined);
  assert.equal(cache.size, 0);
  assert.equal(cache.scopeCount, 0);
});

test('TTL zero bypasses old results and does not retain its fresh result', async () => {
  const cache = new ScopedCache();
  await cache.load('account', 'title', 1000, async () => ['old']);
  const gate = Promise.withResolvers();
  let calls = 0;
  const first = cache.load('account', 'title', 0, () => { calls++; return gate.promise; });
  const second = cache.load('account', 'title', 0, unexpected);
  assert.equal(cache.get('account', 'title', 0), undefined);
  gate.resolve(['fresh']);
  assert.deepEqual(await first, ['fresh']);
  assert.deepEqual(await second, ['fresh']);
  assert.equal(calls, 1);
  assert.deepEqual(cache.get('account', 'title', 1000), ['old']);
  assert.equal(cache.size, 1);
});

test('an active positive-TTL waiter retains one result from zero-TTL shared work', async () => {
  const { budget, keys } = observedBudget();
  const cache = new ScopedCache({ budget });
  const gate = Promise.withResolvers();
  const first = cache.load('account', 'title', 0, () => gate.promise);
  const positive = cache.load('account', 'title', 1000, unexpected);
  const another = cache.load('account', 'title', 2000, unexpected);
  gate.resolve(['shared']);
  await Promise.all([first, positive, another]);
  assert.deepEqual(cache.get('account', 'title', 1000), ['shared']);
  assert.equal(keys.length, 1, 'one completed fetch is inserted only once');
  assert.equal(cache.pendingCount, 0);
});

test('cancelled positive waiters cannot make a remaining zero-TTL waiter retain data', async () => {
  const cache = new ScopedCache();
  const gate = Promise.withResolvers(), controller = new AbortController();
  let signal;
  const first = runWithContext({ signal: controller.signal }, () => cache.load('account', 'title', 1000, () => {
    signal = currentSignal();
    return gate.promise;
  }));
  const rejected = assert.rejects(first, /positive caller left/);
  const zero = cache.load('account', 'title', 0, unexpected);
  await tick();
  controller.abort(new Error('positive caller left'));
  await rejected;
  assert.equal(signal.aborted, false, 'the remaining waiter still owns the shared work');
  gate.resolve(['shared']);
  assert.deepEqual(await zero, ['shared']);
  assert.equal(cache.size, 0);
  assert.equal(cache.pendingCount, 0);
  assert.equal(cache.scopeCount, 0);
});

test('last-waiter cancellation keeps actual unfinished work counted without retaining its late result', async () => {
  const cache = new ScopedCache({ maxPending: 1 });
  const gate = Promise.withResolvers(), controller = new AbortController();
  let signal;
  const pending = runWithContext({ signal: controller.signal }, () => cache.load('account', 'title', 1000, () => {
    signal = currentSignal();
    return gate.promise;
  }));
  const rejected = assert.rejects(pending, /caller left/);
  await tick();
  controller.abort(new Error('caller left'));
  await rejected;
  assert.equal(signal.aborted, true);
  assert.equal(cache.pendingCount, 1);
  await assert.rejects(cache.load('other-account', 'title', 1000, unexpected));
  boundedScopes(cache);
  gate.resolve(['late']);
  await tick();
  assert.equal(cache.size, 0);
  assert.equal(cache.pendingCount, 0);
  assert.equal(cache.scopeCount, 0);
});

test('six-hour title results and five-minute empty results have distinct freshness ceilings', async () => {
  const hour = 3600000, minute = 60000;
  let now = 0;
  const cache = new ScopedCache({ now: () => now });
  await cache.load('account', 'title', 6 * hour, async () => ['found'], { emptyTtlMs: 5 * minute });
  await cache.load('account', 'empty', 6 * hour, async () => [], { emptyTtlMs: 5 * minute });
  now = 5 * minute - 1;
  assert.deepEqual(cache.get('account', 'empty', 6 * hour), []);
  now++;
  assert.equal(cache.get('account', 'empty', 24 * hour), undefined, 'longer later TTL cannot resurrect an expired negative entry');
  assert.deepEqual(cache.get('account', 'title', 6 * hour), ['found']);
  now = 6 * hour - 1;
  assert.deepEqual(cache.get('account', 'title', 6 * hour), ['found']);
  now++;
  assert.equal(cache.get('account', 'title', 6 * hour), undefined);
  await cache.load('account', 'uncached-empty', 6 * hour, async () => [], { emptyTtlMs: 0 });
  assert.equal(cache.get('account', 'uncached-empty', 6 * hour), undefined);
  await cache.load('default', 'empty', 1000, async () => []);
  now += 1000;
  assert.equal(cache.get('default', 'empty', 6 * hour), undefined, 'default empty lifetime equals the requesting TTL');
});

test('empty result physical retention follows only active positive waiters', async () => {
  let now = 0;
  const cache = new ScopedCache({ now: () => now });
  const gate = Promise.withResolvers(), controller = new AbortController();
  const cancelled = runWithContext({ signal: controller.signal }, () => cache.load('account', 'empty', 6000, () => gate.promise, { emptyTtlMs: 5000 }));
  const rejected = assert.rejects(cancelled, /left/);
  const active = cache.load('account', 'empty', 6000, unexpected, { emptyTtlMs: 1000 });
  controller.abort(new Error('left'));
  await rejected;
  gate.resolve([]);
  await active;
  now = 999;
  assert.deepEqual(cache.get('account', 'empty', 6000), []);
  now = 1000;
  assert.equal(cache.get('account', 'empty', 6000), undefined);
  assert.equal(cache.size, 0);
  assert.equal(cache.scopeCount, 0);
});

test('clearScope detaches old work, preserves other scopes and prevents late repopulation', async () => {
  const cache = new ScopedCache();
  await cache.load('other', 'title', 1000, async () => ['unaffected']);
  const oldGate = Promise.withResolvers(), newGate = Promise.withResolvers();
  const old = cache.load('account', 'title', 1000, () => oldGate.promise);
  cache.clearScope('account');
  const fresh = cache.load('account', 'title', 1000, () => newGate.promise);
  assert.equal(cache.pendingCount, 2, 'retired work remains in the pending bound');
  boundedScopes(cache);
  newGate.resolve(['new']);
  await fresh;
  oldGate.resolve(['old']);
  assert.deepEqual(await old, ['old']);
  assert.deepEqual(cache.get('account', 'title', 1000), ['new']);
  assert.deepEqual(cache.get('other', 'title', 1000), ['unaffected']);
  cache.clearScope('account');
  assert.equal(cache.get('account', 'title', 1000), undefined);
  for (let i = 0; i < 1000; i++) cache.clearScope(`missing-${i}`);
  assert.equal(cache.scopeCount, 1, 'unknown clear requests must not create persistent tombstones');
  cache.clear();
  assert.equal(cache.scopeCount, 0);
  assert.equal(cache.size, 0);
});

test('delete removes one completed entry without detaching its current lookup or affecting other keys', async () => {
  let now = 0;
  const cache = new ScopedCache({ now: () => now });
  await cache.load('account', 'title', 100, async () => ['old']);
  await cache.load('account', 'other', 1000, async () => ['unaffected']);
  now = 100;
  const gate = Promise.withResolvers();
  const first = cache.load('account', 'title', 100, () => gate.promise);
  cache.delete('account', 'title');
  assert.equal(cache.get('account', 'title', 1000), undefined);
  assert.deepEqual(cache.get('account', 'other', 1000), ['unaffected']);
  const second = cache.load('account', 'title', 100, unexpected);
  assert.equal(cache.pendingCount, 1);
  gate.resolve(['new']);
  await Promise.all([first, second]);
  assert.deepEqual(cache.get('account', 'title', 100), ['new']);
  cache.delete('account', 'title');
  assert.equal(cache.scopeCount, 1);
  cache.delete('account', 'other');
  cache.delete('missing', 'key');
  assert.equal(cache.scopeCount, 0);
});

test('pending admission is bounded synchronously and clear cannot free unfinished work slots', async () => {
  const cache = new ScopedCache({ maxEntries: 0, maxPending: 2 });
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  let calls = 0;
  const first = cache.load('a', 'key', 1000, () => { calls++; return gates[0].promise; });
  const same = cache.load('a', 'key', 1000, unexpected);
  const second = cache.load('b', 'key', 1000, () => { calls++; return gates[1].promise; });
  const overflow = Array.from({ length: 10 }, (_, index) => assert.rejects(cache.load(`overflow-${index}`, 'key', 1000, unexpected)));
  assert.equal(cache.pendingCount, 2);
  cache.clear();
  assert.equal(cache.pendingCount, 2);
  await assert.rejects(cache.load('a', 'key', 1000, unexpected));
  boundedScopes(cache);
  gates[0].resolve(['first']);
  await Promise.all([first, same, ...overflow]);
  assert.equal(cache.pendingCount, 1);
  assert.deepEqual(await cache.load('a', 'key', 1000, async () => ['replacement']), ['replacement']);
  gates[1].resolve(['second']);
  await second;
  assert.equal(calls, 2);
  assert.equal(cache.pendingCount, 0);
  assert.equal(cache.size, 0);
  assert.equal(cache.scopeCount, 0);
});

test('entry eviction, shared-budget eviction, expiry and failed factories release scope bookkeeping', async () => {
  let now = 0;
  const budget = new CacheBudget(2000);
  const cache = new ScopedCache({ maxEntries: 1, maxAgeMs: 1000, budget, now: () => now });
  await cache.load('a', 'key', 1000, async () => ['a']);
  await cache.load('b', 'key', 1000, async () => ['b']);
  assert.equal(cache.get('a', 'key', 1000), undefined);
  assert.equal(cache.scopeCount, 1);
  const other = new Cache(1000, 10, () => now, { budget });
  other.set('other', 'x'.repeat(1500));
  assert.equal(cache.size, 0);
  assert.equal(cache.scopeCount, 0);
  const otherBytes = budget.bytes;
  cache.clear();
  assert.equal(budget.bytes, otherBytes, 'clearing one cache preserves unrelated budget records');
  other.clear();
  assert.equal(budget.bytes, 0);
  await cache.load('expires', 'key', 1000, async () => ['expires']);
  now = 1000;
  assert.equal(cache.get('expires', 'key', 1000), undefined);
  assert.equal(cache.scopeCount, 0);
  assert.equal(budget.bytes, 0);
  await assert.rejects(cache.load('failed', 'key', 1000, async () => { throw new Error('test failure'); }), /test failure/);
  await tick();
  assert.equal(cache.pendingCount, 0);
  assert.equal(cache.scopeCount, 0);
  assert.equal(budget.bytes, 0);
});
