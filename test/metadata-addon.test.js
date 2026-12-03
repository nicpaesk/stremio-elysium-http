import test from 'node:test';
import assert from 'node:assert/strict';
import { createAddon, manifest as defaultManifest } from '../src/addon.js';

const manifestUrl = 'https://metadata.example.org/private-metadata-profile/manifest.json';
const config = { addonToken: 'a'.repeat(64), publicBaseUrl: 'https://addon.example.org', maxStreams: 30,
  elysiumKey: 'els_test', debridProvider: 'alldebrid', debridKey: 'debrid-test' };
const sourceManifest = { resources: [{ name: 'meta', types: ['movie', 'series'], idPrefixes: ['tt', 'tmdb:', 'tvdb:'] }] };
const series = {
  type: 'series', ids: ['tmdb:1396', 'tvdb:81189', 'tt0903747'],
  meta: { id: 'tmdb:1396', type: 'series', name: 'Example Show', _imdbId: 'tt0903747', _tmdbId: 1396, _tvdbId: 81189, _metaProvider: 'tmdb',
    videos: [{ id: 'tt0903747:1:1', season: 1, episode: 1 }, { id: 'tt0903747:1:2', season: 1, episode: 2 }] },
  title: { id: 1, type: 'tv', title: 'Localized Show', imdb_id: 'tt0903747', tmdb_id: 1396, tvdb_id: 81189 },
  files: ['Show.S01E01.1080p.mkv', 'Show.S01E02.720p.mkv', 'Show.S01.Complete.zip'],
};

function fixture({ works = [series], settings = {}, customSource = true, source = sourceManifest } = {}) {
  let time = 0;
  const calls = { manifests: 0, metadata: [], searches: [], releases: [], cinemeta: 0 };
  const byMetadata = (type, id) => works.find(work => work.type === type && work.ids.includes(id));
  const addon = createAddon({ ...config, ...(customSource ? { aiometadataUrl: manifestUrl } : {}), ...settings }, {
    now: () => time,
    metadataRequest: async url => {
      if (url === manifestUrl) { calls.manifests++; return source; }
      const match = /\/meta\/(movie|series)\/(.+)\.json$/.exec(new URL(url).pathname);
      assert.ok(match, 'Expected a standard metadata endpoint');
      const type = match[1], id = decodeURIComponent(match[2]);
      calls.metadata.push(`${type}:${id}`);
      const work = byMetadata(type, id);
      assert.ok(work, `Missing test metadata for ${type}:${id}`);
      return { meta: structuredClone(work.meta) };
    },
    fetchImpl: async url => {
      assert.equal(customSource, false, 'Configured metadata must never fall back to Cinemeta');
      calls.cinemeta++;
      const match = /\/meta\/(movie|series)\/(.+)\.json$/.exec(new URL(url).pathname);
      const work = byMetadata(match[1], decodeURIComponent(match[2]));
      return Response.json({ meta: structuredClone(work.meta) });
    },
    elysium: {
      searchTitles: async (name, type) => {
        calls.searches.push([name, type]);
        return works.filter(work => work.meta.name === name && work.title.type === type).map(work => work.title);
      },
      releases: async (id, type) => {
        calls.releases.push([id, type]);
        const work = works.find(work => work.title.id === id);
        return work.files.map((file_name, index) => ({ id: id * 100 + index + 1, title: { id, type }, file_name, quality: '1080p' }));
      },
      hosterLink: async () => assert.fail('Listing streams must not fetch hoster links'),
    },
    debrid: { resolve: async () => assert.fail('Listing streams must not unlock downloads') },
  });
  return { addon, calls, at: value => { time = value; } };
}

const releaseId = result => result.streams.map(stream => Number(stream.url.split('/').at(-1)));

test('manifest advertises only IMDb by default and adds TMDB/TVDB for configured metadata', async () => {
  const plain = fixture({ customSource: false }), configured = fixture();
  for (const manifest of [defaultManifest, plain.addon.manifest]) {
    assert.deepEqual(manifest.idPrefixes, ['tt']);
    assert.deepEqual(manifest.resources[0].idPrefixes, ['tt']);
  }
  assert.deepEqual(configured.addon.manifest.idPrefixes, ['tt', 'tmdb:', 'tvdb:']);
  assert.deepEqual(configured.addon.manifest.resources[0].idPrefixes, ['tt', 'tmdb:', 'tvdb:']);
  for (const id of ['tmdb:1396:1:1', 'tvdb:81189:1:1']) assert.deepEqual((await plain.addon.streams('series', id)).streams, []);
  assert.equal(plain.calls.cinemeta, 0);
  assert.equal(plain.calls.searches.length, 0);
  assert.deepEqual(releaseId(await plain.addon.streams('series', 'tt0903747:1:1')), [101]);
  assert.equal(plain.calls.cinemeta, 1);
});

test('TMDB, TVDB and IMDb series requests resolve mapped identities and exact episodes without exposing metadata URLs', async () => {
  for (const id of series.ids) {
    const provider = id.startsWith('tvdb:') ? 'tvdb' : 'tmdb';
    const f = fixture({ works: [{ ...series, meta: { ...series.meta, _metaProvider: provider } }] });
    const result = await f.addon.streams('series', `${id}:1:2`);
    assert.deepEqual(releaseId(result), [102]);
    assert.equal(result.cacheMaxAge, 0);
    assert.ok(!JSON.stringify(result).includes('private-metadata-profile'));
    assert.ok(!JSON.stringify(result).includes('metadata.example.org'));
    assert.equal(f.calls.manifests, 1);
    assert.deepEqual(f.calls.metadata, [`series:${id}`]);
    assert.equal(f.calls.cinemeta, 0);
  }
});

test('metadata and release caches keep type and namespace distinct while sharing a title across its episodes', async () => {
  const movie = (namespace, id, number) => ({ type: 'movie', ids: [`${namespace}:${id}`],
    meta: { id: `${namespace}:${id}`, type: 'movie', name: `${namespace} Movie` },
    title: { id: number, type: 'movie', title: `${namespace} Movie`, [`${namespace}_id`]: id }, files: [`${namespace}.mkv`] });
  const show = { ...series, ids: ['tmdb:42'], meta: { ...series.meta, id: 'tmdb:42', _tmdbId: 42 },
    title: { ...series.title, id: 3, tmdb_id: 42 } };
  const imdbMovie = { type: 'movie', ids: ['tt0000042'], meta: { id: 'tt0000042', type: 'movie', name: 'IMDb Movie' },
    title: { id: 4, type: 'movie', title: 'IMDb Movie', imdb_id: 'tt0000042' }, files: ['IMDb.mkv'] };
  const f = fixture({ works: [movie('tmdb', 42, 1), movie('tvdb', 42, 2), show, imdbMovie] });
  const requests = [['movie', 'tmdb:42', 101], ['movie', 'tvdb:42', 201], ['series', 'tmdb:42:1:1', 301],
    ['movie', 'tt0000042', 401], ['series', 'tmdb:42:1:2', 302]];
  for (let repeat = 0; repeat < 2; repeat++) {
    for (const [type, id, expected] of requests) assert.deepEqual(releaseId(await f.addon.streams(type, id)), [expected]);
  }
  assert.deepEqual(f.calls.metadata, ['movie:tmdb:42', 'movie:tvdb:42', 'series:tmdb:42', 'movie:tt0000042']);
  assert.equal(f.calls.searches.length, 4);
  assert.equal(f.calls.releases.length, 4);
  assert.equal(f.calls.manifests, 1);
});

test('configured source missing, ambiguous or visibly reordered episode metadata produces no stream', async () => {
  const row = series.meta.videos[0];
  for (const videos of [undefined, [], [row, row], [{ ...row, episode: 2 }], [{ ...row, id: 'tt0903747:1:2' }], [{ id: row.id }]]) {
    const f = fixture({ works: [{ ...series, meta: { ...series.meta, videos } }] });
    assert.deepEqual((await f.addon.streams('series', 'tmdb:1396:1:1')).streams, []);
    assert.equal(f.calls.cinemeta, 0);
  }
});

test('conflicting source metadata fails before Elysium search without a Cinemeta fallback', async () => {
  const f = fixture({ works: [{ ...series, meta: { ...series.meta, tmdb_id: 999 } }] });
  await assert.rejects(f.addon.streams('series', 'tmdb:1396:1:1'), { code: 'METADATA_INVALID_RESPONSE' });
  assert.equal(f.calls.searches.length, 0);
  assert.equal(f.calls.releases.length, 0);
  assert.equal(f.calls.cinemeta, 0);
});

test('a configured source that does not support a requested namespace fails without fetching title data', async () => {
  const f = fixture({ source: { resources: [{ name: 'meta', types: ['series'], idPrefixes: ['tt'] }] } });
  await assert.rejects(f.addon.streams('series', 'tmdb:1396:1:1'), { code: 'METADATA_ID_UNSUPPORTED' });
  assert.equal(f.calls.manifests, 1);
  assert.deepEqual(f.calls.metadata, []);
  assert.deepEqual(f.calls.searches, []);
  assert.equal(f.calls.cinemeta, 0);
});

test('metadata TTL zero retains only in-flight work and rechecks the configured manifest after each completed lookup', async () => {
  const f = fixture({ settings: { cacheTtl: { metadata: 0, releases: 0 } } });
  const concurrent = await Promise.all([f.addon.streams('series', 'tmdb:1396:1:1'), f.addon.streams('series', 'tmdb:1396:1:2')]);
  assert.deepEqual(concurrent.map(releaseId), [[101], [102]]);
  assert.equal(f.calls.manifests, 1);
  assert.equal(f.calls.metadata.length, 1);
  await f.addon.streams('series', 'tmdb:1396:1:1');
  assert.equal(f.calls.manifests, 2);
  assert.equal(f.calls.metadata.length, 2);
  assert.equal(f.calls.releases.length, 2);
});
