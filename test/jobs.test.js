import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { JobRegistry, providerJobRecord } from '../src/jobs.js';
import { AddonError } from '../src/errors.js';
import { AllDebrid } from '../src/alldebrid.js';
import { DebridLink } from '../src/providers/debridlink.js';
import { runWithContext, Semaphore } from '../src/work.js';

const source = 'https://1fichier.com/?private-source';
const secret = 'private-provider-key';
const media = 'https://cdn.example/video.mkv';
const preparing = () => new AddonError('PREPARING', 'Still preparing.', 503);
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
async function drained(registry) {
  for (let attempt = 0; attempt < 30 && registry.pending.size; attempt++) await tick();
  assert.equal(registry.pending.size, 0);
}
const retain = registry => registry.run('provider', secret, source, 1000, async job => {
  job.save({ id: 'existing-job' });
  throw preparing();
});

test('pending registry is bounded without evicting live jobs and uses only hashed account/source keys', async () => {
  let now = 0;
  const registry = new JobRegistry({ maxEntries: 1, now: () => now });
  await assert.rejects(retain(registry), { code: 'PREPARING' });
  let submitted = false;
  await assert.rejects(registry.run('provider', secret, source + 'other', 1000, async () => { submitted = true; }), { code: 'JOB_REGISTRY_BUSY', status: 503 });
  assert.equal(submitted, false);
  assert.equal(registry.entries.size, 1);
  for (const key of registry.entries.keys()) assert.match(key, /^[a-f0-9]{64}$/);
  const entry = [...registry.entries.values()][0];
  assert.deepEqual(entry.value, { id: 'existing-job' });
  now = 1000;
  await registry.run('provider', secret, source + 'other', 1000, async job => { job.complete(); submitted = true; });
  assert.equal(submitted, true);
  assert.equal(registry.entries.size, 0);
});

test('active work cannot be pruned even when its pending-job TTL passes', async () => {
  let now = 0;
  const registry = new JobRegistry({ maxEntries: 1, now: () => now });
  const entered = deferred(), release = deferred();
  const active = registry.run('provider', secret, source, 1000, async job => {
    job.save({ id: 'active' }); entered.resolve();
    await release.promise; job.complete();
  });
  await entered.promise;
  now = 2000;
  await assert.rejects(registry.run('provider', secret, source + 'other', 1000, async () => assert.fail('Capacity must remain reserved')), { code: 'JOB_REGISTRY_BUSY' });
  release.resolve(); await active;
  assert.equal(registry.entries.size, 0);
});

test('registry isolates provider, account and source but coalesces identical work', async () => {
  const registry = new JobRegistry();
  let submissions = 0;
  const create = (provider, key, link) => registry.run(provider, key, link, 1000, async job => {
    submissions++; job.save({ id: submissions }); throw preparing();
  });
  const duplicate = await Promise.allSettled([create('ad', secret, source), create('ad', secret, source)]);
  assert.ok(duplicate.every(result => result.status === 'rejected'));
  assert.equal(submissions, 1);
  for (const args of [['dl', secret, source], ['ad', 'different-account', source], ['ad', secret, source + 'different']]) await assert.rejects(create(...args));
  assert.equal(submissions, 4);
  assert.equal(registry.entries.size, 4);
});

test('ambiguous submissions retain a five-minute tombstone rather than immediately reposting', async () => {
  let now = 0, submissions = 0;
  const registry = new JobRegistry({ now: () => now });
  const submit = () => registry.run('provider', secret, source, 1000, job => job.submit(async () => {
    submissions++; throw new AddonError('UPSTREAM_TIMEOUT', 'The upstream service timed out.', 503);
  }));
  await assert.rejects(submit(), { code: 'UPSTREAM_TIMEOUT' });
  now = 1000;
  await assert.rejects(submit(), { code: 'JOB_STATE_UNKNOWN', retryAfter: 299 });
  assert.equal(submissions, 1);
  now = 5 * 60 * 1000;
  await assert.rejects(submit(), { code: 'UPSTREAM_TIMEOUT' });
  assert.equal(submissions, 2);
});

test('AllDebrid resumes delayed work after provider eviction and does not cache completed playback', async () => {
  let now = 0, adds = 0, polls = 0;
  const registry = new JobRegistry({ now: () => now });
  const fetchImpl = async url => {
    if (String(url).endsWith('/unlock')) { adds++; return Response.json({ status: 'success', data: { delayed: 'job-ad', filename: 'video.mkv' } }); }
    polls++; return Response.json({ status: 'success', data: { status: 2, link: media } });
  };
  const options = { jobRegistry: registry, fetchImpl, now: () => now, wait: async ms => { now += ms; } };
  await assert.rejects(new AllDebrid(secret, { ...options, delayedWaitMs: 0 }).resolve(source, 1), { code: 'ALLDEBRID_PREPARING' });
  assert.equal((await new AllDebrid(secret, options).resolve(source, 99)).url, media);
  assert.equal(adds, 1); assert.equal(polls, 1);
  assert.equal(registry.entries.size, 0);
  await new AllDebrid(secret, options).resolve(source, 1);
  assert.equal(adds, 2);
});

test('Debrid-Link resumes processing after provider eviction and preserves separate account jobs', async () => {
  let adds = 0, polls = 0;
  const registry = new JobRegistry();
  const fetchImpl = async url => {
    if (url.pathname.endsWith('/add')) { adds++; return Response.json({ success: true, value: { id: 'job-dl', name: 'video.mkv', isProcessing: true } }); }
    polls++; return Response.json({ success: true, value: [{ id: 'job-dl', name: 'video.mkv', isProcessing: polls === 1, downloadUrl: media }] });
  };
  const options = { jobRegistry: registry, fetchImpl, waitMs: 0 };
  await assert.rejects(new DebridLink(secret, options).resolve(source, 1), { code: 'DEBRIDLINK_PREPARING' });
  assert.equal((await new DebridLink(secret, options).resolve(source, 2)).url, media);
  assert.equal(adds, 1); assert.equal(polls, 2);
  await new DebridLink('different-key', options).resolve(source, 1);
  assert.equal(adds, 2);
});

for (const provider of ['alldebrid', 'debridlink']) {
  test(`${provider}: caller cancellation after submission starts cannot lose the returned job ID`, async () => {
    const registry = new JobRegistry(), started = deferred(), response = deferred();
    let adds = 0;
    const fetchImpl = async url => {
      if (String(url).endsWith('/unlock') || String(url).endsWith('/add')) {
        adds++; started.resolve(); await response.promise;
        return provider === 'alldebrid'
          ? Response.json({ status: 'success', data: { delayed: 'saved-job', filename: 'video.mkv' } })
          : Response.json({ success: true, value: { id: 'saved-job', name: 'video.mkv', isProcessing: true } });
      }
      return provider === 'alldebrid'
        ? Response.json({ status: 'success', data: { status: 2, link: media } })
        : Response.json({ success: true, value: [{ id: 'saved-job', name: 'video.mkv', isProcessing: false, downloadUrl: media }] });
    };
    const options = { jobRegistry: registry, fetchImpl, wait: async () => {}, delayedWaitMs: 5000, waitMs: 0 };
    const Client = provider === 'alldebrid' ? AllDebrid : DebridLink;
    const controller = new AbortController();
    const first = runWithContext({ signal: controller.signal }, () => new Client(secret, options).resolve(source, 1));
    const aborted = assert.rejects(first);
    await started.promise;
    controller.abort(new Error('Caller disconnected'));
    await aborted;
    response.resolve();
    await drained(registry);
    assert.equal(registry.entries.size, 1);
    const saved = [...registry.entries.values()][0].value;
    assert.equal(saved.delayed || saved.id, 'saved-job');
    assert.equal((await new Client(secret, options).resolve(source, 1)).url, media);
    assert.equal(adds, 1);
  });
}

test('one cancelled waiter does not abort another waiter sharing the same provider submission', async () => {
  const registry = new JobRegistry(), started = deferred(), response = deferred();
  let adds = 0;
  const options = { jobRegistry: registry, fetchImpl: async () => {
    adds++; started.resolve(); await response.promise;
    return Response.json({ status: 'success', data: { filename: 'video.mkv', link: media } });
  } };
  const controller = new AbortController();
  const first = runWithContext({ signal: controller.signal }, () => new AllDebrid(secret, options).resolve(source, 1));
  const aborted = assert.rejects(first);
  await started.promise;
  const second = new AllDebrid(secret, options).resolve(source, 2);
  controller.abort(new Error('One caller disconnected'));
  await aborted;
  response.resolve();
  assert.equal((await second).url, media);
  assert.equal(adds, 1);
  assert.equal(registry.entries.size, 0);
});

for (const provider of ['alldebrid', 'debridlink']) {
  test(`${provider}: polling waits abort promptly while preserving the pending job for a later instance`, async () => {
    const registry = new JobRegistry(), waiting = deferred();
    let adds = 0, ready = false;
    const fetchImpl = async url => {
      if (String(url).endsWith('/unlock') || String(url).endsWith('/add')) {
        adds++;
        return provider === 'alldebrid'
          ? Response.json({ status: 'success', data: { delayed: 'pending', filename: 'video.mkv' } })
          : Response.json({ success: true, value: { id: 'pending', name: 'video.mkv', isProcessing: true } });
      }
      return provider === 'alldebrid'
        ? Response.json({ status: 'success', data: { status: ready ? 2 : 1, link: media } })
        : Response.json({ success: true, value: [{ id: 'pending', name: 'video.mkv', isProcessing: !ready, downloadUrl: media }] });
    };
    const Client = provider === 'alldebrid' ? AllDebrid : DebridLink;
    const controller = new AbortController();
    const request = runWithContext({ signal: controller.signal }, () => new Client(secret, {
      jobRegistry: registry, fetchImpl,
      wait: () => { waiting.resolve(); return new Promise(() => {}); },
    }).resolve(source, 1));
    const aborted = assert.rejects(request);
    await waiting.promise;
    controller.abort(new Error('Caller left while polling'));
    await aborted;
    await drained(registry);
    assert.equal(registry.entries.size, 1);
    ready = true;
    assert.equal((await new Client(secret, { jobRegistry: registry, fetchImpl, wait: async () => {} }).resolve(source, 1)).url, media);
    assert.equal(adds, 1);
  });
}


test('synchronous submission bursts cannot exceed the registry pending-work bound', async () => {
  const registry = new JobRegistry({ maxEntries: 2 });
  const release = deferred();
  let started = 0;
  const request = key => registry.run('provider', secret, source + key, 1000, async job => {
    started++;
    await release.promise;
    job.complete();
    return key;
  });
  const promises = Array.from({ length: 10 }, (_, index) => request(index));
  // An existing key can still acquire another waiter at the capacity limit.
  promises.push(request(0));
  const resultsPromise = Promise.allSettled(promises);
  assert.equal(registry.pending.size, 2);
  await tick();
  assert.equal(started, 2);
  assert.equal(registry.entries.size, 2);
  release.resolve();
  const results = await resultsPromise;
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 3);
  for (const result of results.filter(result => result.status === 'rejected')) assert.equal(result.reason.code, 'JOB_REGISTRY_BUSY');
  assert.equal(registry.pending.size, 0);
});


test('upstream admission failure before POST does not leave an uncertain-job tombstone', async () => {
  const registry = new JobRegistry();
  const upstream = new Semaphore(1, 0);
  const release = await upstream.acquire();
  let submissions = 0;
  const options = { jobRegistry: registry, fetchImpl: async () => {
    submissions++;
    return Response.json({ status: 'success', data: { filename: 'video.mkv', link: media } });
  } };
  const attempt = () => runWithContext({ runtime: { upstream, maxResponseBytes: 2048 } }, () => new AllDebrid(secret, options).resolve(source, 1));
  await assert.rejects(attempt(), { code: 'SERVER_BUSY', requestStarted: false });
  assert.equal(submissions, 0);
  assert.equal(registry.entries.size, 0);
  release();
  assert.equal((await attempt()).url, media);
  assert.equal(submissions, 1);
});


test('retained job records reject oversized or structured fields and discard unrelated upstream data', () => {
  const accepted = { id: 'job', delayed: 12, filename: 'video.mkv', link: media, downloadUrl: media, status: 2, size: 123, filesize: 123, isProcessing: false, expired: false };
  assert.deepEqual(providerJobRecord({ ...accepted, unneeded: { payload: 'x'.repeat(10000) } }, 'PROVIDER'), accepted);
  for (const change of [{ id: 'x'.repeat(257) }, { delayed: {} }, { filename: 'x'.repeat(1025) },
    { link: 'x'.repeat(8193) }, { downloadUrl: 'x'.repeat(8193) }, { status: {} }, { size: Infinity },
    { filesize: [] }, { isProcessing: 'false' }, { expired: {} }]) {
    assert.throws(() => providerJobRecord({ ...accepted, ...change }, 'PROVIDER'), { code: 'PROVIDER_INVALID_RESPONSE' });
  }
});

for (const provider of ['alldebrid', 'debridlink']) {
  test(`${provider}: oversized submitted details never enter the shared registry`, async () => {
    const registry = new JobRegistry();
    const filename = 'x'.repeat(1025) + '.mkv';
    const body = provider === 'alldebrid'
      ? { status: 'success', data: { delayed: 'job', filename } }
      : { success: true, value: { id: 'job', name: filename, isProcessing: true } };
    const Client = provider === 'alldebrid' ? AllDebrid : DebridLink;
    await assert.rejects(new Client(secret, { jobRegistry: registry, fetchImpl: async () => Response.json(body) }).resolve(source, 1), { code: `${provider.toUpperCase()}_INVALID_RESPONSE` });
    assert.equal(registry.entries.size, 1);
    const record = [...registry.entries.values()][0];
    assert.equal(record.value, undefined);
    assert.equal(record.uncertain, true);
  });
}
