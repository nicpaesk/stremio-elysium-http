import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createAddon, cachedPlayback } from '../src/addon.js';
import { cacheScopes, clearProfileCaches } from '../src/cache-scopes.js';
import { ScopedCache } from '../src/scoped-cache.js';
import { PlaybackLinkCache } from '../src/playback-cache.js';
import { createHostedServer } from '../src/hosted-server.js';
import { createRuntime } from '../src/runtime.js';
import { AddonError } from '../src/errors.js';

const config = {
  addonToken: 'a'.repeat(43), publicBaseUrl: 'https://addon.example.org',
  elysiumKey: 'els_review_key', debridProvider: 'alldebrid', debridKey: 'review-old-provider-key',
  maxStreams: 30, playbackCacheMode: 'reuse',
};
const shared = () => ({ lookupCache: new ScopedCache(), playbackLinkCache: new PlaybackLinkCache({
  checkLink: () => assert.fail('Fresh direct links must not be probed'),
}) });

for (const replacement of [
  { debridProvider: 'realdebrid', debridKey: 'review-new-provider-key' },
  { debridProvider: 'alldebrid', debridKey: 'review-new-provider-key' },
]) {
  test(`a ${replacement.debridProvider === 'alldebrid' ? 'credential' : 'provider'} edit cannot join the previous account's pending playback`, { timeout: 5000 }, async () => {
    const runtime = shared(), next = { ...config, ...replacement };
    const entered = Promise.withResolvers(), finish = Promise.withResolvers();
    let oldCalls = 0, newCalls = 0;
    const elysium = { hosterLink: async () => 'https://1fichier.com/?reviewsource' };
    const old = createAddon(config, { ...runtime, elysium, debrid: { resolve: async () => {
      oldCalls++; entered.resolve(); await finish.promise;
      return { url: 'https://old-provider.example/video.mkv', filename: 'video.mkv' };
    } } });
    const first = old.play('1');
    await entered.promise;
    clearProfileCaches(runtime, config, { next });
    const current = createAddon(next, { ...runtime, elysium, debrid: { resolve: async () => {
      newCalls++;
      return { url: 'https://new-provider.example/video.mkv', filename: 'video.mkv' };
    } } });
    const second = current.play('1');
    try {
      await tick();
      assert.equal(newCalls, 1, 'Current requests must invoke the current provider without waiting for the old account');
    } finally { finish.resolve(); }
    assert.deepEqual(await Promise.all([first, second]), [
      'https://old-provider.example/video.mkv', 'https://new-provider.example/video.mkv',
    ]);
    assert.equal(oldCalls, 1);
    assert.equal(await current.play('1'), 'https://new-provider.example/video.mkv');
    assert.equal(newCalls, 1);
    old.dispose(); current.dispose(); runtime.lookupCache.clear(); runtime.playbackLinkCache.clear();
  });
}

test('completed direct links remain reusable after optional-provider edits', async () => {
  const runtime = shared(), next = { ...config, debridProvider: 'realdebrid', debridKey: 'review-new-provider-key' };
  let downloads = 0;
  const dependencies = { ...runtime, elysium: {
    hosterLink: async () => { downloads++; return 'https://a-123.1fichier.com/reviewdirect'; },
    get: async () => ({ id: 1, title: { type: 'movie' }, file_name: 'video.mkv' }),
  }, debrid: { resolve: () => assert.fail('Direct links must not invoke a provider') } };
  const old = createAddon(config, dependencies);
  const first = await old.play('1');
  clearProfileCaches(runtime, config, { next });
  const current = createAddon(next, dependencies);
  assert.equal(cacheScopes(config).direct, cacheScopes(next).direct);
  assert.notEqual(cacheScopes(config).playback, cacheScopes(next).playback);
  assert.equal(cachedPlayback(next, runtime, '1'), first);
  assert.equal(await current.play('1'), first);
  assert.equal(downloads, 1);
  old.dispose(); current.dispose(); runtime.lookupCache.clear(); runtime.playbackLinkCache.clear();
});

test('switching TTL to reuse regenerates an old timed direct link once without promoting it as fresh', async () => {
  let now = 0, downloads = 0;
  const runtime = {
    lookupCache: new ScopedCache({ now: () => now }),
    playbackLinkCache: new PlaybackLinkCache({ now: () => now,
      checkLink: () => assert.fail('A newly generated direct link must not be probed') }),
  };
  const previous = { ...config, playbackCacheMode: 'ttl', cacheTtl: { playback: 3600 } };
  const next = { ...previous, playbackCacheMode: 'reuse' };
  const dependencies = { ...runtime, now: () => now, elysium: {
    hosterLink: async () => `https://a-123.1fichier.com/direct${++downloads}`,
    get: async () => ({ id: 1, title: { type: 'movie' }, file_name: 'video.mkv' }),
  }, debrid: { resolve: () => assert.fail('Direct links must not invoke a provider') } };
  const old = createAddon(previous, dependencies);
  const previousUrl = await old.play('1');
  now = 30 * 60 * 1000;
  assert.equal(cachedPlayback(previous, runtime, '1'), previousUrl);
  clearProfileCaches(runtime, previous, { next });
  assert.equal(cachedPlayback(next, runtime, '1'), undefined,
    'Timed direct links must not bypass the reuse checking policy');
  const current = createAddon(next, dependencies);
  const results = await Promise.all(Array.from({ length: 20 }, () => current.play('1')));
  assert.equal(downloads, 2, 'The policy transition must generate exactly one replacement');
  assert.notEqual(results[0], previousUrl);
  assert.ok(results.every(url => url === results[0]));
  assert.equal(cachedPlayback(next, runtime, '1'), results[0]);
  assert.equal(await current.play('1'), results[0]);
  assert.equal(downloads, 2);
  old.dispose(); current.dispose(); runtime.lookupCache.clear(); runtime.playbackLinkCache.clear();
});

test('switching TTL to reuse preserves timed optional-provider links', async () => {
  let now = 0, downloads = 0, unlocks = 0;
  const runtime = {
    lookupCache: new ScopedCache({ now: () => now }),
    playbackLinkCache: new PlaybackLinkCache({ now: () => now,
      checkLink: () => assert.fail('Optional-provider links must not be probed') }),
  };
  const previous = { ...config, playbackCacheMode: 'ttl', cacheTtl: { playback: 3600 } };
  const next = { ...previous, playbackCacheMode: 'reuse' };
  const dependencies = { ...runtime, now: () => now,
    elysium: { hosterLink: async () => { downloads++; return 'https://1fichier.com/?reviewsource'; } },
    debrid: { resolve: async () => {
      unlocks++;
      return { url: 'https://provider.example/video.mkv', filename: 'video.mkv' };
    } },
  };
  const old = createAddon(previous, dependencies);
  const previousUrl = await old.play('1');
  now = 30 * 60 * 1000;
  clearProfileCaches(runtime, previous, { next });
  assert.equal(cachedPlayback(next, runtime, '1'), previousUrl);
  const current = createAddon(next, dependencies);
  assert.equal(await current.play('1'), previousUrl);
  assert.equal(downloads, 1);
  assert.equal(unlocks, 1);
  old.dispose(); current.dispose(); runtime.lookupCache.clear(); runtime.playbackLinkCache.clear();
});

test('scope clearing invalidates every producer without releasing their pending-work bounds early', async () => {
  const cache = new PlaybackLinkCache({ maxPending: 2 });
  const finish = Promise.withResolvers();
  const old = ['old-a', 'old-b'].map(producerScope => cache.load('direct', '1', async () => {
    await finish.promise;
    return { url: 'https://a-123.1fichier.com/oldlink', direct: true };
  }, { producerScope }));
  await tick();
  cache.clearScope('direct');
  await assert.rejects(cache.load('direct', '1', () => assert.fail('Pending bound must hold'), { producerScope: 'new' }), { code: 'PLAYBACK_CACHE_BUSY' });
  finish.resolve();
  await Promise.all(old);
  assert.equal(cache.peek('direct', '1'), undefined);
  const fresh = await cache.load('direct', '1', () => ({ url: 'https://a-123.1fichier.com/newlink', direct: true }), { producerScope: 'new' });
  assert.equal(cache.peek('direct', '1'), fresh);
});

test('a cleared playback scope cannot start a replacement factory after an old HEAD finishes', async () => {
  let now = 0, replacements = 0;
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  const cache = new PlaybackLinkCache({ now: () => now, checkLink: async () => {
    entered.resolve(); return finish.promise;
  } });
  await cache.load('direct', '1', () => ({ url: 'https://a-123.1fichier.com/oldlink', direct: true }));
  now = 60000;
  const old = cache.load('direct', '1', () => {
    replacements++;
    return { url: 'https://a-123.1fichier.com/obsolete', direct: true };
  });
  const rejected = assert.rejects(old, { code: 'PROFILE_CHANGED', status: 409 });
  await entered.promise;
  cache.clearScope('direct');
  const fresh = await cache.load('direct', '1', () => ({ url: 'https://a-123.1fichier.com/current', direct: true }));
  finish.resolve(404);
  await rejected;
  assert.equal(replacements, 0);
  assert.equal(cache.peek('direct', '1'), fresh);
});

test('clearing search while its title stage is pending prevents a later old release stage', { timeout: 5000 }, async t => {
  const settings = { ...config, debridProvider: 'none', debridKey: '', language: '' };
  const serverConfig = { mode: 'multi', publicBaseUrl: 'http://localhost:7000', trustedProxyHops: 0 };
  let profile = { uuid: 'b6c8bd81-f52a-4b6a-9b1d-8a38e31b6c24', revision: 1,
    installToken: settings.addonToken, settings, passwordHash: 'test-password-hash' };
  const changed = () => new AddonError('PROFILE_CHANGED', 'This configuration changed. Reload it and try again.', 409);
  const store = {
    getByInstall(token) { assert.equal(token, profile.installToken); return profile; },
    getBySession() { return profile; },
    getSessionIdentity() { return profile; },
    assertCurrent(token, expected) {
      assert.equal(token, profile.installToken);
      if (expected.revision !== profile.revision) throw changed();
    },
    bumpRevision(uuid, revision) {
      assert.equal(uuid, profile.uuid);
      if (revision !== profile.revision) throw changed();
      return profile = { ...profile, revision: revision + 1 };
    },
  };
  const runtime = createRuntime();
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  let releases = 0;
  const server = createHostedServer(serverConfig, { store, runtime, logger: { error() {} },
    addonFactory: (current, sharedOptions) => createAddon(current, { ...sharedOptions,
      metadata: async () => ({ id: 'tt0133093', name: 'Movie', type: 'movie', tmdb_id: 42 }),
      elysium: {
        searchTitles: async () => { entered.resolve(); await finish.promise; return [{ id: 1, title: 'Movie', type: 'movie', tmdb_id: 42 }]; },
        releases: async () => { releases++; return []; },
      },
    }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  serverConfig.publicBaseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { finish.resolve(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const old = fetch(`${serverConfig.publicBaseUrl}/${profile.installToken}/stream/movie/tt0133093.json`);
  await entered.promise;
  const response = await fetch(`${serverConfig.publicBaseUrl}/api/profiles/cache`, {
    method: 'POST', headers: { Origin: serverConfig.publicBaseUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uuid: profile.uuid, revision: profile.revision, cache: 'search' }),
  });
  assert.equal(response.status, 200);
  finish.resolve();
  assert.equal((await old).status, 409);
  assert.equal(releases, 0);
});
