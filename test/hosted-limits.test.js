import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { createHostedServer } from '../src/hosted-server.js';
import { ProfileStore } from '../src/profiles.js';
import { hashPassword } from '../src/passwords.js';
import { RateLimit } from '../src/limits.js';
import { createRuntime } from '../src/runtime.js';
import { abortableWait, currentSignal } from '../src/work.js';

const password = 'hosted-limits-test-password';
const passwordHash = await hashPassword(password);
const settings = { elysiumKey: 'els_limits_test_key', debridKey: 'limits_provider_key', debridProvider: 'alldebrid', language: '', maxStreams: 30 };

async function fixture(t, { config: overrides = {}, ...options } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'elysium-limits-'));
  const config = { mode: 'multi', encryptionKey: 'b3'.repeat(32), dataDir, maxProfiles: 10, trustedProxyHops: 1, ...overrides };
  const store = new ProfileStore(config);
  const profiles = [store.create(settings, passwordHash), store.create({ ...settings, elysiumKey: 'els_limits_second_key' }, passwordHash)];
  const cookies = profiles.map(profile => `elysium_session=${store.issueSession(profile.uuid, profile.authVersion, {}).token}`);
  const server = createHostedServer(config, {
    store, logger: { error() {} }, verifyProfile: async () => {},
    addonFactory: () => ({ manifest: { id: 'test' }, streams: async () => ({ streams: [] }), play: async () => 'https://cdn.example/video.mkv' }),
    ...options,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  config.publicBaseUrl = origin;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const request = (path, { ip = '192.0.2.1', cookie, body, method = body === undefined ? 'GET' : 'POST', ...extra } = {}) => fetch(`${origin}${path}`, {
    method, redirect: 'manual', headers: {
      'X-Forwarded-For': ip, ...(cookie ? { Cookie: cookie } : {}),
      ...(body === undefined ? {} : { Origin: origin, 'Content-Type': 'application/json' }),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...extra,
  });
  const manifest = (index, extra) => request(`/${profiles[index].installToken}/manifest.json`, extra);
  const session = (index, extra) => request('/api/session', { cookie: cookies[index], body: { uuid: profiles[index].uuid }, ...extra });
  return { config, profiles, cookies, store, server, origin, request, manifest, session };
}

test('rate-limit Retry-After reports seconds until this window can admit work', () => {
  let now = 1000;
  const limit = new RateLimit(1, 60000, { now: () => now, maxKeys: 1 });
  limit.take('one');
  assert.throws(() => limit.take('one'), error => error.status === 429 && error.retryAfter === 60);
  now += 1100;
  assert.throws(() => limit.take('one'), error => error.retryAfter === 59);
  assert.throws(() => limit.take('two'), error => error.retryAfter === 59);
  now = 61000;
  assert.doesNotThrow(() => limit.take('two'));
});

test('concurrent profiles behind one IP have independent read allowances across IPs and token rotations', async t => {
  const f = await fixture(t, { config: { profileRequestsPerMinute: 3 } });
  const results = await Promise.all([f.manifest(0), f.manifest(0), f.manifest(1), f.manifest(0), f.manifest(1)]);
  assert.deepEqual(results.map(result => result.status), [200, 200, 200, 200, 200]);
  const limited = await f.manifest(0, { ip: '192.0.2.2' });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0 && Number(limited.headers.get('retry-after')) <= 60);
  assert.equal((await f.manifest(1)).status, 200);
  const rotated = f.store.rotate(f.profiles[0].uuid, f.profiles[0].revision);
  assert.equal((await f.request(`/${rotated.installToken}/manifest.json`)).status, 429);
});

test('coarse IP guard runs before private-token lookup, while public health stays available', async t => {
  const f = await fixture(t, { config: { ipRequestsPerMinute: 2 } });
  const getByInstall = f.store.getByInstall.bind(f.store);
  let lookups = 0;
  f.store.getByInstall = token => { lookups++; return getByInstall(token); };
  assert.equal((await f.request('/bad-token/manifest.json')).status, 404);
  assert.equal((await f.request('/another-bad-token/manifest.json')).status, 404);
  assert.equal((await f.manifest(0)).status, 429);
  assert.equal(lookups, 2);
  assert.equal((await f.request('/health')).status, 200);
  assert.equal((await f.manifest(0, { ip: '192.0.2.2' })).status, 200);
});

test('authenticated management allowances are per profile for simultaneous shared-IP sessions', async t => {
  const f = await fixture(t);
  const results = await Promise.all(Array.from({ length: 60 }, () => Promise.all([f.session(0), f.session(1)])));
  assert.ok(results.flat().every(response => response.status === 200));
  const limited = await f.session(0, { ip: '192.0.2.2' });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0 && Number(limited.headers.get('retry-after')) <= 600);
  assert.equal((await f.session(1)).status, 429);
});

test('failed authentication cannot exhaust the victim profile or block an authenticated neighbor', async t => {
  const f = await fixture(t);
  const invalid = await Promise.all(Array.from({ length: 60 }, () => f.session(0, { cookie: 'elysium_session=invalid' })));
  assert.ok(invalid.every(response => response.status === 401));
  assert.equal((await f.session(0, { cookie: 'elysium_session=invalid' })).status, 429);
  const beforeBody = await new Promise((resolve, reject) => {
    const request = http.request(`${f.origin}/api/session`, {
      method: 'POST', headers: { Origin: f.origin, 'Content-Type': 'application/json', 'Content-Length': '1024', 'X-Forwarded-For': '192.0.2.1' },
    }, response => {
      response.resume();
      response.on('end', () => { resolve(response.statusCode); request.destroy(); });
    });
    request.on('error', reject);
    request.setTimeout(1000, () => request.destroy(new Error('Rate limiting waited for an unauthenticated body')));
    request.flushHeaders(); // Deliberately never send the promised body.
  });
  assert.equal(beforeBody, 429);
  assert.equal((await f.session(0)).status, 200);
  assert.equal((await f.session(1)).status, 200);
  assert.equal((await f.request('/api/logout', { ip: '192.0.2.2', body: {} })).status, 200);
});

test('exhausting unauthenticated login attempts does not block an authenticated password-confirmed action', async t => {
  const f = await fixture(t);
  const attempts = [];
  for (let attempt = 0; attempt < 30; attempt++) attempts.push(await f.request('/api/login', { body: { uuid: f.profiles[0].uuid, password: 'wrong-password' } }));
  assert.ok(attempts.every(response => [401, 429].includes(response.status)));
  assert.equal((await f.request('/api/login', { body: { uuid: f.profiles[0].uuid, password } })).status, 429);
  const rotate = await f.request('/api/profiles/rotate', { cookie: f.cookies[0], body: { uuid: f.profiles[0].uuid, revision: f.profiles[0].revision, currentPassword: password } });
  assert.equal(rotate.status, 200);
});

test('one runtime is shared with profile add-ons and wraps only actual search, playback and verification work', async t => {
  const calls = [], dependencies = [], disposed = [];
  const runtime = {
    cacheBudget: {}, jobRegistry: {}, oneFichierState: {},
    async run(req, res, kind, work, scope) { calls.push({ kind, scope, method: req.method }); assert.equal(res.writableEnded, false); return work(); },
  };
  const f = await fixture(t, {
    runtime,
    addonFactory: (config, shared) => {
      dependencies.push(shared);
      return { manifest: { id: 'test' }, streams: async () => ({ streams: [] }), play: async () => 'https://cdn.example/video.mkv', dispose: () => disposed.push(config.addonToken) };
    },
  });
  const base = `/${f.profiles[0].installToken}`;
  assert.equal((await f.request(`${base}/manifest.json`)).status, 200);
  assert.equal((await f.request(`${base}/stream/movie/tt1234567.json`, { method: 'HEAD' })).status, 200);
  assert.equal((await f.request(`${base}/play/alldebrid/1`, { method: 'HEAD' })).status, 200);
  assert.equal(calls.length, 0);
  assert.equal((await f.request(`${base}/stream/movie/tt1234567.json`)).status, 200);
  assert.equal((await f.request(`${base}/play/alldebrid/1`)).status, 302);
  const preferences = await f.request('/api/profiles', { method: 'PATCH', cookie: f.cookies[0], body: {
    uuid: f.profiles[0].uuid, revision: f.profiles[0].revision, language: 'French',
  } });
  assert.equal(preferences.status, 200);
  const edited = await preferences.json();
  assert.deepEqual(calls.map(call => call.kind), ['search', 'play'], 'Unrelated preferences must not consume verification work');
  const unchanged = await f.request('/api/profiles', { method: 'PATCH', cookie: f.cookies[0], body: {
    uuid: edited.uuid, revision: edited.revision, language: 'French',
  } });
  assert.equal(unchanged.status, 200);
  assert.equal((await unchanged.json()).revision, edited.revision);
  assert.equal(calls.length, 2, 'A no-op save must not enter the runtime');
  assert.equal((await f.request('/api/profiles', { method: 'PATCH', cookie: f.cookies[0], body: {
    uuid: edited.uuid, revision: edited.revision, elysiumKey: 'els_limits_changed_key',
  } })).status, 200);
  assert.deepEqual(calls, ['search', 'play', 'verify'].map(kind => ({ kind, scope: f.profiles[0].uuid, method: kind === 'verify' ? 'PATCH' : 'GET' })));
  assert.equal(dependencies.length, 1);
  assert.deepEqual(dependencies[0], { cacheBudget: runtime.cacheBudget, jobRegistry: runtime.jobRegistry, state: runtime.oneFichierState });
  assert.deepEqual(disposed, [f.profiles[0].installToken]);
  assert.equal((await f.request('/api/profiles', { body: { ...settings, password } })).status, 201);
  assert.deepEqual(calls.at(-1), { kind: 'verify', scope: undefined, method: 'POST' });
});

test('one busy profile does not consume another profile’s active-request allowance', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const f = await fixture(t, {
    config: { profileMaxConcurrent: 1, workMaxConcurrent: 2 },
    addonFactory: config => ({
      manifest: { id: 'test' },
      streams: async () => {
        if (config.elysiumKey === settings.elysiumKey) { started.resolve(); await release.promise; }
        return { streams: [] };
      },
    }),
  });
  const path = index => `/${f.profiles[index].installToken}/stream/movie/tt1234567.json`;
  const first = f.request(path(0));
  await started.promise;
  try {
    const [same, other] = await Promise.all([f.request(path(0)), f.request(path(1))]);
    assert.equal(same.status, 503);
    assert.equal((await same.json()).error.code, 'PROFILE_BUSY');
    assert.equal(other.status, 200);
  } finally { release.resolve(); }
  assert.equal((await first).status, 200);
  assert.equal((await f.request(path(0))).status, 200);
});

test('the dedicated verification cap remains bounded even when the process admits more work', { timeout: 5000 }, async t => {
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  let verifying = 0;
  const f = await fixture(t, {
    config: { profileMaxConcurrent: 30, workMaxConcurrent: 64 },
    verifyProfile: async changed => {
      assert.equal(changed.elysiumKey, 'els_limits_changed_key');
      if (++verifying === 20) ready.resolve();
      await release.promise;
    },
  });
  const patch = () => f.request('/api/profiles', { method: 'PATCH', cookie: f.cookies[0], body: {
    uuid: f.profiles[0].uuid, revision: f.profiles[0].revision, elysiumKey: 'els_limits_changed_key',
  } });
  const pending = Array.from({ length: 20 }, patch);
  await ready.promise;
  try {
    const excess = await patch();
    assert.equal(excess.status, 503);
    assert.equal((await excess.json()).error.code, 'SERVER_BUSY');
    assert.equal(verifying, 20);
  } finally { release.resolve(); }
  const responses = await Promise.all(pending);
  assert.equal(responses.filter(response => response.status === 200).length, 1);
  assert.equal(responses.filter(response => response.status === 409).length, 19);
});

test('search, playback and verification deadlines abort upstream work without a stale redirect or settings commit', { timeout: 5000 }, async t => {
  const signals = [];
  const slowWork = async () => { signals.push(currentSignal()); await abortableWait(60000); };
  const f = await fixture(t, {
    config: { searchTimeoutMs: 30, playTimeoutMs: 30, verifyTimeoutMs: 30 },
    verifyProfile: slowWork,
    addonFactory: () => ({ manifest: { id: 'test' }, streams: slowWork, play: slowWork }),
  });
  const base = `/${f.profiles[0].installToken}`;
  for (const [path, extra] of [
    [`${base}/stream/movie/tt1234567.json`, {}],
    [`${base}/play/alldebrid/1`, {}],
    ['/api/profiles', { method: 'PATCH', cookie: f.cookies[0], body: {
      uuid: f.profiles[0].uuid, revision: f.profiles[0].revision, debridKey: 'limits_changed_provider_key',
    } }],
  ]) {
    const response = await f.request(path, extra);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('location'), null);
    assert.equal((await response.json()).error.code, 'REQUEST_TIMEOUT');
  }
  assert.equal(signals.length, 3);
  assert.ok(signals.every(signal => signal.aborted));
  assert.equal(f.store.getByUuid(f.profiles[0].uuid).revision, f.profiles[0].revision);
  assert.equal(f.store.getByUuid(f.profiles[0].uuid).settings.debridKey, settings.debridKey);
});

test('a disconnected search aborts its upstream work and frees capacity for another profile', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers(), stopped = Promise.withResolvers();
  const runtime = createRuntime({ workMaxConcurrent: 1, workMaxQueued: 1, profileMaxConcurrent: 1 });
  let signal;
  const f = await fixture(t, {
    runtime,
    addonFactory: config => ({
      manifest: { id: 'test' },
      streams: async () => {
        if (config.elysiumKey !== settings.elysiumKey) return { streams: [] };
        signal = currentSignal();
        started.resolve();
        try { await abortableWait(60000); }
        finally { stopped.resolve(); }
      },
    }),
  });
  const controller = new AbortController();
  const first = f.request(`/${f.profiles[0].installToken}/stream/movie/tt1234567.json`, { signal: controller.signal });
  const rejection = assert.rejects(first, error => error.name === 'AbortError');
  await started.promise;
  controller.abort();
  await rejection;
  await stopped.promise;
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason.code, 'REQUEST_CANCELLED');
  assert.equal((await f.request(`/${f.profiles[1].installToken}/stream/movie/tt1234567.json`)).status, 200);
  assert.equal(runtime.work.active, 0);
});
