import { httpUrl } from './http.js';
import { providerInfo } from './providers/index.js';
import { normalizeAiometadataUrl } from './metadata-url.js';
import { loadRuntimeSettings } from './runtime-settings.js';
import { normalizeCacheTtl, normalizePlaybackCacheMode } from './cache-settings.js';

export function loadConfig(env = process.env) {
  const mode = env.APP_MODE || (env.ADDON_TOKEN ? 'single' : 'multi');
  if (!['single', 'multi'].includes(mode)) throw new Error('APP_MODE must be multi or single.');
  const port = Number(env.PORT || 7000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
  const base = httpUrl(env.PUBLIC_BASE_URL || `http://localhost:${port}`);
  if (!base || base.search || base.hash || base.pathname !== '/') throw new Error('PUBLIC_BASE_URL must be an HTTP(S) origin without a path, query, or fragment.');
  const maxStreams = Number(env.MAX_STREAMS || 30);
  if (!Number.isInteger(maxStreams) || maxStreams < 1 || maxStreams > 100) throw new Error('MAX_STREAMS must be between 1 and 100.');
  const common = { mode, host: env.HOST || '0.0.0.0', port, publicBaseUrl: base.origin, ...loadRuntimeSettings(env) };
  if (mode === 'multi') {
    if (base.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)) throw new Error('Multi-user hosting requires an HTTPS PUBLIC_BASE_URL (HTTP is allowed for localhost development).');
    if (!/^[a-fA-F0-9]{64}$/.test(env.CONFIG_ENCRYPTION_KEY || '')) throw new Error('Set CONFIG_ENCRYPTION_KEY to 64 random hexadecimal characters.');
    const maxProfiles = Number(env.MAX_PROFILES || 10000);
    const profileCacheMaxEntries = Number(env.PROFILE_CACHE_MAX_ENTRIES || 100);
    const trustedProxyHops = Number(env.TRUST_PROXY_HOPS || 0);
    if (!Number.isInteger(maxProfiles) || maxProfiles < 1 || maxProfiles > 1000000) throw new Error('MAX_PROFILES must be between 1 and 1000000.');
    if (!Number.isInteger(profileCacheMaxEntries) || profileCacheMaxEntries < 1 || profileCacheMaxEntries > 100000) throw new Error('PROFILE_CACHE_MAX_ENTRIES must be an integer between 1 and 100000.');
    if (!Number.isInteger(trustedProxyHops) || trustedProxyHops < 0 || trustedProxyHops > 5) throw new Error('TRUST_PROXY_HOPS must be between 0 and 5.');
    return { ...common, encryptionKey: env.CONFIG_ENCRYPTION_KEY, dataDir: env.DATA_DIR || './data', maxProfiles, profileCacheMaxEntries, trustedProxyHops };
  }
  const provider = providerInfo(env.DEBRID_PROVIDER || (env.ALLDEBRID_API_KEY?.trim() ? 'alldebrid' : 'none'));
  for (const name of ['ELYSIUM_API_KEY', ...(provider.env ? [provider.env] : []), 'ADDON_TOKEN']) {
    if (!env[name]?.trim()) throw new Error(`Set ${name} in your environment or .env file.`);
    if (/[\r\n]/.test(env[name])) throw new Error(`${name} must not contain line breaks.`);
  }
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(env.ADDON_TOKEN)) throw new Error('ADDON_TOKEN must contain 32–128 URL-safe characters.');
  const cacheTtl = normalizeCacheTtl(env.PLAYBACK_CACHE_TTL_SECONDS === undefined || env.PLAYBACK_CACHE_TTL_SECONDS === ''
    ? undefined : { playback: Number(env.PLAYBACK_CACHE_TTL_SECONDS) });
  return { ...common,
    cacheTtl, playbackCacheMode: normalizePlaybackCacheMode(env.PLAYBACK_CACHE_MODE || undefined, cacheTtl),
    elysiumKey: env.ELYSIUM_API_KEY.trim(),
    debridProvider: provider.id, debridKey: provider.env ? env[provider.env].trim() : '',
    addonToken: env.ADDON_TOKEN, maxStreams, language: env.ELYSIUM_LANGUAGE || '',
    aiometadataUrl: normalizeAiometadataUrl(env.AIOMETADATA_MANIFEST_URL || ''),
  };
}
