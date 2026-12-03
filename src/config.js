import { httpUrl } from './http.js';
import { providerInfo } from './providers/index.js';

export function loadConfig(env = process.env) {
  const provider = providerInfo(env.DEBRID_PROVIDER || 'alldebrid');
  const required = ['ELYSIUM_API_KEY', provider.env, 'ADDON_TOKEN'];
  for (const name of required) {
    if (!env[name]?.trim()) throw new Error(`Set ${name} in your environment or .env file.`);
    if (/[\r\n]/.test(env[name])) throw new Error(`${name} must not contain line breaks.`);
  }
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(env.ADDON_TOKEN)) throw new Error('ADDON_TOKEN must contain 32–128 URL-safe characters.');
  const port = Number(env.PORT || 7000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
  const base = httpUrl(env.PUBLIC_BASE_URL || `http://localhost:${port}`);
  if (!base || base.search || base.hash || base.pathname !== '/') throw new Error('PUBLIC_BASE_URL must be an HTTP(S) origin without a path, query, or fragment.');
  const maxStreams = Number(env.MAX_STREAMS || 30);
  if (!Number.isInteger(maxStreams) || maxStreams < 1 || maxStreams > 100) throw new Error('MAX_STREAMS must be between 1 and 100.');
  return {
    elysiumKey: env.ELYSIUM_API_KEY.trim(),
    debridProvider: provider.id, debridKey: env[provider.env].trim(),
    addonToken: env.ADDON_TOKEN, host: env.HOST || '0.0.0.0', port,
    publicBaseUrl: base.origin, maxStreams, language: env.ELYSIUM_LANGUAGE || '',
  };
}
