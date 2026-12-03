import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVideoId, matchTitles, matchesEpisode, usableRelease, isArchive } from '../src/matching.js';

const video = parseVideoId('movie', 'tt0133093');
test('parses Cinemeta movie and episode IDs, including specials', () => {
  assert.equal(video.imdbId, 'tt0133093');
  assert.deepEqual(parseVideoId('series', 'tt0903747:0:1'), { type: 'series', apiType: 'tv', imdbId: 'tt0903747', season: 0, episode: 1 });
  for (const [type, id] of [['movie', 'tt0133093:1:1'], ['series', 'tt0903747'], ['series', 'tt0903747:1:0'], ['movie', '../../me'], ['other', 'tt0133093']]) assert.equal(parseVideoId(type, id), null);
});

test('TMDB identity matches localized names and excludes remakes and other media types', () => {
  const titles = [
    { id: 1, title: 'Matrix', year: 1999, tmdb_id: 603, type: 'movie' },
    { id: 2, title: 'The Matrix', year: 1999, tmdb_id: 604, type: 'movie' },
    { id: 3, title: 'Matrix', year: 1999, tmdb_id: 603, type: 'tv' },
  ];
  assert.deepEqual(matchTitles(titles, { name: 'The Matrix', year: '1999', moviedb_id: 603 }, video).map(x => x.id), [1]);
  assert.deepEqual(matchTitles([titles[1]], { name: 'The Matrix', year: '1999', moviedb_id: 603 }, video), []);
});

test('fallback needs exact normalized title and year and rejects ambiguity', () => {
  const row = { id: 1, title: 'Amélie', year: 2001, type: 'movie' };
  const meta = { name: 'Amelie', year: '2001' };
  assert.deepEqual(matchTitles([row], meta, video), [row]);
  assert.deepEqual(matchTitles([row], { ...meta, year: undefined }, video), []);
  assert.deepEqual(matchTitles([row, { ...row, id: 2 }], meta, video), []);
  assert.deepEqual(matchTitles([{ ...row, imdb_id: 'tt0000001' }], meta, video), []);
});

test('episode matching excludes wrong seasons, packs and multi-episode releases', () => {
  for (const name of ['Show.S01E02.1080p.mkv', 'Show.1x02.mkv', 'Show S1 E2 FRENCH', 'Show.s01e02']) assert.equal(matchesEpisode(name, 1, 2), true, name);
  for (const name of ['Show.S01E20.mkv', 'Show.S02E02.mkv', 'Show.S01.Complete', 'Show.S01E02E03.mkv', 'Show.S01E02-E03.mkv', 'Show.S01E02-03.mkv', 'Show.S01E02.S01E03.mkv', 'Show.1x02x03.mkv', 'Show.S01E01-02.mkv']) assert.equal(matchesEpisode(name, 1, 2), false, name);
});

test('release filtering checks parent title and rejects archives', () => {
  const row = { id: 5, title: { id: 1, type: 'movie' }, file_name: 'Matrix.1999.mkv' };
  assert.equal(usableRelease(row, video, new Set([1])), true);
  assert.equal(usableRelease(row, video, new Set([2])), false);
  for (const filename of ['Film.rar', 'Film.part01.rar', 'Film.zip', 'Film.7z', 'Film.iso', 'Film.mkv.001']) {
    assert.equal(isArchive(filename), true);
    assert.equal(usableRelease({ ...row, file_name: filename }, video, new Set([1])), false);
  }
});

test('parses TMDB and TVDB base identifiers and explicit episodes safely', () => {
  assert.deepEqual(parseVideoId('movie', 'tmdb:603'), { type: 'movie', apiType: 'movie', tmdbId: '603' });
  assert.deepEqual(parseVideoId('series', 'tvdb:81189:0:1'), { type: 'series', apiType: 'tv', tvdbId: '81189', season: 0, episode: 1 });
  assert.equal(parseVideoId('series', 'tmdb:1396:1:2').episode, 2);
  for (const id of ['tmdb:0', 'tvdb:-1', 'tmdb:001', 'tmdb:1/movie', 'tmdb:1?x=y', 'tvdb:999999999999999', 'kitsu:1', 'tvdb:1:2:3']) assert.equal(parseVideoId('movie', id), null, id);
  for (const id of ['tmdb:1', 'tvdb:1:1:0', 'tvdb:1:1000:1', 'tmdb:1:1:1:1']) assert.equal(parseVideoId('series', id), null, id);
});

test('matches native TMDB/TVDB identities without equating absent IMDb values', () => {
  const tmdbVideo = parseVideoId('movie', 'tmdb:603');
  const rows = [
    { id: 1, type: 'movie', title: 'Localized', tmdb_id: 603 },
    { id: 2, type: 'movie', title: 'Different', tmdb_id: 604 },
    { id: 3, type: 'movie', title: 'No identifiers' },
  ];
  assert.deepEqual(matchTitles(rows, { name: 'The Matrix' }, tmdbVideo).map(row => row.id), [1]);
  assert.deepEqual(matchTitles([rows[2]], { name: 'The Matrix' }, tmdbVideo), []);
  const tvdbVideo = parseVideoId('series', 'tvdb:81189:1:1');
  assert.deepEqual(matchTitles([{ id: 4, type: 'tv', tvdb_id: 81189 }], { name: 'Show' }, tvdbVideo).map(row => row.id), [4]);
});

test('a conflicting external identifier vetoes a match even if another identifier agrees', () => {
  const row = { id: 1, type: 'movie', title: 'The Matrix', year: 1999, tmdb_id: 603, imdb_id: 'tt0000001' };
  assert.deepEqual(matchTitles([row], { name: 'The Matrix', year: '1999', tmdb_id: 603 }, video), []);
});
