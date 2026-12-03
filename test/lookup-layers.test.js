import test from 'node:test';
import assert from 'node:assert/strict';
import { createAddon } from '../src/addon.js';
import { CacheBudget } from '../src/cache.js';
import { cacheScopes } from '../src/cache-scopes.js';
import { ScopedCache } from '../src/scoped-cache.js';

const manifestUrl = 'https://metadata.example.org/private-lookup-source/manifest.json';
const sourceManifest = { resources: [{ name: 'meta', types: ['movie', 'series'], idPrefixes: ['tt', 'tmdb:', 'tvdb:'] }] };
const unused = { poster: 'https://images.example/poster.jpg', description: 'unused'.repeat(10000),
  unknown: { largePayload: 'unused'.repeat(10000) } };
const movie = { id: 'tt0133093', type: 'movie', name: 'The Matrix', _tmdbId: 603, year: 1999, ...unused };
const series = { id: 'tt0903747', type: 'series', name: 'Example Show', _tmdbId: 1396, _tvdbId: 81189, _metaProvider: 'tmdb',
  videos: [1, 2].map(episode => ({ id: `tt0903747:1:${episode}`, season: 1, episode, ...unused })), ...unused };

function fixture(t, settings = {}) {
  let time = 0;
  const calls = { manifests: 0, metadata: 0, titles: 0, releases: 0, hoster: 0, playback: 0 };
  const state = { movie: structuredClone(movie), series: structuredClone(series), emptyTitles: false, emptyReleases: false };
  const budget = new CacheBudget(100000);
  const retained = [];
  class RecordedCache extends ScopedCache {
    load(scope, key, ttl, factory, options) {
      retained.push({ scope, key, ttl });
      return super.load(scope, key, ttl, factory, options);
    }
  }
  const lookupCache = new RecordedCache({ now: () => time, budget });
  const base = { addonToken: 'a'.repeat(43), publicBaseUrl: 'https://addon.example.org', maxStreams: 30,
    elysiumKey: 'els_mock_lookup', debridProvider: 'alldebrid', debridKey: 'mock_provider_key',
    aiometadataUrl: manifestUrl, playbackCacheMode: 'ttl', ...settings };
  const addons = [];
  const make = (changes = {}) => {
    const config = { ...base, ...changes };
    const addon = createAddon(config, {
      lookupCache, now: () => time,
      fetchImpl: async () => assert.fail('This test must not make any external HTTP request'),
      metadataRequest: async value => {
        const url = new URL(value);
        if (url.pathname.endsWith('/manifest.json')) { calls.manifests++; return sourceManifest; }
        const match = /\/meta\/(movie|series)\/(.+)\.json$/.exec(url.pathname);
        assert.ok(match, 'Expected a standard metadata endpoint');
        calls.metadata++;
        return { meta: structuredClone(state[match[1]]) };
      },
      elysium: {
        searchTitles: async (name, type) => {
          calls.titles++;
          if (state.emptyTitles) return [];
          const meta = type === 'movie' ? state.movie : state.series;
          assert.equal(name, meta.name);
          return [{ id: type === 'movie' ? (meta._tmdbId === 603 ? 1 : 2) : 3,
            type, title: name, imdb_id: meta.id, tmdb_id: meta._tmdbId, tvdb_id: meta._tvdbId, year: meta.year, ...unused }];
        },
        releases: async (id, type) => {
          calls.releases++;
          if (state.emptyReleases) return [];
          return (type === 'movie' ? [1] : [1, 2]).map(episode => ({ id: id * 10 + episode,
            title: { id, type, ...unused }, file_name: type === 'movie' ? 'Movie.1080p.mkv' : `Show.S01E0${episode}.1080p.mkv`,
            quality: '1080p', language: ['English'], subtitles: ['French'], size_bytes: 123456789,
            download_url: 'https://files.example/unused', ...unused }));
        },
        hosterLink: async () => { calls.hoster++; return `https://1fichier.com/?mocksource${calls.hoster}`; },
      },
      debrid: { resolve: async () => {
        calls.playback++;
        return { url: `https://cdn.example/movie${calls.playback}.mkv`, filename: 'Movie.mkv' };
      } },
    });
    addons.push(addon);
    return addon;
  };
  t.after(() => { for (const addon of addons) addon.dispose(); lookupCache.clear(); });
  return { addon: make(), make, calls, state, lookupCache, budget, retained, config: base, at: value => { time = value; } };
}

const ids = result => result.streams.map(stream => Number(stream.url.split('/').at(-1)));

function matchingEdgeFixture(t, meta, titles) {
  let searches = 0;
  const addon = createAddon({ addonToken: 'a'.repeat(43), publicBaseUrl: 'https://addon.example.org',
    elysiumKey: 'els_mock_matching', debridProvider: 'none', maxStreams: 30,
    aiometadataUrl: manifestUrl, cacheTtl: { metadata: 0 } }, {
    fetchImpl: async () => assert.fail('This test must not make any external HTTP request'),
    metadataRequest: async url => url.endsWith('/manifest.json') ? sourceManifest : { meta: structuredClone(meta) },
    elysium: {
      searchTitles: async () => { searches++; return titles; },
      releases: async id => [{ id: id * 10, title: { id, type: 'movie' }, file_name: 'Movie.mkv' }],
    },
  });
  t.after(() => addon.dispose());
  return { addon, searches: () => searches };
}

test('a changed releaseInfo invalidates a fallback title match when metadata year is empty', async t => {
  const meta = { id: 'tt0133093', type: 'movie', name: 'Movie', year: '', releaseInfo: '1999' };
  const f = matchingEdgeFixture(t, meta, [
    { id: 1, title: 'Movie', type: 'movie', year: 1999 },
    { id: 2, title: 'Movie', type: 'movie', year: 2000 },
  ]);
  assert.deepEqual(ids(await f.addon.streams('movie', 'tt0133093')), [10]);
  meta.releaseInfo = '2000';
  assert.deepEqual(ids(await f.addon.streams('movie', 'tt0133093')), [20]);
  assert.equal(f.searches(), 2);
  assert.deepEqual(ids(await f.addon.streams('movie', 'tt0133093')), [20]);
  assert.equal(f.searches(), 2, 'The same effective year must still reuse the new title match');
});

test('identifier aliases share title matches only when their effective matching criteria are equal', async t => {
  // The legacy matching rule gives moviedb_id precedence over canonical
  // tmdb_id, even if its value is unusable. A requested TMDB ID still wins.
  const meta = { id: 'tt0133093', type: 'movie', name: 'Movie', moviedb_id: 0, _tmdbId: 603 };
  const f = matchingEdgeFixture(t, meta, [
    { id: 1, title: 'Movie', type: 'movie', imdb_id: 'tt0133093', tmdb_id: 999 },
    { id: 2, title: 'Movie', type: 'movie', tmdb_id: 603 },
  ]);
  assert.deepEqual(ids(await f.addon.streams('movie', 'tt0133093')), [10]);
  assert.deepEqual(ids(await f.addon.streams('movie', 'tmdb:603')), [20]);
  assert.equal(f.searches(), 2, 'Unequal criteria must not reuse a candidate set filtered for the other namespace');
  assert.deepEqual(ids(await f.addon.streams('movie', 'tmdb:603')), [20]);
  assert.equal(f.searches(), 2);
});

test('equivalent IMDb and TMDB metadata share one title match and release lookup, including simultaneous requests', async t => {
  const f = fixture(t);
  const results = await Promise.all([
    f.addon.streams('movie', 'tt0133093'), f.addon.streams('movie', 'tmdb:603'),
  ]);
  assert.deepEqual(results.map(ids), [[11], [11]]);
  assert.deepEqual(f.calls, { manifests: 1, metadata: 2, titles: 1, releases: 1, hoster: 0, playback: 0 });
  assert.deepEqual(ids(await f.addon.streams('movie', 'tmdb:603')), [11]);
  assert.equal(f.calls.titles, 1);
  assert.equal(f.calls.releases, 1);
});

test('episodes share metadata, title matching and whole-series releases while keeping exact episode filtering', async t => {
  const f = fixture(t);
  const results = await Promise.all([
    f.addon.streams('series', 'tmdb:1396:1:1'), f.addon.streams('series', 'tmdb:1396:1:2'),
  ]);
  assert.deepEqual(results.map(ids), [[31], [32]]);
  assert.deepEqual(f.calls, { manifests: 1, metadata: 1, titles: 1, releases: 1, hoster: 0, playback: 0 });
  assert.deepEqual(ids(await f.addon.streams('series', 'tt0903747:1:2')), [32]);
  assert.equal(f.calls.metadata, 2, 'The alternate metadata namespace is checked before reusing its title match');
  assert.equal(f.calls.titles, 1);
  assert.equal(f.calls.releases, 1);
});

test('six-hour title matches and five-minute releases refresh independently', async t => {
  const f = fixture(t);
  await f.addon.streams('movie', 'tt0133093');
  f.at(299999);
  await f.addon.streams('movie', 'tt0133093');
  assert.equal(f.calls.releases, 1);
  f.at(300000);
  await f.addon.streams('movie', 'tt0133093');
  assert.equal(f.calls.releases, 2);
  assert.equal(f.calls.titles, 1, 'Refreshing releases does not repeat a still-valid title search');
  f.at(21600000 - 1);
  await f.addon.streams('movie', 'tt0133093');
  assert.equal(f.calls.titles, 1);
  assert.equal(f.calls.releases, 3);
  f.at(21600000);
  await f.addon.streams('movie', 'tt0133093');
  assert.equal(f.calls.titles, 2);
  assert.equal(f.calls.releases, 3, 'Refreshing the same title match does not repeat a fresh release lookup');
});

test('zero metadata TTL refreshes every request and changed names or identities cannot reuse stale title matches', async t => {
  const f = fixture(t, { cacheTtl: { metadata: 0 } });
  await f.addon.streams('movie', 'tt0133093');
  await f.addon.streams('movie', 'tt0133093');
  assert.equal(f.calls.metadata, 2);
  assert.equal(f.calls.manifests, 2);
  assert.equal(f.calls.titles, 1);
  assert.equal(f.calls.releases, 1);
  f.state.movie.name = 'Updated Movie Name';
  assert.deepEqual(ids(await f.addon.streams('movie', 'tt0133093')), [11]);
  assert.equal(f.calls.titles, 2);
  assert.equal(f.calls.releases, 1, 'A renamed title with the same Elysium ID can still use fresh releases');
  f.state.movie._tmdbId = 604;
  assert.deepEqual(ids(await f.addon.streams('movie', 'tt0133093')), [21]);
  assert.equal(f.calls.metadata, 4);
  assert.equal(f.calls.titles, 3);
  assert.equal(f.calls.releases, 2, 'A changed identity requires the newly matched Elysium title');
});

test('a newly invalid episode mapping is rejected even while its cached releases are still fresh', async t => {
  const f = fixture(t, { cacheTtl: { metadata: 0 } });
  assert.deepEqual(ids(await f.addon.streams('series', 'tmdb:1396:1:1')), [31]);
  f.state.series.videos[0].episode = 2;
  assert.deepEqual(ids(await f.addon.streams('series', 'tmdb:1396:1:1')), []);
  assert.equal(f.calls.metadata, 2);
  assert.equal(f.calls.titles, 1);
  assert.equal(f.calls.releases, 1);
});

test('empty title matches expire at the shorter title or release duration', async t => {
  for (const durations of [{ titles: 21600, releases: 300 }, { titles: 2, releases: 10 }]) {
    await t.test(JSON.stringify(durations), async t => {
      const f = fixture(t, { cacheTtl: durations });
      f.state.emptyTitles = true;
      assert.deepEqual(ids(await f.addon.streams('movie', 'tt0133093')), []);
      f.state.emptyTitles = false;
      const expiry = Math.min(durations.titles, durations.releases) * 1000;
      f.at(expiry - 1);
      assert.deepEqual(ids(await f.addon.streams('movie', 'tt0133093')), []);
      assert.equal(f.calls.titles, 1);
      assert.equal(f.calls.releases, 0);
      f.at(expiry);
      assert.deepEqual(ids(await f.addon.streams('movie', 'tt0133093')), [11]);
      assert.equal(f.calls.titles, 2);
      assert.equal(f.calls.releases, 1);
    });
  }
});

test('empty releases refresh without discarding the successful title match', async t => {
  const f = fixture(t);
  f.state.emptyReleases = true;
  assert.deepEqual(ids(await f.addon.streams('movie', 'tt0133093')), []);
  f.state.emptyReleases = false;
  f.at(299999);
  assert.deepEqual(ids(await f.addon.streams('movie', 'tt0133093')), []);
  f.at(300000);
  assert.deepEqual(ids(await f.addon.streams('movie', 'tt0133093')), [11]);
  assert.equal(f.calls.titles, 1);
  assert.equal(f.calls.releases, 2);
});

test('private lookups and provider links survive instance disposal without resetting their original ages', async t => {
  const f = fixture(t, { cacheTtl: { metadata: 2, titles: 10, releases: 3, hoster: 5, playback: 1 } });
  await f.addon.streams('movie', 'tt0133093');
  const firstUrl = await f.addon.play('11');
  f.addon.dispose();
  f.at(999);
  const next = f.make();
  await next.streams('movie', 'tt0133093');
  assert.equal(await next.play('11'), firstUrl);
  assert.deepEqual(f.calls, { manifests: 1, metadata: 1, titles: 1, releases: 1, hoster: 1, playback: 1 });
  f.at(1000);
  assert.notEqual(await next.play('11'), firstUrl);
  assert.equal(f.calls.playback, 2);
  assert.equal(f.calls.hoster, 1);
  f.at(2000);
  await next.streams('movie', 'tt0133093');
  assert.equal(f.calls.manifests, 2);
  assert.equal(f.calls.metadata, 2);
  assert.equal(f.calls.titles, 1);
  assert.equal(f.calls.releases, 1);
  next.dispose();
  const third = f.make();
  f.at(3000);
  await third.streams('movie', 'tt0133093');
  assert.equal(f.calls.metadata, 2);
  assert.equal(f.calls.releases, 2);
  f.at(5000);
  await third.play('11');
  assert.equal(f.calls.hoster, 2);
  assert.equal(f.calls.playback, 3);
  f.at(10000);
  await third.streams('movie', 'tt0133093');
  assert.equal(f.calls.titles, 2, 'Recreated instances must not extend the title mapping age either');
});

test('private lookup and provider caches do not cross installation or account boundaries', async t => {
  const f = fixture(t);
  await f.addon.streams('movie', 'tt0133093');
  const original = await f.addon.play('11');
  const otherInstallation = f.make({ addonToken: 'b'.repeat(43), elysiumKey: 'els_mock_other', debridKey: 'mock_other_provider' });
  await otherInstallation.streams('movie', 'tt0133093');
  assert.notEqual(await otherInstallation.play('11'), original);
  assert.deepEqual(f.calls, { manifests: 2, metadata: 2, titles: 2, releases: 2, hoster: 2, playback: 2 });
  await f.addon.streams('movie', 'tt0133093');
  assert.equal(await f.addon.play('11'), original);
  assert.equal(f.calls.metadata, 2);
  const changedAccount = f.make({ elysiumKey: 'els_mock_changed' });
  await changedAccount.streams('movie', 'tt0133093');
  assert.notEqual(await changedAccount.play('11'), original);
  assert.equal(f.calls.titles, 3);
  assert.equal(f.calls.releases, 3);
  assert.equal(f.calls.hoster, 3);
  assert.equal(f.calls.playback, 3);
  const changedProvider = f.make({ debridKey: 'mock_changed_provider' });
  assert.notEqual(await changedProvider.play('11'), original);
  assert.equal(f.calls.hoster, 3, 'Changing only the provider account need not refetch the Elysium share link');
  assert.equal(f.calls.playback, 4);
  const changedMetadata = f.make({ aiometadataUrl: 'https://metadata.example.org/other-private-source/manifest.json' });
  await changedMetadata.streams('movie', 'tt0133093');
  assert.equal(f.calls.manifests, 3);
  assert.equal(f.calls.metadata, 3);
  assert.equal(f.calls.titles, 4);
});

test('retained metadata, title mappings and releases contain only compact matching and stream fields', async t => {
  const f = fixture(t);
  const result = await f.addon.streams('series', 'tmdb:1396:1:2');
  assert.deepEqual(ids(result), [32]);
  assert.match(result.streams[0].title, /Audio: English/);
  assert.match(result.streams[0].title, /Subs: French/);
  assert.equal(result.streams[0].behaviorHints.videoSize, 123456789);
  const scopes = cacheScopes(f.config);
  const metadata = f.lookupCache.get(scopes.metadata, 'series:tmdb:1396', 3600000);
  assert.equal(metadata.tmdb_id, '1396');
  assert.deepEqual(metadata.videos, [1, 2].map(episode => ({ id: `tt0903747:1:${episode}`, season: 1, episode })));
  const titleCall = f.retained.find(call => call.scope === scopes.titles);
  const titles = f.lookupCache.get(scopes.titles, titleCall.key, titleCall.ttl);
  const releases = f.lookupCache.get(scopes.releases, 'tv:3', 300000);
  assert.deepEqual(releases[0].title, { id: 3, type: 'tv' });
  for (const value of [metadata, ...titles, ...releases]) {
    for (const field of ['poster', 'description', 'unknown', 'download_url']) assert.equal(Object.hasOwn(value, field), false);
  }
  assert.ok(f.budget.bytes > 0 && f.budget.bytes < 10000, 'Large unused source fields must not crowd useful data out of the global cache');
});
