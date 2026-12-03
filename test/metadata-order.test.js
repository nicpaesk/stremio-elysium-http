import test from 'node:test';
import assert from 'node:assert/strict';
import { episodeIsConsistent } from '../src/metadata.js';
import { parseVideoId } from '../src/matching.js';

const imdbId = 'tt1234567';
const metadata = (provider, videos) => ({
  id: imdbId,
  name: 'Example Series',
  type: 'series',
  imdb_id: imdbId,
  _imdbId: imdbId,
  _tmdbId: '42',
  _tvdbId: '84',
  _metaProvider: provider,
  videos,
});
const cases = [
  { namespace: 'tmdb', baseId: 'tmdb:42', otherProvider: 'tvdb' },
  { namespace: 'tvdb', baseId: 'tvdb:84', otherProvider: 'tmdb' },
];
const consistent = (meta, id) => episodeIsConsistent(meta, parseVideoId('series', id), { requireVideo: true });

test('metadata episode aliases require the requested numbering provider', () => {
  for (const { namespace, baseId } of cases) {
    const meta = metadata(namespace, [{ id: `${imdbId}:2:3`, season: 2, episode: 3 }]);
    assert.equal(consistent(meta, `${baseId}:2:3`), true, namespace);
  }
});

test('same-number episode aliases from another or unknown provider are rejected', () => {
  for (const { baseId, otherProvider } of cases) {
    for (const provider of [otherProvider, undefined]) {
      const meta = metadata(provider, [{ id: `${imdbId}:2:3`, season: 2, episode: 3 }]);
      assert.equal(consistent(meta, `${baseId}:2:3`), false, `${baseId} via ${provider}`);
    }
  }
});

test('an exact incoming episode ID is accepted across metadata providers', () => {
  for (const { baseId, otherProvider } of cases) {
    const id = `${baseId}:2:3`;
    const meta = metadata(otherProvider, [{ id, season: 2, episode: 3 }]);
    assert.equal(consistent(meta, id), true, baseId);
  }
  const id = `${imdbId}:2:3`;
  assert.equal(consistent(metadata('tmdb', [{ id, season: 2, episode: 3 }]), id), true);
});

test('exact episode IDs still reject conflicting season or episode fields', () => {
  for (const { baseId, otherProvider } of cases) {
    const id = `${baseId}:2:3`;
    for (const fields of [{ season: 1, episode: 3 }, { season: 2, episode: 4 }]) {
      assert.equal(consistent(metadata(otherProvider, [{ id, ...fields }]), id), false, baseId);
    }
  }
});

test('same-provider aliases still reject a visible numbering mismatch', () => {
  for (const { namespace, baseId } of cases) {
    for (const fields of [{ season: 1, episode: 3 }, { season: 2, episode: 4 }]) {
      const meta = metadata(namespace, [{ id: `${imdbId}:2:3`, ...fields }]);
      assert.equal(consistent(meta, `${baseId}:2:3`), false, namespace);
    }
  }
});

test('matching provider and episode numbers do not allow an unrelated title ID', () => {
  for (const { namespace, baseId } of cases) {
    const meta = metadata(namespace, [{ id: 'tt7654321:2:3', season: 2, episode: 3 }]);
    assert.equal(consistent(meta, `${baseId}:2:3`), false, namespace);
  }
});
