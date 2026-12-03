import test from 'node:test';
import assert from 'node:assert/strict';
import { createAddon } from '../src/addon.js';
import { createServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { Cache } from '../src/cache.js';
import { PROVIDERS } from '../src/providers/index.js';

const config = { addonToken: 'a'.repeat(64), publicBaseUrl: 'http://localhost:7000', maxStreams: 30, elysiumKey: 'secret-e', debridProvider: 'alldebrid', debridKey: 'secret-ad' };
function fixture(provider = 'alldebrid') {
  const calls = { titles: 0, releases: 0, hoster: 0, unlock: 0 };
  const addon = createAddon({ ...config, debridProvider: provider }, {
    metadata: async () => ({ name: 'Example Show', moviedb_id: 42 }),
    elysium: {
      searchTitles: async () => { calls.titles++; return [{ id: 1, title: 'Localized Show', type: 'tv', tmdb_id: 42 }]; },
      releases: async () => { calls.releases++; return [
        { id: 10, title: { id: 1, type: 'tv' }, file_name: 'Show.S01E01.1080p', quality: 'WEB 1080p', size_bytes: 1073741824, language: ['French'] },
        { id: 11, title: { id: 1, type: 'tv' }, file_name: 'Show.S01E02.720p', quality: 'WEB 720p' },
        { id: 12, title: { id: 1, type: 'tv' }, file_name: 'Show.S01.Complete.zip' },
        { id: 13, title: { id: 99, type: 'tv' }, file_name: 'Wrong.S01E01.mkv' },
      ]; },
      hosterLink: async () => { calls.hoster++; return 'https://1fichier.com/?private'; },
    },
    debrid: { resolve: async () => { calls.unlock++; return { url: 'https://cdn.example/video.mkv', filename: 'video.mkv' }; } },
  });
  return { addon, calls };
}

test('lists matched episodes without unlocking, reuses title results across episodes', async () => {
  const { addon, calls } = fixture();
  const first = await addon.streams('series', 'tt0903747:1:1');
  assert.equal(first.streams.length, 1);
  assert.equal(first.streams[0].url, `${config.publicBaseUrl}/${config.addonToken}/play/alldebrid/10`);
  assert.equal(first.streams[0].behaviorHints.notWebReady, true);
  assert.equal(first.streams[0].behaviorHints.videoSize, 1073741824);
  assert.match(first.streams[0].title, /French/);
  assert.ok(!JSON.stringify(first).includes('secret-e'));
  assert.ok(!JSON.stringify(first).includes('1fichier'));
  assert.equal((await addon.streams('series', 'tt0903747:1:2')).streams.length, 1);
  assert.deepEqual(calls, { titles: 1, releases: 1, hoster: 0, unlock: 0 });
});

test('invalid IDs never call upstream services', async () => {
  const { addon, calls } = fixture();
  assert.deepEqual((await addon.streams('movie', '../me')).streams, []);
  assert.deepEqual(calls, { titles: 0, releases: 0, hoster: 0, unlock: 0 });
});

test('concurrent playback resolves once and uses a short-lived URL cache', async () => {
  const { addon, calls } = fixture();
  const links = await Promise.all([addon.play('10'), addon.play('10')]);
  assert.equal(links[0], links[1]);
  assert.equal(calls.hoster, 1); assert.equal(calls.unlock, 1);
});

test('rejects archive filenames returned by AllDebrid', async () => {
  const addon = createAddon(config, { elysium: { hosterLink: async () => 'https://1fichier.com/?x' }, debrid: { resolve: async () => ({ url: 'https://cdn.example/pack.zip', filename: 'pack.zip' }) } });
  await assert.rejects(addon.play('10'), { code: 'UNSUPPORTED_FILE' });
});

test('cache expires and retries failed requests', async () => {
  let now = 0, attempts = 0;
  const cache = new Cache(100, 2, () => now);
  cache.set('a', 1); now = 101;
  assert.equal(cache.get('a'), undefined);
  await assert.rejects(cache.load('b', async () => { attempts++; throw new Error('test'); }));
  assert.equal(await cache.load('b', async () => { attempts++; return 2; }), 2);
  assert.equal(attempts, 2);
  cache.set('c', 3); cache.set('d', 4); assert.equal(cache.get('b'), undefined);
});

test('HTTP integration: manifest, stream, CORS, token gate, HEAD and playback redirect', async t => {
  const { addon, calls } = fixture();
  const server = createServer(config, { addon });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${origin}/manifest.json`)).status, 404);
  assert.equal((await fetch(`${origin}/wrong/manifest.json`)).status, 404);
  const manifest = await fetch(`${origin}/${config.addonToken}/manifest.json`);
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers.get('access-control-allow-origin'), '*');
  assert.equal(manifest.headers.get('cache-control'), 'private, no-store');
  assert.equal((await manifest.json()).resources[0].name, 'stream');
  const streams = await fetch(`${origin}/${config.addonToken}/stream/series/tt0903747%3A1%3A1.json`);
  const body = await streams.json();
  assert.equal(body.streams.length, 1);
  assert.equal(body.streams[0].title, 'Show.S01E01.1080p\nAudio: French\n1.00 GiB');
  assert.equal(Object.hasOwn(body.streams[0], 'description'), false);
  const playUrl = `${origin}/${config.addonToken}/play/10`;
  assert.equal((await fetch(playUrl, { method: 'OPTIONS' })).status, 204);
  assert.equal((await fetch(playUrl, { method: 'HEAD' })).status, 200);
  assert.equal(calls.unlock, 0);
  const playback = await fetch(playUrl, { redirect: 'manual' });
  assert.equal(playback.status, 302);
  assert.equal(playback.headers.get('location'), 'https://cdn.example/video.mkv');
  assert.equal((await fetch(playUrl, { method: 'POST' })).status, 405);
});

test('HTTP errors and logs never expose raw provider errors', async t => {
  const logs = [];
  const server = createServer(config, { addon: { streams: async () => { throw new Error('TOP_SECRET_KEY'); } }, logger: { error: x => logs.push(x) } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/${config.addonToken}/stream/movie/tt0133093.json`);
  assert.equal(res.status, 500);
  assert.ok(!(await res.text()).includes('TOP_SECRET'));
  assert.deepEqual(logs, ['[addon] INTERNAL_ERROR']);
});

test('configuration requires secrets, a strong install token, and a valid origin', () => {
  const env = { ELYSIUM_API_KEY: 'test', DEBRID_PROVIDER: 'alldebrid', ALLDEBRID_API_KEY: 'test', ADDON_TOKEN: 'a'.repeat(64) };
  assert.equal(loadConfig(env).port, 7000);
  assert.throws(() => loadConfig({ ...env, ADDON_TOKEN: 'short' }));
  assert.throws(() => loadConfig({ ...env, PUBLIC_BASE_URL: 'https://user:pass@example.com' }));
  assert.throws(() => loadConfig({ ...env, ALLDEBRID_API_KEY: '' }));
});

for (const [id, info] of Object.entries(PROVIDERS)) {
  test(`${info.name}: stream labels, playback URL and binge group identify the provider`, async () => {
    const { addon, calls } = fixture(id);
    assert.equal(addon.manifest.name, `Elysium HTTP · ${info.name}`);
    const { streams } = await addon.streams('series', 'tt0903747:1:1');
    for (const stream of streams) {
      assert.equal(stream.title, 'Show.S01E01.1080p\nAudio: French\n1.00 GiB');
      // Stremio aliases title to description and rejects a stream containing both.
      assert.equal(Object.hasOwn(stream, 'description'), false);
    }
    assert.match(streams[0].name, new RegExp(`Elysium · ${info.tag}`));
    assert.equal(streams[0].url, `${config.publicBaseUrl}/${config.addonToken}/play/${id}/10`);
    assert.ok(streams[0].behaviorHints.bingeGroup.startsWith(`elysium-${id}-`));
    assert.equal(calls.unlock, 0);
    const other = id === 'alldebrid' ? 'realdebrid' : 'alldebrid';
    await assert.rejects(addon.play('10', other), { code: 'PROVIDER_CHANGED' });
    assert.equal(calls.hoster, 0);
  });
}

test('switching providers rejects stale named and legacy AllDebrid links before any work', async t => {
  const { addon, calls } = fixture('realdebrid');
  const server = createServer({ ...config, debridProvider: 'realdebrid' }, { addon });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/${config.addonToken}/play`;
  for (const suffix of ['/10', '/alldebrid/10', '/unknown/10']) {
    for (const method of ['GET', 'HEAD']) assert.equal((await fetch(base + suffix, { method, redirect: 'manual' })).status, 404);
  }
  assert.equal(calls.hoster, 0); assert.equal(calls.unlock, 0);
  const response = await fetch(`${base}/realdebrid/10`, { redirect: 'manual' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), 'https://cdn.example/video.mkv');
  assert.equal(calls.unlock, 1);
});

test('playback refuses API credentials reflected in upstream URLs for every provider', async () => {
  for (const provider of Object.keys(PROVIDERS)) {
    for (const secret of [config.elysiumKey, config.debridKey]) {
      const addon = createAddon({ ...config, debridProvider: provider }, {
        elysium: { hosterLink: async () => 'https://1fichier.com/?x' },
        debrid: { resolve: async () => ({ url: `https://cdn.example/video.mkv?key=${secret}`, filename: 'video.mkv' }) },
      });
      await assert.rejects(addon.play('10'), { code: 'INVALID_PLAYBACK_URL' });
    }
  }
});
