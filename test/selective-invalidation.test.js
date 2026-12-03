import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAddon } from '../src/addon.js';
import { createHostedServer } from '../src/hosted-server.js';
import { createRuntime } from '../src/runtime.js';
import { ProfileStore, sameProfileSettings, validateProfile } from '../src/profiles.js';
import { hashPassword } from '../src/passwords.js';
import { PlaybackLinkCache } from '../src/playback-cache.js';
import { cacheScopes } from '../src/cache-scopes.js';

const password = 'selective-cache-test-password';
const passwordHash = await hashPassword(password);
const movie = { id: 1, title: 'Movie', type: 'movie', tmdb_id: 42 };
const release = id => ({ id, title: movie, file_name: `Movie.${id}.1080p.mkv`, quality: '1080p' });

// Only the ephemeral local HTTP server uses sockets. Elysium, metadata,
// provider account checks and playback HEAD requests are all injected.
async function fixture(t, count = 1) {
  const dataDir = mkdtempSync(join(tmpdir(), 'elysium-selective-'));
  const config = { mode: 'multi', encryptionKey: 'b6'.repeat(32), dataDir, maxProfiles: 10 };
  const runtime = createRuntime(config);
  runtime.playbackLinkCache = new PlaybackLinkCache({ budget: runtime.cacheBudget, checkLink: async () => 200 });
  const store = new ProfileStore({ ...config, cacheBudget: runtime.cacheBudget });
  const profiles = Array.from({ length: count }, (_, index) => store.create(validateProfile({
    elysiumKey: `els_selective_${index}`, debridProvider: 'none', playbackCacheMode: 'reuse',
  }), passwordHash));
  const cookies = profiles.map(profile => `elysium_session=${store.issueSession(profile.uuid, profile.authVersion).token}`);
  const calls = { metadata: 0, titles: 0, releases: 0, downloads: 0, details: 0, instances: 0 };
  const verified = [], gates = [], state = {};
  const gate = kind => {
    const item = { entered: Promise.withResolvers(), finish: Promise.withResolvers() };
    gates.push(item); state[kind] = item;
    return item;
  };
  const pause = async kind => {
    const item = state[kind];
    if (item) { delete state[kind]; item.entered.resolve(); await item.finish.promise; }
  };
  const server = createHostedServer(config, {
    store, runtime, logger: { error() {} },
    verifyProfile: async (settings, changed) => { verified.push({ settings, changed }); },
    addonFactory: (settings, shared) => {
      calls.instances++;
      return createAddon(settings, {
        ...shared,
        metadata: async () => { calls.metadata++; return { id: 'tt0133093', type: 'movie', name: 'Movie', tmdb_id: 42 }; },
        elysium: {
          searchTitles: async () => { calls.titles++; return [movie]; },
          releases: async () => {
            const sequence = ++calls.releases;
            await pause('search');
            return [10, 11].map(id => ({ ...release(id), file_name: `Movie.batch${sequence}.${id}.mkv`, language: settings.language }));
          },
          hosterLink: async () => {
            const sequence = ++calls.downloads;
            await pause('playback');
            return `https://a-123.1fichier.com/generated${sequence}`;
          },
          get: async path => { calls.details++; return release(Number(path.split('/').at(-1))); },
        },
        debrid: { resolve: async () => assert.fail('Direct Elysium links must not invoke a provider') },
      });
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  config.publicBaseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    for (const item of gates) item.finish.resolve();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    runtime.playbackLinkCache.clear();
    runtime.lookupCache?.clear();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const request = (path, { method = 'GET', body, index = 0, cookie = cookies[index], origin = config.publicBaseUrl } = {}) => fetch(config.publicBaseUrl + path, {
    method, redirect: 'manual', ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: origin }), ...(cookie ? { Cookie: cookie } : {}) },
  });
  const action = (route, body, index = 0) => request(route, { method: route === '/api/profiles' ? 'PATCH' : 'POST', index,
    body: { uuid: profiles[index].uuid, revision: profiles[index].revision, ...body } });
  const accept = async (response, index = 0) => {
    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json();
    profiles[index] = store.getByUuid(profiles[index].uuid);
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    if (cookie) cookies[index] = cookie;
    return result;
  };
  const save = async (body, index = 0) => accept(await action('/api/profiles', body, index), index);
  const clear = async (cache, index = 0) => accept(await action('/api/profiles/cache', { cache }, index), index);
  const path = (kind, index = 0) => `/${profiles[index].installToken}/${kind === 'playback' ? `play/${profiles[index].settings.debridProvider}/10` : 'stream/movie/tt0133093.json'}`;
  const play = async (index = 0) => {
    const response = await request(path('playback', index), { index });
    assert.equal(response.status, 302, await response.clone().text());
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    return response.headers.get('location');
  };
  const search = async (index = 0) => {
    const response = await request(path('search', index), { index });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).streams;
  };
  return { store, runtime, profiles, cookies, calls, verified, gate, request, action, accept, save, clear, play, search, path };
}

test('canonical no-op settings preserve the database revision, warm caches and verification allowance', async t => {
  const f = await fixture(t);
  const previous = f.profiles[0];
  const reordered = { ...previous.settings, cacheTtl: Object.fromEntries(Object.entries(previous.settings.cacheTtl).reverse()) };
  assert.equal(sameProfileSettings(previous.settings, reordered), true);
  assert.equal(sameProfileSettings(previous.settings, { ...reordered, maxStreams: 1 }), false);
  assert.equal(f.store.update(previous.uuid, previous.revision, reordered).revision, previous.revision);
  await f.search();
  const url = await f.play();
  const result = await f.save({ elysiumKey: '', debridKey: '', maxStreams: 30, language: '', playbackCacheMode: 'reuse' });
  assert.equal(result.revision, previous.revision);
  assert.equal(f.profiles[0].installToken, previous.installToken);
  assert.equal(await f.play(), url);
  await f.search();
  assert.deepEqual(f.calls, { metadata: 1, titles: 1, releases: 1, downloads: 1, details: 1, instances: 1 });
  assert.equal(f.verified.length, 0);
});

test('presentation, language and password edits preserve direct playback while invalidating only affected search data', async t => {
  const f = await fixture(t);
  assert.equal((await f.search()).length, 2);
  const url = await f.play();
  await f.save({ maxStreams: 1 });
  assert.equal((await f.search()).length, 1);
  assert.equal(f.calls.releases, 1);
  assert.equal(await f.play(), url);
  await f.save({ language: 'French' });
  assert.equal((await f.search()).length, 1);
  assert.equal(f.calls.releases, 2);
  assert.equal(f.calls.titles, 1);
  assert.equal(f.calls.metadata, 1);
  assert.equal(await f.play(), url);
  const oldCookie = f.cookies[0];
  await f.accept(await f.action('/api/profiles/password', { currentPassword: password, newPassword: 'new-selective-test-password' }));
  assert.notEqual(f.cookies[0], oldCookie);
  assert.equal((await f.request('/api/session', { method: 'POST', body: {}, cookie: oldCookie })).status, 401);
  assert.equal(await f.play(), url);
  await f.search();
  assert.equal(f.calls.downloads, 1);
  assert.equal(f.calls.releases, 2);
  assert.equal(f.verified.length, 0);
});

test('credential edits verify only their changed service and remove the old source playback scope', async t => {
  const f = await fixture(t);
  const oldScopes = cacheScopes({ ...f.profiles[0].settings, addonToken: f.profiles[0].installToken });
  const original = await f.play();
  assert.equal(f.runtime.playbackLinkCache.peek(oldScopes.direct, '10'), original);
  await f.save({ elysiumKey: 'els_selective_replacement' });
  assert.deepEqual(f.verified.at(-1).changed, { elysium: true, provider: false, metadata: false });
  assert.equal(f.runtime.playbackLinkCache.peek(oldScopes.direct, '10'), undefined);
  const replacement = await f.play();
  assert.notEqual(replacement, original);
  await f.save({ debridProvider: 'alldebrid', debridKey: 'selective-provider-key' });
  assert.deepEqual(f.verified.at(-1).changed, { elysium: false, provider: true, metadata: false });
  assert.equal(await f.play(), replacement);
  await f.save({ aiometadataUrl: 'https://metadata.example.org/private/manifest.json' });
  assert.deepEqual(f.verified.at(-1).changed, { elysium: false, provider: false, metadata: true });
  assert.equal(await f.play(), replacement);
  assert.equal(f.calls.downloads, 2);
});

test('search and playback clear actions are independent, keep installation URLs and affect only their owner', async t => {
  const f = await fixture(t, 2);
  await f.search();
  const first = await f.play(), other = await f.play(1);
  const initial = f.profiles[0];
  const searched = await f.clear('search');
  assert.equal(searched.revision, initial.revision + 1);
  assert.equal(f.profiles[0].installToken, initial.installToken);
  assert.equal(await f.play(), first);
  await f.search();
  assert.equal(f.calls.metadata, 1);
  assert.equal(f.calls.titles, 2);
  assert.equal(f.calls.releases, 2);
  assert.equal(f.calls.downloads, 2);
  await f.clear('playback');
  assert.notEqual(await f.play(), first);
  assert.equal(await f.play(1), other);
  await f.search();
  assert.equal(f.calls.releases, 2);
  assert.equal(f.calls.downloads, 3);
  assert.equal(f.verified.length, 0);
});

test('cache clearing requires same-origin owner authentication and the current revision', async t => {
  const f = await fixture(t, 2);
  const previous = f.profiles[0];
  const body = { uuid: previous.uuid, revision: previous.revision, cache: 'playback' };
  await f.clear('playback');
  const currentBody = { ...body, revision: f.profiles[0].revision };
  assert.equal((await f.request('/api/profiles/cache', { method: 'POST', body: currentBody, cookie: '' })).status, 401);
  assert.equal((await f.request('/api/profiles/cache', { method: 'POST', body: currentBody, index: 1 })).status, 401);
  assert.equal((await f.request('/api/profiles/cache', { method: 'POST', body: currentBody, origin: 'https://other.example' })).status, 403);
  assert.equal((await f.action('/api/profiles/cache', { cache: 'everything' })).status, 400);
  assert.equal((await f.request('/api/profiles/cache', { method: 'POST', body })).status, 409);
  assert.equal((await f.request('/api/profiles', { method: 'PATCH', body: { uuid: previous.uuid, revision: previous.revision } })).status, 409);
  assert.equal(f.calls.downloads, 0);
});

test('clearing search while an old lookup runs prevents its response and late cache replacement', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const gate = f.gate('search');
  const old = f.request(f.path('search'));
  await gate.entered.promise;
  try {
    await f.clear('search');
    const current = await f.search();
    assert.ok(current.every(stream => stream.title.includes('batch2')));
    gate.finish.resolve();
    assert.equal((await old).status, 409);
    assert.deepEqual(await f.search(), current);
    assert.equal(f.calls.releases, 2);
  } finally { gate.finish.resolve(); }
});

test('clearing playback while an old resolution runs prevents its redirect and late URL reinsertion', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const gate = f.gate('playback');
  const old = f.request(f.path('playback'));
  await gate.entered.promise;
  try {
    await f.clear('playback');
    const current = await f.play();
    assert.ok(current.endsWith('/generated2'));
    gate.finish.resolve();
    assert.equal((await old).status, 409);
    assert.equal(await f.play(), current);
    assert.equal(f.calls.downloads, 2);
  } finally { gate.finish.resolve(); }
});
