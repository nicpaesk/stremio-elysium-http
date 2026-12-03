import { Cache, CacheBudget } from './cache.js';
import { MAX_CACHE_TTL } from './cache-settings.js';
import { validateMetadata } from './metadata.js';
import { shareWork } from './work.js';
import { AddonError } from './errors.js';

const MAX_AGE_MS = MAX_CACHE_TTL.metadata * 1000;
// Completed retention can be disabled without disabling concurrent lookups.
const MAX_PENDING = 1000;

/** Charge each retained value to both its public partition and the global cap. */
function combinedBudget(local, global) {
  const budgets = global && global !== local ? [local, global] : [local];
  return {
    get maxBytes() { return Math.min(...budgets.map(budget => budget.maxBytes)); },
    retain(cache, key, entry, bytes) {
      try {
        for (const budget of budgets) {
          if (!budget.retain(cache, key, entry, bytes)) {
            for (const owner of budgets) owner.release(entry);
            return false;
          }
        }
        return true;
      } catch (error) {
        for (const owner of budgets) owner.release(entry);
        throw error;
      }
    },
    release(entry) { for (const budget of budgets) budget.release(entry); },
    touch(entry) { for (const budget of budgets) budget.touch(entry); },
  };
}

/**
 * Shared only for public Cinemeta metadata. Freshness always refers to the
 * original completed fetch, never to when a different profile reads a copy.
 */
export class PublicMetadataCache {
  #cache;
  #budget;
  #pending = new Map();
  #generation = 0;
  #retentionAttempted = new WeakSet();
  #now;

  constructor({ maxEntries = 1000, maxBytes = 32 * 1024 * 1024, budget, now = Date.now } = {}) {
    this.#now = now;
    this.#budget = new CacheBudget(maxBytes);
    this.#cache = new Cache(MAX_AGE_MS, maxEntries, now, {
      budget: combinedBudget(this.#budget, budget),
    });
  }

  get bytes() { return this.#budget.bytes; }
  get size() { return this.#cache.entries.size; }

  async load(type, id, ttlMs, fetchMetadata) {
    if (!['movie', 'series'].includes(type) || typeof id !== 'string' || !/^tt\d{7,10}$/.test(id)) {
      throw new AddonError('METADATA_ID_UNSUPPORTED', 'Public metadata requires an IMDb movie or series identifier.', 400);
    }
    if (!Number.isInteger(ttlMs) || ttlMs < 0 || ttlMs > MAX_AGE_MS) throw new TypeError('Invalid public metadata cache duration');
    const key = `${type}:${id}`;
    if (ttlMs > 0) {
      const cached = this.#cache.get(key);
      if (cached && this.#now() - cached.fetchedAt < ttlMs) return structuredClone(cached.metadata);
    }
    const generation = this.#generation;
    const pendingKey = `${generation}:${key}`;
    if (!this.#pending.has(pendingKey) && this.#pending.size >= MAX_PENDING) {
      throw new AddonError('METADATA_BUSY', 'Too many metadata lookups are in progress. Try again shortly.', 503);
    }
    const result = await shareWork(this.#pending, pendingKey, async () => ({
      metadata: structuredClone(validateMetadata(await fetchMetadata(), type, id)),
      fetchedAt: this.#now(),
    }));
    // A ttl=0 caller neither reads retained data nor causes it to be retained.
    // Another waiter with a positive TTL can retain the same completed fetch.
    const remaining = MAX_AGE_MS - (this.#now() - result.fetchedAt);
    if (ttlMs > 0 && remaining > 0 && generation === this.#generation && !this.#retentionAttempted.has(result)) {
      // One shared fetch can have hundreds of waiters. Retain its result once,
      // even if byte/count limits reject it or another cache immediately evicts
      // it. A zero-TTL waiter never makes this decision for positive waiters.
      this.#retentionAttempted.add(result);
      this.#cache.set(key, result, remaining);
    }
    return structuredClone(result.metadata);
  }

  clear() {
    this.#generation++;
    this.#cache.clear();
    // Active shared work keeps its slot until settlement and cannot refill us.
  }
}
