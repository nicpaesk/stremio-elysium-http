import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/server.js';
import { createAddon } from '../src/addon.js';
import { loadConfig } from '../src/config.js';
import { ProfileStore } from '../src/profiles.js';
import { PROVIDERS, createProvider, providerInfo } from '../src/providers/index.js';

const elysiumKey = 'els_optional_playback_test';
const debridKey = 'optional_playback_provider_test';
const password = 'optional-playback-password';
const direct = 'https://c-2.1fichier.com/optionalplayback01';
const canonical = 'https://1fichier.com/?optionalprivatefile';
const movie = { id: 1, title: 'Movie', type: 'movie', tmdb_id: 42 };
const release = { id: 10, title: movie, file_name: 'Movie.1080p.mkv', quality: '1080p' };
const tokenOf = profile => new URL(profile.manifestUrl).pathname.split('/')[1];
const cookieOf = response => response.headers.get('set-cookie')?.split(';')[0];

function assertPrivate(value) {
  const text = JSON.stringify(value);
  for (const secret of [elysiumKey, debridKey, password, canonical]) assert.ok(!text.includes(secret));
}

async function fixture(t) {
  const realFetch = globalThis.fetch;
  const upstream = [], logs = [];
  // Use the production verification, metadata, Elysium, and provider clients.
  // Only external HTTP responses are mocked; every browser-side request below
  // goes through a real local HTTP server using the captured native fetch.
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(input);
    upstream.push({ host: url.hostname, path: url.pathname });
    assert.equal(options.redirect, 'manual');
    if (url.hostname === 'elysium-les5zamis.com') {
      assert.equal(options.headers.Authorization, `Bearer ${elysiumKey}`);
      assert.ok(!url.href.includes(elysiumKey));
      if (url.pathname === '/api/v1/me') return Response.json({ data: { id: 1 } });
      if (url.pathname === '/api/v1/titles') return Response.json({ data: [movie], meta: { last_page: 1 } });
      if (url.pathname === '/api/v1/ddls') return Response.json({ data: [release], meta: { last_page: 1 } });
      if (url.pathname === '/api/v1/ddls/10') return Response.json(release);
      if (url.pathname === '/api/v1/ddls/10/download' || url.pathname === '/api/v1/ddls/11/download') {
        return new Response(null, { status: 302, headers: { Location: url.pathname.includes('/11/') ? canonical : direct } });
      }
    }
    if (url.hostname === 'v3-cinemeta.strem.io') {
      assert.equal(url.pathname, '/meta/movie/tt0133093.json');
      assert.equal(options.headers?.Authorization, undefined);
      return Response.json({ meta: { id: 'tt0133093', type: 'movie', name: 'Movie', moviedb_id: 42 } });
    }
    if (url.hostname === 'api.alldebrid.com') {
      assert.equal(url.pathname, '/v4/user', 'This fixture must never unlock or fetch media');
      assert.equal(options.method, 'GET');
      assert.equal(options.headers.Authorization, `Bearer ${debridKey}`);
      return Response.json({ status: 'success', data: { user: {} } });
    }
    assert.fail(`Unexpected external request to ${url.hostname}${url.pathname}`);
  });
  const dataDir = mkdtempSync(join(tmpdir(), 'elysium-optional-playback-'));
  const config = { mode: 'multi', encryptionKey: 'b3'.repeat(32), dataDir, maxProfiles: 10, trustedProxyHops: 0 };
  const store = new ProfileStore(config);
  const server = createServer(config, { store, logger: { error: message => logs.push(message) } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  config.publicBaseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const request = (path, method = 'GET', body, cookie) => realFetch(config.publicBaseUrl + path, {
    method, redirect: 'manual',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: {
      ...(body === undefined ? {} : { Origin: config.publicBaseUrl, 'Content-Type': 'application/json' }),
      ...(cookie ? { Cookie: cookie } : {}),
    },
  });
  const create = async (settings = {}) => {
    const response = await request('/api/profiles', 'POST', { elysiumKey, password, ...settings });
    assert.equal(response.status, 201, await response.clone().text());
    const profile = await response.json(), cookie = cookieOf(response);
    assert.ok(cookie);
    assertPrivate(profile);
    return { profile, cookie };
  };
  const streams = async profile => {
    const response = await request(`/${tokenOf(profile)}/stream/movie/tt0133093.json`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assertPrivate(body);
    return body.streams;
  };
  return { request, create, streams, store, upstream, logs };
}

test('no provider is the default without adding a sixth paid provider', () => {
  assert.equal(Object.keys(PROVIDERS).length, 5);
  assert.equal(providerInfo().id, 'none');
  assert.equal(providerInfo('none').id, 'none');
  assert.equal(createProvider({ debridProvider: 'none' }), null);
});

test('single-account mode serves a direct manifest and playback with only an Elysium key', async t => {
  const config = loadConfig({ APP_MODE: 'single', ELYSIUM_API_KEY: elysiumKey, ADDON_TOKEN: 'a'.repeat(43) });
  const calls = [];
  const addon = createAddon(config, { fetchImpl: async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://elysium-les5zamis.com');
    assert.equal(options.headers.Authorization, `Bearer ${elysiumKey}`);
    calls.push(url.pathname);
    if (url.pathname === '/api/v1/ddls/10/download') return new Response(null, { status: 302, headers: { Location: direct } });
    assert.equal(url.pathname, '/api/v1/ddls/10');
    return Response.json(release);
  } });
  const server = createServer(config, { addon });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/${config.addonToken}`;
  assert.equal((await (await fetch(`${base}/manifest.json`)).json()).name, 'Elysium HTTP');
  const response = await fetch(`${base}/play/none/10`, { redirect: 'manual' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), direct);
  assert.deepEqual(calls, ['/api/v1/ddls/10/download', '/api/v1/ddls/10']);
});

test('Elysium-only hosted creation, login, listing and direct playback work without provider authentication', async t => {
  const f = await fixture(t);
  const { profile, cookie } = await f.create();
  assert.equal(profile.settings.debridProvider, 'none');
  assert.equal(profile.settings.hasDebridKey, false);
  assert.equal(Boolean(f.store.getByUuid(profile.uuid).settings.debridKey), false);
  assert.deepEqual(f.upstream, [{ host: 'elysium-les5zamis.com', path: '/api/v1/me' }]);

  const login = await f.request('/api/login', 'POST', { uuid: profile.uuid, password }, cookie);
  assert.equal(login.status, 200);
  const logged = await login.json();
  assert.equal(logged.manifestUrl, profile.manifestUrl);
  assert.equal(logged.settings.debridProvider, 'none');
  assert.equal(logged.settings.hasDebridKey, false);
  assertPrivate(logged);

  const manifest = await (await f.request(`/${tokenOf(profile)}/manifest.json`)).json();
  assert.equal(manifest.name, 'Elysium HTTP');
  const streams = await f.streams(profile);
  assert.equal(streams.length, 1);
  assert.match(streams[0].name, /HTTP/);
  assert.ok(streams[0].url.endsWith(`/${tokenOf(profile)}/play/none/10`));
  const playback = await f.request(`/${tokenOf(profile)}/play/none/10`);
  assert.equal(playback.status, 302);
  assert.equal(playback.headers.get('location'), direct);
  assert.ok(f.upstream.some(call => call.path === '/api/v1/ddls/10'));
  assert.ok(f.upstream.every(call => ['elysium-les5zamis.com', 'v3-cinemeta.strem.io'].includes(call.host)));
  assert.deepEqual(f.logs, []);
});

test('switching AllDebrid to no provider erases its key, keeps the installation and changes playback routes', async t => {
  const f = await fixture(t);
  const { profile, cookie } = await f.create({ debridProvider: 'alldebrid', debridKey });
  assert.equal(f.upstream.filter(call => call.host === 'api.alldebrid.com').length, 1);
  const originalStreams = await f.streams(profile);
  assert.ok(originalStreams[0].url.endsWith('/play/alldebrid/10'));
  const callsBefore = f.upstream.length;
  const response = await f.request('/api/profiles', 'PATCH', {
    uuid: profile.uuid, revision: profile.revision, debridProvider: 'none',
  }, cookie);
  assert.equal(response.status, 200, await response.clone().text());
  const saved = await response.json();
  assertPrivate(saved);
  assert.equal(saved.manifestUrl, profile.manifestUrl);
  assert.equal(saved.revision, profile.revision + 1);
  assert.equal(saved.settings.hasDebridKey, false);
  assert.equal(Boolean(f.store.getByUuid(profile.uuid).settings.debridKey), false);
  assert.deepEqual(f.upstream.slice(callsBefore), [], 'Removing a provider must not reverify unchanged Elysium credentials');
  assert.equal((await f.request(`/${tokenOf(profile)}/play/alldebrid/10`)).status, 404);
  const refreshed = await f.streams(saved);
  assert.ok(refreshed[0].url.endsWith('/play/none/10'));
  const playback = await f.request(`/${tokenOf(saved)}/play/none/10`);
  assert.equal(playback.status, 302);
  assert.equal(playback.headers.get('location'), direct);
  assert.equal(f.upstream.filter(call => call.host === 'api.alldebrid.com').length, 1);
  const login = await f.request('/api/login', 'POST', { uuid: profile.uuid, password });
  assert.equal(login.status, 200);
  const logged = await login.json();
  assert.equal(logged.settings.debridProvider, 'none');
  assert.equal(logged.settings.hasDebridKey, false);
  assert.equal(logged.manifestUrl, profile.manifestUrl);
});

test('selecting a provider still requires its key before any account request or profile change', async t => {
  const f = await fixture(t);
  for (const debridProvider of Object.keys(PROVIDERS)) {
    const response = await f.request('/api/profiles', 'POST', { elysiumKey, password, debridProvider });
    assert.equal(response.status, 400, debridProvider);
    assert.equal(response.headers.get('set-cookie'), null);
  }
  assert.deepEqual(f.upstream, []);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS count FROM profiles').get().count, 0);
  const { profile, cookie } = await f.create();
  const before = f.store.getByUuid(profile.uuid);
  const callsBefore = f.upstream.length;
  for (const debridProvider of Object.keys(PROVIDERS)) {
    const response = await f.request('/api/profiles', 'PATCH', {
      uuid: profile.uuid, revision: profile.revision, debridProvider,
    }, cookie);
    assert.equal(response.status, 400, debridProvider);
  }
  assert.deepEqual(f.store.getByUuid(profile.uuid), before);
  assert.equal(f.upstream.length, callsBefore);
});

test('a share link without a provider returns a safe actionable error instead of an unlock attempt', async t => {
  const f = await fixture(t);
  const { profile } = await f.create({ debridProvider: 'none' });
  const response = await f.request(`/${tokenOf(profile)}/play/none/11`);
  assert.equal(response.status, 422);
  assert.equal(response.headers.get('location'), null);
  const failure = await response.json();
  assert.equal(failure.error.code, 'PROVIDER_REQUIRED');
  assert.match(failure.error.message, /provider/i);
  assertPrivate(failure);
  assert.ok(f.upstream.every(call => call.host === 'elysium-les5zamis.com'));
  assert.deepEqual(f.upstream.map(call => call.path), ['/api/v1/me', '/api/v1/ddls/11/download']);
});
