import { AddonError } from './errors.js';

// Persisted and exposed in seconds; Cache itself uses milliseconds.
export const DEFAULT_CACHE_TTL = Object.freeze({ metadata: 3600, releases: 300, hoster: 1800, playback: 60 });
export const MAX_CACHE_TTL = Object.freeze({ metadata: 86400, releases: 86400, hoster: 86400, playback: 3600 });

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
