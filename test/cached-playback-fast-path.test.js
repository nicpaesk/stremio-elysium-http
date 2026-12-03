import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import { createAddon } from '../src/addon.js';
import { createRuntime } from '../src/runtime.js';
import { createServer } from '../src/server.js';
import { PlaybackLinkCache } from '../src/playback-cache.js';
import { ScopedCache } from '../src/scoped-cache.js';
import { AddonError } from '../src/errors.js';

const directUrl = 'https://c-2.1fichier.com/mockcachedplayback';
const providerUrl = 'https://media.example/movie.mkv';
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

async function fixture(t, { mode = 'multi', kind = 'direct', config: overrides = {} } = {}) {
  let now = 0;
  const config = {
    mode, publicBaseUrl: 'http://localhost:7000', addonToken: 'a'.repeat(43),
    elysiumKey: 'els_test_fast_path', debridProvider: kind === 'direct' ? 'none' : 'alldebrid',
    ...(kind === 'provider' ? { debridKey: 'fast-path-provider-key' } : {}),
    maxStreams: 30, playbackCacheMode: 'reuse', cacheTtl: { playback: 1 },
    workMaxConcurrent: 1, workMaxQueued: 1, profileMaxConcurrent: 4,
    trustedProxyHops: 0, ...overrides,
  };
  const runtime = createRuntime(config);
  const calls = { downloads: 0, details: 0, provider: 0, probes: 0, play: 0, searches: 0 };
  runtime.lookupCache = new ScopedCache({ budget: runtime.cacheBudget, now: () => now });
  runtime.playbackLinkCache = new PlaybackLinkCache({ budget: runtime.cacheBudget, now: () => now, checkLink: async () => {
    calls.probes++; return 200;
  } });
  const entered = deferred(), waiting = deferred();
  const makeAddon = (settings, shared) => {
    const addon = createAddon(settings, { ...shared, now: () => now,
      elysium: {
        hosterLink: async () => { calls.downloads++; return kind === 'direct' ? directUrl : 'https://1fichier.com/?mocksource'; },
        get: async () => { calls.details++; return { id: 10, title: { type: 'movie' }, file_name: 'Movie.mkv' }; },
      },
      debrid: { resolve: async () => { calls.provider++; return { url: providerUrl, filename: 'Movie.mkv' }; } },
    });
    return { ...addon,
      play: async (...args) => { calls.play++; return addon.play(...args); },
      streams: async () => {
        calls.searches++; entered.resolve(); await waiting.promise;
        return { streams: [] };
      },
    };
  };
  const profile = { uuid: randomUUID(), revision: 1, installToken: config.addonToken, settings: config };
  const server = createServer(config, mode === 'single' ? {
    runtime, logger: { error() {} }, addon: makeAddon(config, {
      lookupCache: runtime.lookupCache, playbackLinkCache: runtime.playbackLinkCache,
    }),
  } : {
    runtime, now: () => now, logger: { error() {} }, addonFactory: makeAddon,
    store: { getByInstall: token => {
      if (token !== profile.installToken) throw new AddonError('PROFILE_NOT_FOUND', 'Profile not found.', 404);
      return profile;
    } },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  config.publicBaseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    waiting.resolve();
    await new Promise(resolve => server.close(resolve));
    runtime.lookupCache.clear();
    runtime.playbackLinkCache.clear();
  });
  const request = (path, options = {}) => fetch(config.publicBaseUrl + path, { redirect: 'manual', ...options });
  const base = `/${config.addonToken}`;
  const playPath = `${base}/play/${config.debridProvider}/10`;
  const saturate = async () => {
    const first = request(`${base}/stream/movie/tt0000001.json`);
    await entered.promise;
    const second = request(`${base}/stream/movie/tt0000002.json`);
    for (let attempt = 0; attempt < 100 && runtime.work.queue.length !== 1; attempt++) await tick();
    assert.equal(runtime.work.active, 1);
    assert.equal(runtime.work.queue.length, 1);
    return async () => {
      waiting.resolve();
      assert.deepEqual((await Promise.all([first, second])).map(response => response.status), [200, 200]);
    };
  };
  return { request, playPath, base, config, calls, runtime, saturate, advance: ms => { now += ms; } };
}

for (const mode of ['single', 'multi']) {
  for (const kind of ['direct', 'provider']) {
    test(`${mode}: fresh ${kind} playback bypasses saturated work while due links and invalid access do not`, { timeout: 10000 }, async t => {
      const f = await fixture(t, { mode, kind });
      const expected = kind === 'direct' ? directUrl : providerUrl;
      const warmed = await f.request(f.playPath);
      assert.equal(warmed.status, 302);
      assert.equal(warmed.headers.get('location'), expected);
      const release = await f.saturate();
      const before = { ...f.calls };
      try {
        const cached = await f.request(f.playPath, { headers: { Range: 'bytes=1000000-' } });
        assert.equal(cached.status, 302);
        assert.equal(cached.headers.get('location'), expected);
        assert.equal(cached.headers.get('cache-control'), 'private, no-store');
        assert.deepEqual(f.calls, before, 'A cache hit must not invoke play, probe or any upstream operation');
        assert.equal(f.runtime.work.active, 1);
        assert.equal(f.runtime.work.queue.length, 1);
        assert.equal((await f.request(`/wrong-token/play/${f.config.debridProvider}/10`)).status, 404);
        const wrongProvider = f.config.debridProvider === 'none' ? 'alldebrid' : 'none';
        assert.equal((await f.request(`${f.base}/play/${wrongProvider}/10`)).status, 404);

        f.advance(kind === 'direct' ? 60000 : 1000);
        const expired = await f.request(f.playPath);
        assert.equal(expired.status, 503);
        assert.equal((await expired.json()).error.code, 'SERVER_BUSY');
        assert.deepEqual(f.calls, before, 'Due work must pass admission before probing or generating a link');
      } finally { await release(); }
    });
  }
}

test('hosted cached playback continues to obey both profile and IP request limits', async t => {
  for (const guard of ['profileRequestsPerMinute', 'ipRequestsPerMinute']) await t.test(guard, async t => {
    const f = await fixture(t, { config: { [guard]: 2 } });
    assert.equal((await f.request(f.playPath)).status, 302);
    assert.equal((await f.request(f.playPath)).status, 302);
    assert.equal(f.calls.play, 1);
    const limited = await f.request(f.playPath);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal(limited.headers.get('location'), null);
    assert.equal(f.calls.play, 1);
    assert.equal(f.calls.downloads, 1);
    assert.equal(f.calls.probes, 0);
  });
});
