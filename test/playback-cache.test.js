import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaybackLinkCache } from '../src/playback-cache.js';
import { CacheBudget } from '../src/cache.js';
import { runWithContext } from '../src/work.js';

const firstUrl = 'https://c-2.1fichier.com/firstlink';
const nextUrl = 'https://a-16.1fichier.com/nextlink';
const direct = url => ({ url, direct: true });
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

test('direct links survive the old playback TTL and successful checks have a cooldown', async () => {
  let now = 0, generated = 0, checked = 0;
  const cache = new PlaybackLinkCache({ now: () => now, checkLink: async url => {
    assert.equal(url, firstUrl); checked++; return 200;
  } });
  const resolve = () => { generated++; return direct(firstUrl); };
  assert.equal(await cache.load('profile', 1, resolve), firstUrl);
  assert.equal(checked, 0, 'Fresh links must not be probed');
  now = 60001;
  assert.equal(await cache.load('profile', '1', resolve), firstUrl);
  assert.equal(checked, 1);
  now += 100;
  assert.equal(await cache.load('profile', 1, resolve), firstUrl);
  assert.equal(checked, 1);
  now += 7 * 24 * 60 * 60 * 1000;
  assert.equal(await cache.load('profile', 1, resolve), firstUrl);
  assert.equal(checked, 2);
  assert.equal(generated, 1);
});

test('peek is synchronous and never resolves or probes missing, due, cancelled or cleared links', async () => {
  let now = 0, checked = 0;
  const cache = new PlaybackLinkCache({ now: () => now, checkLink: async () => { checked++; return 200; } });
  assert.equal(cache.peek('profile', 1), undefined);
  await cache.load('profile', 1, () => direct(firstUrl));
  now = 59999;
  assert.equal(cache.peek('profile', '1'), firstUrl);
  const controller = new AbortController();
  controller.abort(new Error('Caller disconnected'));
  assert.equal(runWithContext({ signal: controller.signal }, () => cache.peek('profile', 1)), undefined);
  now = 60000;
  assert.equal(cache.peek('profile', 1), undefined);
  assert.equal(checked, 0);
  await cache.load('profile', 1, () => assert.fail('Only a check is due'));
  assert.equal(cache.peek('profile', 1), firstUrl);
  assert.equal(checked, 1);
  cache.clear();
  assert.equal(cache.peek('profile', 1), undefined);
});

test('peek and load hits touch LRU without replacing entries or charging the budget again', async () => {
  const budget = new CacheBudget(4096);
  let retained = 0;
  const retain = budget.retain.bind(budget);
  budget.retain = (...args) => { retained++; return retain(...args); };
  const cache = new PlaybackLinkCache({ maxEntries: 2, budget });
  await cache.load('a', 1, () => direct(firstUrl));
  await cache.load('b', 1, () => direct(nextUrl));
  const bytes = budget.bytes;
  assert.equal(cache.peek('a', 1), firstUrl);
  await cache.load('a', 1, () => assert.fail('The cached link must be reused'));
  assert.equal(retained, 2);
  assert.equal(budget.bytes, bytes);
  await cache.load('c', 1, () => direct(nextUrl));
  assert.equal(cache.peek('a', 1), firstUrl);
  assert.equal(cache.peek('b', 1), undefined);
});

for (const status of [404, 410]) {
  test(`HTTP ${status} causes one coalesced replacement and does not probe the fresh link`, async () => {
    let now = 0, generated = 0, checked = 0;
    const started = deferred(), checking = deferred();
    const cache = new PlaybackLinkCache({ now: () => now, checkLink: async () => {
      checked++; started.resolve(); return checking.promise;
    } });
    const resolve = () => direct(++generated === 1 ? firstUrl : nextUrl);
    await cache.load('profile', 1, resolve);
    now = 60000;
    const requests = Array.from({ length: 20 }, () => cache.load('profile', 1, resolve));
    await started.promise;
    assert.equal(checked, 1);
    assert.equal(generated, 1);
    checking.resolve(status);
    assert.deepEqual(await Promise.all(requests), Array(20).fill(nextUrl));
    assert.equal(await cache.load('profile', 1, resolve), nextUrl);
    assert.equal(generated, 2);
    assert.equal(checked, 1);
  });
}

test('inconclusive statuses and check errors retain the link and postpone the next check', async () => {
  for (const outcome of [null, 301, 403, 405, 429, 500, new Error('private upstream details')]) {
    let now = 0, generated = 0, checked = 0;
    const cache = new PlaybackLinkCache({ now: () => now, checkIntervalMs: 100, checkLink: async () => {
      checked++;
      now += 50;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    } });
    const resolve = () => { generated++; return direct(firstUrl); };
    await cache.load('profile', 1, resolve);
    now = 100;
    assert.equal(await cache.load('profile', 1, resolve), firstUrl);
    now = 249;
    assert.equal(await cache.load('profile', 1, resolve), firstUrl);
    assert.equal(checked, 1, 'Cooldown starts when the check finishes');
    now = 250;
    assert.equal(await cache.load('profile', 1, resolve), firstUrl);
    assert.equal(checked, 2);
    assert.equal(generated, 1);
  }
});

test('scope and release identity isolate links and count eviction uses recent access', async () => {
  const cache = new PlaybackLinkCache({ maxEntries: 2, checkLink: async () => assert.fail('Unexpected check') });
  const calls = new Map();
  const load = (scope, id) => cache.load(scope, id, () => {
    const key = `${scope}/${id}`;
    calls.set(key, (calls.get(key) || 0) + 1);
    return direct(`https://c-2.1fichier.com/${scope}${id}`);
  });
  await load('a', 1);
  await load('b', 1);
  await load('a', 1);
  await load('a', 2);
  await load('a', 1);
  assert.equal(calls.get('a/1'), 1);
  assert.equal(calls.get('a/2'), 1);
  await load('b', 1);
  assert.equal(calls.get('b/1'), 2);
});

test('the shared byte budget can evict retained playback links and clear releases its allocation', async () => {
  const budget = new CacheBudget(512);
  const cache = new PlaybackLinkCache({ budget, checkLink: async () => assert.fail('Unexpected check') });
  let generated = 0;
  const resolve = () => { generated++; return direct(firstUrl); };
  await cache.load('profile', 1, resolve);
  assert.ok(budget.bytes > 0 && budget.bytes <= 512);
  await cache.load('profile', 2, resolve);
  assert.ok(budget.bytes > 0 && budget.bytes <= 512);
  await cache.load('profile', 1, resolve);
  assert.equal(generated, 3);
  cache.clear();
  assert.equal(budget.bytes, 0);
});

test('zero retention still coalesces work and bounds distinct pending resolutions independently', async () => {
  const cache = new PlaybackLinkCache({ maxEntries: 0, maxPending: 1, checkLink: async () => assert.fail('Unexpected check') });
  const started = deferred(), waiting = deferred();
  let generated = 0;
  const resolve = async () => { generated++; started.resolve(); await waiting.promise; return direct(firstUrl); };
  const first = cache.load('profile', 1, resolve);
  await started.promise;
  const joined = cache.load('profile', 1, resolve);
  await assert.rejects(cache.load('other-private-profile', 2, resolve), error => {
    assert.equal(error.code, 'PLAYBACK_CACHE_BUSY');
    assert.equal(error.status, 503);
    assert.ok(!error.message.includes('other-private-profile'));
    return true;
  });
  waiting.resolve();
  assert.deepEqual(await Promise.all([first, joined]), [firstUrl, firstUrl]);
  assert.equal(generated, 1);
  assert.equal(await cache.load('profile', 1, resolve), firstUrl);
  assert.equal(generated, 2);
});

test('only validated direct 1Fichier results are retained', async () => {
  for (const result of [
    { url: firstUrl, direct: false },
    { url: 'https://cdn.example/video.mkv', direct: true },
    { url: 'https://c-2.1fichier.com.attacker.example/file', direct: true },
    { url: firstUrl },
  ]) {
    let generated = 0;
    const cache = new PlaybackLinkCache({ checkLink: async () => assert.fail('Unexpected check') });
    const resolve = () => { generated++; return result; };
    assert.equal(await cache.load('profile', 1, resolve), result.url);
    assert.equal(await cache.load('profile', 1, resolve), result.url);
    assert.equal(generated, 2);
  }
  const cache = new PlaybackLinkCache();
  await assert.rejects(cache.load('profile', 1, () => null), { code: 'INVALID_PLAYBACK_URL' });
});

test('clear separates new resolutions from old pending work and prevents stale repopulation', async () => {
  const cache = new PlaybackLinkCache({ checkLink: async () => assert.fail('Unexpected check') });
  const started = deferred(), waiting = deferred();
  const old = cache.load('profile', 1, async () => { started.resolve(); await waiting.promise; return direct(firstUrl); });
  await started.promise;
  cache.clear();
  assert.equal(await cache.load('profile', 1, () => direct(nextUrl)), nextUrl);
  waiting.resolve();
  assert.equal(await old, firstUrl);
  assert.equal(await cache.load('profile', 1, () => assert.fail('The newer retained link must survive')), nextUrl);
});

test('clearScope removes every retained release in that scope and preserves unrelated links', async () => {
  const budget = new CacheBudget(4096);
  const cache = new PlaybackLinkCache({ budget });
  await cache.load('a', 1, () => direct(firstUrl));
  await cache.load('a', 2, () => direct(nextUrl));
  await cache.load('b', 1, () => direct(firstUrl));
  const before = budget.bytes;
  cache.clearScope('unknown');
  assert.equal(budget.bytes, before);
  cache.clearScope('a');
  assert.equal(cache.peek('a', 1), undefined);
  assert.equal(cache.peek('a', 2), undefined);
  assert.equal(cache.peek('b', 1), firstUrl);
  assert.ok(budget.bytes > 0 && budget.bytes < before);
  await cache.load('a', 1, () => direct(nextUrl));
  assert.equal(cache.peek('a', 1), nextUrl);
  assert.equal(cache.peek('b', 1), firstUrl);
});

test('clearScope detaches pending generations without losing their admission accounting', async () => {
  const cache = new PlaybackLinkCache({ maxPending: 2 });
  const started = deferred(), waiting = deferred(), newStarted = deferred(), newWaiting = deferred();
  const old = cache.load('a', 1, async () => { started.resolve(); await waiting.promise; return direct(firstUrl); });
  await started.promise;
  cache.clearScope('a');
  const fresh = cache.load('a', 1, async () => { newStarted.resolve(); await newWaiting.promise; return direct(nextUrl); });
  await newStarted.promise;
  await assert.rejects(cache.load('b', 1, () => direct(firstUrl)), { code: 'PLAYBACK_CACHE_BUSY' });
  assert.equal(cache.peek('a', 1), undefined);
  newWaiting.resolve();
  assert.equal(await fresh, nextUrl);
  waiting.resolve();
  assert.equal(await old, firstUrl);
  assert.equal(cache.peek('a', 1), nextUrl);
  await cache.load('b', 1, () => direct(firstUrl));
  assert.equal(cache.peek('b', 1), firstUrl);
});

test('a late check from a cleared scope cannot invalidate its replacement or another scope', async () => {
  let now = 0, obsoleteResolutions = 0;
  const started = deferred(), checking = deferred();
  const cache = new PlaybackLinkCache({ now: () => now, checkLink: async () => {
    started.resolve(); return checking.promise;
  } });
  await cache.load('a', 1, () => direct(firstUrl));
  now = 60000;
  const old = cache.load('a', 1, () => {
    obsoleteResolutions++;
    return direct('https://c-2.1fichier.com/obsoletegeneration');
  });
  const rejected = assert.rejects(old, { code: 'PROFILE_CHANGED', status: 409 });
  await started.promise;
  cache.clearScope('a');
  await cache.load('a', 1, () => direct(nextUrl));
  await cache.load('b', 1, () => direct(firstUrl));
  checking.resolve(410);
  await rejected;
  assert.equal(obsoleteResolutions, 0);
  assert.equal(cache.peek('a', 1), nextUrl);
  assert.equal(cache.peek('b', 1), firstUrl);
});

test('a late unavailable result after clear cannot delete or replace a newer cached link', async () => {
  let now = 0, obsoleteResolutions = 0;
  const started = deferred(), checking = deferred();
  const cache = new PlaybackLinkCache({ now: () => now, checkLink: async () => {
    started.resolve(); return checking.promise;
  } });
  await cache.load('profile', 1, () => direct(firstUrl));
  now = 60000;
  const stale = cache.load('profile', 1, () => {
    obsoleteResolutions++;
    return direct('https://c-2.1fichier.com/obsoletegeneration');
  });
  const rejected = assert.rejects(stale, { code: 'PROFILE_CHANGED', status: 409 });
  await started.promise;
  cache.clear();
  await cache.load('profile', 1, () => direct(nextUrl));
  checking.resolve(410);
  await rejected;
  assert.equal(obsoleteResolutions, 0);
  assert.equal(await cache.load('profile', 1, () => assert.fail('The new generation must remain cached')), nextUrl);
});

test('one cancelled caller cannot abort another caller checking the same cached link', async () => {
  let now = 0, generated = 0, checked = 0;
  const started = deferred(), checking = deferred();
  const cache = new PlaybackLinkCache({ now: () => now, checkLink: async () => {
    checked++; started.resolve(); return checking.promise;
  } });
  const resolve = () => { generated++; return direct(firstUrl); };
  await cache.load('profile', 1, resolve);
  now = 60000;
  const controller = new AbortController();
  const cancelled = runWithContext({ signal: controller.signal }, () => cache.load('profile', 1, resolve));
  const rejected = assert.rejects(cancelled, /Caller disconnected/);
  await started.promise;
  const remaining = cache.load('profile', 1, resolve);
  controller.abort(new Error('Caller disconnected'));
  await rejected;
  checking.resolve(200);
  assert.equal(await remaining, firstUrl);
  assert.equal(generated, 1);
  assert.equal(checked, 1);
});

test('cancelling the only check waiter retains the link but requires an immediate new check', async () => {
  let now = 0, checked = 0;
  const started = deferred();
  const cache = new PlaybackLinkCache({ now: () => now, checkLink: async url => {
    assert.equal(url, firstUrl);
    if (++checked > 1) return 200;
    started.resolve(); return new Promise(() => {});
  } });
  await cache.load('profile', 1, () => direct(firstUrl));
  now = 60000;
  const controller = new AbortController();
  const pending = runWithContext({ signal: controller.signal }, () => cache.load('profile', 1, () => assert.fail('Must not replace the link')));
  const rejected = assert.rejects(pending, /Caller disconnected/);
  await started.promise;
  controller.abort(new Error('Caller disconnected'));
  await rejected;
  // Let the shared check release its pending slot after its final waiter leaves.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cache.peek('profile', 1), undefined, 'An aborted check cannot make the cached link eligible for the fast path');
  assert.equal(await cache.load('profile', 1, () => assert.fail('The cached link must survive')), firstUrl);
  assert.equal(checked, 2, 'An aborted check must not start the completed-check cooldown');
});
