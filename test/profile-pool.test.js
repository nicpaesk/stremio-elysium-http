import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProfilePool } from '../src/profile-pool.js';
import { createHostedServer } from '../src/hosted-server.js';
import { createAddon } from '../src/addon.js';
import { ProfileStore } from '../src/profiles.js';
import { hashPassword } from '../src/passwords.js';
import { createRuntime } from '../src/runtime.js';
import { currentSignal } from '../src/work.js';

const passwordHash = await hashPassword('profile-pool-test-password');

function value(name, disposed) { return { name, dispose() { disposed.push(name); } }; }

test('active instances survive idle LRU eviction and expiry and are reused by readers and leases', () => {
  let now = 0;
  const disposed = [], pool = new ProfilePool({ maxIdle: 1, maxActive: 2, now: () => now });
  const first = pool.acquire('a:1', () => value('a', disposed), 100);
  pool.read('b:1', () => value('b', disposed), 100, addon => addon.name);
  pool.read('c:1', () => value('c', disposed), 100, addon => addon.name);
  assert.deepEqual(disposed, ['b']);
  now = 1000;
  const unexpected = () => { throw new Error('Active profile was constructed twice'); };
  assert.equal(pool.read('a:1', unexpected, 100, addon => addon), first.value);
  const second = pool.acquire('a:1', unexpected, 100);
  assert.equal(second.value, first.value);
  assert.equal(pool.activeCount, 1);
  first.release();
  assert.equal(pool.activeCount, 1);
  second.release();
  second.release();
  assert.equal(pool.activeCount, 0);
  assert.equal(pool.idleCount, 1);
  assert.deepEqual(disposed, ['b', 'c']);
  pool.close();
  assert.deepEqual(disposed, ['b', 'c', 'a']);
});

test('retired active instances count toward capacity until release and cannot be reused', () => {
  const disposed = [], pool = new ProfilePool({ maxIdle: 1, maxActive: 1 });
  const first = pool.acquire('a:1', () => value('old', disposed), 1000);
  pool.retire('a:1');
  assert.deepEqual(disposed, []);
  let created = 0;
  assert.throws(() => pool.acquire('a:2', () => { created++; return value('new', disposed); }, 1000), error => error.code === 'SERVER_BUSY');
  assert.equal(created, 0);
  assert.equal(pool.activeCount, 1);
  first.release();
  assert.deepEqual(disposed, ['old']);
  const second = pool.acquire('a:2', () => value('new', disposed), 1000);
  pool.close();
  assert.deepEqual(disposed, ['old']);
  assert.throws(() => pool.read('b', () => value('b', disposed), 1000, addon => addon), error => error.code === 'SERVER_BUSY');
  second.release();
  assert.deepEqual(disposed, ['old', 'new']);
  assert.equal(pool.activeCount, 0);
});

test('idle expiry, zero idle capacity and constructor failures do not leak instances or slots', () => {
  let now = 0;
  const disposed = [], pool = new ProfilePool({ maxIdle: 1, maxActive: 1, now: () => now });
  pool.read('a', () => value('expired', disposed), 100, addon => addon.name);
  now = 100;
  const lease = pool.acquire('a', () => value('replacement', disposed), 100);
  assert.deepEqual(disposed, ['expired']);
  lease.release();
  pool.close();
  const transient = new ProfilePool({ maxIdle: 0, maxActive: 1 });
  assert.equal(transient.read('a', () => value('transient', disposed), 100, addon => { assert.ok(!disposed.includes('transient')); return addon.name; }), 'transient');
  assert.ok(disposed.includes('transient'));
  assert.equal(transient.idleCount, 0);
  assert.throws(() => transient.acquire('a', () => { throw new Error('Constructor failed'); }, 100), /Constructor failed/);
  assert.equal(transient.activeCount, 0);
});

async function fixture(t, { config: overrides = {}, addonFactory, runtime: suppliedRuntime } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'elysium-pool-'));
  const config = { mode: 'multi', encryptionKey: 'b6'.repeat(32), dataDir, maxProfiles: 10, profileCacheMaxEntries: 1, ...overrides };
  const runtime = suppliedRuntime || createRuntime(config);
  const store = new ProfileStore({ ...config, cacheBudget: runtime.cacheBudget });
  const profiles = ['a', 'b', 'c'].map(name => store.create({ elysiumKey: `els_pool_${name}_key`, debridKey: 'pool_provider_key', debridProvider: 'alldebrid', language: '', maxStreams: 30 }, passwordHash));
  const cookies = profiles.map(profile => `elysium_session=${store.issueSession(profile.uuid, profile.authVersion, {}).token}`);
  const server = createHostedServer(config, { runtime, store, logger: { error() {} }, verifyProfile: async () => {}, addonFactory });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  config.publicBaseUrl = origin;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const request = (index, route, extra = {}) => fetch(`${origin}/${profiles[index].installToken}/${route}`, { redirect: 'manual', ...extra });
  const update = index => fetch(`${origin}/api/profiles`, {
    method: 'PATCH', headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookies[index] },
    body: JSON.stringify({ uuid: profiles[index].uuid, revision: profiles[index].revision, language: 'French' }),
  });
  return { config, runtime, store, profiles, request, update };
}

function mockedAddon(config, shared, { search, resolve } = {}) {
  return createAddon(config, {
    ...shared,
    metadata: async () => ({ name: 'Movie', moviedb_id: 42 }),
    elysium: {
      searchTitles: search || (async () => [{ id: 1, title: 'Movie', type: 'movie', tmdb_id: 42 }]),
      releases: async () => [], hosterLink: async () => 'https://1fichier.com/?pool-test',
    },
    debrid: { resolve: resolve || (async () => ({ url: 'https://cdn.example/video.mkv', filename: 'Movie.mkv' })) },
  });
}

test('hosted active-profile searches still coalesce after other manifests churn the idle pool', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers(), joined = Promise.withResolvers(), finish = Promise.withResolvers();
  const made = [], disposed = [];
  let searches = 0, calls = 0;
  const f = await fixture(t, { addonFactory: (config, shared) => {
    made.push(config.elysiumKey);
    const addon = mockedAddon(config, shared, { search: async () => { searches++; entered.resolve(); await finish.promise; return []; } });
    const originalStreams = addon.streams, originalDispose = addon.dispose;
    addon.streams = (...args) => { if (++calls === 2) joined.resolve(); return originalStreams(...args); };
    addon.dispose = () => { disposed.push(config.elysiumKey); originalDispose(); };
    return addon;
  } });
  const first = f.request(0, 'stream/movie/tt1234567.json');
  await entered.promise;
  try {
    assert.equal((await f.request(1, 'manifest.json')).status, 200);
    assert.equal((await f.request(2, 'manifest.json')).status, 200);
    assert.equal((await f.request(0, 'manifest.json')).status, 200);
    const second = f.request(0, 'stream/movie/tt1234567.json');
    await joined.promise;
    assert.equal(made.filter(key => key === 'els_pool_a_key').length, 1);
    assert.ok(!disposed.includes('els_pool_a_key'));
    finish.resolve();
    assert.equal((await first).status, 200);
    assert.equal((await second).status, 200);
    assert.equal(searches, 1);
  } finally { finish.resolve(); }
});

test('a retired revision finishes existing work before disposal and cannot emit its stale response', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const disposed = [];
  const f = await fixture(t, { addonFactory: (config, shared) => {
    const addon = mockedAddon(config, shared, { search: async () => { entered.resolve(); await finish.promise; return []; } });
    const dispose = addon.dispose;
    addon.dispose = () => { disposed.push(config.language); dispose(); };
    return addon;
  } });
  const pending = f.request(0, 'stream/movie/tt1234567.json');
  await entered.promise;
  try {
    assert.equal((await f.update(0)).status, 200);
    assert.deepEqual(disposed, []);
    assert.equal((await f.request(0, 'manifest.json')).status, 200);
    finish.resolve();
    const response = await pending;
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, 'PROFILE_CHANGED');
    assert.deepEqual(disposed, ['']);
  } finally { finish.resolve(); }
});

test('disconnect retains the real shared-work tail and bounds admission without allocating rejected instances', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers(), aborted = Promise.withResolvers(), finish = Promise.withResolvers();
  const made = [], disposed = [];
  const f = await fixture(t, {
    config: { workMaxConcurrent: 1, workMaxQueued: 0 },
    addonFactory: (config, shared) => {
      made.push(config.elysiumKey);
      const addon = mockedAddon(config, shared, { search: async () => {
        currentSignal().addEventListener('abort', () => aborted.resolve(), { once: true });
        entered.resolve(); await finish.promise; return [];
      } });
      const dispose = addon.dispose;
      addon.dispose = () => { disposed.push(config.elysiumKey); dispose(); };
      return addon;
    },
  });
  const controller = new AbortController();
  const pending = f.request(0, 'stream/movie/tt1234567.json', { signal: controller.signal });
  const rejected = assert.rejects(pending, error => error.name === 'AbortError');
  await entered.promise;
  try {
    controller.abort();
    await rejected;
    await aborted.promise;
    assert.equal(f.runtime.work.active, 1);
    assert.equal((await f.request(1, 'stream/movie/tt1234567.json')).status, 503);
    assert.deepEqual(made, ['els_pool_a_key']);
    assert.equal((await f.request(1, 'manifest.json')).status, 200);
    assert.equal((await f.request(2, 'manifest.json')).status, 200);
    assert.equal((await f.request(0, 'manifest.json')).status, 200);
    assert.equal(made.filter(key => key === 'els_pool_a_key').length, 1);
    assert.ok(!disposed.includes('els_pool_a_key'));
  } finally { finish.resolve(); }
});

test('revoking a queued profile prevents instance allocation and upstream playback when its slot opens', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers(), queued = Promise.withResolvers(), finish = Promise.withResolvers();
  const made = [];
  const runtime = createRuntime({ workMaxConcurrent: 1, workMaxQueued: 1 });
  const acquire = runtime.work.acquire.bind(runtime.work);
  runtime.work.acquire = signal => {
    const result = acquire(signal);
    if (runtime.work.queue.length) queued.resolve();
    return result;
  };
  const f = await fixture(t, { runtime, addonFactory: (config, shared) => {
    made.push(config.elysiumKey);
    return mockedAddon(config, shared, { resolve: async () => {
      entered.resolve(); await finish.promise;
      return { url: 'https://cdn.example/video.mkv', filename: 'Movie.mkv' };
    } });
  } });
  const first = f.request(0, 'play/alldebrid/1');
  await entered.promise;
  const second = f.request(1, 'play/alldebrid/1');
  await queued.promise;
  try {
    assert.deepEqual(made, ['els_pool_a_key']);
    f.store.rotate(f.profiles[1].uuid, f.profiles[1].revision);
    finish.resolve();
    assert.equal((await first).status, 302);
    assert.equal((await second).status, 404);
    assert.deepEqual(made, ['els_pool_a_key']);
  } finally { finish.resolve(); }
});

test('a cached search does not wait for unrelated playback from the same profile', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const f = await fixture(t, { addonFactory: (config, shared) => mockedAddon(config, shared, {
    resolve: async () => { entered.resolve(); await finish.promise; return { url: 'https://cdn.example/video.mkv', filename: 'Movie.mkv' }; },
  }) });
  assert.equal((await f.request(0, 'stream/movie/tt1234567.json')).status, 200);
  const playback = f.request(0, 'play/alldebrid/1');
  await entered.promise;
  try {
    assert.equal((await f.request(0, 'stream/movie/tt1234567.json')).status, 200);
  } finally { finish.resolve(); }
  assert.equal((await playback).status, 302);
});
