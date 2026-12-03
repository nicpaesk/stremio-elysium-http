import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHostedServer } from '../src/hosted-server.js';
import { manifest } from '../src/addon.js';

const password = 'metadata-test-password';
const firstUrl = 'https://metadata.example.org/private-metadata-alpha/manifest.json';
const secondUrl = 'https://metadata.example.org/private-metadata-bravo/manifest.json';
const credentials = { elysiumKey: 'els_metadata_test', debridKey: 'metadata_provider_test', debridProvider: 'alldebrid' };
const tokenOf = profile => new URL(profile.manifestUrl).pathname.split('/')[1];

function assertRedacted(value) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of [firstUrl, secondUrl, 'private-metadata-alpha', 'private-metadata-bravo', credentials.elysiumKey, credentials.debridKey, password]) {
    assert.equal(serialized.includes(secret), false, 'A response exposed private configuration data');
  }
  if (value && typeof value === 'object' && value.settings) {
    assert.equal(Object.hasOwn(value.settings, 'aiometadataUrl'), false);
    assert.equal(Object.hasOwn(value.settings, 'elysiumKey'), false);
    assert.equal(Object.hasOwn(value.settings, 'debridKey'), false);
  }
}

async function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'elysium-metadata-http-'));
  const config = { mode: 'multi', encryptionKey: 'b2'.repeat(32), dataDir, maxProfiles: 10, trustedProxyHops: 0 };
  const instances = [], verified = [], verificationChanges = [], logs = [];
  const server = createHostedServer(config, {
    logger: { error: message => logs.push(message) },
    verifyProfile: async (settings, changed) => {
      verified.push(structuredClone(settings));
      verificationChanges.push(structuredClone(changed));
    },
    addonFactory: settings => {
      instances.push(structuredClone(settings));
      const generation = instances.length;
      return {
        manifest,
        streams: async () => ({ streams: [{ name: `Instance ${generation}`, url: `${settings.publicBaseUrl}/${settings.addonToken}/play/${settings.debridProvider}/10` }], cacheMaxAge: 0 }),
      };
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  config.publicBaseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  });
  const request = async (path, method = 'GET', body, cookie) => {
    const response = await fetch(config.publicBaseUrl + path, {
      method,
      redirect: 'manual',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: {
        ...(body === undefined ? {} : { Origin: config.publicBaseUrl, 'Content-Type': 'application/json' }),
        ...(cookie ? { Cookie: cookie } : {}),
      },
    });
    assertRedacted(await response.clone().text());
    return response;
  };
  const create = async aiometadataUrl => {
    const response = await request('/api/profiles', 'POST', { ...credentials, password, ...(aiometadataUrl === undefined ? {} : { aiometadataUrl }) });
    assert.equal(response.status, 201);
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    const profile = await response.json();
    assertRedacted(profile);
    return { profile, cookie };
  };
  const read = async user => {
    const response = await request('/api/session', 'POST', { uuid: user.profile.uuid }, user.cookie);
    assert.equal(response.status, 200);
    const profile = await response.json();
    assertRedacted(profile);
    return profile;
  };
  const stream = async profile => {
    const response = await request(`/${tokenOf(profile)}/stream/movie/tt0133093.json`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const patch = async (user, fields, { changed = true } = {}) => {
    const response = await request('/api/profiles', 'PATCH', { uuid: user.profile.uuid, revision: user.profile.revision, ...fields }, user.cookie);
    assert.equal(response.status, 200);
    const updated = await response.json();
    assert.equal(updated.uuid, user.profile.uuid);
    assert.equal(updated.manifestUrl, user.profile.manifestUrl);
    assert.equal(updated.revision, user.profile.revision + (changed ? 1 : 0));
    assertRedacted(updated);
    user.profile = updated;
    return updated;
  };
  return { request, create, read, stream, patch, instances, verified, verificationChanges, logs, dataDir };
}

test('AIOMetadata profile lifecycle hides URLs, retains blank edits and refreshes the stable installation', async t => {
  const f = await fixture(t);
  const user = await f.create(firstUrl);
  assert.equal(user.profile.settings.hasAiometadataUrl, true);
  assert.equal(f.verified.at(-1).aiometadataUrl, firstUrl);
  assert.equal(f.verified.length, 1);
  assert.equal((await f.read(user)).settings.hasAiometadataUrl, true);
  assert.equal(f.instances.length, 0);

  const first = await f.stream(user.profile);
  assert.equal(first.streams[0].name, 'Instance 1');
  assert.equal(f.instances.at(-1).aiometadataUrl, firstUrl);
  assert.deepEqual(await f.stream(user.profile), first);
  assert.equal(f.instances.length, 1, 'Unchanged profiles should reuse the same add-on instance');

  await f.patch(user, { aiometadataUrl: '', language: 'French' });
  assert.equal(user.profile.settings.hasAiometadataUrl, true);
  assert.equal(f.verified.length, 1, 'Retaining the metadata source must not verify unchanged credentials');
  assert.equal((await f.stream(user.profile)).streams[0].name, 'Instance 2');
  assert.equal(f.instances.at(-1).aiometadataUrl, firstUrl);

  await f.patch(user, { aiometadataUrl: secondUrl });
  assert.equal(user.profile.settings.hasAiometadataUrl, true);
  assert.equal(f.verified.at(-1).aiometadataUrl, secondUrl);
  assert.equal(f.verified.length, 2);
  assert.deepEqual(f.verificationChanges.at(-1), { elysium: false, provider: false, metadata: true });
  assert.equal((await f.stream(user.profile)).streams[0].name, 'Instance 3');
  assert.equal(f.instances.at(-1).aiometadataUrl, secondUrl);

  // Explicit clearing wins even if a stale form also submits a replacement URL.
  await f.patch(user, { aiometadataUrl: firstUrl, clearAiometadataUrl: true });
  assert.equal(user.profile.settings.hasAiometadataUrl, false);
  assert.equal(f.verified.length, 2, 'Restoring public Cinemeta must not verify unchanged credentials');
  assert.equal((await f.stream(user.profile)).streams[0].name, 'Instance 4');
  assert.equal(f.instances.at(-1).aiometadataUrl, '');
  assert.equal((await f.read(user)).settings.hasAiometadataUrl, false);
  assertRedacted(f.logs);

  for (const file of readdirSync(f.dataDir)) {
    const contents = readFileSync(join(f.dataDir, file));
    for (const secret of [firstUrl, secondUrl, 'private-metadata-alpha', 'private-metadata-bravo']) {
      assert.equal(contents.includes(Buffer.from(secret)), false, 'Persistent files must not expose metadata URLs');
    }
  }
});

test('default Cinemeta settings and private metadata sources stay isolated between profiles', async t => {
  const f = await fixture(t);
  const custom = await f.create(firstUrl);
  const standard = await f.create();
  assert.equal(standard.profile.settings.hasAiometadataUrl, false);
  assert.equal(f.verified.at(-1).aiometadataUrl, '');
  assert.equal((await f.read(custom)).settings.hasAiometadataUrl, true);
  assert.equal((await f.read(standard)).settings.hasAiometadataUrl, false);

  await f.stream(custom.profile);
  await f.stream(standard.profile);
  assert.equal(f.instances.length, 2);
  assert.equal(f.instances[0].aiometadataUrl, firstUrl);
  assert.equal(f.instances[1].aiometadataUrl, '');
  const verificationCount = f.verified.length;
  await f.patch(standard, { aiometadataUrl: '' }, { changed: false });
  assert.equal(standard.profile.settings.hasAiometadataUrl, false);
  assert.equal(f.verified.length, verificationCount, 'A no-op save must not reverify credentials');
  await f.stream(standard.profile);
  assert.equal(f.instances.length, 2, 'A no-op save must retain the existing add-on instance');
  assert.equal(f.instances.at(-1).aiometadataUrl, '');
  const count = f.instances.length;
  await f.stream(custom.profile);
  assert.equal(f.instances.length, count, 'Editing another profile must not invalidate this metadata source');
});

test('invalid metadata URL edits fail before verification and leave the saved source intact', async t => {
  const f = await fixture(t);
  const user = await f.create(firstUrl);
  await f.stream(user.profile);
  const initialVerificationCount = f.verified.length;
  const response = await f.request('/api/profiles', 'PATCH', {
    uuid: user.profile.uuid,
    revision: user.profile.revision,
    aiometadataUrl: 'http://metadata.example.org/private-metadata-bravo/manifest.json',
  }, user.cookie);
  assert.equal(response.status, 400);
  assert.equal(f.verified.length, initialVerificationCount);
  const saved = await f.read(user);
  assert.equal(saved.settings.hasAiometadataUrl, true);
  assert.equal(saved.revision, user.profile.revision);
  assert.equal(saved.manifestUrl, user.profile.manifestUrl);
  await f.stream(user.profile);
  assert.equal(f.instances.length, 1);
  assert.equal(f.instances[0].aiometadataUrl, firstUrl);
});
