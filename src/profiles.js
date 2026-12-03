import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AddonError } from './errors.js';
import { providerInfo } from './providers/index.js';

const token = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('hex');
const validToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const missing = () => new AddonError('PROFILE_NOT_FOUND', 'This private link is invalid or has been revoked.', 404);

export function validateProfile(input, previous) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AddonError('INVALID_CONFIG', 'Enter your account details and preferences.', 400);
  let provider;
  try { provider = providerInfo(input.debridProvider ?? previous?.debridProvider); }
  catch { throw new AddonError('INVALID_CONFIG', 'Choose one of the four supported debrid providers.', 400); }
  const key = (name, fallback) => {
    const raw = input[name];
    if (raw !== undefined && typeof raw !== 'string') throw new AddonError('INVALID_CONFIG', 'API keys must be text.', 400);
    const value = raw?.trim() || fallback;
    if (!value || value.length > 2048 || /[\s\x00-\x1f\x7f]/.test(value)) throw new AddonError('INVALID_CONFIG', 'Enter valid API keys without spaces or line breaks.', 400);
    return value;
  };
  const elysiumKey = key('elysiumKey', previous?.elysiumKey);
  if (!/^els_[a-zA-Z0-9_-]+$/.test(elysiumKey)) throw new AddonError('INVALID_CONFIG', 'Use an Elysium API key beginning with els_.', 400);
  const debridKey = key('debridKey', previous?.debridProvider === provider.id ? previous.debridKey : undefined);
  const maxStreams = Number(input.maxStreams ?? previous?.maxStreams ?? 30);
  if (!Number.isInteger(maxStreams) || maxStreams < 1 || maxStreams > 100) throw new AddonError('INVALID_CONFIG', 'Choose between 1 and 100 stream options.', 400);
  const language = input.language ?? previous?.language ?? '';
  if (typeof language !== 'string' || language.length > 80 || /[\x00-\x1f\x7f]/.test(language)) throw new AddonError('INVALID_CONFIG', 'Enter a valid audio language filter.', 400);
  return { elysiumKey, debridKey, debridProvider: provider.id, maxStreams, language: language.trim() };
}

export function publicProfile(settings) {
  return { debridProvider: settings.debridProvider, maxStreams: settings.maxStreams, language: settings.language,
    hasElysiumKey: true, hasDebridKey: true };
}

export class ProfileStore {
  constructor({ dataDir, encryptionKey, maxProfiles = 10000 }) {
    if (!/^[a-fA-F0-9]{64}$/.test(encryptionKey || '')) throw new Error('CONFIG_ENCRYPTION_KEY must be 64 hexadecimal characters.');
    this.key = Buffer.from(encryptionKey, 'hex');
    this.maxProfiles = maxProfiles;
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const path = join(dataDir, 'profiles.sqlite');
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    try {
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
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
    } catch (error) { this.db.close(); throw error; }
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
    try { return { id: row.id, managementHash: row.management_hash, ...this.decrypt(row.encrypted, row.id) }; }
    catch { throw new AddonError('PROFILE_UNAVAILABLE', 'This configuration could not be loaded. Contact the instance operator.', 503); }
  }
  getByInstall(installToken) {
    if (!validToken(installToken)) throw missing();
    return this.unpack(this.db.prepare('SELECT * FROM profiles WHERE id = ?').get(digest(installToken)));
  }
  getByManagement(managementToken) {
    if (!validToken(managementToken)) throw missing();
    return this.unpack(this.db.prepare('SELECT * FROM profiles WHERE management_hash = ?').get(digest(managementToken)));
  }
  create(settings) {
    // Synchronous transaction also enforces capacity across processes sharing this database.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('SELECT COUNT(*) AS count FROM profiles').get().count >= this.maxProfiles) {
        throw new AddonError('INSTANCE_FULL', 'This instance is not accepting new configurations right now.', 503);
      }
      const installToken = token(), managementToken = token(), id = digest(installToken), now = Date.now();
      this.db.prepare('INSERT INTO profiles VALUES (?, ?, ?, ?, ?)').run(id, digest(managementToken), this.encrypt({ settings, installToken }, id), now, now);
      this.db.exec('COMMIT');
      return { id, settings, installToken, managementToken };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  update(managementToken, expectedId, settings) {
    const installToken = token(), id = digest(installToken);
    // Optimistic comparison prevents an older in-flight edit from overwriting a newer one.
    const result = this.db.prepare('UPDATE profiles SET id = ?, encrypted = ?, updated_at = ? WHERE management_hash = ? AND id = ?')
      .run(id, this.encrypt({ settings, installToken }, id), Date.now(), digest(managementToken), expectedId);
    if (result.changes !== 1) throw new AddonError('PROFILE_CHANGED', 'This configuration changed or was removed. Reload your management link.', 409);
    return { id, settings, installToken, managementToken };
  }
  remove(managementToken) {
    const profile = this.getByManagement(managementToken);
    this.db.prepare('DELETE FROM profiles WHERE id = ?').run(profile.id);
    return profile.id;
  }
  close() { this.db.close(); this.key.fill(0); }
}
