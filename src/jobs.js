import { createHash } from 'node:crypto';
import { AddonError } from './errors.js';
import { currentSignal, detachedWork, shareWork } from './work.js';

const UNCERTAIN_TTL = 5 * 60 * 1000;
const busy = () => Object.assign(new AddonError('JOB_REGISTRY_BUSY', 'The server is tracking too many provider jobs. Try again shortly.', 503), { retryAfter: 30 });

// Only these small fields may survive an upstream response. In particular,
// never retain arbitrary response objects or multi-megabyte names/URLs in the
// server-wide pending-job registry.
export function providerJobRecord(data, code) {
  const invalid = () => new AddonError(`${code}_INVALID_RESPONSE`, 'The provider returned invalid or oversized job details.', 502);
  const limits = { id: 256, delayed: 256, filename: 1024, link: 8192, downloadUrl: 8192 };
  const record = {};
  for (const [field, limit] of Object.entries(limits)) {
    const value = data[field];
    if (value === undefined || value === null) continue;
    if (['id', 'delayed'].includes(field) && Number.isSafeInteger(value) && value >= 0) record[field] = value;
    else if (typeof value === 'string' && value.length <= limit) record[field] = value;
    else throw invalid();
  }
  for (const field of ['status', 'size', 'filesize']) {
    const value = data[field];
    if (value === undefined || value === null) continue;
    if (!Number.isSafeInteger(value) || value < 0) throw invalid();
    record[field] = value;
  }
  for (const field of ['isProcessing', 'expired']) {
    const value = data[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'boolean' && value !== 0 && value !== 1) throw invalid();
    record[field] = Boolean(value);
  }
  return record;
}

// Server-owned operational state, independent of addon instance/cache eviction.
// Keys contain no credentials or private source URLs. Pending jobs are never
// discarded merely to admit another job; only explicit completion or expiry
// frees their slots.
export class JobRegistry {
  constructor({ maxEntries = 10000, now = Date.now } = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new Error('maxEntries must be a positive integer.');
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map();
    this.pending = new Map();
  }
  key(provider, credential, source) {
    let normalized = source;
    try { normalized = new URL(source).href; } catch { /* Provider validates the source. */ }
    return createHash('sha256').update(JSON.stringify([provider, credential, normalized])).digest('hex');
  }
  prune() {
    const now = this.now();
    for (const [key, entry] of this.entries) if (!entry.active && entry.expiresAt <= now) this.entries.delete(key);
  }
  run(provider, credential, source, ttlMs, factory) {
    const key = this.key(provider, credential, source);
    // Admission must happen before shareWork registers its microtask. A burst
    // cannot temporarily allocate an unbounded number of distinct promises.
    if (!this.pending.has(key) && this.pending.size >= this.maxEntries) return Promise.reject(busy());
    return shareWork(this.pending, key, async () => {
      currentSignal()?.throwIfAborted();
      let entry = this.entries.get(key);
      if (entry && !entry.active && entry.expiresAt <= this.now()) {
        this.entries.delete(key);
        entry = undefined;
      }
      if (entry?.uncertain) {
        throw Object.assign(new AddonError('JOB_STATE_UNKNOWN', 'The provider did not confirm the previous request. Wait before trying this stream again.', 503), {
          retryAfter: Math.max(1, Math.ceil((entry.expiresAt - this.now()) / 1000)),
        });
      }
      if (!entry) {
        if (this.entries.size >= this.maxEntries) this.prune();
        if (this.entries.size >= this.maxEntries) throw busy();
        entry = { value: undefined, expiresAt: this.now() + ttlMs, active: false, uncertain: false };
        this.entries.set(key, entry);
      }
      entry.active = true;
      const record = entry;
      const job = {
        get value() { return record.value; },
        save: value => { record.value = value; },
        complete: () => { if (this.entries.get(key) === record) this.entries.delete(key); },
        submit: async operation => {
          // A disconnect must not interrupt the submit response before its ID
          // is recorded. Keep the independent deadline bounded to 15 seconds.
          const value = await detachedWork(async () => {
            try {
              const result = await operation();
              record.value = result;
              return result;
            } catch (error) {
              // A timed-out POST may have created work remotely. Do not retry
              // it immediately when no usable response/job ID was received.
              if (error?.requestStarted === false || error?.providerRejected === true) {
                // Admission failed before fetch or the provider explicitly
                // rejected the submission. Its account cooldown governs retry.
                if (this.entries.get(key) === record) this.entries.delete(key);
              } else {
                record.uncertain = true;
                record.expiresAt = this.now() + UNCERTAIN_TTL;
              }
              throw error;
            }
          }, { timeoutMs: 15000 });
          currentSignal()?.throwIfAborted();
          return value;
        },
      };
      try { return await factory(job); }
      finally { record.active = false; }
    });
  }
}
