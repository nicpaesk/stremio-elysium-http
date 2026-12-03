import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProfileStore, validateProfile, publicProfile } from '../src/profiles.js';
import { DEFAULT_CACHE_TTL } from '../src/cache-settings.js';
import { loadConfig } from '../src/config.js';
import { RateLimit, clientAddress } from '../src/limits.js';

const settings = { elysiumKey: 'els_test_private_123', debridKey: 'provider_private_456', debridProvider: 'alldebrid', maxStreams: 30, language: '' };
const passwordHash = `scrypt-v1$${Buffer.alloc(16, 1).toString('base64url')}$${Buffer.alloc(32, 2).toString('base64url')}`;
const replacementHash = `scrypt-v1$${Buffer.alloc(16, 3).toString('base64url')}$${Buffer.alloc(32, 4).toString('base64url')}`;
function fixture(t, extra = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'elysium-store-'));
  const stores = [];
  const config = { dataDir, encryptionKey: 'a1'.repeat(32), ...extra };
  t.after(() => {
    for (const store of stores) if (!store.closed) store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const open = () => {
    const store = new ProfileStore(config);
    const originalClose = store.close.bind(store);
    store.close = () => { originalClose(); store.closed = true; };
    stores.push(store);
    return store;
  };
  return { config, open };
}

// Construct the exact pre-password schema independently of the current store.
function legacyDatabase(config) {
  const installToken = randomBytes(32).toString('base64url');
  const managementToken = randomBytes(32).toString('base64url');
  const digest = value => createHash('sha256').update(value).digest('hex');
  const encrypt = (value, context) => {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', Buffer.from(config.encryptionKey, 'hex'), iv);
    cipher.setAAD(Buffer.from(`elysium-profile-v1:${context}`));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64url')).join('.');
  };
  const db = new DatabaseSync(join(config.dataDir, 'profiles.sqlite'));
  db.exec(`CREATE TABLE metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE profiles (id TEXT PRIMARY KEY, management_hash TEXT UNIQUE NOT NULL, encrypted TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`);
  db.prepare('INSERT INTO metadata VALUES (?, ?)').run('key-check', encrypt('elysium-profiles-v1', 'key-check'));
  const id = digest(installToken);
  db.prepare('INSERT INTO profiles VALUES (?, ?, ?, ?, ?)').run(id, digest(managementToken), encrypt({ settings, installToken }, id), 10, 10);
  db.close();
  return { installToken, managementToken, id };
}

test('new profiles persist encrypted behind UUIDs without issuing management links', t => {
  const { config, open } = fixture(t);
  let store = open();
  const a = store.create(settings, passwordHash), b = store.create({ ...settings, debridKey: 'second_private_key' }, passwordHash);
  assert.match(a.uuid, /^[a-f0-9-]{36}$/);
  assert.notEqual(a.uuid, b.uuid);
  assert.notEqual(a.installToken, b.installToken);
  assert.equal(a.managementToken, undefined);
  assert.equal(a.authVersion, 1);
  assert.equal(a.revision, 1);
  assert.equal(a.passwordHash, passwordHash);
  assert.deepEqual(store.getByInstall(a.installToken).settings, settings);
  assert.deepEqual(store.getByUuid(a.uuid.toUpperCase()).settings, settings);
  assert.throws(() => store.getByManagement(a.installToken), { code: 'PROFILE_NOT_FOUND' });
  assert.throws(() => store.getByInstall(a.uuid), { code: 'PROFILE_NOT_FOUND' });
  assert.throws(() => store.create(settings), { code: 'INVALID_PASSWORD_HASH' });
  const session = store.issueSession(a.uuid, a.authVersion);
  for (const file of readdirSync(config.dataDir)) {
    const raw = readFileSync(join(config.dataDir, file));
    for (const secret of [settings.elysiumKey, settings.debridKey, a.installToken, session.token, 'second_private_key']) assert.equal(raw.includes(Buffer.from(secret)), false);
  }
  store.close();
  assert.throws(() => new ProfileStore({ ...config, encryptionKey: 'b2'.repeat(32) }), /does not match/);
  store = open();
  assert.equal(store.getByUuid(a.uuid).installToken, a.installToken);
  assert.equal(store.getBySession(session.token).uuid, a.uuid);
  assert.equal(store.getByInstall(b.installToken).settings.debridKey, 'second_private_key');
});

test('ordinary edits retain installation identity while rotation revokes only the old token', t => {
  const store = fixture(t).open();
  const a = store.create(settings, passwordHash), b = store.create(settings, passwordHash);
  const updated = store.update(a.uuid, a.revision, { ...settings, language: 'French' });
  assert.equal(updated.installToken, a.installToken);
  assert.equal(updated.uuid, a.uuid);
  assert.equal(updated.id, a.id);
  assert.equal(updated.revision, a.revision + 1);
  assert.equal(store.getByInstall(a.installToken).settings.language, 'French');
  assert.throws(() => store.update(a.uuid, a.revision, settings), { status: 409 });
  assert.throws(() => store.rotate(a.uuid, a.revision), { status: 409 });
  const session = store.issueSession(a.uuid, a.authVersion);
  const rotated = store.rotate(updated.uuid, updated.revision);
  assert.notEqual(rotated.installToken, a.installToken);
  assert.equal(rotated.uuid, a.uuid);
  assert.equal(rotated.authVersion, a.authVersion);
  assert.throws(() => store.getByInstall(a.installToken), { status: 404 });
  assert.equal(store.getByInstall(rotated.installToken).uuid, a.uuid);
  assert.equal(store.getBySession(session.token).installToken, rotated.installToken);
  assert.throws(() => store.remove(a.uuid, updated.revision), { status: 409 });
  store.remove(a.uuid, rotated.revision);
  assert.throws(() => store.getByInstall(rotated.installToken), { status: 404 });
  assert.throws(() => store.getBySession(session.token), { status: 401 });
  assert.ok(store.getByInstall(b.installToken));
});

test('capacity can be freed and encrypted records cannot be substituted between users', t => {
  const store = fixture(t, { maxProfiles: 2 }).open();
  const a = store.create(settings, passwordHash), b = store.create(settings, passwordHash);
  assert.throws(() => store.create(settings, passwordHash), { code: 'INSTANCE_FULL' });
  const row = store.db.prepare('SELECT encrypted FROM profiles WHERE id = ?').get(a.id);
  store.db.prepare('UPDATE profiles SET encrypted = ? WHERE id = ?').run(row.encrypted, b.id);
  assert.throws(() => store.getByInstall(b.installToken), { code: 'PROFILE_UNAVAILABLE' });
  store.remove(a.uuid, a.revision);
  assert.ok(store.create(settings, passwordHash));
});

test('v0.3 migration preserves install URLs and allows a one-time password claim', t => {
  const { config, open } = fixture(t);
  const legacy = legacyDatabase(config);
  let store = open();
  const migrated = store.getByInstall(legacy.installToken);
  assert.equal(migrated.id, legacy.id);
  assert.equal(migrated.installToken, legacy.installToken);
  assert.equal(migrated.passwordHash, null);
  assert.equal(store.getByManagement(legacy.managementToken).uuid, migrated.uuid);
  assert.throws(() => store.issueSession(migrated.uuid, migrated.authVersion), { status: 401 });
  store.close();
  store = open();
  assert.equal(store.getByInstall(legacy.installToken).uuid, migrated.uuid);
  assert.throws(() => store.claim(legacy.managementToken, 0, passwordHash), { status: 409 });
  const claimed = store.claim(legacy.managementToken, migrated.revision, passwordHash);
  assert.equal(claimed.uuid, migrated.uuid);
  assert.equal(claimed.installToken, legacy.installToken);
  assert.equal(claimed.authVersion, migrated.authVersion + 1);
  assert.equal(claimed.revision, migrated.revision + 1);
  assert.equal(claimed.passwordHash, passwordHash);
  assert.throws(() => store.getByManagement(legacy.managementToken), { status: 404 });
  assert.throws(() => store.claim(legacy.managementToken, claimed.revision, replacementHash), { status: 404 });
  assert.equal(store.getByInstall(legacy.installToken).uuid, migrated.uuid);
  assert.ok(store.issueSession(claimed.uuid, claimed.authVersion));
});

test('wrong encryption key cannot partially migrate a legacy database', t => {
  const { config, open } = fixture(t);
  const legacy = legacyDatabase(config);
  assert.throws(() => new ProfileStore({ ...config, encryptionKey: 'b2'.repeat(32) }), /does not match/);
  const db = new DatabaseSync(join(config.dataDir, 'profiles.sqlite'));
  assert.equal(db.prepare('PRAGMA table_info(profiles)').all().some(row => row.name === 'uuid'), false);
  db.close();
  assert.equal(open().getByInstall(legacy.installToken).installToken, legacy.installToken);
});

test('password changes keep install URLs and invalidate sessions and stale edits', t => {
  const store = fixture(t).open();
  const a = store.create(settings, passwordHash), b = store.create(settings, passwordHash);
  const first = store.issueSession(a.uuid, a.authVersion), second = store.issueSession(a.uuid, a.authVersion, { remember: true });
  const other = store.issueSession(b.uuid, b.authVersion);
  const updated = store.changePassword(a.uuid, a.authVersion, replacementHash);
  assert.equal(updated.installToken, a.installToken);
  assert.equal(updated.passwordHash, replacementHash);
  assert.equal(updated.authVersion, a.authVersion + 1);
  assert.throws(() => store.changePassword(a.uuid, a.authVersion, passwordHash), { status: 409 });
  assert.throws(() => store.update(a.uuid, a.revision, settings), { status: 409 });
  assert.throws(() => store.issueSession(a.uuid, a.authVersion), { status: 401 });
  for (const session of [first, second]) assert.throws(() => store.getBySession(session.token), { status: 401 });
  assert.equal(store.getBySession(other.token).uuid, b.uuid);
  const newest = store.issueSession(a.uuid, updated.authVersion);
  assert.equal(store.getBySession(newest.token).uuid, a.uuid);
});

test('sessions expire, are individually revocable, bounded per profile and removed with their owner', t => {
  let now = 100;
  const store = fixture(t, { now: () => now }).open();
  const profile = store.create(settings, passwordHash);
  const short = store.issueSession(profile.uuid, profile.authVersion);
  const long = store.issueSession(profile.uuid, profile.authVersion, { remember: true });
  assert.equal(short.expiresAt, now + 8 * 60 * 60 * 1000);
  assert.equal(long.expiresAt, now + 30 * 24 * 60 * 60 * 1000);
  now = short.expiresAt;
  assert.throws(() => store.getBySession(short.token), { status: 401 });
  assert.equal(store.getBySession(long.token).uuid, profile.uuid);
  store.revokeSession(long.token);
  assert.throws(() => store.getBySession(long.token), { status: 401 });
  const sessions = [];
  for (let i = 0; i < 12; i++) { now++; sessions.push(store.issueSession(profile.uuid, profile.authVersion)); }
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM profile_sessions').get().count, 10);
  for (const session of sessions.slice(0, 2)) assert.throws(() => store.getBySession(session.token), { status: 401 });
  for (const session of sessions.slice(2)) assert.equal(store.getBySession(session.token).uuid, profile.uuid);
  assert.throws(() => store.getBySession(profile.installToken), { status: 401 });
  store.remove(profile.uuid, profile.revision);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM profile_sessions').get().count, 0);
  assert.throws(() => store.issueSession(profile.uuid, profile.authVersion));
  assert.throws(() => store.update(profile.uuid, profile.revision, settings));
});

test('profile validation retains hidden keys only for the same provider and whitelists settings', () => {
  assert.deepEqual(validateProfile({ elysiumKey: '', debridKey: '', language: ' French ', injected: 'ignored' }, settings), { ...settings, language: 'French', cacheTtl: DEFAULT_CACHE_TTL, playbackCacheMode: 'reuse', aiometadataUrl: '' });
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

test('AIOMetadata configuration is optional, hidden, retained by blank edits and explicitly clearable', () => {
  const url = 'https://metadata.example.org/private-profile-token/manifest.json';
  const replacement = 'https://metadata.example.org/replacement-private-token/manifest.json';
  assert.equal(validateProfile({}, settings).aiometadataUrl, '');
  assert.equal(publicProfile(settings).hasAiometadataUrl, false);
  const saved = validateProfile({ aiometadataUrl: url }, settings);
  assert.equal(saved.aiometadataUrl, url);
  for (const edit of [{}, { aiometadataUrl: '' }, { aiometadataUrl: '   ' }, { clearAiometadataUrl: false }]) {
    assert.equal(validateProfile(edit, saved).aiometadataUrl, url);
  }
  assert.equal(validateProfile({ aiometadataUrl: replacement }, saved).aiometadataUrl, replacement);
  const cleared = validateProfile({ clearAiometadataUrl: true, aiometadataUrl: replacement }, saved);
  assert.equal(cleared.aiometadataUrl, '');
  assert.equal(cleared.clearAiometadataUrl, undefined);
  assert.equal(publicProfile(cleared).hasAiometadataUrl, false);
  const exposed = publicProfile(saved);
  assert.equal(exposed.hasAiometadataUrl, true);
  assert.equal(exposed.aiometadataUrl, undefined);
  assert.ok(!JSON.stringify(exposed).includes('private-profile-token'));
  for (const edit of [{ clearAiometadataUrl: 'true' }, { aiometadataUrl: [] }, { aiometadataUrl: 123 }, { aiometadataUrl: null }, { aiometadataUrl: 'http://metadata.example.org/manifest.json' }]) {
    assert.throws(() => validateProfile(edit, saved), { status: 400 });
  }
});

test('AIOMetadata URLs remain encrypted across saves and restarts without changing installation links', t => {
  const { config, open } = fixture(t);
  let store = open();
  const url = 'https://metadata.example.org/secret-aiometadata-profile/manifest.json';
  const profile = store.create(validateProfile({ aiometadataUrl: url }, settings), passwordHash);
  const updated = store.update(profile.uuid, profile.revision, validateProfile({ aiometadataUrl: '', language: 'French' }, profile.settings));
  assert.equal(updated.installToken, profile.installToken);
  assert.equal(updated.settings.aiometadataUrl, url);
  for (const file of readdirSync(config.dataDir)) {
    const raw = readFileSync(join(config.dataDir, file));
    assert.equal(raw.includes(Buffer.from(url)), false);
    assert.equal(raw.includes(Buffer.from('secret-aiometadata-profile')), false);
  }
  store.close();
  store = open();
  const reopened = store.getByInstall(profile.installToken);
  assert.equal(reopened.settings.aiometadataUrl, url);
  assert.equal(publicProfile(reopened.settings).hasAiometadataUrl, true);
  const cleared = store.update(reopened.uuid, reopened.revision, validateProfile({ clearAiometadataUrl: true }, reopened.settings));
  assert.equal(cleared.settings.aiometadataUrl, '');
  assert.equal(cleared.installToken, profile.installToken);
});

test('single mode reads the optional AIOMetadata manifest URL while hosted mode ignores owner metadata credentials', () => {
  const single = { APP_MODE: 'single', ELYSIUM_API_KEY: 'test', ALLDEBRID_API_KEY: 'test', ADDON_TOKEN: 'a'.repeat(64) };
  const url = 'https://metadata.example.org/private-single-profile/manifest.json';
  assert.equal(loadConfig(single).aiometadataUrl, '');
  assert.equal(loadConfig({ ...single, AIOMETADATA_MANIFEST_URL: url }).aiometadataUrl, url);
  assert.throws(() => loadConfig({ ...single, AIOMETADATA_MANIFEST_URL: 'http://metadata.example.org/manifest.json' }), { status: 400 });
  const hosted = loadConfig({ APP_MODE: 'multi', CONFIG_ENCRYPTION_KEY: 'a'.repeat(64), AIOMETADATA_MANIFEST_URL: url });
  assert.equal(hosted.aiometadataUrl, undefined);
  assert.ok(!JSON.stringify(hosted).includes('private-single-profile'));
});
