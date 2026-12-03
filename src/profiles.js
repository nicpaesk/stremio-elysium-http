import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AddonError } from './errors.js';
import { providerInfo } from './providers/index.js';
import { isPasswordHash } from './passwords.js';
import { normalizeCacheTtl, normalizePlaybackCacheMode } from './cache-settings.js';
import { normalizeAiometadataUrl } from './metadata-url.js';
import { Cache } from './cache.js';

const token = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('hex');
const validToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const missing = () => new AddonError('PROFILE_NOT_FOUND', 'This private link is invalid or has been revoked.', 404);
const changed = () => new AddonError('PROFILE_CHANGED', 'This configuration changed or was removed. Reload it and try again.', 409);
const unauthorized = () => new AddonError('AUTH_REQUIRED', 'Sign in to your configuration again.', 401);
const validUuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
function requireHash(hash) {
  if (!isPasswordHash(hash)) throw new AddonError('INVALID_PASSWORD_HASH', 'A valid password is required for this configuration.', 400);
}


export function validateProfile(input, previous) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AddonError('INVALID_CONFIG', 'Enter your account details and preferences.', 400);
  let provider;
  // Older clients supplied only an AllDebrid key. New Elysium-only profiles
  // use direct links, while unrelated edits retain their saved provider.
  const legacyProvider = typeof input.debridKey === 'string' && input.debridKey.trim() ? 'alldebrid' : 'none';
  try { provider = providerInfo(input.debridProvider ?? previous?.debridProvider ?? legacyProvider); }
  catch { throw new AddonError('INVALID_CONFIG', 'Choose a supported playback provider.', 400); }
  const key = (name, fallback) => {
    const raw = input[name];
    if (raw !== undefined && typeof raw !== 'string') throw new AddonError('INVALID_CONFIG', 'API keys must be text.', 400);
    const value = raw?.trim() || fallback;
    if (!value || value.length > 2048 || /[\s\x00-\x1f\x7f]/.test(value)) throw new AddonError('INVALID_CONFIG', 'Enter valid API keys without spaces or line breaks.', 400);
    return value;
  };
  const elysiumKey = key('elysiumKey', previous?.elysiumKey);
  if (!/^els_[a-zA-Z0-9_-]+$/.test(elysiumKey)) throw new AddonError('INVALID_CONFIG', 'Use an Elysium API key beginning with els_.', 400);
  const debridKey = provider.id === 'none' ? ''
    : key('debridKey', previous?.debridProvider === provider.id ? previous.debridKey : undefined);
  const maxStreams = Number(input.maxStreams ?? previous?.maxStreams ?? 30);
  if (!Number.isInteger(maxStreams) || maxStreams < 1 || maxStreams > 100) throw new AddonError('INVALID_CONFIG', 'Choose between 1 and 100 stream options.', 400);
  const language = input.language ?? previous?.language ?? '';
  if (typeof language !== 'string' || language.length > 80 || /[\x00-\x1f\x7f]/.test(language)) throw new AddonError('INVALID_CONFIG', 'Enter a valid audio language filter.', 400);
  const cacheTtl = normalizeCacheTtl(input.cacheTtl, previous?.cacheTtl);
  // Mode-less clients setting a playback duration still request timed caching.
  // Unrelated edits retain the saved mode, or infer it from legacy durations.
  const requestedMode = input.playbackCacheMode !== undefined ? input.playbackCacheMode
    : input.cacheTtl && Object.hasOwn(input.cacheTtl, 'playback') ? 'ttl' : previous?.playbackCacheMode;
  const playbackCacheMode = normalizePlaybackCacheMode(requestedMode, cacheTtl);
  if (input.clearAiometadataUrl !== undefined && typeof input.clearAiometadataUrl !== 'boolean') {
    throw new AddonError('INVALID_CONFIG', 'Choose whether to clear the saved AIOMetadata URL.', 400);
  }
  // Like API keys, a blank editor field retains the secret. Clearing it must
  // be deliberate, because the saved URL is never sent back to the browser.
  const aiometadataUrl = input.clearAiometadataUrl ? ''
    : normalizeAiometadataUrl(input.aiometadataUrl === undefined ? '' : input.aiometadataUrl)
      || normalizeAiometadataUrl(previous?.aiometadataUrl || '');
  return { elysiumKey, debridKey, debridProvider: provider.id, maxStreams, language: language.trim(), cacheTtl, playbackCacheMode, aiometadataUrl };
}

export function publicProfile(settings) {
  return { debridProvider: settings.debridProvider, maxStreams: settings.maxStreams, language: settings.language,
    cacheTtl: normalizeCacheTtl(settings.cacheTtl), playbackCacheMode: normalizePlaybackCacheMode(settings.playbackCacheMode, settings.cacheTtl),
    hasElysiumKey: true, hasDebridKey: settings.debridProvider !== 'none' && Boolean(settings.debridKey),
    hasAiometadataUrl: Boolean(settings.aiometadataUrl) };
}

export function sameProfileSettings(first, second) {
  return JSON.stringify(validateProfile({}, first)) === JSON.stringify(validateProfile({}, second));
}

export class ProfileStore {
  #statements;
  #payloadCache;

  constructor({ dataDir, encryptionKey, maxProfiles = 10000, now = Date.now, cacheBudget, profileCacheMaxEntries = 100 }) {
    if (!/^[a-fA-F0-9]{64}$/.test(encryptionKey || '')) throw new Error('CONFIG_ENCRYPTION_KEY must be 64 hexadecimal characters.');
    this.key = Buffer.from(encryptionKey, 'hex');
    this.maxProfiles = maxProfiles;
    this.now = now;
    this.#payloadCache = new Cache(30 * 60 * 1000, profileCacheMaxEntries, now, { budget: cacheBudget });
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const path = join(dataDir, 'profiles.sqlite');
    this.db = new DatabaseSync(path);
    try {
      chmodSync(path, 0o600);
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS profiles (
            id TEXT PRIMARY KEY, management_hash TEXT UNIQUE NOT NULL,
            encrypted TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
          );`);
        const check = this.db.prepare('SELECT value FROM metadata WHERE name = ?').get('key-check');
        if (check) {
          try { if (this.decrypt(check.value, 'key-check') !== 'elysium-profiles-v1') throw new Error(); }
          catch { throw new Error('CONFIG_ENCRYPTION_KEY does not match the existing profile database. Restore the original key.'); }
        } else {
          this.db.prepare('INSERT INTO metadata (name, value) VALUES (?, ?)').run('key-check', this.encrypt('elysium-profiles-v1', 'key-check'));
        }
        // Add fields in place so v0.3 install and management capabilities, and
        // the AAD bound to their install hash, remain valid during migration.
        const columns = new Set(this.db.prepare('PRAGMA table_info(profiles)').all().map(row => row.name));
        for (const [name, type] of [
          ['uuid', 'TEXT'], ['password_hash', 'TEXT'],
          ['revision', 'INTEGER NOT NULL DEFAULT 1'], ['auth_version', 'INTEGER NOT NULL DEFAULT 1'],
        ]) if (!columns.has(name)) this.db.exec(`ALTER TABLE profiles ADD COLUMN ${name} ${type}`);
        const assign = this.db.prepare('UPDATE profiles SET uuid = ? WHERE id = ? AND uuid IS NULL');
        for (const row of this.db.prepare('SELECT id FROM profiles WHERE uuid IS NULL').all()) assign.run(randomUUID(), row.id);
        this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS profiles_uuid ON profiles(uuid);
          CREATE TABLE IF NOT EXISTS profile_sessions (
            token_hash TEXT PRIMARY KEY,
            profile_uuid TEXT NOT NULL REFERENCES profiles(uuid) ON DELETE CASCADE,
            auth_version INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS profile_sessions_owner ON profile_sessions(profile_uuid, created_at);
          CREATE INDEX IF NOT EXISTS profile_sessions_expiry ON profile_sessions(expires_at);`);
      });
      const fields = 'id, uuid, revision, auth_version, password_hash, encrypted';
      const sessionFrom = `FROM profile_sessions JOIN profiles ON profiles.uuid = profile_sessions.profile_uuid
        WHERE profile_sessions.token_hash = ? AND profile_sessions.expires_at > ?
        AND profile_sessions.auth_version = profiles.auth_version AND profiles.password_hash IS NOT NULL`;
      this.#statements = Object.fromEntries(Object.entries({
        byInstall: `SELECT ${fields} FROM profiles WHERE id = ?`,
        byUuid: `SELECT ${fields} FROM profiles WHERE uuid = ?`,
        byManagement: `SELECT ${fields} FROM profiles WHERE management_hash = ? AND password_hash IS NULL`,
        current: 'SELECT uuid, revision FROM profiles WHERE id = ?',
        session: `SELECT profiles.id, profiles.uuid, profiles.revision, profiles.auth_version, profiles.password_hash, profiles.encrypted ${sessionFrom}`,
        sessionIdentity: `SELECT profiles.uuid, profiles.revision, profiles.auth_version ${sessionFrom}`,
        count: 'SELECT COUNT(*) AS count FROM profiles',
        create: `INSERT INTO profiles
          (id, management_hash, encrypted, created_at, updated_at, uuid, password_hash, revision, auth_version)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`,
        update: 'UPDATE profiles SET encrypted = ?, revision = revision + 1, updated_at = ? WHERE uuid = ? AND revision = ?',
        bumpRevision: 'UPDATE profiles SET revision = revision + 1, updated_at = ? WHERE uuid = ? AND revision = ?',
        rotate: 'UPDATE profiles SET id = ?, encrypted = ?, revision = revision + 1, updated_at = ? WHERE uuid = ? AND revision = ?',
        password: `UPDATE profiles SET password_hash = ?, auth_version = auth_version + 1,
          revision = revision + 1, updated_at = ? WHERE uuid = ? AND auth_version = ? AND password_hash IS NOT NULL`,
        claim: `UPDATE profiles SET password_hash = ?, management_hash = ?, auth_version = auth_version + 1,
          revision = revision + 1, updated_at = ? WHERE uuid = ? AND revision = ? AND password_hash IS NULL`,
        remove: 'DELETE FROM profiles WHERE uuid = ? AND revision = ?',
        removeSessions: 'DELETE FROM profile_sessions WHERE profile_uuid = ?',
        expireSessions: 'DELETE FROM profile_sessions WHERE expires_at <= ?',
        trimSessions: `DELETE FROM profile_sessions WHERE token_hash IN (
          SELECT token_hash FROM profile_sessions WHERE profile_uuid = ? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET 9)`,
        createSession: 'INSERT INTO profile_sessions (token_hash, profile_uuid, auth_version, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
        revokeSession: 'DELETE FROM profile_sessions WHERE token_hash = ?',
      }).map(([name, sql]) => [name, this.db.prepare(sql)]));
    } catch (error) { this.#payloadCache.clear(); this.db.close(); this.key.fill(0); throw error; }
  }
  transaction(operation) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = operation(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  encrypt(value, context) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(`elysium-profile-v1:${context}`));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString('base64url')).join('.');
  }
  decrypt(value, context) {
    const [iv, tag, content] = value.split('.').map(part => Buffer.from(part, 'base64url'));
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAAD(Buffer.from(`elysium-profile-v1:${context}`));
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(content), decipher.final()]).toString('utf8'));
  }
  unpack(row) {
    if (!row) throw missing();
    try {
      let cached = this.#payloadCache.get(row.uuid);
      // Every caller has just read the current row. A cache hit skips only
      // decryption, never authorization or detection of external DB changes.
      if (!cached || cached.id !== row.id || cached.revision !== row.revision ||
          cached.authVersion !== row.auth_version || cached.encrypted !== row.encrypted) {
        this.#payloadCache.delete(row.uuid);
        cached = { id: row.id, revision: row.revision, authVersion: row.auth_version,
          encrypted: row.encrypted, payload: this.decrypt(row.encrypted, row.id) };
        this.#payloadCache.set(row.uuid, cached);
      }
      // No caller receives a reference to the retained decrypted object.
      const { settings, installToken } = structuredClone(cached.payload);
      return { id: row.id, uuid: row.uuid, revision: row.revision, authVersion: row.auth_version,
        passwordHash: row.password_hash, settings, installToken };
    } catch { throw new AddonError('PROFILE_UNAVAILABLE', 'This configuration could not be loaded. Contact the instance operator.', 503); }
  }
  getByInstall(installToken) {
    if (!validToken(installToken)) throw missing();
    return this.unpack(this.#statements.byInstall.get(digest(installToken)));
  }
  getByUuid(uuid) {
    if (!validUuid(uuid)) throw missing();
    const normalized = uuid.toLowerCase();
    const row = this.#statements.byUuid.get(normalized);
    if (!row) this.#payloadCache.delete(normalized);
    return this.unpack(row);
  }
  getByManagement(managementToken) {
    if (!validToken(managementToken)) throw missing();
    return this.unpack(this.#statements.byManagement.get(digest(managementToken)));
  }
  assertCurrent(installToken, profile) {
    if (!validToken(installToken)) throw missing();
    const current = this.#statements.current.get(digest(installToken));
    if (!current) throw missing();
    if (current.uuid !== profile?.uuid || current.revision !== profile?.revision) throw changed();
  }
  create(settings, passwordHash) {
    requireHash(passwordHash);
    return this.transaction(() => {
      if (this.#statements.count.get().count >= this.maxProfiles) {
        throw new AddonError('INSTANCE_FULL', 'This instance is not accepting new configurations right now.', 503);
      }
      const installToken = token(), id = digest(installToken), uuid = randomUUID(), now = this.now();
      // A discarded random hash retains the old NOT NULL schema without
      // issuing a new management-link capability.
      this.#statements.create.run(id, digest(token()), this.encrypt({ settings, installToken }, id), now, now, uuid, passwordHash);
      return this.getByUuid(uuid);
    });
  }
  update(uuid, expectedRevision, settings) {
    return this.transaction(() => {
      const previous = this.getByUuid(uuid);
      if (previous.revision !== expectedRevision) throw changed();
      if (sameProfileSettings(previous.settings, settings)) return previous;
      const encrypted = this.encrypt({ settings, installToken: previous.installToken }, previous.id);
      const result = this.#statements.update
        .run(encrypted, this.now(), previous.uuid, expectedRevision);
      if (result.changes !== 1) throw changed();
      this.#payloadCache.delete(previous.uuid);
      return this.getByUuid(previous.uuid);
    });
  }
  bumpRevision(uuid, expectedRevision) {
    if (!validUuid(uuid)) throw missing();
    const result = this.#statements.bumpRevision.run(this.now(), uuid.toLowerCase(), expectedRevision);
    if (result.changes !== 1) throw changed();
    this.#payloadCache.delete(uuid.toLowerCase());
    return this.getByUuid(uuid);
  }
  rotate(uuid, expectedRevision) {
    return this.transaction(() => {
      const previous = this.getByUuid(uuid);
      if (previous.revision !== expectedRevision) throw changed();
      const installToken = token(), id = digest(installToken);
      const result = this.#statements.rotate
        .run(id, this.encrypt({ settings: previous.settings, installToken }, id), this.now(), previous.uuid, expectedRevision);
      if (result.changes !== 1) throw changed();
      this.#payloadCache.delete(previous.uuid);
      return this.getByUuid(previous.uuid);
    });
  }
  changePassword(uuid, expectedAuthVersion, passwordHash) {
    requireHash(passwordHash);
    return this.transaction(() => {
      const previous = this.getByUuid(uuid);
      if (previous.authVersion !== expectedAuthVersion || !previous.passwordHash) throw changed();
      const result = this.#statements.password
        .run(passwordHash, this.now(), previous.uuid, expectedAuthVersion);
      if (result.changes !== 1) throw changed();
      this.#statements.removeSessions.run(previous.uuid);
      this.#payloadCache.delete(previous.uuid);
      return this.getByUuid(previous.uuid);
    });
  }
  claim(managementToken, expectedRevision, passwordHash) {
    requireHash(passwordHash);
    return this.transaction(() => {
      const previous = this.getByManagement(managementToken);
      if (previous.revision !== expectedRevision) throw changed();
      const result = this.#statements.claim
        .run(passwordHash, digest(token()), this.now(), previous.uuid, expectedRevision);
      if (result.changes !== 1) throw changed();
      this.#statements.removeSessions.run(previous.uuid);
      this.#payloadCache.delete(previous.uuid);
      return this.getByUuid(previous.uuid);
    });
  }
  remove(uuid, expectedRevision) {
    if (!validUuid(uuid)) throw missing();
    const result = this.#statements.remove.run(uuid.toLowerCase(), expectedRevision);
    if (result.changes !== 1) throw changed();
    this.#payloadCache.delete(uuid.toLowerCase());
  }
  issueSession(uuid, expectedAuthVersion, { remember = false } = {}) {
    return this.transaction(() => {
      const profile = this.getByUuid(uuid);
      if (!profile.passwordHash || profile.authVersion !== expectedAuthVersion) throw unauthorized();
      const now = this.now();
      this.#statements.expireSessions.run(now);
      // Keep at most ten sessions per owner, including the new session.
      this.#statements.trimSessions.run(profile.uuid);
      const sessionToken = token(), expiresAt = now + (remember ? 30 * 24 : 8) * 60 * 60 * 1000;
      this.#statements.createSession
        .run(digest(sessionToken), profile.uuid, profile.authVersion, now, expiresAt);
      return { token: sessionToken, expiresAt, remember: Boolean(remember) };
    });
  }
  getBySession(sessionToken) {
    if (!validToken(sessionToken)) throw unauthorized();
    const row = this.#statements.session.get(digest(sessionToken), this.now());
    if (!row) throw unauthorized();
    return this.unpack(row);
  }
  getSessionIdentity(sessionToken) {
    if (!validToken(sessionToken)) throw unauthorized();
    const row = this.#statements.sessionIdentity.get(digest(sessionToken), this.now());
    if (!row) throw unauthorized();
    return { uuid: row.uuid, revision: row.revision, authVersion: row.auth_version };
  }
  revokeSession(sessionToken) {
    if (validToken(sessionToken)) this.#statements.revokeSession.run(digest(sessionToken));
  }
  close() {
    this.#payloadCache.clear();
    this.#statements = undefined;
    try { this.db.close(); } finally { this.key.fill(0); }
  }
}
