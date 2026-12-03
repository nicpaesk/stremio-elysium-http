import { AddonError } from './errors.js';

// Persisted and exposed in seconds; Cache itself uses milliseconds.
export const DEFAULT_CACHE_TTL = Object.freeze({ metadata: 3600, titles: 21600, releases: 300, hoster: 1800, playback: 60 });
export const MAX_CACHE_TTL = Object.freeze({ metadata: 86400, titles: 86400, releases: 86400, hoster: 86400, playback: 3600 });
export const DEFAULT_PLAYBACK_CACHE_MODE = 'reuse';

export function normalizePlaybackCacheMode(mode, cacheTtl) {
  if (mode !== undefined) {
    if (mode === 'reuse' || mode === 'ttl') return mode;
    throw new AddonError('INVALID_CONFIG', 'Choose reuse or a fixed duration for Elysium playback links.', 400);
  }
  // Old profiles have no mode. Retain their custom duration, including zero,
  // while moving the historical default to reuse. An explicit mode wins.
  return normalizeCacheTtl(cacheTtl).playback === DEFAULT_CACHE_TTL.playback ? DEFAULT_PLAYBACK_CACHE_MODE : 'ttl';
}

export function normalizeCacheTtl(input, previous) {
  const result = { ...DEFAULT_CACHE_TTL };
  for (const settings of [previous, input]) {
    if (settings === undefined) continue;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new AddonError('INVALID_CONFIG', 'Cache durations must be an object containing seconds.', 400);
    }
    for (const [name, seconds] of Object.entries(settings)) {
      if (!Object.hasOwn(MAX_CACHE_TTL, name)) throw new AddonError('INVALID_CONFIG', 'Unknown cache duration setting.', 400);
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_CACHE_TTL[name]) {
        throw new AddonError('INVALID_CONFIG', `${name} cache duration must be a whole number from 0 to ${MAX_CACHE_TTL[name]} seconds.`, 400);
      }
      result[name] = seconds;
    }
  }
  return result;
}
