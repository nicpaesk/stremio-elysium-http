import test from 'node:test';
import assert from 'node:assert/strict';
import { compactMetadata, compactRelease, compactTitle } from '../src/cache-data.js';
import { episodeIsConsistent, metadataIdentity, validateMetadata } from '../src/metadata.js';
import { matchTitles, parseVideoId, usableRelease } from '../src/matching.js';

const unused = { poster: 'https://images.example/poster.jpg', description: 'unused'.repeat(10000),
  cast: [{ name: 'Actor', biography: 'unused'.repeat(1000) }], futureField: { payload: 'unused'.repeat(1000) } };
const series = { id: 'tmdb:1396', name: ' Example Show ', type: 'series', _imdbId: 'tt0903747',
  _tmdbId: 1396, _tvdbId: 81189, moviedb_id: 1396, year: 2008, releaseInfo: '2008–2013', _metaProvider: 'tmdb' };
const episode = { id: 'tt0903747:1:2', season: '1', episode: '2' };

test('validated metadata retains canonical identities and episode fields without unused payloads', () => {
  const raw = { ...series, ...unused, videos: [{ ...episode, ...unused, title: 'Unused episode title' }] };
  const compact = validateMetadata(raw, 'series', 'tmdb:1396');
  assert.deepEqual(compact, {
    id: 'tmdb:1396', name: 'Example Show', type: 'series', imdb_id: 'tt0903747', tmdb_id: '1396', tvdb_id: '81189',
    moviedb_id: 1396, year: 2008, releaseInfo: '2008–2013', _metaProvider: 'tmdb', videos: [episode],
  });
  assert.deepEqual(metadataIdentity(compact), metadataIdentity(raw));
  assert.deepEqual(validateMetadata(compact, 'series', 'tt0903747'), compact, 'Validation and compaction are idempotent');
  assert.ok(JSON.stringify(compact).length < JSON.stringify(raw).length / 100);
  compact.videos[0].season = 9;
  assert.equal(raw.videos[0].season, '1', 'Compaction must not share mutable episode records with its input');
  assert.equal(raw.description, unused.description);
  assert.equal(raw.name, ' Example Show ');
});

test('conflicts in discarded identity aliases are rejected before metadata compaction', () => {
  for (const conflict of [
    { imdbId: 'tt0133093' }, { ids: { imdb: 'tt0133093' } }, { external_ids: { imdb_id: 'tt0133093' } },
    { tmdbId: 999 }, { ids: { tmdb: 999 } }, { tvdbId: 999 }, { external_ids: { tvdb_id: 999 } },
  ]) assert.throws(() => validateMetadata({ ...series, ...conflict }, 'series', 'tmdb:1396'), { code: 'METADATA_INVALID_RESPONSE' });
});

test('compaction preserves episode identity, source ordering, duplicate rejection and malformed-row behavior', () => {
  const rows = [undefined, [], [episode], [{ id: 'tmdb:1396:1:2', season: 1, episode: 2 }],
    [{ id: 'tvdb:81189:1:2', season: 1, episode: 2 }], [episode, episode], [null], ['invalid'],
    [{ ...episode, season: 2 }], [{ ...episode, episode: 3 }], [{ ...episode, episode: 'two' }],
    [{ ...episode, id: 'tt0133093:1:2' }], [{ id: episode.id }], [null, episode]];
  for (const source of ['imdb', 'tmdb', 'tvdb', undefined]) {
    for (const videos of rows) {
      const raw = { ...series, _metaProvider: source, videos };
      const compact = validateMetadata(raw, 'series', 'tmdb:1396');
      for (const id of ['tt0903747:1:2', 'tmdb:1396:1:2', 'tvdb:81189:1:2']) {
        const video = parseVideoId('series', id);
        for (const requireVideo of [true, false]) {
          assert.equal(episodeIsConsistent(compact, video, { requireVideo }), episodeIsConsistent(raw, video, { requireVideo }));
        }
      }
    }
  }
  const video = parseVideoId('series', 'tmdb:1396:1:2');
  assert.equal(episodeIsConsistent(validateMetadata({ ...series, videos: [episode] }, 'series', 'tmdb:1396'), video, { requireVideo: true }), true);
  assert.equal(episodeIsConsistent(validateMetadata({ ...series, videos: [null] }, 'series', 'tmdb:1396'), video), false,
    'Removing invalid rows entirely would incorrectly enable the legacy missing-episode-list allowance');
});

test('compact titles preserve identifier matching, conflicts and unambiguous name/year fallback', () => {
  const raw = { id: 'tt0133093', name: 'The Matrix', type: 'movie', _tmdbId: 603, releaseInfo: '1999' };
  const metadata = validateMetadata(raw, 'movie', 'tt0133093');
  const video = parseVideoId('movie', 'tt0133093');
  const choices = [
    { id: 1, title: 'The Matrix', type: 'movie', year: 1999, imdb_id: 'tt0133093', tmdb_id: 603, ...unused },
    { id: 2, title: 'The Matrix', type: 'movie', year: 1999, imdb_id: 'tt0133093', tmdb_id: 999, ...unused },
    { id: 3, title: 'The Matrix', type: 'tv', year: 1999, imdb_id: 'tt0133093', ...unused },
  ];
  assert.deepEqual(matchTitles(choices.map(compactTitle), metadata, video).map(value => value.id), [1]);
  assert.deepEqual(matchTitles(choices.map(compactTitle), metadata, video).map(value => value.id),
    matchTitles(choices, { ...raw, imdb_id: 'tt0133093', tmdb_id: '603' }, video).map(value => value.id));
  const fallback = [{ id: 4, title: 'The Matrix', type: 'movie', year: '1999', ...unused }];
  assert.deepEqual(matchTitles(fallback.map(compactTitle), metadata, video).map(value => value.id), [4]);
  assert.deepEqual(matchTitles([...fallback, { ...fallback[0], id: 5 }].map(compactTitle), metadata, video), []);
  assert.deepEqual(compactTitle(choices[0]), { id: 1, title: 'The Matrix', type: 'movie', year: 1999, imdb_id: 'tt0133093', tmdb_id: 603 });
  const withYear = compactMetadata({ ...metadata, year: 2000 });
  assert.deepEqual(matchTitles(fallback.map(compactTitle), withYear, video), [], 'Explicit year still takes precedence over releaseInfo');
});

test('compact releases retain stream display and filtering fields while dropping nested unused data', () => {
  const raw = { id: 10, title: { id: 1, type: 'tv', ...unused }, file_name: 'Show.S01E02.1080p.mkv',
    quality: '1080p', language: ['French', 'English'], subtitles: ['French'], size_bytes: '123456789',
    download_url: 'https://files.example/unused', ...unused };
  const compact = compactRelease(raw);
  assert.deepEqual(compact, { id: 10, title: { id: 1, type: 'tv' }, file_name: 'Show.S01E02.1080p.mkv',
    quality: '1080p', language: ['French', 'English'], subtitles: ['French'], size_bytes: '123456789' });
  assert.ok(JSON.stringify(compact).length < JSON.stringify(raw).length / 100);
  compact.language.push('German');
  assert.deepEqual(raw.language, ['French', 'English']);
  const video = parseVideoId('series', 'tt0903747:1:2');
  const titleIds = new Set([1]);
  for (const change of [{}, { file_name: 'Show.S01E02.zip' }, { file_name: 'Show.S01E03.mkv' },
    { file_name: 'Show.S01E02E03.mkv' }, { title: { id: 2, type: 'tv' } }, { title: { id: 1, type: 'movie' } }]) {
    const release = { ...raw, ...change };
    assert.equal(usableRelease(compactRelease(release), video, titleIds), usableRelease(release, video, titleIds));
  }
});
