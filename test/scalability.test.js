import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { createAddon } from '../src/addon.js';
import { AllDebrid } from '../src/alldebrid.js';
import { loadConfig } from '../src/config.js';
import { runtimeSettings } from '../src/runtime-settings.js';
import { createServer } from '../src/server.js';
import { createRuntime } from '../src/runtime.js';

const env = { APP_MODE: 'multi', CONFIG_ENCRYPTION_KEY: 'a'.repeat(64) };

test('operator resource settings validate every integer bound and apply in both server modes', () => {
  for (const [name, [key, fallback, min, max]] of Object.entries(runtimeSettings)) {
    assert.equal(loadConfig(env)[key], fallback);
    for (const value of [min, max]) assert.equal(loadConfig({ ...env, [name]: String(value) })[key], value);
    for (const value of [min - 1, max + 1, '1.5', 'Infinity', 'NaN', 'invalid']) {
      assert.throws(() => loadConfig({ ...env, [name]: String(value) }), new RegExp(name));
    }
    assert.equal(loadConfig({ APP_MODE: 'single', ELYSIUM_API_KEY: 'test-elysium',
      ALLDEBRID_API_KEY: 'test-provider', ADDON_TOKEN: 'a'.repeat(32), [name]: String(min) })[key], min);
  }
});

async function hosted(t, factory) {
  const config = loadConfig({ ...env, PROFILE_CACHE_MAX_ENTRIES: '1' });
  const runtime = createRuntime(config);
  const profiles = Array.from({ length: 2 }, (_, index) => ({
    uuid: randomUUID(), revision: 1, installToken: randomBytes(32).toString('base64url'),
    settings: { elysiumKey: `test-elysium-${index}`, debridKey: `test-provider-${index}`, debridProvider: 'alldebrid', maxStreams: 30 },
  }));
  const server = createServer(config, { runtime, logger: { error() {} },
    store: { getByInstall: token => profiles.find(profile => profile.installToken === token) }, addonFactory: factory });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  config.publicBaseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { runtime, request: (index, route) => fetch(`${config.publicBaseUrl}/${profiles[index].installToken}/${route}`, { redirect: 'manual' }) };
}

test('hosted profile eviction retains the provider job and a retry resumes without a second unlock', async t => {
  let ready = false, unlocks = 0, polls = 0, instances = 0;
  const f = await hosted(t, (config, shared) => {
    instances++;
    const debrid = new AllDebrid(config.debridKey, { ...shared, delayedWaitMs: ready ? 10000 : 0, wait: async () => {},
      fetchImpl: async url => {
        if (String(url).endsWith('/unlock')) {
          unlocks++;
          return Response.json({ status: 'success', data: { delayed: 'test-job', filename: 'video.mkv' } });
        }
        polls++;
        return Response.json({ status: 'success', data: { status: 2, link: 'https://media.example/video.mkv' } });
      } });
    return createAddon(config, { ...shared, debrid, elysium: { hosterLink: async () => 'https://1fichier.com/?test-source' } });
  });
  let response = await f.request(0, 'play/alldebrid/1');
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'ALLDEBRID_PREPARING');
  assert.equal(f.runtime.jobRegistry.entries.size, 1);
  response = await f.request(1, 'manifest.json');
  await response.json();
  ready = true;
  response = await f.request(0, 'play/alldebrid/1');
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), 'https://media.example/video.mkv');
  await response.text();
  assert.equal(instances, 3);
  assert.equal(unlocks, 1);
  assert.equal(polls, 1);
  assert.equal(f.runtime.jobRegistry.entries.size, 0);
});

test('active profiles retain completed lookup data through later idle eviction', async t => {
  let unlock, markStarted, downloads = 0;
  const waiting = new Promise(resolve => { unlock = resolve; });
  const started = new Promise(resolve => { markStarted = resolve; });
  const f = await hosted(t, (config, shared) => createAddon(config, { ...shared,
    elysium: { hosterLink: async () => { downloads++; markStarted(); await waiting; return 'https://1fichier.com/?test-source'; } },
    debrid: { resolve: async () => ({ filename: 'video.mkv', url: 'https://media.example/video.mkv' }) },
  }));
  const playing = f.request(0, 'play/alldebrid/1');
  await started;
  const manifest = await f.request(1, 'manifest.json');
  await manifest.json();
  unlock();
  const response = await playing;
  assert.equal(response.status, 302);
  await response.text();
  const retainedBytes = f.runtime.cacheBudget.bytes;
  assert.ok(retainedBytes > 0);
  const evictIdle = await f.request(1, 'manifest.json');
  assert.equal(evictIdle.status, 200);
  await evictIdle.json();
  assert.equal(f.runtime.cacheBudget.bytes, retainedBytes);
  const cached = await f.request(0, 'play/alldebrid/1');
  assert.equal(cached.status, 302);
  await cached.text();
  assert.equal(downloads, 1);
});
