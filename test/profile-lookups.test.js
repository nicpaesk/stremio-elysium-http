import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProfileStore, publicProfile } from '../src/profiles.js';
import { Cache, CacheBudget } from '../src/cache.js';

const settings = {
  elysiumKey: 'els_lookup_private', debridKey: 'lookup_private_key',
  debridProvider: 'alldebrid', maxStreams: 30, language: '',
  aiometadataUrl: 'https://metadata.example.org/private/manifest.json',
  cacheTtl: { metadata: 3600, releases: 900, hoster: 1800, playback: 60 },
};
const hash = byte => `scrypt-v1$${Buffer.alloc(16, byte).toString('base64url')}$${Buffer.alloc(32, byte).toString('base64url')}`;

function fixture(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'elysium-lookups-'));
  const stores = new Set();
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return () => {
    const store = new ProfileStore({ dataDir, encryptionKey: 'a1'.repeat(32), ...options });
    const close = store.close.bind(store);
    store.close = () => { close(); stores.delete(store); };
    stores.add(store);
    return store;
  };
}

function countDecrypts(store) {
  let count = 0;
  const decrypt = store.decrypt.bind(store);
  store.decrypt = (...args) => { count++; return decrypt(...args); };
  return () => count;
}

test('warm lookups reuse decrypted data without exposing mutable cached settings', t => {
  const store = fixture(t)();
  const decrypts = countDecrypts(store);
  const profile = store.create(settings, hash(1));
  const session = store.issueSession(profile.uuid, profile.authVersion);
  assert.equal(decrypts(), 1);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(store.getByInstall(profile.installToken).settings, settings);
    assert.deepEqual(store.getByUuid(profile.uuid.toUpperCase()).settings, settings);
    assert.deepEqual(store.getBySession(session.token).settings, settings);
  }
  profile.settings.elysiumKey = 'changed';
  profile.settings.cacheTtl.metadata = 1;
  const exposed = publicProfile(store.getByUuid(profile.uuid).settings);
  exposed.cacheTtl.metadata = 2;
  const reloaded = store.getByUuid(profile.uuid);
  assert.deepEqual(reloaded.settings, settings);
  assert.equal(reloaded.passwordHash, hash(1));
  for (const secret of [settings.elysiumKey, settings.debridKey, settings.aiometadataUrl]) {
    assert.equal(JSON.stringify(exposed).includes(secret), false);
  }
  assert.equal(decrypts(), 1);
});

test('hot reads and writes reuse statements prepared when the store opens', t => {
  const store = fixture(t)();
  store.db.prepare = () => { throw new Error('Hot paths must not prepare SQL'); };
  let profile = store.create(settings, hash(1));
  store.getByInstall(profile.installToken);
  store.getByUuid(profile.uuid);
  assert.throws(() => store.getByManagement(profile.installToken), { status: 404 });
  store.assertCurrent(profile.installToken, profile);
  profile = store.update(profile.uuid, profile.revision, { ...settings, language: 'French' });
  profile = store.rotate(profile.uuid, profile.revision);
  let session = store.issueSession(profile.uuid, profile.authVersion);
  store.getBySession(session.token);
  store.getSessionIdentity(session.token);
  store.revokeSession(session.token);
  profile = store.changePassword(profile.uuid, profile.authVersion, hash(2));
  session = store.issueSession(profile.uuid, profile.authVersion);
  store.remove(profile.uuid, profile.revision);
  assert.throws(() => store.getBySession(session.token), { status: 401 });
});

test('another connection edits, changes passwords, rotates and deletes a warm profile immediately', t => {
  const open = fixture(t);
  const reader = open(), writer = open();
  let profile = writer.create(settings, hash(1));
  const installToken = profile.installToken;
  const session = writer.issueSession(profile.uuid, profile.authVersion);
  const decrypts = countDecrypts(reader);
  const original = reader.getBySession(session.token);
  profile = writer.update(profile.uuid, profile.revision, { ...settings, language: 'French' });
  assert.equal(reader.getByInstall(installToken).settings.language, 'French');
  assert.equal(decrypts(), 2);
  assert.throws(() => reader.assertCurrent(installToken, original), { code: 'PROFILE_CHANGED' });
  profile = writer.changePassword(profile.uuid, profile.authVersion, hash(2));
  assert.throws(() => reader.getBySession(session.token), { status: 401 });
  assert.equal(reader.getByUuid(profile.uuid).passwordHash, hash(2));
  assert.equal(decrypts(), 3);
  profile = writer.rotate(profile.uuid, profile.revision);
  assert.throws(() => reader.getByInstall(installToken), { status: 404 });
  assert.throws(() => reader.assertCurrent(installToken, original), { status: 404 });
  assert.equal(reader.getByUuid(profile.uuid).installToken, profile.installToken);
  assert.equal(decrypts(), 4);
  writer.remove(profile.uuid, profile.revision);
  assert.throws(() => reader.getByUuid(profile.uuid), { status: 404 });
  assert.throws(() => reader.getByInstall(profile.installToken), { status: 404 });
});

test('current ciphertext and auth version invalidate cached payloads even without a revision change', t => {
  const open = fixture(t);
  const reader = open(), writer = open();
  const profile = writer.create(settings, hash(1));
  const session = writer.issueSession(profile.uuid, profile.authVersion);
  const decrypts = countDecrypts(reader);
  reader.getByUuid(profile.uuid);
  const encrypted = writer.encrypt({ settings: { ...settings, language: 'Italian' }, installToken: profile.installToken }, profile.id);
  writer.db.prepare('UPDATE profiles SET encrypted = ? WHERE uuid = ?').run(encrypted, profile.uuid);
  assert.equal(reader.getBySession(session.token).settings.language, 'Italian');
  assert.equal(decrypts(), 2);
  writer.db.prepare('UPDATE profiles SET auth_version = auth_version + 1 WHERE uuid = ?').run(profile.uuid);
  assert.equal(reader.getByInstall(profile.installToken).authVersion, 2);
  assert.equal(decrypts(), 3);
  assert.throws(() => reader.getBySession(session.token), { status: 401 });
  // Hashes are always returned from the current row, not the payload cache.
  writer.db.prepare('UPDATE profiles SET password_hash = ? WHERE uuid = ?').run(hash(2), profile.uuid);
  assert.equal(reader.getByUuid(profile.uuid).passwordHash, hash(2));
  assert.equal(decrypts(), 3);
  writer.db.prepare('UPDATE profiles SET encrypted = ? WHERE uuid = ?').run('tampered', profile.uuid);
  assert.throws(() => reader.getByInstall(profile.installToken), { code: 'PROFILE_UNAVAILABLE', status: 503 });
  assert.throws(() => reader.getByUuid(profile.uuid), { code: 'PROFILE_UNAVAILABLE' });
  const other = writer.create(settings, hash(1));
  const otherRow = writer.db.prepare('SELECT encrypted FROM profiles WHERE uuid = ?').get(other.uuid);
  writer.db.prepare('UPDATE profiles SET encrypted = ? WHERE uuid = ?').run(otherRow.encrypted, profile.uuid);
  assert.throws(() => reader.getByUuid(profile.uuid), { code: 'PROFILE_UNAVAILABLE' });
});

test('assertCurrent uses only installation identity and revision without decrypting', t => {
  const open = fixture(t);
  const store = open(), writer = open();
  const profile = store.create(settings, hash(1));
  store.decrypt = () => { throw new Error('Must not decrypt identity check'); };
  store.assertCurrent(profile.installToken, profile);
  assert.throws(() => store.assertCurrent(profile.installToken, { ...profile, revision: profile.revision + 1 }), { status: 409 });
  assert.throws(() => store.assertCurrent(profile.installToken, { ...profile, uuid: 'other' }), { status: 409 });
  assert.throws(() => store.assertCurrent('invalid', profile), { status: 404 });
  const updated = writer.update(profile.uuid, profile.revision, { ...settings, language: 'French' });
  assert.throws(() => store.assertCurrent(profile.installToken, profile), { status: 409 });
  store.assertCurrent(profile.installToken, updated);
  writer.remove(updated.uuid, updated.revision);
  assert.throws(() => store.assertCurrent(profile.installToken, updated), { status: 404 });
});

test('session identity checks current expiry, revocation and owner state without decrypting', t => {
  let now = 100;
  const open = fixture(t, { now: () => now });
  const store = open(), writer = open();
  let profile = writer.create(settings, hash(1));
  const expired = writer.issueSession(profile.uuid, profile.authVersion);
  let session = writer.issueSession(profile.uuid, profile.authVersion, { remember: true });
  store.decrypt = () => { throw new Error('Must not decrypt session identity'); };
  assert.deepEqual(store.getSessionIdentity(session.token), { uuid: profile.uuid, revision: profile.revision, authVersion: profile.authVersion });
  profile = writer.update(profile.uuid, profile.revision, { ...settings, language: 'French' });
  assert.equal(store.getSessionIdentity(session.token).revision, profile.revision);
  now = expired.expiresAt;
  assert.throws(() => store.getSessionIdentity(expired.token), { status: 401 });
  store.getSessionIdentity(session.token);
  writer.revokeSession(session.token);
  assert.throws(() => store.getSessionIdentity(session.token), { status: 401 });
  session = writer.issueSession(profile.uuid, profile.authVersion);
  profile = writer.changePassword(profile.uuid, profile.authVersion, hash(2));
  assert.throws(() => store.getSessionIdentity(session.token), { status: 401 });
  session = writer.issueSession(profile.uuid, profile.authVersion);
  writer.remove(profile.uuid, profile.revision);
  assert.throws(() => store.getSessionIdentity(session.token), { status: 401 });
  assert.throws(() => store.getSessionIdentity('invalid'), { status: 401 });
});

test('decrypted payload retention has entry and fixed lifetime limits', t => {
  let now = 100;
  const store = fixture(t, { now: () => now, profileCacheMaxEntries: 1 })();
  const decrypts = countDecrypts(store);
  const first = store.create(settings, hash(1));
  const second = store.create(settings, hash(1));
  store.getByUuid(second.uuid);
  assert.equal(decrypts(), 2);
  store.getByUuid(first.uuid);
  assert.equal(decrypts(), 3);
  now += 30 * 60 * 1000 - 1;
  store.getByUuid(first.uuid);
  assert.equal(decrypts(), 3);
  now++;
  store.getByUuid(first.uuid);
  assert.equal(decrypts(), 4);
});

test('payloads share the global byte budget and closing releases only their own entries', t => {
  const budget = new CacheBudget(32 * 1024);
  const other = new Cache(60_000, 10, Date.now, { budget });
  other.set('other', { value: 'public metadata' });
  const otherBytes = budget.bytes;
  const store = fixture(t, { cacheBudget: budget })();
  const decrypts = countDecrypts(store);
  const profile = store.create(settings, hash(1));
  assert.ok(budget.bytes > otherBytes);
  assert.ok(budget.bytes <= budget.maxBytes);
  // An unrelated large cache entry can evict the decrypted payload too.
  other.set('large', 'x'.repeat(budget.maxBytes - 512));
  assert.ok(budget.bytes <= budget.maxBytes);
  store.getByUuid(profile.uuid);
  assert.equal(decrypts(), 2);
  other.clear();
  store.close();
  assert.equal(budget.bytes, 0);

  other.set('remaining', { value: 1 });
  const retainedBytes = budget.bytes;
  const another = fixture(t, { cacheBudget: budget })();
  another.create(settings, hash(1));
  another.close();
  assert.equal(budget.bytes, retainedBytes);
  assert.deepEqual(other.get('remaining'), { value: 1 });
  other.clear();
});

test('zero cache budget or entry limit permits lookups without retaining decrypted payloads', t => {
  for (const options of [{ cacheBudget: new CacheBudget(0) }, { profileCacheMaxEntries: 0 }]) {
    const store = fixture(t, options)();
    const decrypts = countDecrypts(store);
    const profile = store.create(settings, hash(1));
    store.getByInstall(profile.installToken);
    store.getByUuid(profile.uuid);
    assert.equal(decrypts(), 3);
  }
});
