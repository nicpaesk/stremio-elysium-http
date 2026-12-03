import test from 'node:test';
import assert from 'node:assert/strict';
import { createAddon } from '../src/addon.js';
import { Cache } from '../src/cache.js';
import { DEFAULT_CACHE_TTL, normalizeCacheTtl } from '../src/cache-settings.js';
import { publicProfile, validateProfile } from '../src/profiles.js';

const config = { addonToken: 'a'.repeat(64), publicBaseUrl: 'http://localhost:7000', maxStreams: 30,
  elysiumKey: 'els_test', debridProvider: 'alldebrid', debridKey: 'debrid-test', language: '' };

function fixture(cacheTtl) {
  let time = 0;
  const calls = { metadata: 0, releases: 0, hoster: 0, playback: 0 };
  const addon = createAddon({ ...config, cacheTtl }, {
    now: () => time,
    metadata: async () => { calls.metadata++; return { name: 'Example Show', moviedb_id: 42 }; },
    elysium: {
      searchTitles: async () => [{ id: 1, title: 'Example Show', type: 'tv', tmdb_id: 42 }],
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
  assert.deepEqual(publicProfile(config).cacheTtl, DEFAULT_CACHE_TTL);
  assert.deepEqual(validateProfile({}, config).cacheTtl, DEFAULT_CACHE_TTL);
  const previous = validateProfile({ cacheTtl: { metadata: 0, releases: 42, playback: 120 } }, config);
  assert.deepEqual(validateProfile({ cacheTtl: { hoster: 60 } }, previous).cacheTtl,
    { metadata: 0, releases: 42, hoster: 60, playback: 120 });
  assert.deepEqual(validateProfile({ language: 'French' }, previous).cacheTtl, previous.cacheTtl);
  for (const bad of [NaN, Infinity, -Infinity, undefined]) {
    assert.throws(() => normalizeCacheTtl({ metadata: bad }), { status: 400 });
  }
});

for (const [name, defaultSeconds] of Object.entries(DEFAULT_CACHE_TTL)) {
  for (const custom of [false, true]) {
    const seconds = custom ? 7 : defaultSeconds;
    test(`${name} cache honors ${custom ? 'custom' : 'default'} duration and exact expiry`, async () => {
      // Disable the enclosing result cache to observe the inner cache independently.
      const settings = { ...(name === 'metadata' ? { releases: 0 } : {}), ...(name === 'hoster' ? { playback: 0 } : {}) };
      if (custom) settings[name] = seconds;
      const f = fixture(settings);
      const request = name === 'metadata' || name === 'releases' ? f.streams : f.play;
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
  const f = fixture({ metadata: 0, releases: 0, hoster: 0, playback: 0 });
  const results = await Promise.all([f.streams(), f.streams(), f.play(), f.play()]);
  assert.equal(results[0].streams.length, 1);
  assert.deepEqual(results[0], results[1]);
  assert.equal(results[2], results[3]);
  assert.deepEqual(f.calls, { metadata: 1, releases: 1, hoster: 1, playback: 1 });
  await f.streams();
  assert.notEqual(await f.play(), results[2]);
  assert.deepEqual(f.calls, { metadata: 2, releases: 2, hoster: 2, playback: 2 });
});

test('release and playback results can outlive their metadata and hoster inputs', async () => {
  const f = fixture({ metadata: 1, releases: 10, hoster: 1, playback: 10 });
  await f.streams(); await f.play();
  f.at(1000);
  await f.streams(); await f.play();
  assert.deepEqual(f.calls, { metadata: 1, releases: 1, hoster: 1, playback: 1 });
  f.at(10000);
  await f.streams(); await f.play();
  assert.deepEqual(f.calls, { metadata: 2, releases: 2, hoster: 2, playback: 2 });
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
