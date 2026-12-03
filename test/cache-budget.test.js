import test from 'node:test';
import assert from 'node:assert/strict';
import { Cache, CacheBudget } from '../src/cache.js';
import { currentSignal, runWithContext } from '../src/work.js';

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

test('one budget evicts the least recently read entry across separate caches', () => {
  const budget = new CacheBudget(600);
  const first = new Cache(1000, 10, () => 0, { budget });
  const second = new Cache(1000, 10, () => 0, { budget });
  first.set('a', 'one');
  second.set('b', 'two');
  assert.equal(first.get('a'), 'one');
  second.set('c', 'new');
  assert.equal(second.get('b'), undefined);
  assert.equal(first.get('a'), 'one');
  assert.equal(second.get('c'), 'new');
  assert.ok(budget.bytes > 0 && budget.bytes <= budget.maxBytes);
  first.clear();
  second.clear();
  assert.equal(budget.bytes, 0);
});

test('local entry limits use read recency without extending expiry or recharging data', () => {
  let now = 0, charges = 0;
  const budget = new CacheBudget(10000);
  const retain = budget.retain.bind(budget);
  budget.retain = (...args) => { charges++; return retain(...args); };
  const disposed = [];
  const cache = new Cache(100, 2, () => now, { budget, onEvict: value => disposed.push(value) });
  cache.set('hot', 'A');
  cache.set('cold', 'B');
  const original = cache.entries.get('hot'), bytes = budget.bytes;
  now = 90;
  for (let count = 0; count < 100; count++) assert.equal(cache.get('hot'), 'A');
  assert.equal(cache.entries.get('hot'), original);
  assert.equal(original.expires, 100);
  assert.equal(charges, 2);
  assert.equal(budget.bytes, bytes);
  assert.deepEqual(disposed, []);
  cache.set('new', 'C');
  assert.equal(cache.get('cold'), undefined);
  assert.equal(cache.get('hot'), 'A');
  assert.deepEqual(disposed, ['B']);
  now = 100;
  assert.equal(cache.get('hot'), undefined);
  assert.equal(cache.get('new'), 'C');
  assert.deepEqual(disposed, ['B', 'A']);
});

test('count pressure reclaims recently used expired data before a live least-recent entry', () => {
  let now = 0;
  const cache = new Cache(1000, 2, () => now);
  cache.set('live', 'A', 1000);
  cache.set('expired', 'B', 1);
  assert.equal(cache.get('expired'), 'B');
  now = 2;
  cache.set('new', 'C', 1000);
  assert.deepEqual([...cache.entries.keys()], ['live', 'new']);
});

test('expiry rotation progresses past long-lived entries and ignores immortal entries', () => {
  let now = 0;
  const budget = new CacheBudget(1000000);
  const cache = new Cache(1000, 100, () => now, { budget });
  for (let index = 0; index < 40; index++) cache.set(`immortal-${index}`, 'live', Infinity);
  for (let index = 0; index < 40; index++) cache.set(`finite-${index}`, 'live', 10000);
  cache.set('expires', 'old', 1);
  now = 2;
  for (let index = 0; index < 4; index++) cache.set('refresh', 'fresh', 10000);
  assert.equal(cache.entries.has('expires'), false);
  assert.equal(cache.entries.has('immortal-0'), true);
  cache.clear();
  assert.equal(budget.bytes, 0);
});

test('global expiry sampling can reclaim finite entries behind many immortal LRU entries', () => {
  let now = 0;
  const budget = new CacheBudget(1000000);
  const immortal = new Cache(Infinity, 100, () => now, { budget });
  const expiring = new Cache(1, 100, () => now, { budget });
  for (let index = 0; index < 40; index++) immortal.set(`old-${index}`, 'live');
  expiring.set('expires', 'old');
  now = 2;
  immortal.set('new', 'fresh');
  assert.equal(expiring.entries.size, 0);
  assert.equal(immortal.entries.size, 41);
  immortal.clear();
  assert.equal(budget.bytes, 0);
});

test('nested arrays and Sets are charged by retained content rather than JSON object shape', () => {
  const budget = new CacheBudget(1000);
  const cache = new Cache(1000, 10, () => 0, { budget });
  cache.set('small', { rows: [1], titleIds: new Set([1]) });
  const smallBytes = budget.bytes;
  const large = { rows: ['x'.repeat(2000)], titleIds: new Set(['y'.repeat(2000)]) };
  assert.equal(cache.set('large', large), large);
  assert.equal(cache.get('large'), undefined);
  assert.equal(budget.bytes, smallBytes);
  cache.set('large-set', new Set(['z'.repeat(2000)]));
  assert.equal(cache.get('large-set'), undefined);
  assert.equal(budget.bytes, smallBytes);
  cache.clear();
  assert.equal(budget.bytes, 0);
});

test('replacement, expiration, explicit deletion and local count eviction release accounting', () => {
  let now = 0;
  const budget = new CacheBudget(10000);
  const cache = new Cache(100, 1, () => now, { budget });
  cache.set('a', 'x'.repeat(1000));
  const largeBytes = budget.bytes;
  cache.set('a', 'small');
  assert.ok(budget.bytes > 0 && budget.bytes < largeBytes);
  const smallBytes = budget.bytes;
  cache.set('b', 'small');
  assert.equal(cache.get('a'), undefined);
  assert.equal(budget.bytes, smallBytes);
  now = 100;
  assert.equal(cache.get('b'), undefined);
  assert.equal(budget.bytes, 0);
  cache.set('c', 'small');
  cache.delete('c');
  cache.delete('c');
  assert.equal(budget.bytes, 0);
});

test('new entries reclaim expired entries in other caches before evicting live data', () => {
  let now = 0;
  const budget = new CacheBudget(600);
  const first = new Cache(1000, 10, () => now, { budget });
  const second = new Cache(10, 10, () => now, { budget });
  first.set('a', 'one');
  second.set('b', 'two');
  now = 10;
  first.set('c', 'new');
  assert.equal(first.get('a'), 'one');
  assert.equal(first.get('c'), 'new');
  assert.equal(second.entries.size, 0);
  first.clear();
  assert.equal(budget.bytes, 0);
});

test('budget expiry checks stay bounded while warming many profile caches', () => {
  const budget = new CacheBudget(1000000);
  let checks = 0;
  const now = () => { checks++; return 0; };
  for (let index = 0; index < 250; index++) {
    new Cache(1000, 10, now, { budget }).set(`profile-${index}`, 'value');
  }
  assert.ok(checks <= 250 * 17, `Expected bounded expiry sampling, got ${checks} clock reads`);
});

test('zero budgets and unserializable values are not retained; ordinary instance caches remain compatible', () => {
  const zero = new CacheBudget(0);
  const cache = new Cache(1000, 10, () => 0, { budget: zero });
  assert.equal(cache.set('a', 'value'), 'value');
  assert.equal(cache.entries.size, 0);
  assert.equal(zero.bytes, 0);
  const budget = new CacheBudget(1000);
  const data = new Cache(1000, 10, () => 0, { budget });
  const instance = { getStreams() {} };
  assert.equal(data.set('instance', instance), instance);
  assert.equal(data.entries.size, 0);
  assert.equal(budget.bytes, 0);
  const ordinary = new Cache(1000);
  ordinary.set('instance', instance);
  assert.equal(ordinary.get('instance'), instance);
  for (const invalid of [-1, 0.1, Infinity, NaN, '100']) {
    assert.throws(() => new CacheBudget(invalid), TypeError);
  }
});

test('disabled TTL replaces old entries without retaining or charging new data', () => {
  const budget = new CacheBudget(1000);
  const cache = new Cache(1000, 10, () => 0, { budget });
  cache.set('a', 'retained');
  assert.ok(budget.bytes > 0);
  cache.set('a', 'uncached', 0);
  assert.equal(cache.get('a'), undefined);
  assert.equal(budget.bytes, 0);
});

test('pending loads stay bounded, share existing work at capacity and cannot refill a cleared cache', async () => {
  const budget = new CacheBudget(1000);
  const cache = new Cache(1000, 1, () => 0, { budget });
  const gate = deferred();
  let calls = 0;
  const first = cache.load('a', () => { calls++; return gate.promise; });
  const second = cache.load('a', () => { calls++; return 'wrong'; });
  await assert.rejects(cache.load('b', async () => 'new'), /work limit/);
  cache.clear();
  assert.equal(cache.pending.size, 1);
  await assert.rejects(cache.load('b', async () => 'new'), /work limit/);
  gate.resolve('completed');
  assert.deepEqual(await Promise.all([first, second]), ['completed', 'completed']);
  assert.equal(calls, 1);
  assert.equal(cache.pending.size, 0);
  assert.equal(cache.entries.size, 0);
  assert.equal(budget.bytes, 0);
  assert.equal(await cache.load('a', async () => 'fresh'), 'fresh');
  assert.equal(cache.get('a'), 'fresh');
  assert.ok(budget.bytes > 0);
});

test('failed work releases its slot so another load can retry', async () => {
  const cache = new Cache(1000, 1);
  await assert.rejects(cache.load('a', async () => { throw new Error('test failure'); }), /test failure/);
  assert.equal(cache.pending.size, 0);
  assert.equal(await cache.load('a', async () => 'retry'), 'retry');
});

test('one cancelled caller does not evict pending work needed by another caller', async () => {
  const cache = new Cache(1000, 1);
  const firstController = new AbortController();
  const secondController = new AbortController();
  const gate = deferred();
  let workSignal;
  const first = runWithContext({ signal: firstController.signal }, () => cache.load('a', () => {
    workSignal = currentSignal();
    return gate.promise;
  }));
  const second = runWithContext({ signal: secondController.signal }, () => cache.load('a', () => 'wrong'));
  firstController.abort(new Error('caller left'));
  await assert.rejects(first, /caller left/);
  assert.equal(workSignal.aborted, false);
  assert.equal(cache.pending.size, 1);
  await assert.rejects(cache.load('b', async () => 'new'), /work limit/);
  gate.resolve('completed');
  assert.equal(await second, 'completed');
  assert.equal(cache.pending.size, 0);
  assert.equal(cache.get('a'), 'completed');
});

test('invalid entry limits cannot disable the pending-work bound', () => {
  for (const limit of [-1, 0.1, Infinity, NaN, '100']) {
    assert.throws(() => new Cache(1000, limit), TypeError);
  }
});

test('a failed disposal callback cannot leave a budget record for an unretained replacement', () => {
  const budget = new CacheBudget(1000);
  const cache = new Cache(1000, 1, () => 0, { budget, onEvict: () => { throw new Error('dispose failed'); } });
  cache.set('a', 'old');
  assert.throws(() => cache.set('b', 'new'), /dispose failed/);
  assert.equal(cache.entries.size, 0);
  assert.equal(budget.bytes, 0);
});

test('disposal callbacks run on removal and replacement but not same-value refresh', () => {
  let now = 0;
  const disposed = [];
  const cache = new Cache(100, 1, () => now, { onEvict: (value, key) => disposed.push([value, key]) });
  const first = {}, second = {};
  cache.set('a', first);
  cache.set('a', first);
  assert.deepEqual(disposed, []);
  cache.set('a', second);
  assert.deepEqual(disposed, [[first, 'a']]);
  cache.set('b', first);
  assert.deepEqual(disposed, [[first, 'a'], [second, 'a']]);
  now = 100;
  assert.equal(cache.get('b'), undefined);
  assert.deepEqual(disposed.at(-1), [first, 'b']);
  cache.set('c', second);
  cache.clear();
  assert.deepEqual(disposed.at(-1), [second, 'c']);
  assert.equal(disposed.length, 4);
});
