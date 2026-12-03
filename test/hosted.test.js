import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/server.js';
import { createAddon, manifest } from '../src/addon.js';

const details = { elysiumKey: 'els_user_one_secret', debridKey: 'debrid_one_secret', debridProvider: 'alldebrid', language: '', maxStreams: 30 };
const tokenOf = result => new URL(result.manifestUrl).pathname.split('/')[1];
const managementOf = result => new URLSearchParams(new URL(result.managementUrl).hash.slice(1)).get('manage');

async function fixture(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'elysium-http-'));
  const config = { mode: 'multi', encryptionKey: 'a1'.repeat(32), dataDir, maxProfiles: 10, trustedProxyHops: 0 };
  const logs = [], verified = [], calls = [];
  const server = createServer(config, {
    logger: { error: x => logs.push(x) },
    verifyProfile: async settings => { verified.push(settings); },
    addonFactory: settings => createAddon(settings, {
      metadata: async () => ({ name: 'Movie', moviedb_id: 42 }),
      elysium: {
        searchTitles: async () => [{ id: 1, title: 'Movie', type: 'movie', tmdb_id: 42 }],
        releases: async () => { calls.push(['releases', settings.elysiumKey]); return [{ id: 10, title: { id: 1, type: 'movie' }, file_name: 'Movie.1080p.mkv', quality: '1080p', language: [settings.language || 'English'] }]; },
        hosterLink: async () => 'https://1fichier.com/?test',
      },
      debrid: { resolve: async () => { calls.push(['resolve', settings.debridKey]); return { url: `https://cdn.example/${settings.elysiumKey === details.elysiumKey ? 'one' : 'two'}.mkv`, filename: 'Movie.mkv' }; } },
    }), ...options,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  config.publicBaseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await new Promise(resolve => server.close(resolve)); rmSync(dataDir, { recursive: true, force: true }); });
  const request = (path, method, body, extra = {}) => fetch(`${config.publicBaseUrl}${path}`, {
    method, redirect: 'manual', ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Origin: config.publicBaseUrl } }), ...extra,
  });
  const create = async body => {
    const res = await request('/api/profiles', 'POST', body);
    assert.equal(res.status, 201);
    return res.json();
  };
  return { request, create, config, logs, verified, calls };
}

test('public setup serves local assets and an unconfigured manifest without private streams', async t => {
  const f = await fixture(t);
  const page = await f.request('/configure');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.match(await page.text(), /configuration-form/);
  for (const path of ['/assets/configure.js', '/assets/configure.css', '/health']) assert.equal((await f.request(path)).status, 200);
  const manifest = await (await f.request('/manifest.json')).json();
  assert.equal(manifest.behaviorHints.configurationRequired, true);
  assert.equal(manifest.behaviorHints.configurable, true);
  assert.equal((await f.request('/stream/movie/tt0133093.json')).status, 404);
});

test('two users receive independent accounts, caches, links and playback redirects', async t => {
  const f = await fixture(t);
  const a = await f.create(details);
  const b = await f.create({ ...details, elysiumKey: 'els_user_two_secret', debridKey: 'debrid_two_secret', language: 'French' });
  for (const secret of [details.elysiumKey, details.debridKey, 'els_user_two_secret', 'debrid_two_secret']) assert.ok(!JSON.stringify([a, b]).includes(secret));
  assert.notEqual(tokenOf(a), tokenOf(b));
  assert.notEqual(managementOf(a), tokenOf(a));
  for (const profile of [a, b]) {
    const base = `/${tokenOf(profile)}`;
    const manifest = await f.request(`${base}/manifest.json`);
    assert.equal(manifest.headers.get('access-control-allow-origin'), '*');
    assert.equal((await manifest.json()).behaviorHints.configurationRequired, false);
    const getStreams = async () => (await (await f.request(`${base}/stream/movie/tt0133093.json`)).json()).streams;
    const [first, repeated] = await Promise.all([getStreams(), getStreams()]);
    assert.equal(first.length, 1); assert.deepEqual(first, repeated);
    assert.ok(first[0].url.startsWith(f.config.publicBaseUrl + base));
    assert.equal((await f.request(`${base}/play/alldebrid/10`, 'HEAD')).status, 200);
    const play = await f.request(`${base}/play/alldebrid/10`);
    assert.equal(play.status, 302);
    assert.equal(play.headers.get('location'), `https://cdn.example/${profile === a ? 'one' : 'two'}.mkv`);
    assert.equal((await f.request(`${base}/play/alldebrid/10`)).status, 302);
    assert.equal((await f.request(`${base}/play/realdebrid/10`)).status, 404);
  }
  assert.deepEqual(f.calls, [['releases', details.elysiumKey], ['resolve', details.debridKey], ['releases', 'els_user_two_secret'], ['resolve', 'debrid_two_secret']]);
  assert.equal((await f.request(`/${managementOf(a)}/manifest.json`)).status, 404);
  assert.equal((await f.request('/api/profiles/read', 'POST', { managementToken: tokenOf(a) })).status, 404);
});

test('management never returns keys, edits rotate links, switching requires a new key and deletion revokes access', async t => {
  const f = await fixture(t);
  const a = await f.create(details), managementToken = managementOf(a);
  const read = await (await f.request('/api/profiles/read', 'POST', { managementToken })).json();
  assert.equal(read.manifestUrl, a.manifestUrl);
  assert.equal(read.settings.hasElysiumKey, true);
  assert.ok(!JSON.stringify(read).includes(details.debridKey));
  // Warm the cache before rotation, then ensure the cached add-on cannot serve the revoked link.
  await f.request(`/${tokenOf(a)}/manifest.json`);
  const updated = await f.request('/api/profiles', 'PATCH', { managementToken, elysiumKey: '', debridKey: '', language: 'French' });
  assert.equal(updated.status, 200);
  const b = await updated.json();
  assert.equal(f.verified.at(-1).debridKey, details.debridKey);
  assert.equal(b.managementUrl, a.managementUrl);
  assert.equal((await f.request(`/${tokenOf(a)}/manifest.json`)).status, 404);
  assert.equal((await f.request(`/${tokenOf(b)}/manifest.json`)).status, 200);
  assert.equal((await f.request('/api/profiles', 'PATCH', { managementToken, debridProvider: 'realdebrid' })).status, 400);
  const c = await (await f.request('/api/profiles', 'PATCH', { managementToken, debridProvider: 'realdebrid', debridKey: 'new_provider_key' })).json();
  assert.equal((await (await f.request(`/${tokenOf(c)}/manifest.json`)).json()).name, 'Elysium HTTP · Real-Debrid');
  assert.equal((await f.request(`/${tokenOf(c)}/play/alldebrid/10`)).status, 404);
  assert.equal((await f.request('/api/profiles', 'DELETE', { managementToken })).status, 200);
  assert.equal((await f.request(`/${tokenOf(c)}/manifest.json`)).status, 404);
  assert.equal((await f.request('/api/profiles/read', 'POST', { managementToken })).status, 404);
});

test('cross-origin submissions, malformed bodies and excessive requests are rejected', async t => {
  const f = await fixture(t);
  for (const origin of [undefined, 'https://other.example']) {
    const headers = { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) };
    assert.equal((await f.request('/api/profiles', 'POST', details, { headers })).status, 403);
  }
  assert.equal((await f.request('/api/profiles', 'POST', details, { headers: { Origin: f.config.publicBaseUrl, 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await f.request('/api/profiles', 'POST', { ...details, language: 'x'.repeat(20000) })).status, 413);
  assert.equal((await f.request('/api/profiles', 'POST', details, { body: '{' })).status, 400);
  assert.equal((await f.request('/api/profiles', 'POST', [])).status, 400);
  let last;
  for (let i = 0; i < 10; i++) last = await f.request('/api/profiles', 'POST', {});
  assert.equal(last.status, 429);
  assert.ok(last.headers.get('retry-after'));
  assert.equal(f.verified.length, 0);
});

test('failed account verification neither saves a profile nor exposes upstream secrets', async t => {
  const f = await fixture(t, { verifyProfile: async () => { throw new Error('UPSTREAM_SECRET'); } });
  const res = await f.request('/api/profiles', 'POST', details);
  assert.equal(res.status, 500);
  assert.ok(!(await res.text()).includes('UPSTREAM_SECRET'));
  assert.deepEqual(f.logs, ['[addon] INTERNAL_ERROR']);
});

test('revoking a profile during resolution prevents an in-flight playback redirect', async t => {
  let release, started;
  const begun = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { addonFactory: () => ({ manifest, play: async () => { started(); await pending; return 'https://cdn.example/movie.mkv'; } }) });
  const profile = await f.create(details);
  const playback = f.request(`/${tokenOf(profile)}/play/alldebrid/10`);
  await begun;
  await f.request('/api/profiles', 'DELETE', { managementToken: managementOf(profile) });
  release();
  const result = await playback;
  assert.equal(result.status, 404);
  assert.equal(result.headers.get('location'), null);
});
