import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from '../src/server.js';
import { createAddon, manifest } from '../src/addon.js';
import { ProfileStore } from '../src/profiles.js';
import { AllDebrid } from '../src/alldebrid.js';

const password = 'testing-password-one';
const nextPassword = 'testing-password-two';
const defaultCacheTtl = Object.freeze({ metadata: 3600, titles: 21600, releases: 300, hoster: 1800, playback: 60 });
const details = { elysiumKey: 'els_user_one_secret', debridKey: 'debrid_one_secret', debridProvider: 'alldebrid', language: '', maxStreams: 30 };
const tokenOf = result => new URL(result.manifestUrl).pathname.split('/')[1];
const cookieOf = response => response.headers.get('set-cookie')?.split(';')[0];

async function fixture(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'elysium-http-'));
  const config = { mode: 'multi', encryptionKey: 'a1'.repeat(32), dataDir, maxProfiles: 10, trustedProxyHops: 0 };
  const logs = [], verified = [], calls = [];
  const serverOptions = typeof options === 'function' ? options(config) : options;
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
      debrid: { resolve: async () => {
        calls.push(['resolve', settings.debridKey]);
        const name = settings.debridKey === 'debrid_rotated_secret' ? 'updated' : settings.elysiumKey === details.elysiumKey ? 'one' : 'two';
        return { url: `https://cdn.example/${name}.mkv`, filename: 'Movie.mkv' };
      } },
    }), ...serverOptions,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  config.publicBaseUrl = origin;
  t.after(async () => { await new Promise(resolve => server.close(resolve)); serverOptions.store?.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const request = (path, method, body, cookie, extra = {}) => fetch(`${origin}${path}`, {
    method, redirect: 'manual',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: config.publicBaseUrl }),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    ...extra,
  });
  const create = async (body = details, remember = false) => {
    const response = await request('/api/profiles', 'POST', { ...body, password, remember });
    assert.equal(response.status, 201, await response.clone().text());
    const cookie = cookieOf(response);
    assert.ok(cookie);
    return { profile: await response.json(), cookie, setCookie: response.headers.get('set-cookie') };
  };
  const session = (cookie, uuid) => request('/api/session', 'POST', uuid ? { uuid } : {}, cookie);
  return { request, create, session, config, origin, logs, verified, calls };
}

function assertPrivate(value) {
  const serialized = JSON.stringify(value);
  for (const secret of [details.elysiumKey, details.debridKey, password, nextPassword, 'els_user_two_secret', 'debrid_two_secret']) assert.ok(!serialized.includes(secret));
  assert.equal(value.settings.elysiumKey, undefined);
  assert.equal(value.settings.debridKey, undefined);
  assert.equal(value.passwordHash, undefined);
  assert.equal(value.managementUrl, undefined);
}

test('public setup serves local assets and an unconfigured manifest without private streams', async t => {
  const f = await fixture(t);
  const page = await f.request('/configure');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  const html = await page.text();
  assert.match(html, /configuration-form/);
  const logoPaths = [...html.matchAll(/src="(\/assets\/logos\/[^"]+)"/g)].map(match => match[1]);
  assert.equal(logoPaths.length, 5);
  for (const path of logoPaths) {
    const logo = await f.request(path);
    assert.equal(logo.status, 200);
    assert.equal(logo.headers.get('content-type'), 'image/svg+xml');
    assert.match(await logo.text(), /<svg[ >]/);
    assert.equal((await f.request(path, 'HEAD')).status, 200);
  }
  for (const path of ['/assets/configure.js', '/assets/configure.css', '/health']) assert.equal((await f.request(path)).status, 200);
  const manifest = await (await f.request('/manifest.json')).json();
  assert.equal(manifest.behaviorHints.configurationRequired, true);
  assert.equal(manifest.behaviorHints.configurable, true);
  assert.equal((await f.request('/stream/movie/tt0133093.json')).status, 404);
});

test('two users receive independent accounts, caches, links, sessions and playback redirects', async t => {
  const f = await fixture(t);
  const a = await f.create();
  const b = await f.create({ ...details, elysiumKey: 'els_user_two_secret', debridKey: 'debrid_two_secret', language: 'French' });
  assertPrivate(a.profile); assertPrivate(b.profile);
  assert.notEqual(a.profile.uuid, b.profile.uuid);
  assert.notEqual(tokenOf(a.profile), tokenOf(b.profile));
  for (const user of [a, b]) {
    const profile = user.profile, base = `/${tokenOf(profile)}`;
    const manifestResponse = await f.request(`${base}/manifest.json`);
    assert.equal(manifestResponse.headers.get('access-control-allow-origin'), '*');
    const manifest = await manifestResponse.json();
    assert.equal(manifest.behaviorHints.configurationRequired, false);
    assert.equal(manifest.behaviorHints.configurable, true);
    const getStreams = async () => (await (await f.request(`${base}/stream/movie/tt0133093.json`)).json()).streams;
    const [first, repeated] = await Promise.all([getStreams(), getStreams()]);
    assert.equal(first.length, 1); assert.deepEqual(first, repeated);
    assert.ok(first[0].url.startsWith(f.config.publicBaseUrl + base));
    assert.equal((await f.request(`${base}/play/alldebrid/10`, 'HEAD')).status, 200);
    const play = await f.request(`${base}/play/alldebrid/10`);
    assert.equal(play.status, 302);
    assert.equal(play.headers.get('location'), `https://cdn.example/${user === a ? 'one' : 'two'}.mkv`);
    assert.equal((await f.request(`${base}/play/alldebrid/10`)).status, 302);
    assert.equal((await f.request(`${base}/play/realdebrid/10`)).status, 404);
    const read = await f.session(user.cookie, profile.uuid);
    assert.equal(read.status, 200); assertPrivate(await read.json());
  }
  assert.deepEqual(f.calls, [['releases', details.elysiumKey], ['resolve', details.debridKey], ['releases', 'els_user_two_secret'], ['resolve', 'debrid_two_secret']]);
  assert.equal((await f.session(a.cookie, b.profile.uuid)).status, 401);
  assert.equal((await f.request('/api/profiles', 'PATCH', { uuid: b.profile.uuid, revision: b.profile.revision, language: 'English' }, a.cookie)).status, 401);
  assert.equal((await (await f.session(b.cookie)).json()).settings.language, 'French');
});

test('Configure identifies the profile without revealing keys or authorizing management', async t => {
  const f = await fixture(t);
  const { profile, cookie } = await f.create();
  const configured = await f.request(`/${tokenOf(profile)}/configure`);
  assert.equal(configured.status, 302);
  const target = new URL(configured.headers.get('location'), f.origin);
  assert.equal(target.pathname, '/configure');
  assert.equal(new URLSearchParams(target.hash.slice(1)).get('profile'), profile.uuid);
  assert.equal((await f.session(undefined, profile.uuid)).status, 401);
  assert.equal((await f.session(cookie)).status, 200);
  assert.equal((await f.request('/api/profiles', 'PATCH', { uuid: profile.uuid, revision: profile.revision, installToken: tokenOf(profile), language: 'French' })).status, 401);
  assert.equal((await f.request('/api/profiles/read', 'POST', { managementToken: tokenOf(profile) })).status, 404);
  assert.equal((await f.request(`/${profile.uuid}/manifest.json`)).status, 404);
});

test('saving retains the install URL, refreshes account caches and rejects stale revisions', async t => {
  const f = await fixture(t);
  const { profile, cookie } = await f.create();
  const base = `/${tokenOf(profile)}`;
  const first = await (await f.request(`${base}/stream/movie/tt0133093.json`)).json();
  assert.match(first.streams[0].title, /English/);
  assert.equal((await f.request(`${base}/play/alldebrid/10`)).headers.get('location'), 'https://cdn.example/one.mkv');
  const updated = await f.request('/api/profiles', 'PATCH', { uuid: profile.uuid, revision: profile.revision, elysiumKey: '', debridKey: 'debrid_rotated_secret', language: 'French' }, cookie);
  assert.equal(updated.status, 200, await updated.clone().text());
  const next = await updated.json();
  assertPrivate(next);
  assert.equal(next.uuid, profile.uuid);
  assert.equal(next.manifestUrl, profile.manifestUrl);
  assert.ok(next.revision > profile.revision);
  assert.equal(f.verified.at(-1).elysiumKey, details.elysiumKey);
  assert.equal(f.verified.at(-1).debridKey, 'debrid_rotated_secret');
  const refreshed = await (await f.request(`${base}/stream/movie/tt0133093.json`)).json();
  assert.match(refreshed.streams[0].title, /French/);
  assert.equal((await f.request(`${base}/play/alldebrid/10`)).headers.get('location'), 'https://cdn.example/updated.mkv');
  assert.deepEqual(f.calls, [['releases', details.elysiumKey], ['resolve', details.debridKey], ['releases', details.elysiumKey], ['resolve', 'debrid_rotated_secret']]);
  assert.equal((await f.request('/api/profiles', 'PATCH', { uuid: profile.uuid, revision: profile.revision, language: 'English' }, cookie)).status, 409);
  assert.equal((await (await f.session(cookie)).json()).settings.language, 'French');
  assert.equal((await f.request('/api/profiles', 'PATCH', { uuid: profile.uuid, revision: next.revision, debridProvider: 'realdebrid', debridKey: '' }, cookie)).status, 400);
  const switched = await f.request('/api/profiles', 'PATCH', { uuid: profile.uuid, revision: next.revision, debridProvider: 'realdebrid', debridKey: 'new_provider_key' }, cookie);
  assert.equal(switched.status, 200);
  assert.equal((await switched.json()).manifestUrl, profile.manifestUrl);
  assert.equal((await f.request(`${base}/play/alldebrid/10`)).status, 404);
  assert.equal((await (await f.request(`${base}/manifest.json`)).json()).name, 'Elysium HTTP · Real-Debrid');
});

test('explicit rotation revokes the old install URL while keeping UUID and editor session', async t => {
  const f = await fixture(t);
  const { profile, cookie } = await f.create();
  await f.request(`/${tokenOf(profile)}/manifest.json`);
  const body = { uuid: profile.uuid, revision: profile.revision, currentPassword: password };
  assert.equal((await f.request('/api/profiles/rotate', 'POST', { ...body, currentPassword: 'wrong-password' }, cookie)).status, 401);
  assert.equal((await f.request(`/${tokenOf(profile)}/manifest.json`)).status, 200);
  const response = await f.request('/api/profiles/rotate', 'POST', body, cookie);
  assert.equal(response.status, 200);
  const rotated = await response.json();
  assert.equal(rotated.uuid, profile.uuid);
  assert.notEqual(rotated.manifestUrl, profile.manifestUrl);
  for (const suffix of ['manifest.json', 'configure', 'play/alldebrid/10']) assert.equal((await f.request(`/${tokenOf(profile)}/${suffix}`)).status, 404);
  assert.equal((await f.request(`/${tokenOf(rotated)}/manifest.json`)).status, 200);
  assert.equal((await (await f.session(cookie)).json()).manifestUrl, rotated.manifestUrl);
});

test('login sets protected cookies, invalid credentials look alike, and logout revokes the session', async t => {
  const f = await fixture(t);
  const { profile, cookie, setCookie } = await f.create();
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(setCookie, /Path=\//i);
  assert.doesNotMatch(setCookie, /Max-Age=/i);
  const wrong = await f.request('/api/login', 'POST', { uuid: profile.uuid, password: 'wrong-password' });
  const missing = await f.request('/api/login', 'POST', { uuid: 'deadbeef-dead-4eef-beef-deadbeefdead', password: 'wrong-password' });
  assert.equal(wrong.status, 401); assert.equal(missing.status, 401);
  assert.deepEqual(await wrong.json(), await missing.json());
  const logged = await f.request('/api/login', 'POST', { uuid: profile.uuid, password, remember: true });
  assert.equal(logged.status, 200);
  const maxAge = Number(logged.headers.get('set-cookie').match(/Max-Age=(\d+)/i)?.[1]);
  assert.ok(maxAge >= 2591990 && maxAge <= 2592000);
  const remembered = cookieOf(logged);
  assert.notEqual(remembered, cookie);
  assert.equal((await f.session(remembered)).status, 200);
  const logout = await f.request('/api/logout', 'POST', {}, remembered);
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/i);
  assert.equal((await f.session(remembered)).status, 401);
  assert.equal((await f.session(cookie)).status, 200);
  assert.equal((await f.request(`/${tokenOf(profile)}/manifest.json`)).status, 200);
});

test('HTTPS hosting sets Secure session cookies', async t => {
  const f = await fixture(t);
  f.config.publicBaseUrl = 'https://addon.example';
  const { setCookie } = await f.create();
  assert.match(setCookie, /(?:^|;\s*)Secure(?:;|$)/i);
  assert.match(setCookie, /HttpOnly/i);
});

test('password changes invalidate every earlier session and retain the install URL', async t => {
  const f = await fixture(t);
  const { profile, cookie } = await f.create();
  const secondLogin = await f.request('/api/login', 'POST', { uuid: profile.uuid, password });
  const secondCookie = cookieOf(secondLogin);
  const response = await f.request('/api/profiles/password', 'POST', { uuid: profile.uuid, currentPassword: password, newPassword: nextPassword, remember: true }, cookie);
  assert.equal(response.status, 200, await response.clone().text());
  const next = await response.json();
  assert.equal(next.manifestUrl, profile.manifestUrl);
  const changedCookie = cookieOf(response);
  assert.ok(changedCookie);
  assert.notEqual(changedCookie, cookie);
  assert.equal((await f.session(cookie)).status, 401);
  assert.equal((await f.session(secondCookie)).status, 401);
  assert.equal((await f.session(changedCookie)).status, 200);
  assert.equal((await f.request('/api/login', 'POST', { uuid: profile.uuid, password })).status, 401);
  assert.equal((await f.request('/api/login', 'POST', { uuid: profile.uuid, password: nextPassword })).status, 200);
  assert.equal((await f.request(`/${tokenOf(profile)}/manifest.json`)).status, 200);
});

test('deletion requires the current password and revokes installation and all sessions', async t => {
  const f = await fixture(t);
  const a = await f.create(), b = await f.create();
  const body = { uuid: a.profile.uuid, revision: a.profile.revision, currentPassword: password };
  assert.equal((await f.request('/api/profiles', 'DELETE', { ...body, currentPassword: 'wrong-password' }, a.cookie)).status, 401);
  assert.equal((await f.session(a.cookie)).status, 200);
  assert.equal((await f.request('/api/profiles', 'DELETE', body, a.cookie)).status, 200);
  assert.equal((await f.request(`/${tokenOf(a.profile)}/manifest.json`)).status, 404);
  assert.equal((await f.session(a.cookie)).status, 401);
  assert.equal((await f.request('/api/login', 'POST', { uuid: a.profile.uuid, password })).status, 401);
  assert.equal((await f.session(b.cookie)).status, 200);
  assert.equal((await f.request(`/${tokenOf(b.profile)}/manifest.json`)).status, 200);
});

test('cross-origin submissions, malformed bodies and excessive creation attempts are rejected', async t => {
  const f = await fixture(t);
  for (const origin of [undefined, 'https://other.example']) {
    const headers = { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) };
    assert.equal((await f.request('/api/profiles', 'POST', { ...details, password }, undefined, { headers })).status, 403);
  }
  assert.equal((await f.request('/api/profiles', 'POST', details, undefined, { headers: { Origin: f.config.publicBaseUrl, 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await f.request('/api/profiles', 'POST', { ...details, language: 'x'.repeat(20000) })).status, 413);
  assert.equal((await f.request('/api/profiles', 'POST', details, undefined, { body: '{' })).status, 400);
  assert.equal((await f.request('/api/profiles', 'POST', [])).status, 400);
  assert.equal((await f.request('/api/profiles', 'POST', { ...details, password: 'short' })).status, 400);
  let last;
  for (let i = 0; i < 10; i++) last = await f.request('/api/profiles', 'POST', {});
  assert.equal(last.status, 429);
  assert.ok(last.headers.get('retry-after'));
  assert.equal(f.verified.length, 0);
});

test('an authenticated session cannot authorize a cross-origin change', async t => {
  const f = await fixture(t);
  const { profile, cookie } = await f.create();
  for (const Origin of [undefined, 'https://other.example']) {
    const headers = { 'Content-Type': 'application/json', Cookie: cookie, ...(Origin ? { Origin } : {}) };
    const response = await f.request('/api/profiles', 'PATCH', { uuid: profile.uuid, revision: profile.revision, language: 'French' }, cookie, { headers });
    assert.equal(response.status, 403);
  }
  assert.equal((await (await f.session(cookie)).json()).settings.language, '');
});

test('password guessing is limited per configuration and client without blocking unrelated profiles', async t => {
  const f = await fixture(t);
  const a = await f.create(), b = await f.create();
  for (let i = 0; i < 5; i++) assert.equal((await f.request('/api/login', 'POST', { uuid: a.profile.uuid, password: 'wrong-password' })).status, 401);
  const blocked = await f.request('/api/login', 'POST', { uuid: a.profile.uuid, password });
  assert.equal(blocked.status, 429);
  assert.ok(blocked.headers.get('retry-after'));
  assert.equal((await f.request('/api/login', 'POST', { uuid: b.profile.uuid, password })).status, 200);
});

test('failed account verification does not create access or expose upstream secrets', async t => {
  const f = await fixture(t, { verifyProfile: async () => { throw new Error('UPSTREAM_SECRET'); } });
  const res = await f.request('/api/profiles', 'POST', { ...details, password });
  assert.equal(res.status, 500);
  assert.equal(res.headers.get('set-cookie'), null);
  assert.ok(!(await res.text()).includes('UPSTREAM_SECRET'));
  assert.deepEqual(f.logs, ['[addon] INTERNAL_ERROR']);
});

test('AllDebrid approval blocks profile creation without saving credentials and explicit retry creates one session', async t => {
  let store, approved = false, checks = 0;
  const rawMessage = `${details.elysiumKey} ${details.debridKey} ${password} https://1fichier.com/?private-file`;
  const f = await fixture(t, config => ({
    store: store = new ProfileStore(config),
    verifyProfile: settings => new AllDebrid(settings.debridKey, { fetchImpl: async () => {
      checks++;
      return approved
        ? Response.json({ status: 'success', data: { user: {} } })
        : Response.json({ status: 'error', error: { code: 'AUTH_BLOCKED', message: rawMessage } }, { status: 403 });
    } }).checkAccount(),
  }));
  const body = { ...details, password, remember: true };
  const blocked = await f.request('/api/profiles', 'POST', body);
  assert.equal(blocked.status, 502);
  assert.equal(blocked.headers.get('set-cookie'), null);
  const failure = await blocked.json();
  assert.equal(failure.error.code, 'ALLDEBRID_AUTH_BLOCKED');
  assert.match(failure.error.message, /email/i);
  for (const secret of [details.elysiumKey, details.debridKey, password, 'private-file']) {
    assert.ok(!JSON.stringify(failure).includes(secret));
    assert.ok(!JSON.stringify(f.logs).includes(secret));
  }
  assert.equal(checks, 1);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM profiles').get().count, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM profile_sessions').get().count, 0);

  approved = true;
  const retried = await f.request('/api/profiles', 'POST', body);
  assert.equal(retried.status, 201);
  const cookie = cookieOf(retried), profile = await retried.json();
  assert.ok(cookie);
  assertPrivate(profile);
  assert.equal(checks, 2);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM profiles').get().count, 1);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM profile_sessions').get().count, 1);
  const session = await f.session(cookie, profile.uuid);
  assert.equal(session.status, 200);
  assert.equal((await session.json()).manifestUrl, profile.manifestUrl);
  assert.equal(store.getByUuid(profile.uuid).settings.debridKey, details.debridKey);
});

test('AllDebrid approval blocks an edit without changing its saved profile and retry preserves the install link', async t => {
  let store, approvedKey = details.debridKey, checks = 0;
  const newKey = 'debrid_rotated_secret';
  const f = await fixture(t, config => ({
    store: store = new ProfileStore(config),
    verifyProfile: settings => new AllDebrid(settings.debridKey, { fetchImpl: async () => {
      checks++;
      return settings.debridKey === approvedKey
        ? Response.json({ status: 'success', data: { user: {} } })
        : Response.json({ status: 'error', error: { code: 'AUTH_BLOCKED', message: `${newKey} https://1fichier.com/?private-file` } }, { status: 403 });
    } }).checkAccount(),
  }));
  const { profile, cookie } = await f.create();
  const before = store.getByUuid(profile.uuid);
  const streamPath = `/${tokenOf(profile)}/stream/movie/tt0133093.json`;
  const beforeStreams = await (await f.request(streamPath)).json();
  const body = { uuid: profile.uuid, revision: profile.revision, debridKey: newKey, language: 'French' };
  const blocked = await f.request('/api/profiles', 'PATCH', body, cookie);
  assert.equal(blocked.status, 502);
  assert.equal(blocked.headers.get('set-cookie'), null);
  const failure = await blocked.json();
  assert.equal(failure.error.code, 'ALLDEBRID_AUTH_BLOCKED');
  assert.match(failure.error.message, /email/i);
  assert.ok(!JSON.stringify(failure).includes(newKey));
  assert.ok(!JSON.stringify(failure).includes('private-file'));
  assert.deepEqual(store.getByUuid(profile.uuid), before);
  assert.deepEqual(await (await f.session(cookie)).json(), profile);
  assert.deepEqual(await (await f.request(streamPath)).json(), beforeStreams);
  assert.equal(f.calls.length, 1, 'A rejected save must preserve the existing stream cache');

  approvedKey = newKey;
  const retried = await f.request('/api/profiles', 'PATCH', body, cookie);
  assert.equal(retried.status, 200);
  const saved = await retried.json();
  assert.equal(saved.manifestUrl, profile.manifestUrl);
  assert.equal(saved.revision, profile.revision + 1);
  assert.equal(saved.settings.language, 'French');
  assert.equal(store.getByUuid(profile.uuid).settings.debridKey, newKey);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM profiles').get().count, 1);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM profile_sessions').get().count, 1);
  assert.equal(checks, 3);
  const afterStreams = await (await f.request(streamPath)).json();
  assert.match(afterStreams.streams[0].title, /French/);
  assert.equal(f.calls.length, 2, 'The successful save must refresh the existing stream cache');
});

for (const mutation of ['save', 'rotate', 'delete']) {
  test(`${mutation} during playback resolution prevents a stale in-flight redirect`, async t => {
    let release, started;
    const begun = new Promise(resolve => { started = resolve; });
    const pending = new Promise(resolve => { release = resolve; });
    const f = await fixture(t, { addonFactory: () => ({ manifest, play: async () => { started(); await pending; return 'https://cdn.example/movie.mkv'; } }) });
    const { profile, cookie } = await f.create();
    const playback = f.request(`/${tokenOf(profile)}/play/alldebrid/10`);
    await begun;
    try {
      const body = { uuid: profile.uuid, revision: profile.revision, currentPassword: password, language: 'French' };
      const changed = mutation === 'save'
        ? await f.request('/api/profiles', 'PATCH', body, cookie)
        : mutation === 'rotate'
          ? await f.request('/api/profiles/rotate', 'POST', body, cookie)
          : await f.request('/api/profiles', 'DELETE', body, cookie);
      assert.equal(changed.status, 200, await changed.clone().text());
    } finally { release(); }
    const result = await playback;
    assert.equal(result.status, mutation === 'save' ? 409 : 404);
    assert.equal(result.headers.get('location'), null);
  });
}


test('logout during an awaited account check prevents a pending settings commit', async t => {
  let release, started;
  const begun = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const replacementKey = 'debrid_pending_verification';
  const f = await fixture(t, { verifyProfile: async settings => {
    if (settings.debridKey === replacementKey) { started(); await pending; }
  } });
  const { profile, cookie } = await f.create();
  const saving = f.request('/api/profiles', 'PATCH', { uuid: profile.uuid, revision: profile.revision, debridKey: replacementKey, language: 'French' }, cookie);
  await begun;
  try { assert.equal((await f.request('/api/logout', 'POST', {}, cookie)).status, 200); }
  finally { release(); }
  assert.equal((await saving).status, 401);
  const login = await f.request('/api/login', 'POST', { uuid: profile.uuid, password });
  assert.equal(login.status, 200);
  const unchanged = await login.json();
  assert.equal(unchanged.settings.language, '');
  assert.equal(unchanged.revision, profile.revision);
  assert.equal(unchanged.manifestUrl, profile.manifestUrl);
});

test('claiming an original management link retains installation access and permanently replaces legacy authentication', async t => {
  const installToken = randomBytes(32).toString('base64url');
  const managementToken = randomBytes(32).toString('base64url');
  const digest = value => createHash('sha256').update(value).digest('hex');
  const uuid = randomUUID();
  const f = await fixture(t, config => {
    const store = new ProfileStore(config);
    const id = digest(installToken), now = Date.now();
    store.db.prepare(`INSERT INTO profiles
      (id, management_hash, encrypted, created_at, updated_at, uuid, password_hash)
      VALUES (?, ?, ?, ?, ?, ?, NULL)`)
      .run(id, digest(managementToken), store.encrypt({ settings: details, installToken }, id), now, now, uuid);
    return { store };
  });
  const expectedManifest = `${f.origin}/${installToken}/manifest.json`;
  const original = await f.request('/api/profiles/read', 'POST', { managementToken });
  assert.equal(original.status, 200);
  assert.equal(original.headers.get('set-cookie'), null);
  const legacy = await original.json();
  assertPrivate(legacy);
  assert.equal(legacy.legacy, true);
  assert.deepEqual(legacy.settings.cacheTtl, defaultCacheTtl);
  assert.equal(legacy.uuid, uuid);
  assert.equal(legacy.manifestUrl, expectedManifest);
  assert.equal((await f.request('/api/profiles', 'PATCH', { uuid, revision: legacy.revision, managementToken, language: 'French' })).status, 401);
  const claimed = await f.request('/api/profiles/claim', 'POST', { managementToken, password, remember: true });
  assert.equal(claimed.status, 200, await claimed.clone().text());
  const profile = await claimed.json(), cookie = cookieOf(claimed);
  assertPrivate(profile);
  assert.equal(profile.legacy, false);
  assert.deepEqual(profile.settings.cacheTtl, defaultCacheTtl);
  assert.equal(profile.uuid, uuid);
  assert.equal(profile.manifestUrl, expectedManifest);
  assert.ok(cookie);
  assert.equal((await f.session(cookie, uuid)).status, 200);
  assert.equal((await f.request(`/${installToken}/manifest.json`)).status, 200);
  assert.equal((await f.request('/api/profiles/read', 'POST', { managementToken })).status, 404);
  assert.equal((await f.request('/api/profiles/claim', 'POST', { managementToken, password: nextPassword })).status, 404);
  const login = await f.request('/api/login', 'POST', { uuid, password });
  assert.equal(login.status, 200);
  assert.equal((await login.json()).manifestUrl, expectedManifest);
});

test('signing in with an existing browser cookie replaces that session, including when switching profiles', async t => {
  const f = await fixture(t);
  const a = await f.create(), b = await f.create();
  const response = await f.request('/api/login', 'POST', { uuid: b.profile.uuid, password }, a.cookie);
  assert.equal(response.status, 200);
  const replacementCookie = cookieOf(response);
  assert.ok(replacementCookie);
  assert.notEqual(replacementCookie, a.cookie);
  assert.equal((await f.session(a.cookie)).status, 401);
  assert.equal((await f.session(replacementCookie, b.profile.uuid)).status, 200);
  assert.equal((await f.session(replacementCookie, a.profile.uuid)).status, 401);
  // Signing out the previous browser session does not revoke a separate browser's session.
  assert.equal((await f.session(b.cookie, b.profile.uuid)).status, 200);
  assert.equal((await f.request(`/${tokenOf(a.profile)}/manifest.json`)).status, 200);
});


test('new profiles receive default cache durations and partial creation overrides', async t => {
  const f = await fixture(t);
  const defaults = await f.create();
  assert.deepEqual(defaults.profile.settings.cacheTtl, defaultCacheTtl);
  const custom = await f.create({ ...details, cacheTtl: { playback: 0 } });
  assert.deepEqual(custom.profile.settings.cacheTtl, { ...defaultCacheTtl, playback: 0 });
  assert.deepEqual((await (await f.session(custom.cookie)).json()).settings.cacheTtl, { ...defaultCacheTtl, playback: 0 });
});

test('custom cache durations including zero survive sign-in and partial saves without changing the manifest', async t => {
  const f = await fixture(t);
  const cacheTtl = { metadata: 7200, titles: 21600, releases: 0, hoster: 900, playback: 0 };
  const created = await f.create({ ...details, cacheTtl });
  const { profile } = created;
  assert.deepEqual(profile.settings.cacheTtl, cacheTtl);
  assert.deepEqual(f.verified.at(-1).cacheTtl, cacheTtl);
  assert.deepEqual((await (await f.session(created.cookie, profile.uuid)).json()).settings.cacheTtl, cacheTtl);
  const login = await f.request('/api/login', 'POST', { uuid: profile.uuid, password });
  assert.equal(login.status, 200);
  assert.deepEqual((await login.json()).settings.cacheTtl, cacheTtl);
  const cookie = cookieOf(login);
  const response = await f.request('/api/profiles', 'PATCH', {
    uuid: profile.uuid, revision: profile.revision, cacheTtl: { releases: 120 },
  }, cookie);
  assert.equal(response.status, 200, await response.clone().text());
  const saved = await response.json();
  const expected = { ...cacheTtl, releases: 120 };
  assert.deepEqual(saved.settings.cacheTtl, expected);
  assert.equal(saved.manifestUrl, profile.manifestUrl);
  assert.ok(saved.revision > profile.revision);
  assert.equal(f.verified.length, 1, 'Changing cache policy must not reverify unchanged account credentials');
  assert.deepEqual(f.verified.at(-1).cacheTtl, cacheTtl);
  // An unrelated preference change must not restore default cache durations.
  const unrelated = await f.request('/api/profiles', 'PATCH', {
    uuid: profile.uuid, revision: saved.revision, language: 'French',
  }, cookie);
  assert.equal(unrelated.status, 200);
  const final = await unrelated.json();
  assert.deepEqual(final.settings.cacheTtl, expected);
  assert.equal(final.manifestUrl, profile.manifestUrl);
  assert.deepEqual((await (await f.session(cookie)).json()).settings.cacheTtl, expected);
});

test('cache-duration limits accept their upper bounds and invalid edits leave saved settings untouched', async t => {
  const f = await fixture(t);
  const cacheTtl = { metadata: 86400, titles: 86400, releases: 86400, hoster: 86400, playback: 3600 };
  const { profile, cookie } = await f.create({ ...details, cacheTtl });
  assert.deepEqual(profile.settings.cacheTtl, cacheTtl);
  const invalid = [
    null, [], '60', 60, true, { unknown: 60 },
    { metadata: -1 }, { titles: -1 }, { releases: -1 }, { hoster: -1 }, { playback: -1 },
    { metadata: 86401 }, { titles: 86401 }, { releases: 86401 }, { hoster: 86401 }, { playback: 3601 },
    { metadata: 1.5 }, { releases: '30' }, { hoster: true }, { playback: null },
    { playback: [] }, { metadata: {} },
  ];
  const checksBefore = f.verified.length;
  for (const value of invalid) {
    const response = await f.request('/api/profiles', 'PATCH', {
      uuid: profile.uuid, revision: profile.revision, cacheTtl: value,
    }, cookie);
    assert.equal(response.status, 400, `cacheTtl=${JSON.stringify(value)}: ${await response.clone().text()}`);
  }
  assert.equal(f.verified.length, checksBefore);
  const retained = await (await f.session(cookie)).json();
  assert.deepEqual(retained.settings, profile.settings);
  assert.equal(retained.revision, profile.revision);
  assert.equal(retained.manifestUrl, profile.manifestUrl);
});

test('long configured cache durations survive the hosted instance cache and active use refreshes retention', async t => {
  let now = 0;
  // Control only the hosted instance clock. Recreating the add-on would discard
  // its still-valid inner cache and cause another upstream release request.
  const f = await fixture(t, { now: () => now });
  const { profile, cookie } = await f.create({ ...details, cacheTtl: { metadata: 7200, titles: 7200 } });
  const streamPath = `/${tokenOf(profile)}/stream/movie/tt0133093.json`;
  const requestStreams = async () => {
    const response = await f.request(streamPath);
    assert.equal(response.status, 200);
    return response.json();
  };
  const releaseCalls = () => f.calls.filter(([kind]) => kind === 'releases').length;
  await requestStreams();
  assert.equal(releaseCalls(), 1);
  for (const minutes of [31, 91, 151]) {
    now = minutes * 60 * 1000;
    await requestStreams();
    assert.equal(releaseCalls(), 1, 'active profiles must retain the configured two-hour cache window');
  }
  now = 272 * 60 * 1000;
  await requestStreams();
  assert.equal(releaseCalls(), 2, 'an inactive profile can be evicted after its configured cache window');
  const saved = await f.request('/api/profiles', 'PATCH', {
    uuid: profile.uuid, revision: profile.revision, cacheTtl: { metadata: 60 }, language: 'French',
  }, cookie);
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).manifestUrl, profile.manifestUrl);
  assert.match((await requestStreams()).streams[0].title, /French/);
  assert.equal(releaseCalls(), 3, 'saving settings must discard the previous instance even with a long cache duration');
});

test('native 1Fichier profiles keep keys private and route playback through the selected provider', async t => {
  const f = await fixture(t);
  const nativeKey = 'onefichier_private_secret';
  const { profile, cookie } = await f.create({ ...details, debridProvider: 'onefichier', debridKey: nativeKey });
  assertPrivate(profile);
  assert.equal(profile.settings.debridProvider, 'onefichier');
  assert.ok(!JSON.stringify(profile).includes(nativeKey));
  const base = `/${tokenOf(profile)}`;
  const nativePlayPath = `${base}/play/onefichier/10`;
  const installed = await (await f.request(`${base}/manifest.json`)).json();
  assert.equal(installed.name, 'Elysium HTTP · 1Fichier Premium');
  const firstStreams = await (await f.request(`${base}/stream/movie/tt0133093.json`)).json();
  assert.equal(firstStreams.streams.length, 1);
  assert.equal(firstStreams.streams[0].url, f.origin + nativePlayPath);
  assert.ok(!JSON.stringify(firstStreams).includes(nativeKey));
  assert.equal(f.calls.filter(([kind]) => kind === 'resolve').length, 0);
  const playback = await f.request(nativePlayPath);
  assert.equal(playback.status, 302);
  assert.equal(playback.headers.get('location'), 'https://cdn.example/one.mkv');
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'resolve'), [['resolve', nativeKey]]);

  const edit = await f.request('/api/profiles', 'PATCH', {
    uuid: profile.uuid, revision: profile.revision, cacheTtl: { releases: 45 },
  }, cookie);
  assert.equal(edit.status, 200);
  const saved = await edit.json();
  assert.equal(saved.settings.debridProvider, 'onefichier');
  assert.equal(saved.settings.cacheTtl.releases, 45);
  assert.equal(saved.manifestUrl, profile.manifestUrl);
  assert.equal(f.verified.at(-1).debridKey, nativeKey);
  const reloaded = await (await f.session(cookie, profile.uuid)).json();
  assertPrivate(reloaded);
  assert.equal(reloaded.settings.debridProvider, 'onefichier');
  assert.ok(!JSON.stringify(reloaded).includes(nativeKey));

  const switchBody = { uuid: profile.uuid, revision: saved.revision, debridProvider: 'alldebrid', debridKey: '' };
  assert.equal((await f.request('/api/profiles', 'PATCH', switchBody, cookie)).status, 400);
  assert.equal((await f.request(nativePlayPath)).status, 302);
  const switchedResponse = await f.request('/api/profiles', 'PATCH', { ...switchBody, debridKey: 'replacement_alldebrid_key' }, cookie);
  assert.equal(switchedResponse.status, 200);
  const switched = await switchedResponse.json();
  assert.equal(switched.settings.debridProvider, 'alldebrid');
  assert.equal(switched.manifestUrl, profile.manifestUrl);
  const callsBeforeStaleUrl = f.calls.length;
  assert.equal((await f.request(nativePlayPath)).status, 404);
  assert.equal((await f.request(nativePlayPath, 'HEAD')).status, 404);
  assert.equal(f.calls.length, callsBeforeStaleUrl);
  const updatedStreams = await (await f.request(`${base}/stream/movie/tt0133093.json`)).json();
  assert.equal(updatedStreams.streams[0].url, `${f.origin}${base}/play/alldebrid/10`);
  assert.equal((await f.request('/api/profiles', 'PATCH', {
    uuid: profile.uuid, revision: switched.revision, debridProvider: 'onefichier', debridKey: '',
  }, cookie)).status, 400);
});
