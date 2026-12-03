import { serialize } from 'node:v8';
import { shareWork } from './work.js';

// Charge the serialized key/value plus a fixed allowance for the cache entry,
// budget record and Map links. This bounds retained-data accounting, not total
// V8 heap/RSS (object layouts and in-flight work have separate costs).
const ENTRY_OVERHEAD_BYTES = 256;
const EXPIRY_SWEEP_LIMIT = 16;

// Expiry sampling has its own rotation order: moving a hot LRU entry must not
// keep the same long-lived entries at the front of every expiry scan. Limit
// iterations explicitly because deleting/reinserting a Map entry moves it.
function sweepExpired(queue, expired, remove) {
  const limit = Math.min(EXPIRY_SWEEP_LIMIT, queue.size);
  for (let scanned = 0; scanned < limit; scanned++) {
    const candidate = queue.entries().next().value;
    if (!candidate) break;
    const [entry, owner] = candidate;
    queue.delete(entry);
    if (expired(entry, owner)) remove(entry, owner);
    else queue.set(entry, owner);
  }
}

/** One LRU budget shared by data caches; empty caches register no bookkeeping. */
export class CacheBudget {
  #entries = new Map();
  #expiring = new Map();
  #bytes = 0;

  constructor(maxBytes) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new TypeError('Invalid cache byte budget');
    this.maxBytes = maxBytes;
  }

  get bytes() { return this.#bytes; }

  retain(cache, key, entry, bytes) {
    sweepExpired(this.#expiring, (retained, owner) => retained.expires <= owner.cache.now(),
      (_retained, owner) => owner.cache.delete(owner.key));
    if (bytes > this.maxBytes) return false;
    while (this.#bytes + bytes > this.maxBytes) {
      const owner = this.#entries.values().next().value;
      owner.cache.delete(owner.key);
    }
    const owner = { cache, key, bytes };
    this.#entries.set(entry, owner);
    if (Number.isFinite(entry.expires)) this.#expiring.set(entry, owner);
    this.#bytes += bytes;
    return true;
  }

  release(entry) {
    const owner = this.#entries.get(entry);
    if (!owner) return;
    this.#bytes -= owner.bytes;
    this.#entries.delete(entry);
    this.#expiring.delete(entry);
  }

  touch(entry) {
    const owner = this.#entries.get(entry);
    if (!owner) return;
    this.#entries.delete(entry);
    this.#entries.set(entry, owner);
  }
}

export class Cache {
  #expiring = new Map();

  constructor(ttlMs, maxEntries = 300, now = Date.now, options = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) throw new TypeError('Invalid cache entry limit');
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map();
    this.pending = new Map();
    this.budget = options.budget;
    this.onEvict = options.onEvict;
    this.generation = 0;
  }
  get(key) {
    const entry = this.entries.get(key);
    if (!entry || entry.expires <= this.now()) { this.delete(key); return undefined; }
    // Touch only recency: retain this exact entry, original expiry and charge.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.budget?.touch(entry);
    return entry.value;
  }
  set(key, value, ttlMs = this.ttlMs) {
    this.remove(key, this.entries.get(key)?.value !== value);
    if (ttlMs <= 0 || this.maxEntries <= 0) return value;
    const now = this.now();
    const entry = { value, expires: now + ttlMs };
    let bytes;
    if (this.budget) {
      try { bytes = serialize([key, value]).byteLength + ENTRY_OVERHEAD_BYTES; }
      catch { return value; } // Functions and other non-data values are not retained.
      if (bytes > this.budget.maxBytes) return value;
    }
    sweepExpired(this.#expiring, retained => retained.expires <= now,
      (_retained, retainedKey) => this.delete(retainedKey));
    while (this.entries.size >= this.maxEntries) this.delete(this.entries.keys().next().value);
    if (this.budget && !this.budget.retain(this, key, entry, bytes)) return value;
    this.entries.set(key, entry);
    if (Number.isFinite(entry.expires)) this.#expiring.set(entry, key);
    return value;
  }
  remove(key, notify = true) {
    const entry = this.entries.get(key);
    if (entry) this.budget?.release(entry);
    if (entry) this.#expiring.delete(entry);
    this.entries.delete(key);
    if (entry && notify) this.onEvict?.(entry.value, key);
  }
  delete(key) { this.remove(key); }
  clear() {
    this.generation++;
    for (const key of this.entries.keys()) this.delete(key);
    // Keep active work registered so clearing cannot bypass the pending bound.
    // Its generation no longer matches, so it cannot repopulate this cache.
  }
  async load(key, factory) {
    const value = this.get(key);
    if (value !== undefined) return value;
    // Bound distinct in-flight work as well as completed entries.
    if (!this.pending.has(key) && this.pending.size >= this.maxEntries) throw new Error('Cache work limit reached');
    const generation = this.generation;
    return shareWork(this.pending, key, () => Promise.resolve().then(factory).then(result =>
      generation === this.generation ? this.set(key, result) : result));
  }
}
