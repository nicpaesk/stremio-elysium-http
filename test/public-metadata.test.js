import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicMetadataCache } from '../src/public-metadata.js';
import { Cache, CacheBudget } from '../src/cache.js';
import { createMetadataResolver } from '../src/metadata.js';
import { runWithContext } from '../src/work.js';

const id = 'tt0133093';
const otherId = 'tt0903747';
const meta = (identifier = id, extra = {}) => ({ id: identifier, type: 'movie', name: 'Example Movie', videos: [{ id: `${identifier}:1:1`, season: 1, episode: 1 }], ...extra });
const deferred = () => {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
};

test('different profiles share only the public Cinemeta fetch and receive independent objects', async () => {
  const publicMetadataCache = new PublicMetadataCache();
  let calls = 0;
  const fetchImpl = async (url, options) => {
    calls++;
    assert.equal(url, `https://v3-cinemeta.strem.io/meta/movie/${id}.json`);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers?.Authorization, undefined);
    return Response.json({ meta: meta() });
  };
  const first = createMetadataResolver({ elysiumKey: 'els_first' }, { fetchImpl, publicMetadataCache });
  const second = createMetadataResolver({ elysiumKey: 'els_second' }, { fetchImpl, publicMetadataCache });
  assert.equal(first.sharedPublicCache, true);
  const [a, b] = await Promise.all([first('movie', id), second('movie', id)]);
  assert.equal(calls, 1);
  a.videos[0].episode = 99;
  assert.equal(b.videos[0].episode, 1);
  const cached = await second('movie', id);
  assert.equal(cached.videos[0].episode, 1);
  assert.equal(calls, 1);
});

test('each profile TTL uses the original fetch time, never the time a later profile read it', async () => {
  let now = 0, calls = 0;
  const publicMetadataCache = new PublicMetadataCache({ now: () => now });
  const fetchImpl = async () => { calls++; return Response.json({ meta: meta(id, { name: `Version ${calls}` }) }); };
  const long = createMetadataResolver({ cacheTtl: { metadata: 10 } }, { fetchImpl, publicMetadataCache });
  const short = createMetadataResolver({ cacheTtl: { metadata: 2 } }, { fetchImpl, publicMetadataCache });
  await long('movie', id);
  now = 1999;
  assert.equal((await short('movie', id)).name, 'Version 1');
  now = 2000;
  assert.equal((await short('movie', id)).name, 'Version 2');
  now = 11999;
  assert.equal((await long('movie', id)).name, 'Version 2');
  now = 12000;
  assert.equal((await long('movie', id)).name, 'Version 3');
  assert.equal(calls, 3);
});

test('retention has an absolute twenty-four-hour ceiling from the fetch', async () => {
  let now = 0, calls = 0;
  const cache = new PublicMetadataCache({ now: () => now });
  const day = 86400000;
  const fetchMetadata = async () => { calls++; return meta(); };
  await cache.load('movie', id, day, fetchMetadata);
  now = day - 1;
  await cache.load('movie', id, day, fetchMetadata);
  assert.equal(calls, 1);
  now = day;
  await cache.load('movie', id, day, fetchMetadata);
  assert.equal(calls, 2);
});

test('zero TTL bypasses retention but coalesces simultaneous fetches', async () => {
  const cache = new PublicMetadataCache();
  const gate = deferred();
  let calls = 0;
  const fetchMetadata = () => { calls++; return gate.promise; };
  const first = cache.load('movie', id, 0, fetchMetadata);
  const second = cache.load('movie', id, 0, fetchMetadata);
  gate.resolve(meta());
  await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(cache.size, 0);
  assert.equal(cache.bytes, 0);
  await cache.load('movie', id, 1000, async () => meta(id, { name: 'retained' }));
  const fresh = await cache.load('movie', id, 0, async () => { calls++; return meta(id, { name: 'fresh' }); });
  assert.equal(fresh.name, 'fresh');
  assert.equal((await cache.load('movie', id, 1000, () => assert.fail('Expected retained result'))).name, 'retained');
});

test('a positive-TTL waiter can retain a fetch initiated by a zero-TTL caller', async () => {
  const cache = new PublicMetadataCache();
  const gate = deferred();
  const first = cache.load('movie', id, 0, () => gate.promise);
  const second = cache.load('movie', id, 1000, () => assert.fail('Expected shared fetch'));
  gate.resolve(meta());
  await Promise.all([first, second]);
  assert.equal(cache.size, 1);
  await cache.load('movie', id, 1000, () => assert.fail('Expected retained result'));
});

test('invalid metadata and failed requests never populate the shared cache', async () => {
  const cache = new PublicMetadataCache();
  for (const value of [null, {}, meta(otherId), meta(id, { imdb_id: otherId })]) {
    await assert.rejects(cache.load('movie', id, 1000, async () => value), { code: 'METADATA_INVALID_RESPONSE' });
    assert.equal(cache.size, 0);
    assert.equal(cache.bytes, 0);
  }
  await assert.rejects(cache.load('movie', id, 1000, async () => { throw new Error('test failure'); }), /test failure/);
  await cache.load('movie', id, 1000, async () => meta());
  assert.equal(cache.size, 1);
});

test('private AIOMetadata is never read from or written into the shared public cache', async () => {
  const publicMetadataCache = new PublicMetadataCache();
  await publicMetadataCache.load('movie', id, 1000, async () => meta(id, { name: 'public' }));
  const bytes = publicMetadataCache.bytes;
  const urls = [];
  const resolver = createMetadataResolver({ aiometadataUrl: 'https://metadata.example.org/private-token/manifest.json' }, {
    publicMetadataCache,
    fetchImpl: () => assert.fail('Private metadata must not call Cinemeta'),
    metadataRequest: async url => {
      urls.push(url);
      return url.endsWith('/manifest.json') ? { resources: ['meta'], types: ['movie'] } : { meta: meta(id, { name: 'private' }) };
    },
  });
  assert.equal(resolver.sharedPublicCache, false);
  assert.equal((await resolver('movie', id)).name, 'private');
  assert.equal(urls.length, 2);
  assert.equal(publicMetadataCache.bytes, bytes);
  assert.equal((await publicMetadataCache.load('movie', id, 1000, () => assert.fail('Expected public cache'))).name, 'public');
  resolver.dispose();
  assert.equal(publicMetadataCache.size, 1);
});

test('entry count and public byte caps both limit retention', async () => {
  const counted = new PublicMetadataCache({ maxEntries: 1 });
  await counted.load('movie', id, 1000, async () => meta());
  await counted.load('movie', otherId, 1000, async () => meta(otherId));
  assert.equal(counted.size, 1);
  let refetched = false;
  await counted.load('movie', id, 1000, async () => { refetched = true; return meta(); });
  assert.equal(refetched, true);
  const budget = new CacheBudget(10000);
  const sized = new PublicMetadataCache({ maxBytes: 1200, budget });
  await sized.load('movie', id, 1000, async () => meta(id, { name: 'x'.repeat(500) }));
  await sized.load('movie', otherId, 1000, async () => meta(otherId, { name: 'x'.repeat(500) }));
  assert.equal(sized.size, 1);
  assert.ok(sized.bytes > 0 && sized.bytes <= 1200);
  assert.equal(budget.bytes, sized.bytes);
  sized.clear();
  assert.equal(sized.bytes, 0);
  assert.equal(budget.bytes, 0);
});

test('the global budget can evict public or private data without phantom accounting', async () => {
  const budget = new CacheBudget(800);
  const cache = new PublicMetadataCache({ maxBytes: 10000, budget });
  const privateData = new Cache(1000, 10, Date.now, { budget });
  privateData.set('private', 'x'.repeat(200));
  await cache.load('movie', id, 1000, async () => meta());
  assert.equal(privateData.get('private'), undefined);
  assert.equal(budget.bytes, cache.bytes);
  privateData.set('private', 'x'.repeat(200));
  assert.equal(cache.size, 0);
  assert.equal(cache.bytes, 0);
  assert.ok(budget.bytes > 0 && budget.bytes <= 800);
  privateData.clear();
  assert.equal(budget.bytes, 0);
  const tooSmall = new PublicMetadataCache({ maxBytes: 10000, budget: new CacheBudget(10) });
  await tooSmall.load('movie', id, 1000, async () => meta());
  assert.equal(tooSmall.size, 0);
  assert.equal(tooSmall.bytes, 0);
});

test('zero entry or byte limits disable retention without disabling shared work', async () => {
  for (const options of [{ maxEntries: 0 }, { maxBytes: 0 }]) {
    const cache = new PublicMetadataCache(options);
    const gate = deferred();
    let calls = 0;
    const first = cache.load('movie', id, 1000, () => { calls++; return gate.promise; });
    const second = cache.load('movie', id, 1000, () => assert.fail('Expected coalescing'));
    gate.resolve(meta());
    await Promise.all([first, second]);
    assert.equal(calls, 1);
    assert.equal(cache.size, 0);
    assert.equal(cache.bytes, 0);
  }
});

test('disabling retention still bounds distinct pending public lookups', async () => {
  const cache = new PublicMetadataCache({ maxEntries: 0 });
  const gate = deferred();
  const pending = Array.from({ length: 1000 }, (_, index) => {
    const identifier = `tt${1000000 + index}`;
    return cache.load('movie', identifier, 1000, async () => { await gate.promise; return meta(identifier); });
  });
  await assert.rejects(cache.load('movie', 'tt2000000', 1000, async () => meta('tt2000000')), { code: 'METADATA_BUSY' });
  gate.resolve();
  await Promise.all(pending);
  assert.equal(cache.size, 0);
  assert.equal(cache.bytes, 0);
  await cache.load('movie', id, 1000, async () => meta());
});

test('cancelling one profile leaves another profile shared fetch alive', async () => {
  const cache = new PublicMetadataCache();
  const gate = deferred();
  const firstController = new AbortController();
  const first = runWithContext({ signal: firstController.signal }, () => cache.load('movie', id, 1000, () => gate.promise));
  const second = cache.load('movie', id, 1000, () => assert.fail('Expected shared work'));
  firstController.abort(new Error('caller left'));
  await assert.rejects(first, /caller left/);
  gate.resolve(meta());
  assert.equal((await second).name, 'Example Movie');
  assert.equal(cache.size, 1);
});

test('clearing during a fetch prevents a late result from repopulating either budget', async () => {
  const budget = new CacheBudget(10000);
  const cache = new PublicMetadataCache({ budget });
  const gate = deferred();
  const result = cache.load('movie', id, 1000, () => gate.promise);
  cache.clear();
  gate.resolve(meta());
  await result;
  assert.equal(cache.size, 0);
  assert.equal(cache.bytes, 0);
  assert.equal(budget.bytes, 0);
});

test('a shared public fetch is retained only once for a hundred waiters', async () => {
  const budget = new CacheBudget(100000);
  const retain = budget.retain.bind(budget);
  let writes = 0, fetches = 0;
  budget.retain = (...args) => { writes++; return retain(...args); };
  const cache = new PublicMetadataCache({ budget });
  const gate = deferred();
  const pending = Array.from({ length: 100 }, (_, index) => cache.load('movie', id, index < 50 ? 0 : 1000, () => {
    fetches++; return gate.promise;
  }));
  gate.resolve(meta());
  const values = await Promise.all(pending);
  assert.equal(fetches, 1);
  assert.equal(writes, 1);
  assert.equal(cache.size, 1);
  assert.equal(values.length, 100);
  values[0].videos[0].episode = 99;
  assert.equal(values[99].videos[0].episode, 1);
});

test('a rejected retention attempt is not retried by every shared waiter', async () => {
  let writes = 0;
  const cache = new PublicMetadataCache({ budget: {
    maxBytes: 100000,
    retain() { writes++; return false; },
    release() {}, touch() {},
  } });
  const gate = deferred();
  const pending = Array.from({ length: 100 }, () => cache.load('movie', id, 1000, () => gate.promise));
  gate.resolve(meta());
  await Promise.all(pending);
  assert.equal(writes, 1);
  assert.equal(cache.size, 0);
  assert.equal(cache.bytes, 0);
});

test('new callers after clear cannot join or retain the old generation', async () => {
  const cache = new PublicMetadataCache();
  const oldGate = deferred();
  const old = cache.load('movie', id, 1000, () => oldGate.promise);
  cache.clear();
  const fresh = await cache.load('movie', id, 1000, async () => meta(id, { name: 'fresh' }));
  assert.equal(fresh.name, 'fresh');
  oldGate.resolve(meta(id, { name: 'obsolete' }));
  assert.equal((await old).name, 'obsolete');
  assert.equal((await cache.load('movie', id, 1000, () => assert.fail('Expected new generation'))).name, 'fresh');
});
