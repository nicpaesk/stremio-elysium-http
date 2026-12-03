import { createHash } from 'node:crypto';
import { Cache } from './cache.js';
import { AddonError } from './errors.js';
import { currentSignal, shareWork } from './work.js';

const fingerprint = value => {
  if (typeof value !== 'string') throw new TypeError('Cache scopes and keys must be strings');
  return createHash('sha256').update(value).digest('hex');
};
const duration = value => {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Invalid cache duration');
  return value;
};
const empty = value => Array.isArray(value) && value.length === 0;
const busy = () => new AddonError('SCOPED_CACHE_BUSY', 'Too many lookups are in progress. Try again shortly.', 503);

/** Server-owned data retention whose freshness is independent of its callers. */
export class ScopedCache {
  #cache;
  #scopes = new Map();
  #activeByKey = new Map();
  #pending = new Set();
  #shared = new Map();

  constructor({ maxEntries = 10000, maxPending = 1000, budget, now = Date.now, maxAgeMs = 86400000 } = {}) {
    if (!Number.isSafeInteger(maxPending) || maxPending < 1
      || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1 || typeof now !== 'function') {
      throw new TypeError('Invalid scoped cache settings');
    }
    this.maxPending = maxPending;
    this.maxAgeMs = maxAgeMs;
    this.now = now;
    this.#cache = new Cache(maxAgeMs, maxEntries, now, { budget, onEvict: (_value, key) => {
      const scope = key.slice(0, 64);
      const group = this.#scopes.get(scope);
      group?.keys.delete(key);
      this.#pruneScope(scope, group);
    } });
  }

  get size() { return this.#cache.entries.size; }
  get pendingCount() { return this.#pending.size; }
  get scopeCount() { return this.#scopes.size; }

  #group(scope) {
    let group = this.#scopes.get(scope);
    if (!group) this.#scopes.set(scope, group = { keys: new Set(), pending: new Set() });
    return group;
  }

  #pruneScope(scope, group) {
    if (group && !group.keys.size && !group.pending.size && this.#scopes.get(scope) === group) this.#scopes.delete(scope);
  }

  #read(key, ttlMs, emptyTtlMs = ttlMs) {
    if (ttlMs === 0) return undefined;
    const cached = this.#cache.get(key);
    const ageLimit = Math.min(this.maxAgeMs, ttlMs, cached && empty(cached.value) ? emptyTtlMs : Infinity);
    return cached && ageLimit > 0 && this.now() - cached.fetchedAt < ageLimit ? cached : undefined;
  }

  get(scope, key, ttlMs) {
    duration(ttlMs);
    return this.#read(`${fingerprint(scope)}:${fingerprint(key)}`, ttlMs)?.value;
  }

  // Remove only completed data. Existing callers still share their in-flight
  // lookup, which may retain a newer result when it finishes.
  delete(scope, key) {
    this.#cache.delete(`${fingerprint(scope)}:${fingerprint(key)}`);
  }

  async load(scope, key, ttlMs, factory, { emptyTtlMs = ttlMs } = {}) {
    currentSignal()?.throwIfAborted();
    duration(ttlMs);
    duration(emptyTtlMs);
    if (typeof factory !== 'function') throw new TypeError('Cache lookup requires a factory');
    const scopeKey = fingerprint(scope), entryKey = `${scopeKey}:${fingerprint(key)}`;
    const cached = this.#read(entryKey, ttlMs, emptyTtlMs);
    if (cached) return cached.value;
    currentSignal()?.throwIfAborted();
    let work = this.#activeByKey.get(entryKey);
    if (!work) {
      if (this.#pending.size >= this.maxPending) throw busy();
      work = { scope: scopeKey, key: entryKey, valid: true, policies: new Set() };
      this.#activeByKey.set(entryKey, work);
      this.#pending.add(work);
      this.#group(scopeKey).pending.add(work);
    }
    const policy = { ttlMs, emptyTtlMs: Math.min(ttlMs, emptyTtlMs) };
    work.policies.add(policy);
    try {
      return await shareWork(this.#shared, work, async () => {
        try {
          currentSignal()?.throwIfAborted();
          const value = await factory();
          currentSignal()?.throwIfAborted();
          const isEmpty = empty(value);
          let keepMs = 0;
          for (const waiter of work.policies) keepMs = Math.max(keepMs, isEmpty ? waiter.emptyTtlMs : waiter.ttlMs);
          if (work.valid && keepMs > 0) {
            const retained = { value, fetchedAt: this.now() };
            // Positive data can serve a later caller with a longer TTL. Empty
            // results have their own physical cap, even for get() callers.
            this.#cache.set(entryKey, retained, isEmpty ? Math.min(keepMs, this.maxAgeMs) : this.maxAgeMs);
            if (this.#cache.entries.get(entryKey)?.value === retained) this.#group(scopeKey).keys.add(entryKey);
          }
          return value;
        } finally {
          if (this.#activeByKey.get(entryKey) === work) this.#activeByKey.delete(entryKey);
          this.#pending.delete(work);
          const group = this.#scopes.get(scopeKey);
          group?.pending.delete(work);
          this.#pruneScope(scopeKey, group);
        }
      });
    } finally { work.policies.delete(policy); }
  }

  clearScope(scope) {
    const scopeKey = fingerprint(scope), group = this.#scopes.get(scopeKey);
    if (!group) return;
    for (const key of group.keys) this.#cache.delete(key);
    for (const work of group.pending) {
      work.valid = false;
      if (this.#activeByKey.get(work.key) === work) this.#activeByKey.delete(work.key);
    }
    // Keep old work counted and indexed until its actual factory settles.
    this.#pruneScope(scopeKey, group);
  }

  clear() {
    for (const work of this.#pending) work.valid = false;
    this.#activeByKey.clear();
    this.#cache.clear();
  }
}
