import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProfileStore, validateProfile } from '../src/profiles.js';
import { loadConfig } from '../src/config.js';
import { RateLimit, clientAddress } from '../src/limits.js';

const settings = { elysiumKey: 'els_test_private_123', debridKey: 'provider_private_456', debridProvider: 'alldebrid', maxStreams: 30, language: '' };
function fixture(t, extra = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'elysium-store-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, encryptionKey: 'a1'.repeat(32), ...extra };
}

test('profiles persist encrypted, with distinct hashed install and management capabilities', t => {
  const config = fixture(t);
  let store = new ProfileStore(config);
  const a = store.create(settings), b = store.create({ ...settings, debridKey: 'second_private_key' });
  assert.notEqual(a.installToken, a.managementToken);
  assert.notEqual(a.installToken, b.installToken);
  assert.deepEqual(store.getByInstall(a.installToken).settings, settings);
  assert.deepEqual(store.getByManagement(a.managementToken).settings, settings);
  assert.throws(() => store.getByInstall(a.managementToken), { code: 'PROFILE_NOT_FOUND' });
  assert.throws(() => store.getByManagement(a.installToken), { code: 'PROFILE_NOT_FOUND' });
  for (const file of readdirSync(config.dataDir)) {
    const raw = readFileSync(join(config.dataDir, file));
    for (const secret of [settings.elysiumKey, settings.debridKey, a.installToken, a.managementToken, 'second_private_key']) assert.equal(raw.includes(Buffer.from(secret)), false);
  }
  store.close();
  assert.throws(() => new ProfileStore({ ...config, encryptionKey: 'b2'.repeat(32) }), /does not match/);
  store = new ProfileStore(config);
  assert.deepEqual(store.getByInstall(b.installToken).settings, { ...settings, debridKey: 'second_private_key' });
  store.close();
});

test('updates renew installation links, preserve management access and reject stale edits', t => {
  const store = new ProfileStore(fixture(t));
  t.after(() => store.close());
  const a = store.create(settings), b = store.create(settings);
  const renewed = store.update(a.managementToken, a.id, { ...settings, language: 'French' });
  assert.notEqual(renewed.installToken, a.installToken);
  assert.equal(renewed.managementToken, a.managementToken);
  assert.throws(() => store.getByInstall(a.installToken), { status: 404 });
  assert.equal(store.getByManagement(a.managementToken).settings.language, 'French');
  assert.throws(() => store.update(a.managementToken, a.id, settings), { status: 409 });
  store.remove(a.managementToken);
  assert.throws(() => store.getByInstall(renewed.installToken), { status: 404 });
  assert.throws(() => store.getByManagement(a.managementToken), { status: 404 });
  assert.ok(store.getByInstall(b.installToken));
});

test('capacity can be freed and encrypted records cannot be substituted between users', t => {
  const store = new ProfileStore(fixture(t, { maxProfiles: 2 }));
  t.after(() => store.close());
  const a = store.create(settings), b = store.create(settings);
  assert.throws(() => store.create(settings), { code: 'INSTANCE_FULL' });
  const row = store.db.prepare('SELECT encrypted FROM profiles WHERE id = ?').get(a.id);
  store.db.prepare('UPDATE profiles SET encrypted = ? WHERE id = ?').run(row.encrypted, b.id);
  assert.throws(() => store.getByInstall(b.installToken), { code: 'PROFILE_UNAVAILABLE' });
  store.remove(a.managementToken);
  assert.ok(store.create(settings));
});

test('profile validation retains hidden keys only for the same provider and whitelists settings', () => {
  assert.deepEqual(validateProfile({ elysiumKey: '', debridKey: '', language: ' French ', injected: 'ignored' }, settings), { ...settings, language: 'French' });
  assert.throws(() => validateProfile({ debridProvider: 'realdebrid', debridKey: '' }, settings), { status: 400 });
  assert.equal(validateProfile({ debridProvider: 'real-debrid', debridKey: 'new-key' }, settings).debridProvider, 'realdebrid');
  for (const change of [{ debridProvider: 'unknown' }, { elysiumKey: 'bad' }, { debridKey: 'a\nb' }, { maxStreams: 101 }, { maxStreams: 1.5 }, { language: ['French'] }]) {
    assert.throws(() => validateProfile({ ...settings, ...change }), { status: 400 });
  }
});

test('hosted configuration requires encryption and HTTPS outside localhost, without owner keys', () => {
  const env = { CONFIG_ENCRYPTION_KEY: 'a'.repeat(64), PUBLIC_BASE_URL: 'https://addon.example', APP_MODE: 'multi', ELYSIUM_API_KEY: 'owner-secret' };
  const config = loadConfig(env);
  assert.equal(config.mode, 'multi');
  assert.equal(config.elysiumKey, undefined);
  assert.equal(loadConfig({ CONFIG_ENCRYPTION_KEY: 'a'.repeat(64) }).mode, 'multi');
  for (const change of [{ CONFIG_ENCRYPTION_KEY: '' }, { PUBLIC_BASE_URL: 'http://addon.example' }, { PUBLIC_BASE_URL: 'https://addon.example/subpath' }, { TRUST_PROXY_HOPS: '-1' }, { MAX_PROFILES: '0' }, { APP_MODE: 'other' }]) assert.throws(() => loadConfig({ ...env, ...change }));
});

test('rate limits expire and cannot be bypassed by filling the bounded map', () => {
  let now = 0;
  const limit = new RateLimit(2, 100, { now: () => now, maxKeys: 2 });
  limit.take('a'); limit.take('a');
  assert.throws(() => limit.take('a'), { status: 429 });
  limit.take('b');
  assert.throws(() => limit.take('c'), { status: 429 });
  now = 100;
  limit.take('c'); limit.take('a');
  assert.equal(limit.entries.size, 2);
});

test('forwarded client addresses are used only for the configured proxy depth', () => {
  const req = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '203.0.113.99, 198.51.100.1, 10.0.0.2' } };
  assert.equal(clientAddress(req), '127.0.0.1');
  assert.equal(clientAddress(req, 1), '10.0.0.2');
  assert.equal(clientAddress(req, 2), '198.51.100.1');
  req.headers['x-forwarded-for'] = 'forged';
  assert.equal(clientAddress(req, 1), '127.0.0.1');
});
