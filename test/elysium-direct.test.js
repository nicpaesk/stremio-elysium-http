import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createAddon } from '../src/addon.js';
import { Elysium, isDirectOneFichierUrl } from '../src/elysium.js';
import { AddonError } from '../src/errors.js';
import { createServer } from '../src/server.js';
import { PROVIDERS } from '../src/providers/index.js';

const direct = 'https://c-2.1fichier.com/mockasset01';
const secondDirect = 'https://a-16.1fichier.com/mockasset02';
const canonical = 'https://1fichier.com/?mockfile';
const release = { id: 10, title: { id: 1, type: 'movie' }, file_name: 'Movie.1080p.mkv' };

function fixture({ provider = 'alldebrid', playback = 60, target = () => direct, metadata = () => release } = {}) {
  const config = {
    addonToken: 'a'.repeat(43), publicBaseUrl: 'http://localhost:7000', maxStreams: 30,
    elysiumKey: 'elysiumprivatekey', debridKey: 'providerprivatekey', debridProvider: provider,
    cacheTtl: { metadata: 3600, releases: 300, hoster: 1800, playback },
  };
  let time = 0;
  const calls = { download: 0, metadata: 0, provider: 0, urls: [] };
  const elysium = new Elysium(config.elysiumKey, { fetchImpl: async (url, options) => {
    const parsed = new URL(url);
    calls.urls.push(parsed.href);
    // Both authenticated requests must stay on the Elysium API. In particular,
    // the already resolved download URL must never be fetched by this server.
    assert.equal(parsed.origin, 'https://elysium-les5zamis.com');
    assert.equal(options.headers.Authorization, `Bearer ${config.elysiumKey}`);
    assert.equal(options.redirect, 'manual');
    assert.ok(!parsed.href.includes(config.elysiumKey));
    if (parsed.pathname === '/api/v1/ddls/10/download') {
      calls.download++;
      return new Response(null, { status: 302, headers: { Location: target(calls.download) } });
    }
    assert.equal(parsed.pathname, '/api/v1/ddls/10');
    calls.metadata++;
    return Response.json(await metadata(calls.metadata));
  } });
  const addon = createAddon(config, {
    elysium, now: () => time,
    debrid: { resolve: async (url, id) => {
      calls.provider++;
      assert.equal(url, canonical);
      assert.equal(String(id), '10');
      return { url: 'https://cdn.example/Movie.mkv', filename: 'Movie.mkv' };
    } },
  });
  return { addon, config, calls, advance: ms => { time += ms; } };
}

test('direct 1Fichier recognition accepts only the observed HTTPS download-server URL shape', () => {
  for (const url of [direct, secondDirect, 'https://Z-123.1fichier.com/ABC123']) {
    assert.equal(isDirectOneFichierUrl(url), true, url);
  }
  for (const url of [
    canonical, 'https://www.1fichier.com/?mockfile',
    'https://c-2.1fichier.com.attacker.example/mockasset01',
    'https://attacker.example/c-2.1fichier.com/mockasset01',
    'https://user:password@c-2.1fichier.com/mockasset01',
    'https://c-2.1fichier.com:8443/mockasset01',
    'https://download.1fichier.com/mockasset01', 'https://ab-2.1fichier.com/mockasset01',
    'http://c-2.1fichier.com/mockasset01', '//c-2.1fichier.com/mockasset01',
    `${direct}?key=secret`, `${direct}#secret`,
    'https://c-2.1fichier.com/', 'https://c-2.1fichier.com/a/b',
    'https://c-2.1fichier.com/file.mkv', 'https://c-2.1fichier.com/%61bc',
    '', null, {},
  ]) assert.equal(isDirectOneFichierUrl(url), false, String(url));
});

test('Elysium rejects unsafe redirect variants before any provider or media request', async () => {
  for (const target of [
    'https://c-2.1fichier.com.attacker.example/mockasset01',
    'https://user:password@c-2.1fichier.com/mockasset01',
    'https://c-2.1fichier.com:8443/mockasset01',
    'https://1fichier.com:8443/?mockfile',
    'https://download.1fichier.com/mockasset01',
    'http://c-2.1fichier.com/mockasset01',
    `${direct}?key=secret`, `${direct}#secret`,
  ]) {
    const f = fixture({ target: () => target });
    await assert.rejects(f.addon.play('10'), { code: 'ELYSIUM_INVALID_REDIRECT' });
    assert.equal(f.calls.download, 1);
    assert.equal(f.calls.metadata, 0);
    assert.equal(f.calls.provider, 0);
  }
});

test('all five configured providers bypass unlocking for direct Elysium links without fetching media', async () => {
  assert.equal(Object.keys(PROVIDERS).length, 5);
  for (const provider of Object.keys(PROVIDERS)) {
    // A verified Elysium download URL does not need a filename extension;
    // the TV fixture also checks the HTTP API's "tv" type convention.
    const metadata = provider === 'onefichier'
      ? () => ({ ...release, title: { type: 'tv' }, file_name: 'Show.S01E01.1080p' })
      : () => release;
    const f = fixture({ provider, metadata });
    assert.equal(await f.addon.play('10', provider), direct, provider);
    assert.equal(f.calls.download, 1);
    assert.equal(f.calls.metadata, 1);
    assert.equal(f.calls.provider, 0);
    assert.deepEqual(f.calls.urls, [
      'https://elysium-les5zamis.com/api/v1/ddls/10/download',
      'https://elysium-les5zamis.com/api/v1/ddls/10',
    ]);
  }
});

test('canonical 1Fichier links still use the configured provider and skip direct-file metadata', async () => {
  const f = fixture({ target: () => canonical });
  assert.equal(await f.addon.play('10'), 'https://cdn.example/Movie.mkv');
  assert.equal(f.calls.download, 1);
  assert.equal(f.calls.metadata, 0);
  assert.equal(f.calls.provider, 1);
});

test('direct playback rejects mismatched metadata, unsupported types and archive files', async () => {
  const cases = [
    [null, 'ELYSIUM_INVALID_RESPONSE'],
    [{ data: release }, 'ELYSIUM_INVALID_RESPONSE'],
    [{ ...release, id: 11 }, 'ELYSIUM_INVALID_RESPONSE'],
    [{ ...release, id: undefined }, 'ELYSIUM_INVALID_RESPONSE'],
    [{ ...release, title: { type: 'series' } }, 'UNSUPPORTED_FILE'],
    [{ ...release, title: null }, 'UNSUPPORTED_FILE'],
    [{ ...release, file_name: undefined }, 'UNSUPPORTED_FILE'],
    [{ ...release, file_name: '' }, 'UNSUPPORTED_FILE'],
    [{ ...release, file_name: '   ' }, 'UNSUPPORTED_FILE'],
    ...['Movie.rar', 'Movie.zip', 'Movie.mkv.001', 'Movie.zip.mkv'].map(file_name => [{ ...release, file_name }, 'UNSUPPORTED_FILE']),
  ];
  for (const [metadata, code] of cases) {
    const f = fixture({ metadata: () => metadata });
    await assert.rejects(f.addon.play('10'), { code });
    assert.equal(f.calls.metadata, 1);
    assert.equal(f.calls.provider, 0);
  }
});

test('direct playback retains the existing ban on credentials in final URLs', async () => {
  for (const secret of ['elysiumprivatekey', 'providerprivatekey']) {
    const f = fixture({ target: () => `https://c-2.1fichier.com/${secret}` });
    await assert.rejects(f.addon.play('10'), error => {
      assert.equal(error.code, 'INVALID_PLAYBACK_URL');
      assert.ok(!error.message.includes(secret));
      return true;
    });
    assert.equal(f.calls.provider, 0);
  }
});

test('direct download URLs expire at the playback TTL even when the hoster TTL is longer', async () => {
  const f = fixture({ playback: 1, target: count => count === 1 ? direct : secondDirect });
  assert.equal(await f.addon.play('10'), direct);
  f.advance(999);
  assert.equal(await f.addon.play('10'), direct);
  assert.equal(f.calls.download, 1);
  f.advance(1);
  assert.equal(await f.addon.play('10'), secondDirect);
  assert.equal(f.calls.download, 2);
  assert.equal(f.calls.metadata, 2);
  assert.equal(f.calls.provider, 0);
});

test('zero playback TTL still coalesces concurrent direct playback but fetches a fresh URL on retry', async () => {
  let releaseMetadata, metadataStarted;
  const pending = new Promise(resolve => { releaseMetadata = resolve; });
  const started = new Promise(resolve => { metadataStarted = resolve; });
  const f = fixture({
    playback: 0, target: count => count === 1 ? direct : secondDirect,
    metadata: async () => { metadataStarted(); await pending; return release; },
  });
  const playing = Promise.all([f.addon.play('10'), f.addon.play('10'), f.addon.play('10')]);
  await started;
  assert.equal(f.calls.download, 1);
  assert.equal(f.calls.metadata, 1);
  releaseMetadata();
  assert.deepEqual(await playing, [direct, direct, direct]);
  assert.equal(await f.addon.play('10'), secondDirect);
  assert.equal(f.calls.download, 2);
  assert.equal(f.calls.metadata, 2);
  assert.equal(f.calls.provider, 0);
});

test('single and hosted HTTP playback return direct redirects for Range GETs without consuming HEAD requests', async t => {
  for (const mode of ['single', 'multi']) await t.test(mode, async t => {
    const f = fixture();
    const config = { ...f.config, mode };
    const profile = { uuid: randomUUID(), revision: 1, installToken: config.addonToken, settings: f.config };
    const server = createServer(config, mode === 'single' ? { addon: f.addon } : {
      store: { getByInstall: token => {
        if (token !== profile.installToken) throw new AddonError('PROFILE_NOT_FOUND', 'Profile not found.', 404);
        return profile;
      } },
      addonFactory: () => f.addon,
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}/${config.addonToken}/play/alldebrid/10`;
    const head = await fetch(url, { method: 'HEAD', redirect: 'manual' });
    assert.equal(head.status, 200);
    assert.equal(f.calls.download, 0);
    const response = await fetch(url, { headers: { Range: 'bytes=0-' }, redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), direct);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal(await response.text(), '');
    assert.equal(f.calls.download, 1);
    assert.equal(f.calls.metadata, 1);
    assert.equal(f.calls.provider, 0);
  });
});
