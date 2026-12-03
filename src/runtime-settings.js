// Operator limits apply to one Node process. Profile settings cannot raise them.
export const runtimeSettings = Object.freeze({
  CACHE_MAX_MB: ['cacheMaxMb', 128, 0, 16384],
  PRIVATE_CACHE_MAX_ENTRIES: ['privateCacheMaxEntries', 10000, 0, 100000],
  PLAYBACK_LINK_CACHE_MAX_ENTRIES: ['playbackLinkCacheMaxEntries', 10000, 0, 100000],
  PLAYBACK_LINK_CHECK_INTERVAL_SECONDS: ['playbackLinkCheckIntervalSeconds', 60, 10, 3600],
  PUBLIC_METADATA_CACHE_MAX_ENTRIES: ['publicMetadataCacheMaxEntries', 1000, 0, 100000],
  PUBLIC_METADATA_CACHE_MAX_MB: ['publicMetadataCacheMaxMb', 32, 0, 16384],
  ACCOUNT_BACKOFF_MAX_ENTRIES: ['accountBackoffMaxEntries', 10000, 1, 100000],
  UPSTREAM_MAX_CONCURRENT: ['upstreamMaxConcurrent', 64, 1, 4096],
  UPSTREAM_MAX_QUEUED: ['upstreamMaxQueued', 256, 0, 100000],
  UPSTREAM_MAX_RESPONSE_BYTES: ['upstreamMaxResponseBytes', 2097152, 1024, 16777216],
  WORK_MAX_CONCURRENT: ['workMaxConcurrent', 64, 1, 4096],
  WORK_MAX_QUEUED: ['workMaxQueued', 256, 0, 100000],
  WORK_MAX_RESPONSE_BYTES: ['workMaxResponseBytes', 8388608, 1024, 268435456],
  PROFILE_MAX_CONCURRENT: ['profileMaxConcurrent', 4, 1, 256],
  SEARCH_TIMEOUT_MS: ['searchTimeoutMs', 45000, 1000, 300000],
  PLAY_TIMEOUT_MS: ['playTimeoutMs', 60000, 1000, 300000],
  VERIFY_TIMEOUT_MS: ['verifyTimeoutMs', 45000, 1000, 300000],
  PROFILE_REQUESTS_PER_MINUTE: ['profileRequestsPerMinute', 240, 1, 1000000],
  IP_REQUESTS_PER_MINUTE: ['ipRequestsPerMinute', 120000, 1, 10000000],
  PENDING_JOB_MAX_ENTRIES: ['pendingJobMaxEntries', 10000, 1, 100000],
  ONEFICHIER_MAX_CONCURRENT: ['oneFichierMaxConcurrent', 8, 1, 256],
  ONEFICHIER_MAX_QUEUED: ['oneFichierMaxQueued', 64, 1, 10000],
  ONEFICHIER_ACCOUNT_INTERVAL_MS: ['oneFichierAccountIntervalMs', 2500, 0, 60000],
});

export function loadRuntimeSettings(env = {}) {
  return Object.fromEntries(Object.entries(runtimeSettings).map(([name, [key, fallback, min, max]]) => {
    const value = env[name] === undefined || env[name] === '' ? fallback : Number(env[name]);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer between ${min} and ${max}.`);
    return [key, value];
  }));
}
