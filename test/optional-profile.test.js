import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProfileStore, publicProfile, validateProfile } from '../src/profiles.js';
import { loadConfig } from '../src/config.js';
import { PROVIDERS } from '../src/providers/index.js';

const elysiumKey = 'els_optional_profile_test';
const debridKey = 'optional_provider_private_key';
const passwordHash = `scrypt-v1$${Buffer.alloc(16, 1).toString('base64url')}$${Buffer.alloc(32, 2).toString('base64url')}`;
const singleEnv = { APP_MODE: 'single', ELYSIUM_API_KEY: elysiumKey, ADDON_TOKEN: 'a'.repeat(43) };

test('new Elysium-only profiles default to direct links without a provider credential', () => {
  for (const input of [{ elysiumKey }, { elysiumKey, debridKey: '' }, { elysiumKey, debridKey: '   ' }]) {
    const profile = validateProfile(input);
    assert.equal(profile.debridProvider, 'none');
    assert.equal(profile.debridKey, '');
    assert.equal(profile.elysiumKey, elysiumKey);
    assert.equal(publicProfile(profile).hasDebridKey, false);
    assert.equal(publicProfile(profile).hasElysiumKey, true);
  }
  for (const input of [{}, { elysiumKey: '' }, { elysiumKey: 'wrong-prefix' }]) {
    assert.throws(() => validateProfile(input), { code: 'INVALID_CONFIG', status: 400 });
  }
});

test('legacy creation with a provider key still selects AllDebrid and existing provider edits retain hidden keys', () => {
  const legacy = validateProfile({ elysiumKey, debridKey });
  assert.equal(legacy.debridProvider, 'alldebrid');
  assert.equal(legacy.debridKey, debridKey);
  for (const debridProvider of Object.keys(PROVIDERS)) {
    const previous = validateProfile({ elysiumKey, debridKey, debridProvider });
    const edited = validateProfile({ language: 'French', elysiumKey: '', debridKey: '' }, previous);
    assert.equal(edited.debridProvider, debridProvider);
    assert.equal(edited.debridKey, debridKey);
    assert.equal(edited.elysiumKey, elysiumKey);
    assert.equal(edited.language, 'French');
    assert.equal(publicProfile(edited).hasDebridKey, true);
  }
});

test('explicit none discards the old provider key and switching back requires a fresh key', () => {
  const previous = validateProfile({ elysiumKey, debridKey, debridProvider: 'realdebrid' });
  for (const input of [{ debridProvider: 'none' }, { debridProvider: 'none', debridKey }]) {
    const direct = validateProfile(input, previous);
    assert.equal(direct.debridProvider, 'none');
    assert.equal(direct.debridKey, '');
    assert.equal(publicProfile(direct).hasDebridKey, false);
    const edited = validateProfile({ language: 'English' }, direct);
    assert.equal(edited.debridProvider, 'none');
    assert.equal(edited.debridKey, '');
    assert.throws(() => validateProfile({ debridProvider: 'realdebrid' }, direct), { code: 'INVALID_CONFIG' });
    assert.equal(validateProfile({ debridProvider: 'realdebrid', debridKey: 'replacement-key' }, direct).debridKey, 'replacement-key');
  }
  assert.equal(publicProfile({ ...previous, debridProvider: 'none' }).hasDebridKey, false);
});

test('selecting a real provider requires a valid key and cannot reuse another provider credential', () => {
  const direct = validateProfile({ elysiumKey });
  const previous = validateProfile({ elysiumKey, debridKey, debridProvider: 'alldebrid' });
  for (const provider of Object.keys(PROVIDERS)) {
    for (const key of [undefined, '', '  ', null, 'has spaces', 'has\nnewline', 'x'.repeat(2049)]) {
      assert.throws(() => validateProfile({ debridProvider: provider, debridKey: key }, direct), { code: 'INVALID_CONFIG' });
    }
  }
  assert.throws(() => validateProfile({ debridProvider: 'realdebrid' }, previous), { code: 'INVALID_CONFIG' });
  for (const provider of ['torbox', 'offcloud', 'unknown', 123]) {
    assert.throws(() => validateProfile({ elysiumKey, debridProvider: provider }), { code: 'INVALID_CONFIG' });
  }
});

test('persisted direct profiles keep encrypted Elysium credentials and stable installation links across provider changes', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'elysium-optional-profile-'));
  const config = { dataDir, encryptionKey: 'b6'.repeat(32) };
  let store = new ProfileStore(config);
  t.after(() => { store?.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const created = store.create(validateProfile({ elysiumKey }), passwordHash);
  const session = store.issueSession(created.uuid, created.authVersion);
  const withProvider = store.update(created.uuid, created.revision,
    validateProfile({ debridProvider: 'premiumize', debridKey }, created.settings));
  const direct = store.update(withProvider.uuid, withProvider.revision,
    validateProfile({ debridProvider: 'none' }, withProvider.settings));
  assert.equal(direct.installToken, created.installToken);
  assert.equal(direct.settings.debridKey, '');
  assert.equal(store.getBySession(session.token).settings.debridProvider, 'none');
  const row = store.db.prepare('SELECT encrypted FROM profiles WHERE uuid = ?').get(created.uuid);
  const decrypted = store.decrypt(row.encrypted, direct.id);
  assert.equal(decrypted.settings.debridKey, '');
  assert.equal(JSON.stringify(decrypted).includes(debridKey), false);
  for (const file of readdirSync(dataDir)) {
    const raw = readFileSync(join(dataDir, file));
    for (const secret of [elysiumKey, debridKey, created.installToken]) assert.equal(raw.includes(Buffer.from(secret)), false);
  }
  store.close();
  store = new ProfileStore(config);
  const reopened = store.getByInstall(created.installToken);
  assert.equal(reopened.settings.debridProvider, 'none');
  assert.equal(reopened.settings.debridKey, '');
  assert.equal(reopened.settings.elysiumKey, elysiumKey);
  assert.equal(publicProfile(reopened.settings).hasDebridKey, false);
});

test('single-account mode defaults to direct links while preserving legacy AllDebrid environments', () => {
  assert.equal(loadConfig(singleEnv).debridProvider, 'none');
  assert.equal(loadConfig(singleEnv).debridKey, '');
  assert.equal(loadConfig({ ...singleEnv, APP_MODE: undefined }).debridProvider, 'none');
  assert.equal(loadConfig({ ...singleEnv, ALLDEBRID_API_KEY: '  ' }).debridProvider, 'none');
  const legacy = loadConfig({ ...singleEnv, ALLDEBRID_API_KEY: ` ${debridKey} ` });
  assert.equal(legacy.debridProvider, 'alldebrid');
  assert.equal(legacy.debridKey, debridKey);
  const unrelated = loadConfig({ ...singleEnv, REALDEBRID_API_KEY: debridKey });
  assert.equal(unrelated.debridProvider, 'none');
  assert.equal(unrelated.debridKey, '');
  const direct = loadConfig({ ...singleEnv, DEBRID_PROVIDER: 'none', ALLDEBRID_API_KEY: debridKey, REALDEBRID_API_KEY: 'unused' });
  assert.equal(direct.debridProvider, 'none');
  assert.equal(direct.debridKey, '');
  assert.equal(JSON.stringify(direct).includes(debridKey), false);
});

test('single-account real providers require their own key and direct mode still requires Elysium plus an installation token', () => {
  for (const [provider, info] of Object.entries(PROVIDERS)) {
    const env = { ...singleEnv, DEBRID_PROVIDER: provider };
    assert.throws(() => loadConfig(env), new RegExp(info.env));
    const config = loadConfig({ ...env, [info.env]: debridKey });
    assert.equal(config.debridProvider, provider);
    assert.equal(config.debridKey, debridKey);
    assert.throws(() => loadConfig({ ...env, [info.env]: 'key\nvalue' }), /line breaks/);
  }
  for (const invalid of [{ ELYSIUM_API_KEY: '' }, { ELYSIUM_API_KEY: 'key\nvalue' }, { ADDON_TOKEN: '' }, { ADDON_TOKEN: 'short' }, { DEBRID_PROVIDER: 'unknown' }]) {
    assert.throws(() => loadConfig({ ...singleEnv, DEBRID_PROVIDER: 'none', ...invalid }));
  }
});
