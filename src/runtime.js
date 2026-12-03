import { CacheBudget } from './cache.js';
import { JobRegistry } from './jobs.js';
import { OneFichierState } from './providers/onefichier.js';
import { AddonError } from './errors.js';
import { loadRuntimeSettings } from './runtime-settings.js';
import { Semaphore, cancelled, timedOut, runWithContext, waitFor } from './work.js';
import { PublicMetadataCache } from './public-metadata.js';
import { AccountBackoff } from './backoff.js';
import { PlaybackLinkCache } from './playback-cache.js';
import { ScopedCache } from './scoped-cache.js';

export function createRuntime(config = {}) {
  const settings = { ...loadRuntimeSettings(), ...config };
  const work = new Semaphore(settings.workMaxConcurrent, settings.workMaxQueued);
  const profiles = new Map();
  const cacheBudget = new CacheBudget(settings.cacheMaxMb * 1024 * 1024);
  const runtime = {
    cacheBudget,
    lookupCache: new ScopedCache({ maxEntries: settings.privateCacheMaxEntries, budget: cacheBudget }),
    playbackLinkCache: new PlaybackLinkCache({ maxEntries: settings.playbackLinkCacheMaxEntries,
      budget: cacheBudget, checkIntervalMs: settings.playbackLinkCheckIntervalSeconds * 1000 }),
    publicMetadataCache: new PublicMetadataCache({ maxEntries: settings.publicMetadataCacheMaxEntries,
      maxBytes: settings.publicMetadataCacheMaxMb * 1024 * 1024, budget: cacheBudget }),
    accountBackoff: new AccountBackoff({ maxEntries: settings.accountBackoffMaxEntries }),
    jobRegistry: new JobRegistry({ maxEntries: settings.pendingJobMaxEntries }),
    oneFichierState: new OneFichierState({
      maxConcurrent: settings.oneFichierMaxConcurrent,
      maxQueued: settings.oneFichierMaxQueued,
      intervalMs: settings.oneFichierAccountIntervalMs,
    }),
    upstream: new Semaphore(settings.upstreamMaxConcurrent, settings.upstreamMaxQueued),
    maxResponseBytes: settings.upstreamMaxResponseBytes,
    work,
    async run(req, res, kind, factory, scope) {
      if (scope && (profiles.get(scope) || 0) >= settings.profileMaxConcurrent) {
        throw new AddonError('PROFILE_BUSY', 'This configuration has too many requests in progress. Try again shortly.', 503);
      }
      if (scope) profiles.set(scope, (profiles.get(scope) || 0) + 1);
      const controller = new AbortController();
      const timeout = kind === 'play' ? settings.playTimeoutMs : kind === 'verify' ? settings.verifyTimeoutMs : settings.searchTimeoutMs;
      const deadlineAt = Date.now() + timeout;
      const timer = setTimeout(() => controller.abort(timedOut()), timeout);
      const disconnect = () => { if (!res.writableEnded) controller.abort(cancelled()); };
      req.once('aborted', disconnect);
      res.once('close', disconnect);
      if (req.aborted || res.destroyed) disconnect();
      try {
        return await runWithContext({ runtime, signal: controller.signal, deadlineAt,
          responseBudget: { used: 0, max: settings.workMaxResponseBytes } }, () => {
          const task = work.run(factory, controller.signal).finally(() => {
            // Hold the profile slot until the underlying operation unwinds,
            // even when a disconnected caller has already stopped waiting.
            if (scope) {
              const count = profiles.get(scope) - 1;
              if (count) profiles.set(scope, count); else profiles.delete(scope);
            }
          });
          return waitFor(task, controller.signal);
        });
      } finally {
        clearTimeout(timer);
        req.removeListener('aborted', disconnect);
        res.removeListener('close', disconnect);
      }
    },
  };
  return runtime;
}
