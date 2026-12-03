import { createHash } from 'node:crypto';
import { Cache } from './cache.js';
import { AddonError } from './errors.js';
import { isDirectOneFichierUrl } from './elysium.js';
import { checkDirectLink } from './playback-probe.js';
import { currentSignal, shareWork, waitFor } from './work.js';

const busy = () => new AddonError('PLAYBACK_CACHE_BUSY', 'Too many playback links are being checked. Try again shortly.', 503);

/** Retain direct links until confirmed unavailable, subject to memory limits. */
export class PlaybackLinkCache {
  #cache;
  #pending = new Map();
  #generation = 0;

  constructor({ maxEntries = 10000, maxPending = 1000, budget, now = Date.now, checkIntervalMs = 60000, checkLink = checkDirectLink } = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 0
      || !Number.isSafeInteger(maxPending) || maxPending < 1
      || !Number.isSafeInteger(checkIntervalMs) || checkIntervalMs < 0
      || typeof now !== 'function' || typeof checkLink !== 'function') {
      throw new TypeError('Invalid playback cache settings');
    }
    this.maxPending = maxPending;
    this.now = now;
    this.checkIntervalMs = checkIntervalMs;
    this.checkLink = checkLink;
    this.#cache = new Cache(Infinity, maxEntries, now, { budget });
  }

  async load(scope, id, factory) {
    currentSignal()?.throwIfAborted();
    const key = createHash('sha256').update(JSON.stringify([scope, String(id)])).digest('hex');
    const generation = this.#generation;
    // Keep old work counted after clear(), without letting new requests join it.
    const pendingKey = `${generation}:${key}`;
    if (!this.#pending.has(pendingKey) && this.#pending.size >= this.maxPending) throw busy();
    return shareWork(this.#pending, pendingKey, async () => {
      currentSignal()?.throwIfAborted();
      const cached = generation === this.#generation ? this.#cache.get(key) : undefined;
      if (cached) {
        // Cache.get touches the global byte budget; set also refreshes the
        // per-cache LRU order without introducing an age-based expiration.
        this.#cache.set(key, cached);
        if (this.now() - cached.checkedAt < this.checkIntervalMs) return cached.url;
        let status;
        try { status = await waitFor(this.checkLink(cached.url)); }
        catch (error) {
          currentSignal()?.throwIfAborted();
          // A timeout, unsupported HEAD, or other inconclusive check must not
          // turn into an extra Elysium download generation.
          status = null;
        } finally {
          if (!currentSignal()?.aborted && generation === this.#generation && this.#cache.get(key) === cached) {
            cached.checkedAt = this.now();
            this.#cache.set(key, cached);
          }
        }
        currentSignal()?.throwIfAborted();
        if (status !== 404 && status !== 410) return cached.url;
        if (generation === this.#generation && this.#cache.get(key) === cached) this.#cache.delete(key);
      }

      const result = await factory();
      currentSignal()?.throwIfAborted();
      if (!result || typeof result.url !== 'string') {
        throw new AddonError('INVALID_PLAYBACK_URL', 'The playback link could not be resolved.', 502);
      }
      if (generation === this.#generation && result.direct === true && isDirectOneFichierUrl(result.url)) {
        this.#cache.set(key, { url: result.url, checkedAt: this.now() });
      }
      return result.url;
    });
  }

  clear() {
    this.#generation++;
    this.#cache.clear();
  }
}
