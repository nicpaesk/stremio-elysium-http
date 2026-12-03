import test from 'node:test';
import assert from 'node:assert/strict';
import { createMetadataResolver, episodeIsConsistent, metadataIdentity, validateMetadata, verifyMetadataManifest } from '../src/metadata.js';
import { parseVideoId } from '../src/matching.js';
import { ScopedCache } from '../src/scoped-cache.js';

const manifestUrl = 'https://metadata.example.org/private-profile-token/manifest.json';
const manifest = { resources: [{ name: 'meta', types: ['movie', 'series'], idPrefixes: ['tt', 'tmdb:', 'tvdb:'] }] };
const metadata = { id: 'tmdb:1396', type: 'series', name: ' Example Show ', _imdbId: 'tt0903747', _tmdbId: 1396, _tvdbId: 81189, _metaProvider: 'tmdb' };

test('default resolver uses Cinemeta for IMDb and requires a configured source for other namespaces', async () => {
  const urls = [];
  const resolver = createMetadataResolver({}, {
    fetchImpl: async (url, options) => {
      urls.push(url);
      assert.equal(options.redirect, 'manual');
      return Response.json({ meta: { id: 'tt0133093', type: 'movie', name: ' The Matrix ', moviedb_id: 603 } });
    },
    metadataRequest: async () => assert.fail('Default metadata must not contact a custom endpoint'),
  });
  const result = await resolver('movie', 'tt0133093');
  assert.equal(result.name, 'The Matrix');
  assert.equal(result.imdb_id, 'tt0133093');
  assert.equal(result.tmdb_id, '603');
  assert.deepEqual(urls, ['https://v3-cinemeta.strem.io/meta/movie/tt0133093.json']);
  for (const id of ['tmdb:603', 'tvdb:42']) await assert.rejects(resolver('movie', id), { code: 'METADATA_SOURCE_REQUIRED' });
  assert.equal(urls.length, 1);
});

test('configured resolver preserves the private manifest path and maps underscore identity fields', async () => {
  const urls = [];
  const resolver = createMetadataResolver({ aiometadataUrl: manifestUrl }, {
    fetchImpl: async () => assert.fail('Configured metadata must not fall back to Cinemeta'),
    metadataRequest: async url => { urls.push(url); return url === manifestUrl ? manifest : { meta: metadata }; },
  });
  const result = await resolver('series', 'tmdb:1396');
  assert.equal(result.name, 'Example Show');
  assert.equal(result.imdb_id, 'tt0903747');
  assert.equal(result.tmdb_id, '1396');
  assert.equal(result.tvdb_id, '81189');
  await resolver('series', 'tt0903747');
  await resolver('series', 'tvdb:81189');
  assert.deepEqual(urls, [manifestUrl,
    'https://metadata.example.org/private-profile-token/meta/series/tmdb%3A1396.json',
    'https://metadata.example.org/private-profile-token/meta/series/tt0903747.json',
    'https://metadata.example.org/private-profile-token/meta/series/tvdb%3A81189.json']);
});

test('manifest validation accepts string or object meta resources and enforces their type and ID capabilities', async () => {
  for (const candidate of [manifest, { resources: ['meta'], types: ['movie'] },
    { resources: [{ name: 'meta' }], types: ['series'], idPrefixes: ['tvdb:'] }]) {
    assert.deepEqual(await verifyMetadataManifest(manifestUrl, { metadataRequest: async () => candidate }), candidate);
  }
  assert.equal(await verifyMetadataManifest('', { metadataRequest: async () => assert.fail('Empty URL requires no request') }), undefined);
  for (const candidate of [null, {}, { resources: ['stream'], types: ['movie'] }, { resources: ['meta'], types: ['channel'] }]) {
    await assert.rejects(verifyMetadataManifest(manifestUrl, { metadataRequest: async () => candidate }), { code: 'METADATA_MANIFEST_INVALID' });
  }
  let requests = 0;
  const resolver = createMetadataResolver({ aiometadataUrl: manifestUrl }, {
    metadataRequest: async () => { requests++; return { resources: [{ name: 'meta', types: ['movie'], idPrefixes: ['tmdb:'] }] }; },
  });
  await assert.rejects(resolver('series', 'tmdb:1396'), { code: 'METADATA_ID_UNSUPPORTED' });
  await assert.rejects(resolver('movie', 'tt0133093'), { code: 'METADATA_ID_UNSUPPORTED' });
  assert.equal(requests, 1, 'Unsupported resources are rejected before metadata fetching');
});

test('manifest cache expires at the metadata TTL and failed custom lookups never fall back', async () => {
  let time = 0, manifests = 0, metaRequests = 0;
  const resolver = createMetadataResolver({ aiometadataUrl: manifestUrl, cacheTtl: { metadata: 2 } }, {
    now: () => time,
    fetchImpl: async () => assert.fail('No Cinemeta fallback after custom source failure'),
    metadataRequest: async url => {
      if (url === manifestUrl) { manifests++; return manifest; }
      metaRequests++;
      if (metaRequests === 1) throw new Error('injected lookup failure');
      return { meta: metadata };
    },
  });
  await assert.rejects(resolver('series', 'tmdb:1396'), /injected lookup failure/);
  time = 1999;
  await resolver('series', 'tmdb:1396');
  assert.equal(manifests, 1);
  time = 2000;
  await resolver('series', 'tmdb:1396');
  assert.equal(manifests, 2);
});

test('missing, mismatched and conflicting metadata identities fail closed', () => {
  assert.deepEqual(metadataIdentity(metadata), { imdbId: 'tt0903747', tmdbId: '1396', tvdbId: '81189' });
  assert.equal(validateMetadata({ ...metadata, id: 'tt0903747' }, 'series', 'tmdb:1396').tmdb_id, '1396');
  for (const candidate of [null, [], { name: 'Show' }, { ...metadata, name: '' },
    { ...metadata, type: 'movie' }, { ...metadata, id: 'tmdb:999' },
    { ...metadata, imdb_id: 'tt0133093' }, { ...metadata, tmdb_id: 999 },
    { ...metadata, tvdb_id: 999 }, { ...metadata, ids: { imdb: 'tt0133093' } },
    { ...metadata, external_ids: { tvdb_id: 999 } }, { ...metadata, id: 'tmdb:999', _tmdbId: 999 }]) {
    assert.throws(() => validateMetadata(candidate, 'series', 'tmdb:1396'), { code: 'METADATA_INVALID_RESPONSE' });
  }
});

test('configured episode verification accepts a unique mapped episode and rejects visible order mismatches', () => {
  const video = parseVideoId('series', 'tmdb:1396:1:2');
  const row = { id: 'tt0903747:1:2', season: 1, episode: 2 };
  const check = videos => episodeIsConsistent({ ...metadata, videos }, video, { requireVideo: true });
  assert.equal(check([row]), true);
  assert.equal(check([{ ...row, season: '1', episode: '2' }]), true);
  assert.equal(check([{ id: 'tvdb:81189:1:2', season: 1, episode: 2 }]), true);
  for (const videos of [undefined, [], [row, row], [{ ...row, episode: 3 }], [{ ...row, season: 2 }],
    [{ ...row, id: 'tt0903747:1:3' }], [{ ...row, id: 'tt0133093:1:2' }],
    [{ id: row.id }], [null], [{ ...row, episode: 'two' }]]) assert.equal(check(videos), false);
  assert.equal(episodeIsConsistent(metadata, video), true, 'Legacy Cinemeta behavior allows missing episode lists');
  assert.equal(episodeIsConsistent({ ...metadata, videos: [{ ...row, episode: 3 }] }, video), false);
  assert.equal(episodeIsConsistent({}, parseVideoId('movie', 'tmdb:1396'), { requireVideo: true }), true);
});

test('shared private manifest cache survives resolver disposal and stays isolated by scope', async () => {
  const lookupCache = new ScopedCache();
  let manifests = 0, metadataRequests = 0;
  const make = scope => createMetadataResolver({ aiometadataUrl: manifestUrl }, {
    lookupCache, cacheScopes: { manifest: scope },
    metadataRequest: async url => {
      if (url === manifestUrl) { manifests++; return manifest; }
      metadataRequests++;
      return { meta: metadata };
    },
  });
  const first = make('private-source-a');
  await first('series', 'tmdb:1396');
  first.dispose();
  const recreated = make('private-source-a');
  await recreated('series', 'tmdb:1396');
  assert.equal(manifests, 1);
  assert.equal(metadataRequests, 2, 'The resolver shares only manifest capabilities; metadata retention belongs to its caller');
  const other = make('private-source-b');
  await other('series', 'tmdb:1396');
  assert.equal(manifests, 2);
  lookupCache.clearScope('private-source-a');
  await recreated('series', 'tmdb:1396');
  await other('series', 'tmdb:1396');
  assert.equal(manifests, 3, 'Invalidating one scope must leave the other manifest available');
  recreated.dispose();
  other.dispose();
  lookupCache.clear();
});

test('shared manifest freshness uses the original fetch time and each caller metadata TTL', async () => {
  let now = 0, manifests = 0;
  const lookupCache = new ScopedCache({ now: () => now });
  const make = seconds => createMetadataResolver({ aiometadataUrl: manifestUrl, cacheTtl: { metadata: seconds } }, {
    lookupCache, cacheScopes: { manifest: 'private-source' }, now: () => now,
    metadataRequest: async url => {
      if (url === manifestUrl) { manifests++; return manifest; }
      return { meta: metadata };
    },
  });
  const long = make(10), short = make(2);
  await long('series', 'tmdb:1396');
  now = 1999;
  await short('series', 'tmdb:1396');
  assert.equal(manifests, 1);
  now = 2000;
  await short('series', 'tmdb:1396');
  assert.equal(manifests, 2);
  now = 11999;
  await long('series', 'tmdb:1396');
  assert.equal(manifests, 2);
  now = 12000;
  await long('series', 'tmdb:1396');
  assert.equal(manifests, 3);
});

test('zero-TTL shared manifests coalesce in flight but retain nothing after completion', async () => {
  const lookupCache = new ScopedCache();
  let manifests = 0, release;
  const pending = new Promise(resolve => { release = resolve; });
  const make = () => createMetadataResolver({ aiometadataUrl: manifestUrl, cacheTtl: { metadata: 0 } }, {
    lookupCache, cacheScopes: { manifest: 'zero-ttl-source' },
    metadataRequest: async url => {
      if (url === manifestUrl) { manifests++; await pending; return manifest; }
      return { meta: metadata };
    },
  });
  const first = make(), second = make();
  const results = Promise.all([first('series', 'tmdb:1396'), second('series', 'tmdb:1396')]);
  release();
  await results;
  assert.equal(manifests, 1);
  assert.equal(lookupCache.size, 0);
  await second('series', 'tmdb:1396');
  assert.equal(manifests, 2);
  assert.equal(lookupCache.size, 0);
});

test('invalid shared manifests are not retained and never trigger a metadata fallback', async () => {
  const lookupCache = new ScopedCache();
  let manifests = 0, metadataRequests = 0;
  const resolver = createMetadataResolver({ aiometadataUrl: manifestUrl }, {
    lookupCache, cacheScopes: { manifest: 'invalid-source' },
    fetchImpl: async () => assert.fail('Private metadata must not fall back to Cinemeta'),
    metadataRequest: async url => {
      if (url === manifestUrl) {
        manifests++;
        return manifests === 1 ? { resources: ['stream'], types: ['series'] } : manifest;
      }
      metadataRequests++;
      return { meta: metadata };
    },
  });
  await assert.rejects(resolver('series', 'tmdb:1396'), { code: 'METADATA_MANIFEST_INVALID' });
  assert.equal(lookupCache.size, 0);
  assert.equal(metadataRequests, 0);
  await resolver('series', 'tmdb:1396');
  assert.equal(manifests, 2);
  assert.equal(metadataRequests, 1);
});
