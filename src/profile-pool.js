import { AddonError } from './errors.js';

const busy = () => new AddonError('SERVER_BUSY', 'The server is busy. Try again shortly.', 503);

// Idle instances have an LRU bound. Leased instances live outside that LRU so
// another profile cannot evict their caches while shared work is still running.
export class ProfilePool {
  constructor({ maxIdle = 100, maxActive = 320, now = Date.now } = {}) {
    if (!Number.isSafeInteger(maxIdle) || maxIdle < 0 || !Number.isSafeInteger(maxActive) || maxActive < 1) throw new TypeError('Invalid profile pool limits');
    Object.assign(this, { maxIdle, maxActive, now });
    this.entries = new Map();
    this.idle = new Map();
    this.active = new Set();
    this.closed = false;
  }

  get activeCount() { return this.active.size; }
  get idleCount() { return this.idle.size; }

  lookup(key) {
    const entry = this.entries.get(key);
    if (entry && !entry.leases && entry.expires <= this.now()) { this.retire(key); return undefined; }
    return entry;
  }

  create(key, factory, ttlMs) {
    const entry = { key, value: factory(), leases: 0, ttlMs, expires: this.now() + ttlMs, retired: false, disposed: false };
    this.entries.set(key, entry);
    return entry;
  }

  dispose(entry) {
    if (entry.disposed) return;
    entry.disposed = true;
    entry.value.dispose?.();
  }

  retainIdle(entry) {
    if (entry.retired || this.closed || !this.maxIdle || entry.ttlMs <= 0) {
      if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
      this.dispose(entry);
      return;
    }
    entry.expires = this.now() + entry.ttlMs;
    this.idle.delete(entry.key);
    while (this.idle.size >= this.maxIdle) this.retire(this.idle.keys().next().value);
    this.idle.set(entry.key, entry);
  }

  // Synchronous metadata reads do not occupy active slots. If a matching
  // instance is leased, its manifest is read without creating another instance.
  read(key, factory, ttlMs, reader) {
    if (this.closed) throw busy();
    const entry = this.lookup(key) || this.create(key, factory, ttlMs);
    entry.ttlMs = ttlMs;
    try { return reader(entry.value); }
    finally { if (!entry.leases) this.retainIdle(entry); }
  }

  // Call only after request/work admission. Retired leases still count toward
  // maxActive until their underlying work has settled and release is called.
  acquire(key, factory, ttlMs) {
    if (this.closed) throw busy();
    let entry = this.lookup(key);
    if (!entry?.leases && this.active.size >= this.maxActive) throw busy();
    entry ||= this.create(key, factory, ttlMs);
    entry.ttlMs = ttlMs;
    this.idle.delete(key);
    this.active.add(entry);
    entry.leases++;
    let released = false;
    return {
      value: entry.value,
      release: () => {
        if (released) return;
        released = true;
        if (--entry.leases) return;
        this.active.delete(entry);
        this.retainIdle(entry);
      },
    };
  }

  retire(key) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.idle.delete(key);
    entry.retired = true;
    if (!entry.leases) this.dispose(entry);
  }

  close() {
    this.closed = true;
    for (const key of this.entries.keys()) this.retire(key);
  }
}
