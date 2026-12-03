import test from 'node:test';
import assert from 'node:assert/strict';
import { RealDebrid } from '../src/providers/realdebrid.js';
import { DebridLink } from '../src/providers/debridlink.js';
import { Premiumize } from '../src/providers/premiumize.js';
import { PROVIDERS, createProvider, providerInfo } from '../src/providers/index.js';
import { loadConfig } from '../src/config.js';

const SECRET = 'provider-test-secret';
const SOURCE = 'https://1fichier.com/?example';
const MEDIA = 'https://cdn.example/video.mkv';
const ok = data => Response.json(data);

test('four debrid providers and native 1Fichier are registered; existing configurations use AllDebrid', () => {
  assert.deepEqual(Object.keys(PROVIDERS), ['alldebrid', 'realdebrid', 'debridlink', 'premiumize', 'onefichier']);
  const env = { ELYSIUM_API_KEY: 'elysium-test', ALLDEBRID_API_KEY: SECRET, ADDON_TOKEN: 'a'.repeat(64) };
  assert.equal(loadConfig(env).debridProvider, 'alldebrid');
  assert.equal(loadConfig(env).debridKey, SECRET);
  assert.equal(providerInfo('Real-Debrid').id, 'realdebrid');
  assert.equal(providerInfo('debrid-link').id, 'debridlink');
  assert.equal(providerInfo('1fichier').id, 'onefichier');
  assert.throws(() => loadConfig({ ...env, DEBRID_PROVIDER: 'unavailable-service' }), /DEBRID_PROVIDER/);
  for (const [id, info] of Object.entries(PROVIDERS)) {
    const config = loadConfig({ ELYSIUM_API_KEY: 'elysium-test', ADDON_TOKEN: 'a'.repeat(64), DEBRID_PROVIDER: id, [info.env]: SECRET });
    assert.equal(config.debridProvider, id);
    assert.ok(createProvider(config) instanceof info.Client);
    assert.throws(() => loadConfig({ ...env, DEBRID_PROVIDER: id, [info.env]: '' }), new RegExp(info.env));
  }
});

test('Real-Debrid posts the hoster link with bearer authentication and uses download, not link', async () => {
  const provider = new RealDebrid(SECRET, { fetchImpl: async (url, options) => {
    assert.equal(url.href, 'https://api.real-debrid.com/rest/1.0/unrestrict/link');
    assert.equal(options.headers.Authorization, `Bearer ${SECRET}`);
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.equal(options.body.get('link'), SOURCE);
    assert.equal(options.body.has('remote'), false); // Do not silently use paid remote traffic.
    assert.equal(options.redirect, 'manual');
    return ok({ filename: 'video.mkv', filesize: 500, link: SOURCE, download: MEDIA });
  } });
  assert.deepEqual(await provider.resolve(SOURCE, '1'), { url: MEDIA, filename: 'video.mkv', size: 500 });
});

test('Debrid-Link posts JSON and normalizes its downloadUrl response', async () => {
  const provider = new DebridLink(SECRET, { fetchImpl: async (url, options) => {
    assert.equal(url.href, 'https://debrid-link.com/api/v2/downloader/add');
    assert.equal(options.headers.Authorization, `Bearer ${SECRET}`);
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), { url: SOURCE });
    return ok({ success: true, value: { id: 'one', name: 'video.mkv', downloadUrl: MEDIA, url: SOURCE, size: 500, expired: false } });
  } });
  assert.deepEqual(await provider.resolve(SOURCE, '1'), { url: MEDIA, filename: 'video.mkv', size: 500 });
});

test('Debrid-Link resumes a pending job without submitting a duplicate', async () => {
  let time = 0, adds = 0, polls = 0;
  const provider = new DebridLink(SECRET, {
    now: () => time, waitMs: 5000, wait: async ms => { assert.equal(ms, 5000); time += ms; },
    fetchImpl: async url => {
      if (url.pathname.endsWith('/add')) { adds++; return ok({ success: true, value: { id: 'one', name: 'video.mkv', isProcessing: true } }); }
      assert.equal(url.searchParams.get('ids'), 'one');
      polls++;
      return ok({ success: true, value: [{ id: 'one', name: 'video.mkv', isProcessing: polls < 3, expired: false, downloadUrl: MEDIA, size: 500 }] });
    },
  });
  await assert.rejects(provider.resolve(SOURCE, '1'), { code: 'DEBRIDLINK_PREPARING', status: 503 });
  assert.equal((await provider.resolve(SOURCE, '1')).url, MEDIA);
  assert.equal(adds, 1); assert.equal(polls, 3);
});

test('Debrid-Link expires a pending job and regenerates only after another selection', async () => {
  let adds = 0;
  const provider = new DebridLink(SECRET, { fetchImpl: async url => {
    if (url.pathname.endsWith('/add')) { adds++; return ok({ success: true, value: { id: 'one', name: 'video.mkv', isProcessing: true } }); }
    return ok({ success: true, value: [{ id: 'one', name: 'video.mkv', expired: true }] });
  } });
  await assert.rejects(provider.resolve(SOURCE, '1'), { code: 'DEBRIDLINK_EXPIRED' });
  assert.equal(adds, 1);
  await assert.rejects(provider.resolve(SOURCE, '1'), { code: 'DEBRIDLINK_EXPIRED' });
  assert.equal(adds, 2);
});

test('Premiumize uses directdl and its content array without creating a cloud transfer', async () => {
  let calls = 0;
  const provider = new Premiumize(SECRET, { fetchImpl: async (url, options) => {
    calls++;
    assert.equal(url.href, 'https://www.premiumize.me/api/transfer/directdl');
    assert.equal(options.headers.Authorization, `Bearer ${SECRET}`);
    assert.equal(options.body.get('src'), SOURCE);
    assert.equal(options.method, 'POST');
    return ok({ status: 'success', content: [{ path: 'Folder/video.mkv', size: 500, link: MEDIA, stream_link: 'https://wrong.example/legacy' }] });
  } });
  assert.deepEqual(await provider.resolve(SOURCE, '1'), { url: MEDIA, filename: 'Folder/video.mkv', size: 500 });
  assert.equal(calls, 1);
});

const cases = [
  { Client: RealDebrid, prefix: 'REALDEBRID', success: (url, name = 'video.mkv') => ({ filename: name, download: url }), failure: { error: SECRET, error_code: 16 } },
  { Client: DebridLink, prefix: 'DEBRIDLINK', success: (url, name = 'video.mkv') => ({ success: true, value: { name, downloadUrl: url } }), failure: { success: false, error: SECRET } },
  { Client: Premiumize, prefix: 'PREMIUMIZE', success: (url, name = 'video.mkv') => ({ status: 'success', content: [{ path: name, link: url }] }), failure: { status: 'error', message: SECRET } },
];
for (const { Client, prefix, success, failure } of cases) {
  test(`${prefix}: rejects ambiguous files, archives, invalid URLs and reflected keys`, async () => {
    const ambiguous = prefix === 'REALDEBRID' ? [success(MEDIA), success(MEDIA)]
      : prefix === 'DEBRIDLINK' ? { success: true, value: [success(MEDIA).value, success(MEDIA).value] }
        : { status: 'success', content: [success(MEDIA).content[0], success(MEDIA).content[0]] };
    for (const payload of [ambiguous, success(MEDIA, 'pack.zip'), success('javascript:alert(1)'), success(`https://cdn.example/video.mkv?token=${SECRET}`), success('https://user:pass@cdn.example/video.mkv')]) {
      const provider = new Client(SECRET, { fetchImpl: async () => ok(payload) });
      await assert.rejects(provider.resolve(SOURCE, '1'), error => error.code?.startsWith(prefix) && !error.message.includes(SECRET));
    }
  });
  test(`${prefix}: HTTP and business errors remain sanitized, including non-JSON failures`, async () => {
    for (const [status, payload, expected] of [[401, '<html>secret</html>', 'AUTH_INVALID'], [429, '<html>secret</html>', 'RATE_LIMITED'], [302, '', 'HTTP_ERROR'], [200, failure, 'ERROR']]) {
      const provider = new Client(SECRET, { fetchImpl: async () => typeof payload === 'string' ? new Response(payload, { status }) : Response.json(payload, { status }) });
      await assert.rejects(provider.resolve(SOURCE, '1'), error => error.code === `${prefix}_${expected}` && !error.message.includes(SECRET));
    }
  });
}

test('all provider account checks use read-only authenticated endpoints', async () => {
  const responses = {
    alldebrid: { url: 'https://api.alldebrid.com/v4/user', body: { status: 'success', data: { user: {} } } },
    realdebrid: { url: 'https://api.real-debrid.com/rest/1.0/user', body: { id: 1, type: 'premium' } },
    debridlink: { url: 'https://debrid-link.com/api/v2/account/infos', body: { success: true, value: { accountType: 1 } } },
    premiumize: { url: 'https://www.premiumize.me/api/account/info', body: { status: 'success', premium_until: 1800000000 } },
  };
  for (const [id, expected] of Object.entries(responses)) {
    const provider = createProvider({ debridProvider: id, debridKey: SECRET }, { fetchImpl: async (url, options) => {
      assert.equal(String(url), expected.url);
      assert.equal(options.method, 'GET');
      assert.equal(options.headers.Authorization, `Bearer ${SECRET}`);
      return ok(expected.body);
    } });
    await provider.checkAccount();
  }
});

test('malformed provider payloads fail safely', async () => {
  for (const [Client, payload] of [[RealDebrid, {}], [DebridLink, { success: true, value: null }], [Premiumize, { status: 'success', content: {} }]]) {
    const provider = new Client(SECRET, { fetchImpl: async () => ok(payload) });
    await assert.rejects(provider.resolve(SOURCE, '1'), error => typeof error.code === 'string' && !error.message.includes(SECRET));
  }
});
