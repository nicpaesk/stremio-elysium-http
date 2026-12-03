import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { OneFichier, OneFichierState } from '../src/providers/onefichier.js';

const SECRET = 'onefichier-test-secret+/=';
const SOURCE = 'https://1fichier.com/?example-file';
const MEDIA = 'https://a-1.1fichier.com/download-token';
const nowValue = Date.UTC(2026, 11, 3, 10, 0, 0);
const ok = data => Response.json({ status: 'OK', ...data });
function fixture(options = {}) {
  let time = nowValue;
  const waits = [], calls = [];
  const state = new OneFichierState({ now: () => time, wait: async delay => { waits.push(delay); time += delay; }, ...options });
  const provider = new OneFichier(SECRET, { state, fetchImpl: async (url, opts) => {
    calls.push({ url: String(url), opts, at: time });
    if (url.pathname.endsWith('/user/info.cgi')) return ok({ subscription_end: '2030-01-01 00:00:00', offer: '1' });
    if (url.pathname.endsWith('/file/info.cgi')) return ok({ filename: 'Movie.mkv', size: 500, pass: 0 });
    if (url.pathname.endsWith('/download/get_token.cgi')) return ok({ url: MEDIA });
    throw new Error('Unexpected request');
  } });
  return { state, provider, waits, calls, advance: delay => { time += delay; }, time: () => time };
}

test('1Fichier uses bearer JSON requests and reusable HTTPS tokens without paid CDN', async () => {
  const { provider, calls, waits } = fixture();
  assert.deepEqual(await provider.resolve(SOURCE), { url: MEDIA, filename: 'Movie.mkv', size: 500 });
  assert.deepEqual(calls.map(call => call.url), ['https://api.1fichier.com/v1/file/info.cgi', 'https://api.1fichier.com/v1/download/get_token.cgi']);
  for (const { opts } of calls) {
    assert.equal(opts.method, 'POST');
    assert.equal(opts.headers.Authorization, `Bearer ${SECRET}`);
    assert.equal(opts.headers['Content-Type'], 'application/json');
    assert.equal(opts.redirect, 'manual');
  }
  assert.deepEqual(JSON.parse(calls[0].opts.body), { url: SOURCE });
  assert.deepEqual(JSON.parse(calls[1].opts.body), { url: SOURCE, single: 0, no_ssl: 0, cdn: 0 });
  assert.deepEqual(waits, [2500]);
  await provider.resolve(SOURCE);
  assert.equal(calls.length, 4, 'provider does not add a playback cache over the user setting');
});

test('1Fichier rejects unsupported source URLs before any upstream work', async () => {
  const { provider, calls } = fixture();
  for (const url of ['http://1fichier.com/?file', 'https://sub.1fichier.com/?file', 'https://1fichier.com.evil.example/?file', 'https://user:pass@1fichier.com/?file', 'https://1fichier.com:8443/?file', 'javascript:alert(1)']) {
    await assert.rejects(provider.resolve(url), { code: 'ONEFICHIER_INVALID_SOURCE' });
  }
  assert.equal(calls.length, 0);
});

test('1Fichier rejects archives, missing filenames and password-protected files before minting a token', async () => {
  for (const metadata of [{ filename: 'pack.zip' }, {}, { filename: 'Movie.mkv', pass: 1 }, { filename: 'Movie.mkv', pass: '1' }]) {
    let calls = 0;
    const { state } = fixture();
    const provider = new OneFichier(SECRET, { state, fetchImpl: async url => {
      calls++;
      assert.ok(url.pathname.endsWith('/file/info.cgi'));
      return ok(metadata);
    } });
    await assert.rejects(provider.resolve(SOURCE), error => ['ONEFICHIER_UNSUPPORTED_FILE', 'ONEFICHIER_PASSWORD_REQUIRED'].includes(error.code));
    assert.equal(calls, 1);
  }
});

test('1Fichier rejects unsafe media hosts, protocols, ports, credentials and reflected API keys', async () => {
  for (const url of ['http://a-1.1fichier.com/token', 'https://evil.example/token', 'https://1fichier.com.evil.example/token', 'https://user:pass@a-1.1fichier.com/token', 'https://a-1.1fichier.com:444/token', `https://a-1.1fichier.com/token?key=${encodeURIComponent(SECRET)}`, 'javascript:alert(1)']) {
    const { state } = fixture();
    const provider = new OneFichier(SECRET, { state, fetchImpl: async endpoint => endpoint.pathname.endsWith('/file/info.cgi') ? ok({ filename: 'Movie.mkv', size: 500 }) : ok({ url }) });
    await assert.rejects(provider.resolve(SOURCE), error => error.code === 'ONEFICHIER_INVALID_LINK' && !error.message.includes(SECRET));
  }
});

test('1Fichier HTTP and business failures stay sanitized and never follow redirects', async () => {
  const cases = [
    [401, { message: SECRET }, 'AUTH_INVALID'],
    [403, { message: SECRET }, 'ACCESS_DENIED'],
    [302, '', 'HTTP_ERROR'],
    [500, '<html>private upstream data</html>', 'HTTP_ERROR'],
    [200, '<html>private upstream data</html>', 'INVALID_RESPONSE'],
    [200, [], 'INVALID_RESPONSE'],
    [200, { status: 'KO', message: SECRET }, 'ERROR'],
    [200, { status: 'KO', message: 'Not authenticated #10' }, 'AUTH_INVALID'],
    [200, { status: 'KO', message: 'Must be a customer (Premium, Access) #200' }, 'PREMIUM_REQUIRED'],
    [200, { status: 'KO', message: 'Resource not found #410' }, 'FILE_UNAVAILABLE'],
    [200, { status: 'KO', message: 'Password not provided. Resource not allowed #100' }, 'PASSWORD_REQUIRED'],
  ];
  for (const [status, payload, expected] of cases) {
    const { state } = fixture();
    let calls = 0;
    const provider = new OneFichier(SECRET, { state, fetchImpl: async (_, opts) => {
      calls++;
      assert.equal(opts.redirect, 'manual');
      return typeof payload === 'string' ? new Response(payload, { status }) : Response.json(payload, { status });
    } });
    await assert.rejects(provider.resolve(SOURCE), error => error.code === `ONEFICHIER_${expected}` && !error.message.includes(SECRET));
    assert.equal(calls, 1, 'no automatic API retries');
  }
});

test('1Fichier account checks are read-only, cached and deduplicated across instances by hashed key', async () => {
  const { provider, state, calls, advance } = fixture();
  const same = new OneFichier(SECRET, { state, fetchImpl: async () => { throw new Error('Duplicate account work'); } });
  await Promise.all([provider.checkAccount(), provider.checkAccount(), same.checkAccount()]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.1fichier.com/v1/user/info.cgi');
  assert.deepEqual(JSON.parse(calls[0].opts.body), {});
  assert.equal(state.accounts.entries.size, 1);
  assert.match([...state.accounts.entries.keys()][0], /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify([...state.accounts.entries]).includes(SECRET));
  await same.checkAccount();
  assert.equal(calls.length, 1);
  advance(10 * 60 * 1000);
  await provider.checkAccount();
  assert.equal(calls.length, 2);
});

test('1Fichier account checks reject missing, malformed or expired subscriptions even with CDN credits', async () => {
  for (const subscription_end of [undefined, '', '2030-02-31 00:00:00', 'not-a-date', '2020-01-01 00:00:00']) {
    const { state } = fixture();
    const provider = new OneFichier(SECRET, { state, fetchImpl: async () => ok({ subscription_end, offer: '0', cdn: '500', use_cdn: '1' }) });
    await assert.rejects(provider.checkAccount(), error => ['ONEFICHIER_INVALID_ACCOUNT', 'ONEFICHIER_PREMIUM_REQUIRED'].includes(error.code));
    assert.equal(state.accounts.entries.size, 0);
  }
});

test('1Fichier account cache cannot extend subscription validity and is bounded across credentials', async () => {
  const { state, advance } = fixture({ maxAccounts: 2 });
  let calls = 0;
  const fetchImpl = async () => { calls++; return ok({ subscription_end: '2026-12-03 10:01:00' }); };
  const provider = new OneFichier(SECRET, { state, fetchImpl });
  await provider.checkAccount();
  advance(60 * 1000);
  await assert.rejects(provider.checkAccount(), { code: 'ONEFICHIER_PREMIUM_REQUIRED' });
  assert.equal(calls, 2);
  const future = async () => ok({ subscription_end: '2030-01-01 00:00:00' });
  for (const key of ['first', 'second', 'third']) await new OneFichier(key, { state, fetchImpl: future }).checkAccount();
  assert.equal(state.accounts.entries.size, 2);
});

test('default 1Fichier state is shared and injected state serializes different credentials', async () => {
  assert.equal(new OneFichier('a').state, new OneFichier('b').state);
  const { state, time } = fixture();
  const starts = [];
  let active = 0, maxActive = 0;
  const fetchImpl = async url => {
    active++; maxActive = Math.max(maxActive, active); starts.push(time());
    await Promise.resolve();
    active--;
    return url.pathname.endsWith('/file/info.cgi') ? ok({ filename: 'Movie.mkv' }) : ok({ url: MEDIA });
  };
  await Promise.all(['first', 'second'].map(key => new OneFichier(key, { state, fetchImpl }).resolve(SOURCE)));
  assert.equal(maxActive, 1);
  assert.equal(starts.length, 4);
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 2500);
});

test('1Fichier flood cooldown is shared across keys and stops queued requests without retrying', async () => {
  const { state, advance } = fixture();
  let release, calls = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const first = new OneFichier('first', { state, fetchImpl: async () => { calls++; await pending; return Response.json({ status: 'KO', message: 'Flood detected: IP Locked #38' }, { status: 403 }); } });
  const other = new OneFichier('second', { state, fetchImpl: async () => { calls++; return ok({ filename: 'Movie.mkv' }); } });
  const firstRequest = first.resolve(SOURCE), secondRequest = other.resolve(SOURCE);
  const failures = Promise.all([firstRequest, secondRequest].map(promise => assert.rejects(promise, { code: 'ONEFICHIER_RATE_LIMITED' })));
  release(); await failures;
  assert.equal(calls, 1);
  await assert.rejects(other.resolve(SOURCE), { code: 'ONEFICHIER_RATE_LIMITED' });
  assert.equal(calls, 1);
  advance(10 * 60 * 1000);
  const healthy = new OneFichier('third', { state, fetchImpl: async url => { calls++; return url.pathname.endsWith('/file/info.cgi') ? ok({ filename: 'Movie.mkv' }) : ok({ url: MEDIA }); } });
  assert.equal((await healthy.resolve(SOURCE)).url, MEDIA);
  assert.equal(calls, 3);
});

test('1Fichier rate limits honor Retry-After with a bounded minimum cooldown', async () => {
  for (const [retryAfter, expected] of [['120', 120000], ['1', 30000], ['99999999', 3600000], ['invalid', 30000]]) {
    const { state, time } = fixture();
    const provider = new OneFichier(SECRET, { state, fetchImpl: async () => new Response('', { status: 429, headers: { 'Retry-After': retryAfter } }) });
    const start = time();
    await assert.rejects(provider.resolve(SOURCE), { code: 'ONEFICHIER_RATE_LIMITED', retryAfter: expected / 1000 });
    assert.equal(state.cooldownUntil - start, expected);
  }
});

test('1Fichier queue rejects excess work and never executes timed-out tasks', async () => {
  const { state } = fixture({ maxQueued: 1, maxWaitMs: 20 });
  let release, queuedRan = false;
  const active = state.run(() => new Promise(resolve => { release = resolve; }));
  const queued = state.run(async () => { queuedRan = true; });
  const timedOut = assert.rejects(queued, { code: 'ONEFICHIER_BUSY' });
  await assert.rejects(state.run(async () => {}), { code: 'ONEFICHIER_BUSY' });
  await sleep(30);
  await timedOut;
  release('done');
  assert.equal(await active, 'done');
  assert.equal(queuedRan, false);
  assert.equal(state.queue.length, 0);
});
