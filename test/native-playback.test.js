import test from 'node:test';
import assert from 'node:assert/strict';
import { createAddon } from '../src/addon.js';
import { createServer } from '../src/server.js';
import { OneFichier, OneFichierState } from '../src/providers/onefichier.js';

const config = { addonToken: 'a'.repeat(64), publicBaseUrl: 'http://localhost:7000', maxStreams: 30,
  elysiumKey: 'els_native_fixture', debridProvider: 'onefichier', debridKey: 'native-fixture-key' };

test('native playback reuses a URL across repeated Range requests without repeated token generation', async t => {
  let now = 0;
  const paths = [];
  const state = new OneFichierState({ now: () => now, wait: async ms => { now += ms; } });
  const debrid = new OneFichier(config.debridKey, { state, fetchImpl: async (url, options) => {
    paths.push(url.pathname);
    assert.equal(options.headers.Authorization, `Bearer ${config.debridKey}`);
    if (url.pathname.endsWith('/file/info.cgi')) return Response.json({ status: 'OK', filename: 'Example.S01E01.mkv', size: 10000000 });
    assert.equal(url.pathname, '/v1/download/get_token.cgi');
    assert.deepEqual(JSON.parse(options.body), { url: 'https://1fichier.com/?fixture', single: 0, no_ssl: 0, cdn: 0 });
    return Response.json({ status: 'OK', url: `https://a-1.1fichier.com/media${paths.length}` });
  } });
  const addon = createAddon(config, { debrid, now: () => now,
    metadata: async () => ({ name: 'Example', moviedb_id: 42 }),
    elysium: {
      searchTitles: async () => [{ id: 1, title: 'Example', type: 'tv', tmdb_id: 42 }],
      releases: async () => [{ id: 10, title: { id: 1, type: 'tv' }, file_name: 'Example.S01E01.mkv' }],
      hosterLink: async () => 'https://1fichier.com/?fixture',
    },
  });
  const server = createServer(config, { addon });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/${config.addonToken}`;
  const streams = await fetch(`${base}/stream/series/tt0903747%3A1%3A1.json`);
  assert.equal((await streams.json()).streams.length, 1);
  const url = `${base}/play/onefichier/10`;
  assert.equal((await fetch(url, { method: 'HEAD' })).status, 200);
  assert.equal(paths.length, 0, 'listing and preflight must not use the 1Fichier API');
  const ranges = ['bytes=0-1023', 'bytes=8000000-', 'bytes=1000000-', 'bytes=5000000-', 'bytes=0-'];
  const replies = await Promise.all(ranges.map(Range => fetch(url, { headers: { Range }, redirect: 'manual' })));
  for (const response of replies) {
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), 'https://a-1.1fichier.com/media2');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  assert.equal(paths.length, 2);
  assert.equal((await fetch(url, { redirect: 'manual' })).headers.get('location'), 'https://a-1.1fichier.com/media2');
  assert.equal(paths.length, 2);
  now += 60000;
  assert.equal((await fetch(url, { redirect: 'manual' })).headers.get('location'), 'https://a-1.1fichier.com/media4');
  assert.equal(paths.length, 4, 'expired playback cache must allow a fresh token');
});

test('native API flood cooldown reaches the player as Retry-After and prevents retry storms', async t => {
  let now = 0, calls = 0;
  const state = new OneFichierState({ now: () => now, wait: async ms => { now += ms; } });
  const debrid = new OneFichier(config.debridKey, { state, fetchImpl: async () => {
    calls++;
    return Response.json({ status: 'KO', message: 'Flood detected: IP Locked #405' }, { status: 403 });
  } });
  const addon = createAddon(config, { debrid, elysium: { hosterLink: async () => 'https://1fichier.com/?fixture' } });
  const server = createServer(config, { addon, logger: { error() {} } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/${config.addonToken}/play/onefichier/10`;
  const first = await fetch(url);
  assert.equal(first.status, 503);
  assert.equal(first.headers.get('retry-after'), '600');
  assert.equal((await first.json()).error.code, 'ONEFICHIER_RATE_LIMITED');
  now = 10000;
  const second = await fetch(url);
  assert.equal(second.status, 503);
  assert.equal(second.headers.get('retry-after'), '590');
  assert.equal(calls, 1);
});
