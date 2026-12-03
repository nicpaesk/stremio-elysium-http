import test from 'node:test';
import assert from 'node:assert/strict';
import { createAddon } from '../src/addon.js';
import { PublicMetadataCache } from '../src/public-metadata.js';
import { AccountBackoff } from '../src/backoff.js';
import { JobRegistry } from '../src/jobs.js';
import { AllDebrid } from '../src/alldebrid.js';

const config = { publicBaseUrl: 'https://addon.example', addonToken: 'test-token', elysiumKey: 'test-elysium',
  debridKey: 'test-provider', debridProvider: 'alldebrid', maxStreams: 30, cacheTtl: { metadata: 10, releases: 0 } };

test('separate addon profiles share public metadata without restarting its age in a local cache', async () => {
  let now = 0, metadataFetches = 0;
  const publicMetadataCache = new PublicMetadataCache({ now: () => now });
  const titleCalls = [0, 0], releaseCalls = [0, 0];
  const addons = [0, 1].map(index => createAddon({ ...config, elysiumKey: `test-elysium-${index}`, debridKey: `test-provider-${index}` }, {
    now: () => now, publicMetadataCache,
    fetchImpl: async url => {
      assert.equal(new URL(url).hostname, 'v3-cinemeta.strem.io');
      metadataFetches++;
      return Response.json({ meta: { id: 'tt0133093', name: 'Movie', moviedb_id: 42 } });
    },
    elysium: {
      searchTitles: async () => { titleCalls[index]++; return [{ id: 1, title: 'Movie', type: 'movie', tmdb_id: 42 }]; },
      releases: async () => { releaseCalls[index]++; return [{ id: 10, title: { id: 1, type: 'movie' }, file_name: 'Movie.mkv' }]; },
    },
  }));
  assert.equal((await addons[0].streams('movie', 'tt0133093')).streams.length, 1);
  now = 9000;
  assert.equal((await addons[1].streams('movie', 'tt0133093')).streams.length, 1);
  assert.equal(metadataFetches, 1);
  now = 10000;
  await addons[1].streams('movie', 'tt0133093');
  assert.equal(metadataFetches, 2, 'The first shared fetch is ten seconds old, despite being new to profile two');
  await addons[0].streams('movie', 'tt0133093');
  assert.equal(metadataFetches, 2);
  assert.deepEqual(titleCalls, [1, 1], 'Each profile performs its own title search and reuses it across metadata refreshes');
  assert.deepEqual(releaseCalls, [2, 2], 'Zero-TTL authenticated release lookups still run independently for every request');
});

for (const rejection of ['http', 'semantic']) {
  test(`explicit ${rejection} rate rejection follows account cooldown rather than an uncertain-job retry block`, async () => {
    let now = 0, calls = 0;
    const accountBackoff = new AccountBackoff({ now: () => now });
    const jobRegistry = new JobRegistry({ now: () => now });
    const options = { accountBackoff, jobRegistry, now: () => now, fetchImpl: async () => {
      calls++;
      if (calls === 1) return rejection === 'http'
        ? new Response(null, { status: 429, headers: { 'Retry-After': '2' } })
        : Response.json({ status: 'error', error: { code: 'LINK_HOST_LIMIT_REACHED' } }, { headers: { 'Retry-After': '2' } });
      return Response.json({ status: 'success', data: { link: 'https://cdn.example/video.mkv', filename: 'video.mkv' } });
    } };
    const resolve = () => new AllDebrid('test-provider-key', options).resolve('https://1fichier.com/?test-source', '1');
    await assert.rejects(resolve(), { code: 'ALLDEBRID_RATE_LIMITED', retryAfter: 2, providerRejected: true });
    assert.equal(jobRegistry.entries.size, 0);
    await assert.rejects(resolve(), { code: 'ALLDEBRID_RATE_LIMITED', requestStarted: false });
    assert.equal(calls, 1);
    assert.equal(jobRegistry.entries.size, 0);
    now = 2000;
    assert.equal((await resolve()).url, 'https://cdn.example/video.mkv');
    assert.equal(calls, 2);
  });
}
