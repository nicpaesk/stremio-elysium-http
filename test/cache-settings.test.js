import test from 'node:test';
import assert from 'node:assert/strict';
import { createAddon } from '../src/addon.js';
import { Cache } from '../src/cache.js';
import { DEFAULT_CACHE_TTL, normalizeCacheTtl, normalizePlaybackCacheMode } from '../src/cache-settings.js';
import { publicProfile, validateProfile } from '../src/profiles.js';

const config = { addonToken: 'a'.repeat(64), publicBaseUrl: 'http://localhost:7000', maxStreams: 30,
  elysiumKey: 'els_test', debridProvider: 'alldebrid', debridKey: 'debrid-test', language: '' };

function fixture(cacheTtl, playbackCacheMode = 'ttl') {
  let time = 0;
  const calls = { metadata: 0, titles: 0, releases: 0, hoster: 0, playback: 0 };
  const addon = createAddon({ ...config, cacheTtl, playbackCacheMode }, {
    now: () => time,
    metadata: async () => { calls.metadata++; return { name: 'Example Show', moviedb_id: 42 }; },
    elysium: {
      searchTitles: async () => { calls.titles++; return [{ id: 1, title: 'Example Show', type: 'tv', tmdb_id: 42 }]; },
      releases: async () => {
        calls.releases++;
        return [{ id: 10, title: { id: 1, type: 'tv' }, file_name: 'Show.S01E01.1080p.mkv', quality: '1080p' }];
      },
      hosterLink: async () => { calls.hoster++; return `https://1fichier.com/?link${calls.hoster}`; },
    },
    debrid: { resolve: async () => {
      calls.playback++;
      return { url: `https://cdn.example/video${calls.playback}.mkv`, filename: 'video.mkv' };
    } },
  });
  return { calls, at: value => { time = value; },
    streams: () => addon.streams('series', 'tt0903747:1:1'), play: () => addon.play('10') };
}

test('old profiles expose cache defaults and partial edits preserve existing durations', () => {
  assert.equal(DEFAULT_CACHE_TTL.titles, 21600);
  assert.deepEqual(publicProfile(config).cacheTtl, DEFAULT_CACHE_TTL);
  assert.deepEqual(validateProfile({}, config).cacheTtl, DEFAULT_CACHE_TTL);
  const previous = validateProfile({ cacheTtl: { metadata: 0, releases: 42, playback: 120 } }, config);
  assert.deepEqual(validateProfile({ cacheTtl: { hoster: 60 } }, previous).cacheTtl,
    { metadata: 0, titles: 21600, releases: 42, hoster: 60, playback: 120 });
  assert.deepEqual(validateProfile({ language: 'French' }, previous).cacheTtl, previous.cacheTtl);
  for (const bad of [NaN, Infinity, -Infinity, undefined]) {
    assert.throws(() => normalizeCacheTtl({ metadata: bad }), { status: 400 });
  }
});

test('playback policy defaults to reuse and preserves legacy custom durations, including disabled caching', () => {
  for (const cacheTtl of [undefined, {}, { metadata: 0 }, { playback: 60 }]) {
    assert.equal(normalizePlaybackCacheMode(undefined, cacheTtl), 'reuse');
    assert.equal(publicProfile({ ...config, cacheTtl }).playbackCacheMode, 'reuse');
    assert.equal(validateProfile({}, { ...config, cacheTtl }).playbackCacheMode, 'reuse');
  }
  for (const seconds of [0, 7, 120, 3600]) {
    const previous = { ...config, cacheTtl: { playback: seconds } };
    assert.equal(normalizePlaybackCacheMode(undefined, previous.cacheTtl), 'ttl');
    assert.equal(publicProfile(previous).playbackCacheMode, 'ttl');
    assert.equal(validateProfile({ language: 'French' }, previous).playbackCacheMode, 'ttl');
    assert.equal(validateProfile({ cacheTtl: { metadata: 0 } }, previous).playbackCacheMode, 'ttl');
  }
  assert.equal(validateProfile({ elysiumKey: config.elysiumKey }).playbackCacheMode, 'reuse');
});

test('explicit playback policy wins without discarding the saved duration', () => {
  for (const mode of ['reuse', 'ttl']) {
    for (const seconds of [0, 60, 120]) {
      assert.equal(normalizePlaybackCacheMode(mode, { playback: seconds }), mode);
      const saved = validateProfile({ playbackCacheMode: mode, cacheTtl: { playback: seconds } }, config);
      assert.equal(saved.playbackCacheMode, mode);
      assert.equal(publicProfile(saved).playbackCacheMode, mode);
      assert.equal(validateProfile({ cacheTtl: { metadata: 1 } }, saved).playbackCacheMode, mode);
      const changed = validateProfile({ playbackCacheMode: mode === 'reuse' ? 'ttl' : 'reuse' }, saved);
      assert.equal(changed.cacheTtl.playback, seconds);
      assert.equal(validateProfile({ playbackCacheMode: mode }, changed).cacheTtl.playback, seconds);
    }
  }
});

test('legacy API clients explicitly setting playback seconds request timed caching', () => {
  const saved = validateProfile({ playbackCacheMode: 'reuse' }, config);
  for (const seconds of [0, 60, 120]) {
    const changed = validateProfile({ cacheTtl: { playback: seconds } }, saved);
    assert.equal(changed.playbackCacheMode, 'ttl');
    assert.equal(changed.cacheTtl.playback, seconds);
  }
  assert.equal(validateProfile({ language: 'French' }, saved).playbackCacheMode, 'reuse');
  assert.equal(validateProfile({ cacheTtl: { hoster: 60 } }, saved).playbackCacheMode, 'reuse');
});

test('invalid playback modes are rejected instead of silently selecting a policy', () => {
  for (const mode of [null, '', 'TTL', 'forever', false, 0, {}, []]) {
    assert.throws(() => normalizePlaybackCacheMode(mode), { code: 'INVALID_CONFIG', status: 400 });
    assert.throws(() => validateProfile({ playbackCacheMode: mode }, config), { code: 'INVALID_CONFIG', status: 400 });
  }
});

for (const [name, defaultSeconds] of Object.entries(DEFAULT_CACHE_TTL)) {
  for (const custom of [false, true]) {
    const seconds = custom ? 7 : defaultSeconds;
    test(`${name} cache honors ${custom ? 'custom' : 'default'} duration and exact expiry`, async () => {
      // Metadata, title matches, and releases have independent lifetimes.
      // Disable only playback reuse when observing the underlying hoster cache.
      const settings = { ...(name === 'hoster' ? { playback: 0 } : {}) };
      if (custom) settings[name] = seconds;
      const f = fixture(settings);
      const request = ['metadata', 'titles', 'releases'].includes(name) ? f.streams : f.play;
      await request();
      f.at(seconds * 1000 - 1);
      await request();
      assert.equal(f.calls[name], 1);
      f.at(seconds * 1000);
      await request();
      assert.equal(f.calls[name], 2);
    });
  }
}

test('zero durations fetch fresh results but still coalesce concurrent requests', async () => {
  const f = fixture({ metadata: 0, titles: 0, releases: 0, hoster: 0, playback: 0 });
  const results = await Promise.all([f.streams(), f.streams(), f.play(), f.play()]);
  assert.equal(results[0].streams.length, 1);
  assert.deepEqual(results[0], results[1]);
  assert.equal(results[2], results[3]);
  assert.deepEqual(f.calls, { metadata: 1, titles: 1, releases: 1, hoster: 1, playback: 1 });
  await f.streams();
  assert.notEqual(await f.play(), results[2]);
  assert.deepEqual(f.calls, { metadata: 2, titles: 2, releases: 2, hoster: 2, playback: 2 });
});

test('metadata refreshes independently while valid title, release and playback results remain reusable', async () => {
  const f = fixture({ metadata: 1, releases: 10, hoster: 1, playback: 10 });
  await f.streams(); await f.play();
  f.at(1000);
  await f.streams(); await f.play();
  assert.deepEqual(f.calls, { metadata: 2, titles: 1, releases: 1, hoster: 1, playback: 1 });
  f.at(10000);
  await f.streams(); await f.play();
  assert.deepEqual(f.calls, { metadata: 3, titles: 1, releases: 2, hoster: 2, playback: 2 });
});

test('reuse policy retains the fixed playback duration for optional-provider URLs', async () => {
  const f = fixture({ playback: 7 }, 'reuse');
  const first = await f.play();
  f.at(6999);
  assert.equal(await f.play(), first);
  f.at(7000);
  assert.notEqual(await f.play(), first);
  assert.equal(f.calls.playback, 2);
});

test('disabled caches retain no completed values, and individual entries may have a longer lifetime', async () => {
  let now = 0;
  const cache = new Cache(0, 2, () => now);
  assert.equal(await cache.load('disabled', async () => 'value'), 'value');
  assert.equal(cache.entries.size, 0);
  cache.set('retained', 'value', 5000);
  now = 4999;
  assert.equal(cache.get('retained'), 'value');
  now = 5000;
  assert.equal(cache.get('retained'), undefined);
});
