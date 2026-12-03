import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAddon } from '../src/addon.js';
import { loadConfig } from '../src/config.js';
import { PlaybackLinkCache } from '../src/playback-cache.js';
import { ScopedCache } from '../src/scoped-cache.js';
import { checkDirectLink } from '../src/playback-probe.js';
import { ProfileStore, validateProfile } from '../src/profiles.js';
import { createRuntime } from '../src/runtime.js';
import { createServer } from '../src/server.js';

const movie = { id: 1, title: 'Movie', type: 'movie', tmdb_id: 42 };
const release = { id: 10, title: movie, file_name: 'Movie.1080p.mkv', quality: '1080p' };
const canonical = 'https://1fichier.com/?mocksharedfile';
const passwordHash = `scrypt-v1$${Buffer.alloc(16, 1).toString('base64url')}$${Buffer.alloc(32, 2).toString('base64url')}`;
const singleEnv = { APP_MODE: 'single', ELYSIUM_API_KEY: 'els_mock_single', ADDON_TOKEN: 'a'.repeat(43) };
const hostedEnv = { APP_MODE: 'multi', CONFIG_ENCRYPTION_KEY: 'b'.repeat(64) };

// Every upstream response, DNS lookup, and media HEAD is simulated. The only
// actual sockets used by this file connect to its own ephemeral HTTP server.
function upstreamFixture() {
  let time = 0;
  const calls = { downloads: 0, details: 0, providers: 0, probes: 0, searches: 0 };
  const state = { status: 200, shareLink: false };
  const now = () => time;
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    assert.equal(options.redirect, 'manual');
    if (url.hostname === 'v3-cinemeta.strem.io') {
      assert.equal(url.pathname, '/meta/movie/tt0133093.json');
      return Response.json({ meta: { id: 'tt0133093', type: 'movie', name: 'Movie', moviedb_id: 42 } });
    }
    assert.equal(url.origin, 'https://elysium-les5zamis.com');
    assert.match(options.headers.Authorization, /^Bearer els_mock_/);
    if (url.pathname === '/api/v1/titles') {
      calls.searches++;
      return Response.json({ data: [movie], meta: { last_page: 1 } });
    }
    if (url.pathname === '/api/v1/ddls') return Response.json({ data: [release], meta: { last_page: 1 } });
    if (/^\/api\/v1\/ddls\/(10|11)\/download$/.test(url.pathname)) {
      calls.downloads++;
      const location = state.shareLink || url.pathname.includes('/11/') ? canonical
        : `https://c-2.1fichier.com/mockasset${calls.downloads}`;
      return new Response(null, { status: 302, headers: { Location: location } });
    }
    assert.equal(url.pathname, '/api/v1/ddls/10', 'Unexpected upstream API request');
    calls.details++;
    return Response.json(release);
  };
  const checkLink = url => checkDirectLink(url, {
    resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    requestImpl: (_url, options, onResponse) => {
      calls.probes++;
      assert.equal(options.method, 'HEAD');
      assert.deepEqual(options.headers, { Accept: '*/*' }, 'A media probe must not forward account credentials or Range');
      const request = new EventEmitter();
      request.destroy = () => {};
      request.end = () => queueMicrotask(() => {
        const response = new EventEmitter();
        response.statusCode = state.status;
        response.destroy = () => {};
        onResponse(response);
      });
      return request;
    },
  });
  const debrid = { resolve: async link => {
    assert.equal(link, canonical);
    calls.providers++;
    // A provider can return the same host shape as an Elysium direct link.
    // Its origin alone must not opt it into indefinite retention.
    return { url: `https://a-16.1fichier.com/mockprovider${calls.providers}`, filename: 'Movie.mkv' };
  } };
  return { calls, state, now, fetchImpl, checkLink, debrid, advance: ms => { time += ms; } };
}

async function hostedFixture(t, settings = [{}], { capacity = 100 } = {}) {
  const upstream = upstreamFixture();
  const dataDir = mkdtempSync(join(tmpdir(), 'elysium-playback-reuse-'));
  const config = { ...loadConfig(hostedEnv), dataDir, profileCacheMaxEntries: capacity };
  const store = new ProfileStore({ ...config, now: upstream.now });
  const profiles = settings.map((value, index) => store.create(validateProfile({
    elysiumKey: `els_mock_account_${index}`, debridProvider: 'none', playbackCacheMode: 'reuse', ...value,
  }), passwordHash));
  const runtime = createRuntime(config);
  runtime.lookupCache = new ScopedCache({ now: upstream.now, budget: runtime.cacheBudget });
  runtime.playbackLinkCache = new PlaybackLinkCache({
    now: upstream.now, budget: runtime.cacheBudget, checkIntervalMs: 60000, checkLink: upstream.checkLink,
  });
  const instances = new Map(), disposed = new Map(), logs = [];
  const server = createServer(config, {
    runtime, store, now: upstream.now, logger: { error: message => logs.push(message) },
    verifyProfile: async () => {},
    addonFactory: (value, shared) => {
      instances.set(value.addonToken, (instances.get(value.addonToken) || 0) + 1);
      const addon = createAddon(value, { ...shared, fetchImpl: upstream.fetchImpl, debrid: upstream.debrid, now: upstream.now });
      const dispose = addon.dispose;
      addon.dispose = () => {
        disposed.set(value.addonToken, (disposed.get(value.addonToken) || 0) + 1);
        dispose();
      };
      return addon;
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  config.publicBaseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    runtime.playbackLinkCache.clear();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
    assert.deepEqual(logs, []);
  });
  const request = (path, options = {}) => fetch(config.publicBaseUrl + path, { redirect: 'manual', ...options });
  const path = (index, suffix) => `/${profiles[index].installToken}/${suffix}`;
  const play = async (index = 0, id = 10, offset = 0) => {
    const response = await request(path(index, `play/${profiles[index].settings.debridProvider}/${id}`), {
      headers: { Range: `bytes=${offset}-` },
    });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(await response.text(), '');
    return response.headers.get('location');
  };
  const save = async (index, patch) => {
    const previous = profiles[index];
    const session = store.issueSession(previous.uuid, previous.authVersion);
    const response = await request('/api/profiles', {
      method: 'PATCH', headers: { Origin: config.publicBaseUrl, 'Content-Type': 'application/json', Cookie: `elysium_session=${session.token}` },
      body: JSON.stringify({ uuid: previous.uuid, revision: previous.revision, ...patch }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.revision, previous.revision + 1);
    profiles[index] = store.getByUuid(previous.uuid);
    assert.equal(profiles[index].installToken, previous.installToken);
  };
  return { ...upstream, profiles, runtime, store, request, path, play, save, instances, disposed };
}

test('hosted listing and HEAD do not generate downloads; repeated seeks reuse a checked direct link beyond 60 seconds', async t => {
  const f = await hostedFixture(t);
  const listing = await f.request(f.path(0, 'stream/movie/tt0133093.json'));
  assert.equal(listing.status, 200);
  assert.equal((await listing.json()).streams.length, 1);
  for (const suffix of ['stream/movie/tt0133093.json', 'play/none/10']) {
    const response = await f.request(f.path(0, suffix), { method: 'HEAD' });
    assert.equal(response.status, 200);
  }
  assert.equal(f.calls.downloads, 0);
  assert.equal(f.calls.probes, 0);
  const first = await f.play();
  for (let seek = 1; seek < 20; seek++) assert.equal(await f.play(0, 10, seek * 1024), first);
  assert.equal(f.calls.downloads, 1);
  assert.equal(f.calls.probes, 0);
  f.advance(61000);
  for (let seek = 0; seek < 20; seek++) assert.equal(await f.play(0, 10, seek * 2048), first);
  assert.equal(f.calls.downloads, 1);
  assert.equal(f.calls.details, 1);
  assert.equal(f.calls.probes, 1, 'Only the first seek after the check interval probes the retained link');

  f.state.status = 410;
  f.advance(61000);
  const replacements = await Promise.all(Array.from({ length: 4 }, (_, seek) => f.play(0, 10, seek * 4096)));
  assert.notEqual(replacements[0], first);
  assert.ok(replacements.every(url => url === replacements[0]));
  for (let seek = 0; seek < 20; seek++) assert.equal(await f.play(0, 10, seek * 4096), replacements[0]);
  assert.equal(f.calls.downloads, 2, 'An unavailable retained link is regenerated once across concurrent and sequential seeks');
  assert.equal(f.calls.details, 2);
  assert.equal(f.calls.probes, 2);
  assert.equal(f.calls.providers, 0);
});

test('shared direct-link retention survives eviction of a hosted add-on instance at capacity one', async t => {
  const f = await hostedFixture(t, [{}, {}], { capacity: 1 });
  const first = await f.play(0);
  await f.play(1);
  assert.equal(f.disposed.get(f.profiles[0].installToken), 1, 'The first add-on instance really was disposed');
  f.advance(61000);
  assert.equal(await f.play(0), first);
  assert.equal(f.instances.get(f.profiles[0].installToken), 2);
  assert.equal(f.calls.downloads, 2, 'Recreating an instance must reuse its global direct-link entry');
  assert.equal(f.calls.probes, 1);
});

test('hosted installations sharing an account stay isolated while unrelated edits retain direct playback', async t => {
  const f = await hostedFixture(t, [{ elysiumKey: 'els_mock_shared' }, { elysiumKey: 'els_mock_shared' }]);
  const first = await f.play(0), second = await f.play(1);
  assert.notEqual(first, second, 'Separate installation tokens must not share retained download links');
  await f.save(0, { language: 'French' });
  const edited = await f.play(0);
  assert.equal(edited, first, 'A language edit must not regenerate an unchanged direct playback link');
  assert.equal(await f.play(1), second);
  assert.equal(f.calls.downloads, 2);
  assert.equal(f.calls.probes, 0);
});

test('direct cache scope separates Elysium accounts, installation tokens and releases but ignores unrelated revisions and provider keys', async t => {
  const f = upstreamFixture();
  const cache = new PlaybackLinkCache({ now: f.now, checkLink: f.checkLink });
  // A legacy profile with the historical 60-second default has no saved mode.
  const base = { ...loadConfig(singleEnv), playbackCacheMode: undefined,
    debridProvider: 'alldebrid', debridKey: 'mock_provider_key', playbackCacheRevision: 1 };
  const make = changes => createAddon({ ...base, ...changes }, {
    playbackLinkCache: cache, fetchImpl: f.fetchImpl, debrid: f.debrid, now: f.now,
  });
  t.after(() => cache.clear());
  const original = make();
  const first = await original.play('10');
  original.dispose();
  f.advance(61000);
  const equivalent = make();
  assert.equal(await equivalent.play('10'), first);
  equivalent.dispose();
  assert.equal(f.calls.downloads, 1);
  for (const change of [{ debridKey: 'mock_other_provider_key' }, { playbackCacheRevision: 2 }]) {
    const addon = make(change);
    assert.equal(await addon.play('10'), first);
    addon.dispose();
  }
  assert.equal(f.calls.downloads, 1);
  for (const change of [{ addonToken: 'b'.repeat(43) }, { elysiumKey: 'els_mock_different' }]) {
    const addon = make(change);
    assert.notEqual(await addon.play('10'), first);
    addon.dispose();
  }
  assert.equal(f.calls.downloads, 3);
  const differentRelease = make();
  assert.notEqual(await differentRelease.play('11'), first);
  assert.equal(f.calls.downloads, 4);
  assert.equal(f.calls.providers, 1);
  differentRelease.dispose();
});

test('fixed-duration mode and legacy custom durations still regenerate at their configured TTL', async t => {
  for (const settings of [
    { playbackCacheMode: 'ttl', cacheTtl: { playback: 60 } },
    { playbackCacheMode: undefined, cacheTtl: { playback: 90 } },
  ]) await t.test(settings.playbackCacheMode || 'legacy custom TTL', async t => {
    const f = await hostedFixture(t, [settings]);
    const first = await f.play();
    f.advance(settings.cacheTtl.playback * 1000 - 1);
    assert.equal(await f.play(), first);
    f.advance(1);
    assert.notEqual(await f.play(), first);
    assert.equal(f.calls.downloads, 2);
    assert.equal(f.calls.probes, 0, 'Timed caching does not probe direct URLs');
  });
});

test('an expired Elysium direct link can become a provider link without inheriting direct retention', async t => {
  const f = await hostedFixture(t, [{ debridProvider: 'alldebrid', debridKey: 'mock_provider_key' }]);
  const direct = await f.play();
  f.state.status = 410;
  f.state.shareLink = true;
  f.advance(61000);
  const providerLink = await f.play();
  assert.notEqual(providerLink, direct);
  assert.equal(f.calls.downloads, 2);
  assert.equal(f.calls.providers, 1);
  assert.equal(f.calls.probes, 1);
  f.advance(59000);
  assert.equal(await f.play(), providerLink);
  f.advance(1000);
  assert.notEqual(await f.play(), providerLink);
  assert.equal(f.calls.providers, 2, 'Provider links keep their fixed TTL, even on a 1Fichier download host');
  assert.equal(f.calls.downloads, 2, 'The canonical source link still uses its separate hoster cache');
  assert.equal(f.calls.probes, 1, 'Provider URLs are never checked by the Elysium direct-link cache');
});

test('single-account environment defaults to reuse and supports explicit or legacy fixed durations', () => {
  const defaults = loadConfig(singleEnv);
  assert.equal(defaults.playbackCacheMode, 'reuse');
  assert.equal(defaults.cacheTtl.playback, 60);
  assert.equal(loadConfig({ ...singleEnv, PLAYBACK_CACHE_TTL_SECONDS: '60' }).playbackCacheMode, 'reuse');
  for (const seconds of [0, 1, 120, 3600]) {
    const config = loadConfig({ ...singleEnv, PLAYBACK_CACHE_TTL_SECONDS: String(seconds) });
    assert.equal(config.playbackCacheMode, 'ttl');
    assert.equal(config.cacheTtl.playback, seconds);
  }
  assert.equal(loadConfig({ ...singleEnv, PLAYBACK_CACHE_MODE: 'ttl' }).playbackCacheMode, 'ttl');
  assert.equal(loadConfig({ ...singleEnv, PLAYBACK_CACHE_MODE: 'reuse', PLAYBACK_CACHE_TTL_SECONDS: '120' }).playbackCacheMode, 'reuse');
  for (const mode of ['invalid', 'Reuse', 'TTL', '0', ' ']) {
    assert.throws(() => loadConfig({ ...singleEnv, PLAYBACK_CACHE_MODE: mode }), { code: 'INVALID_CONFIG', status: 400 });
  }
  for (const seconds of ['-1', '3601', '1.5', 'Infinity', 'NaN', 'invalid']) {
    assert.throws(() => loadConfig({ ...singleEnv, PLAYBACK_CACHE_TTL_SECONDS: seconds }), { code: 'INVALID_CONFIG', status: 400 });
  }
});

test('global retained-link capacity and probe interval validate their operator bounds in both hosting modes', () => {
  for (const env of [singleEnv, hostedEnv]) {
    const defaults = loadConfig(env);
    assert.equal(defaults.playbackLinkCacheMaxEntries, 10000);
    assert.equal(defaults.playbackLinkCheckIntervalSeconds, 60);
    for (const capacity of [0, 1, 100000]) {
      assert.equal(loadConfig({ ...env, PLAYBACK_LINK_CACHE_MAX_ENTRIES: String(capacity) }).playbackLinkCacheMaxEntries, capacity);
    }
    for (const interval of [10, 60, 3600]) {
      assert.equal(loadConfig({ ...env, PLAYBACK_LINK_CHECK_INTERVAL_SECONDS: String(interval) }).playbackLinkCheckIntervalSeconds, interval);
    }
    for (const value of ['-1', '100001', '1.5', 'Infinity', 'invalid']) {
      assert.throws(() => loadConfig({ ...env, PLAYBACK_LINK_CACHE_MAX_ENTRIES: value }), /PLAYBACK_LINK_CACHE_MAX_ENTRIES/);
    }
    for (const value of ['0', '9', '3601', '10.5', 'Infinity', 'invalid']) {
      assert.throws(() => loadConfig({ ...env, PLAYBACK_LINK_CHECK_INTERVAL_SECONDS: value }), /PLAYBACK_LINK_CHECK_INTERVAL_SECONDS/);
    }
  }
});
