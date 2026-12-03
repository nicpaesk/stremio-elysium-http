export class Cache {
  constructor(ttlMs, maxEntries = 300, now = Date.now) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map();
    this.pending = new Map();
  }
  get(key) {
    const entry = this.entries.get(key);
    if (!entry || entry.expires <= this.now()) { this.entries.delete(key); return undefined; }
    return entry.value;
  }
  set(key, value, ttlMs = this.ttlMs) {
    this.entries.delete(key);
    if (ttlMs === 0) return value;
    while (this.entries.size >= this.maxEntries) this.entries.delete(this.entries.keys().next().value);
    this.entries.set(key, { value, expires: this.now() + ttlMs });
    return value;
  }
  delete(key) { this.entries.delete(key); }
  async load(key, factory) {
    const value = this.get(key);
    if (value !== undefined) return value;
    if (this.pending.has(key)) return this.pending.get(key);
    // Bound distinct in-flight work as well as completed entries.
    if (this.pending.size >= this.maxEntries) throw new Error('Cache work limit reached');
    const pending = Promise.resolve().then(factory).then(result => this.set(key, result));
    this.pending.set(key, pending);
    try { return await pending; } finally { this.pending.delete(key); }
  }
}
