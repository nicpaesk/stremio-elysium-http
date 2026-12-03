import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountBackoff, retryAfterSeconds } from '../src/backoff.js';
import { createRequester } from '../src/http.js';
import { Elysium } from '../src/elysium.js';
import { AllDebrid } from '../src/alldebrid.js';
import { RealDebrid } from '../src/providers/realdebrid.js';
import { DebridLink } from '../src/providers/debridlink.js';
import { Premiumize } from '../src/providers/premiumize.js';
import { OneFichier, OneFichierState } from '../src/providers/onefichier.js';
import { JobRegistry } from '../src/jobs.js';
import { AddonError } from '../src/errors.js';
import { runWithContext, Semaphore } from '../src/work.js';

const SECRET = 'private-test-credential';
const NOW = Date.UTC(2026, 11, 3, 10);
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
function fixture(maxEntries = 10000) {
  let now = NOW;
  return { registry: new AccountBackoff({ maxEntries, now: () => now }), now: () => now, advance: ms => { now += ms; } };
}
const requestFor = (registry, fetchImpl, service = 'ELYSIUM', apiKey = SECRET, timeout = 1000) => createRequester(fetchImpl, timeout, { accountBackoff: registry, service, apiKey });
const limited = (code, seconds, started, rejected) => error => {
  assert.equal(error.code, code);
  assert.equal(error.status, 503);
  assert.equal(error.retryAfter, seconds);
  assert.equal(error.requestStarted, started);
  assert.equal(error.providerRejected === true, rejected);
  assert.equal(error.message.includes(SECRET), false);
  return true;
};

test('Retry-After supports delta seconds and HTTP dates with safe defaults and bounds', () => {
  for (const [value, expected] of [
    [undefined, 30], [null, 30], ['', 30], ['invalid', 30], ['1e6', 30], ['-1', 30], ['1.5', 30],
    ['0', 1], ['2', 2], ['120', 120], ['99999999', 3600], ['9'.repeat(500), 3600],
    [new Date(NOW + 90000).toUTCString(), 90], [new Date(NOW - 1000).toUTCString(), 1],
  ]) assert.equal(retryAfterSeconds(value, NOW), expected, String(value));
});

test('account registry reserves bounded capacity and retains active cooldowns using only hashed identities', () => {
  const { registry, advance } = fixture(1);
  const lease = registry.acquire('elysium', SECRET);
  assert.throws(() => registry.acquire('elysium', 'other'), { code: 'ACCOUNT_BACKOFF_BUSY', requestStarted: false });
  for (let count = 0; count < 10; count++) lease.limit('120');
  lease.release(); lease.release();
  assert.equal(registry.entries.size, 1);
  assert.equal(registry.expirations.length, 1, 'repeated limits update one heap node');
  assert.match([...registry.entries.keys()][0], /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify([...registry.entries]).includes(SECRET), false);
  assert.throws(() => registry.acquire('ELYSIUM', SECRET), limited('ELYSIUM_RATE_LIMITED', 120, false, false));
  assert.throws(() => registry.acquire('ELYSIUM', 'other'), { code: 'ACCOUNT_BACKOFF_BUSY' });
  advance(120000);
  registry.acquire('ELYSIUM', 'other').release();
  assert.equal(registry.entries.size, 0);
  assert.equal(registry.expirations.length, 0);
});

test('account registry expiration uses an indexed heap without scanning accounts on admission', () => {
  const { registry, advance } = fixture(100);
  registry.entries[Symbol.iterator] = () => { throw new Error('full account scan'); };
  const leases = Array.from({ length: 100 }, (_, index) => registry.acquire('elysium', `key-${index}`));
  leases.forEach((lease, index) => { lease.limit(String(index + 1)); lease.release(); });
  assert.equal(registry.expirations.length, 100);
  advance(50000);
  const replacement = registry.acquire('elysium', 'replacement');
  replacement.release();
  assert.ok(registry.entries.size <= 69, 'one admission purges a bounded batch of expired entries');
  advance(100000);
  for (let count = 0; count < 4; count++) registry.acquire('elysium', 'replacement').release();
  assert.equal(registry.entries.size, 0);
  assert.equal(registry.expirations.length, 0);
});

test('a later concurrent limit extends only that account and does not leave stale expiry records', () => {
  const { registry, advance } = fixture(3);
  const first = registry.acquire('elysium', 'first');
  const concurrent = registry.acquire('elysium', 'first');
  const second = registry.acquire('elysium', 'second');
  const third = registry.acquire('elysium', 'third');
  first.limit('10'); first.release();
  second.limit('20'); second.release();
  third.limit('30'); third.release();
  concurrent.limit('60'); concurrent.release();
  assert.equal(registry.expirations.length, 3);
  advance(20000);
  registry.acquire('elysium', 'second').release();
  assert.throws(() => registry.acquire('elysium', 'first'), limited('ELYSIUM_RATE_LIMITED', 40, false, false));
  assert.throws(() => registry.acquire('elysium', 'third'), limited('ELYSIUM_RATE_LIMITED', 10, false, false));
  assert.equal(registry.expirations.length, 2);
  advance(40000);
  registry.acquire('elysium', 'first').release();
  assert.equal(registry.entries.size, 0);
  assert.equal(registry.expirations.length, 0);
});

test('HTTP429 backoff survives client replacement and spans endpoints, while other accounts and services proceed', async () => {
  const { registry, advance } = fixture();
  let calls = 0;
  const fetchImpl = async () => ++calls === 1 ? new Response('private response', { status: 429, headers: { 'Retry-After': '120' } }) : new Response('ok');
  await assert.rejects(requestFor(registry, fetchImpl)('https://example.com/create', { method: 'POST' }), limited('ELYSIUM_RATE_LIMITED', 120, true, true));
  await assert.rejects(requestFor(registry, fetchImpl)('https://example.com/different'), limited('ELYSIUM_RATE_LIMITED', 120, false, false));
  assert.equal(calls, 1, 'a rejected POST is never retried automatically');
  assert.equal(await (await requestFor(registry, fetchImpl, 'ELYSIUM', 'another-key')('https://example.com/')).text(), 'ok');
  assert.equal(await (await requestFor(registry, fetchImpl, 'PREMIUMIZE')('https://example.com/')).text(), 'ok');
  advance(120000);
  assert.equal(await (await requestFor(registry, fetchImpl)('https://example.com/')).text(), 'ok');
  assert.equal(calls, 4);
});

test('HTTP503 only sets account backoff with Retry-After and never asserts the provider rejected a job', async () => {
  const { registry } = fixture();
  const request = requestFor(registry, async () => new Response('', { status: 503, headers: { 'Retry-After': new Date(NOW + 45000).toUTCString() } }));
  await assert.rejects(request('https://example.com/'), limited('ELYSIUM_RATE_LIMITED', 45, true, false));
  const noHint = requestFor(registry, async () => new Response('', { status: 503 }), 'ELYSIUM', 'unhinted');
  assert.equal((await noHint('https://example.com/')).status, 503);
  assert.equal((await noHint('https://example.com/')).status, 503);
});

test('every API client wires server-owned account backoff', async () => {
  for (const [Client, service] of [[Elysium, 'ELYSIUM'], [AllDebrid, 'ALLDEBRID'], [RealDebrid, 'REALDEBRID'], [DebridLink, 'DEBRIDLINK'], [Premiumize, 'PREMIUMIZE']]) {
    const { registry } = fixture();
    let calls = 0;
    const options = { accountBackoff: registry, fetchImpl: async () => { calls++; return new Response('', { status: 429, headers: { 'Retry-After': '90' } }); } };
    const invoke = client => Client === Elysium ? client.get('titles') : client.checkAccount();
    await assert.rejects(invoke(new Client(SECRET, options)), limited(`${service}_RATE_LIMITED`, 90, true, true));
    await assert.rejects(invoke(new Client(SECRET, options)), limited(`${service}_RATE_LIMITED`, 90, false, false));
    assert.equal(calls, 1);
  }
});

test('runtime-owned backoff is used without a per-client registry override', async () => {
  const { registry } = fixture();
  const runtime = { accountBackoff: registry, upstream: new Semaphore(1, 1) };
  let calls = 0;
  const client = new Elysium(SECRET, { fetchImpl: async () => { calls++; return new Response('', { status: 429 }); } });
  await assert.rejects(runWithContext({ runtime }, () => client.get('titles')), limited('ELYSIUM_RATE_LIMITED', 30, true, true));
  await assert.rejects(runWithContext({ runtime }, () => client.get('ddls')), limited('ELYSIUM_RATE_LIMITED', 30, false, false));
  assert.equal(calls, 1);
});

test('documented AllDebrid account/host limit rejections start cooldown without reflecting raw data', async () => {
  for (const code of ['LINK_HOST_LIMIT_REACHED', 'LINK_TOO_MANY_DOWNLOADS']) {
    const { registry } = fixture();
    let calls = 0;
    const provider = new AllDebrid(SECRET, { accountBackoff: registry, fetchImpl: async () => {
      calls++;
      return Response.json({ status: 'error', error: { code, message: SECRET } });
    } });
    await assert.rejects(provider.checkAccount(), limited('ALLDEBRID_RATE_LIMITED', 30, true, true));
    await assert.rejects(provider.checkAccount(), limited('ALLDEBRID_RATE_LIMITED', 30, false, false));
    assert.equal(calls, 1);
  }
});

test('account admission before a job POST does not create an uncertain-job tombstone', async () => {
  const { registry } = fixture();
  const lease = registry.acquire('ALLDEBRID', SECRET);
  lease.limit('120'); lease.release();
  const jobRegistry = new JobRegistry();
  let calls = 0;
  const provider = new AllDebrid(SECRET, { accountBackoff: registry, jobRegistry, fetchImpl: async () => { calls++; return Response.json({}); } });
  await assert.rejects(provider.resolve('https://1fichier.com/?test'), limited('ALLDEBRID_RATE_LIMITED', 120, false, false));
  assert.equal(calls, 0);
  assert.equal(jobRegistry.entries.size, 0);
});

test('queued requests recheck their account when an earlier request receives a limit', async () => {
  const { registry } = fixture();
  const runtime = { upstream: new Semaphore(1, 2) };
  const started = deferred(), response = deferred();
  let calls = 0;
  const request = requestFor(registry, async () => { calls++; started.resolve(); return response.promise; });
  const first = runWithContext({ runtime }, () => request('https://example.com/first'));
  await started.promise;
  const second = runWithContext({ runtime }, () => request('https://example.com/second'));
  const firstRejected = assert.rejects(first, limited('ELYSIUM_RATE_LIMITED', 30, true, true));
  const secondRejected = assert.rejects(second, limited('ELYSIUM_RATE_LIMITED', 30, false, false));
  response.resolve(new Response('', { status: 429 }));
  await Promise.all([firstRejected, secondRejected]);
  assert.equal(calls, 1);
  assert.equal(runtime.upstream.active, 0);
});

test('cancellation, transport failures, timeouts and local admission rejection never cool an account', async () => {
  const { registry } = fixture();
  const controller = new AbortController();
  controller.abort(new AddonError('REQUEST_CANCELLED', 'Cancelled.', 503));
  let calls = 0;
  const cancelled = requestFor(registry, async () => { calls++; return new Response('ok'); });
  await assert.rejects(cancelled('https://example.com/', { signal: controller.signal }), { code: 'REQUEST_CANCELLED', requestStarted: false });
  assert.equal(calls, 0);
  const unreachable = requestFor(registry, async () => { throw new Error('network'); });
  await assert.rejects(unreachable('https://example.com/'), { code: 'UPSTREAM_UNREACHABLE' });
  const timedOut = requestFor(registry, () => new Promise(() => {}), 'ELYSIUM', SECRET, 10);
  await assert.rejects(timedOut('https://example.com/'), { code: 'UPSTREAM_TIMEOUT' });
  const runtime = { upstream: new Semaphore(1, 0) };
  const release = await runtime.upstream.acquire();
  await assert.rejects(runWithContext({ runtime }, () => cancelled('https://example.com/')), { code: 'SERVER_BUSY', requestStarted: false });
  release();
  assert.equal(registry.entries.size, 0);
  assert.equal(registry.expirations.length, 0);
  assert.equal(await (await cancelled('https://example.com/')).text(), 'ok');
});

test('1Fichier can still inspect a 429 to enforce its stronger shared-IP flood guard', async () => {
  const { registry, now } = fixture();
  const state = new OneFichierState({ intervalMs: 0, now });
  let calls = 0;
  const fetchImpl = async () => { calls++; return Response.json({ status: 'KO', message: 'Flood detected: IP Locked #38' }, { status: 429 }); };
  const provider = new OneFichier(SECRET, { accountBackoff: registry, state, fetchImpl });
  await assert.rejects(provider.call('user/info.cgi'), { code: 'ONEFICHIER_RATE_LIMITED', retryAfter: 600 });
  const other = new OneFichier('other-account', { accountBackoff: registry, state, fetchImpl });
  await assert.rejects(other.call('user/info.cgi'), { code: 'ONEFICHIER_RATE_LIMITED', retryAfter: 600 });
  assert.equal(calls, 1);
  // The account guard also survives replacement of provider/native state.
  const recreated = new OneFichier(SECRET, { accountBackoff: registry, state: new OneFichierState({ intervalMs: 0, now }), fetchImpl });
  await assert.rejects(recreated.call('user/info.cgi'), limited('ONEFICHIER_RATE_LIMITED', 30, false, false));
});
