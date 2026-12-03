import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createAddon } from '../src/addon.js';
import { loadConfig } from '../src/config.js';
import { AddonError } from '../src/errors.js';
import { createServer } from '../src/server.js';

const hostedEnv = { APP_MODE: 'multi', CONFIG_ENCRYPTION_KEY: 'a'.repeat(64) };

test('hosted profile cache capacity defaults to 100 and validates integer bounds', () => {
  assert.equal(loadConfig(hostedEnv).profileCacheMaxEntries, 100);
  assert.equal(loadConfig({ ...hostedEnv, PROFILE_CACHE_MAX_ENTRIES: '' }).profileCacheMaxEntries, 100);
  for (const capacity of [1, 2, 100, 101, 100000]) {
    assert.equal(loadConfig({ ...hostedEnv, PROFILE_CACHE_MAX_ENTRIES: String(capacity) }).profileCacheMaxEntries, capacity);
  }
  for (const invalid of ['0', '-1', '1.5', '100001', 'Infinity', '-Infinity', 'NaN', 'invalid', ' ']) {
    assert.throws(() => loadConfig({ ...hostedEnv, PROFILE_CACHE_MAX_ENTRIES: invalid }), /PROFILE_CACHE_MAX_ENTRIES/, invalid);
  }
});

test('profile cache capacity is an operator setting for hosted mode only', () => {
  const config = loadConfig({
    APP_MODE: 'single', ELYSIUM_API_KEY: 'els_test_single', ALLDEBRID_API_KEY: 'test-debrid-key',
    ADDON_TOKEN: 'a'.repeat(64), PROFILE_CACHE_MAX_ENTRIES: 'invalid',
  });
  assert.equal(config.mode, 'single');
  assert.equal(Object.hasOwn(config, 'profileCacheMaxEntries'), false);
});

async function fixture(t, capacity, profileCount) {
  const config = loadConfig({ ...hostedEnv, PROFILE_CACHE_MAX_ENTRIES: String(capacity) });
  const profiles = Array.from({ length: profileCount }, (_, index) => ({
    uuid: randomUUID(), revision: 1, installToken: randomBytes(32).toString('base64url'),
    settings: {
      elysiumKey: `els_test_profile_${index}`, debridKey: `test-debrid-key-${index}`,
      debridProvider: 'alldebrid', language: '', maxStreams: 30,
    },
  }));
  const byToken = new Map(profiles.map(profile => [profile.installToken, profile]));
  const searches = new Map();
  // Populate the read-only store directly: these tests exercise HTTP stream
  // caching, independently of profile creation costs and login rate limits.
  const server = createServer(config, {
    store: {
      getByInstall(token) {
        const profile = byToken.get(token);
        if (!profile) throw new AddonError('PROFILE_NOT_FOUND', 'Profile not found.', 404);
        return profile;
      },
    },
    addonFactory: settings => createAddon(settings, {
      metadata: async () => ({ name: 'Movie', moviedb_id: 42 }),
      elysium: {
        searchTitles: async () => {
          searches.set(settings.elysiumKey, (searches.get(settings.elysiumKey) || 0) + 1);
          return [{ id: 1, title: 'Movie', type: 'movie', tmdb_id: 42 }];
        },
        releases: async () => [{ id: 10, title: { id: 1, type: 'movie' }, file_name: 'Movie.1080p.mkv', quality: '1080p' }],
      },
      debrid: { resolve: async () => assert.fail('Listing streams must not unlock a link') },
    }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  config.publicBaseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise(resolve => server.close(resolve)));
  const stream = async index => {
    const profile = profiles[index];
    const base = `${config.publicBaseUrl}/${profile.installToken}`;
    const response = await fetch(`${base}/stream/movie/tt0133093.json`);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.streams.length, 1);
    assert.equal(result.streams[0].url, `${base}/play/alldebrid/10`);
  };
  return { stream, searchCount: index => searches.get(profiles[index].settings.elysiumKey) || 0 };
}

test('hosted cache retains a recently used profile and evicts the least recently used at its configured limit', async t => {
  const f = await fixture(t, 2, 3);
  await f.stream(0);
  await f.stream(1);
  await f.stream(0);
  assert.equal(f.searchCount(0), 1, 'Repeating a stream request should reuse its cached search');
  await f.stream(2);
  await f.stream(0);
  assert.equal(f.searchCount(0), 1, 'Recent use must preserve this profile when a third is added');
  assert.equal(f.searchCount(2), 1);
  await f.stream(1);
  assert.equal(f.searchCount(1), 2, 'The oldest profile must run a new search after eviction');
});

test('an operator capacity above 100 retains searches across the former limit and still evicts at its own bound', async t => {
  const f = await fixture(t, 101, 102);
  for (let index = 0; index < 101; index++) await f.stream(index);
  await f.stream(0);
  assert.equal(f.searchCount(0), 1, 'The first search must remain cached after loading 101 profiles');
  await f.stream(101);
  await f.stream(0);
  assert.equal(f.searchCount(0), 1, 'The newly refreshed profile must survive the next insertion');
  await f.stream(1);
  assert.equal(f.searchCount(1), 2, 'The least recently used profile must be evicted at the configured 101-profile limit');
});
