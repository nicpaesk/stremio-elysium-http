import { createHash } from 'node:crypto';
import { AddonError } from './errors.js';

const DEFAULT_SECONDS = 30;
const MAX_SECONDS = 60 * 60;
const busy = () => Object.assign(new AddonError('ACCOUNT_BACKOFF_BUSY', 'The server is tracking too many upstream accounts. Try again shortly.', 503), { retryAfter: 1, requestStarted: false });
const limited = (service, until, now) => Object.assign(new AddonError(`${service}_RATE_LIMITED`, 'This upstream account is temporarily rate limited. Wait before trying again.', 503), {
  retryAfter: Math.max(1, Math.ceil((until - now) / 1000)), requestStarted: false,
});

export function retryAfterSeconds(value, now = Date.now()) {
  const text = typeof value === 'string' ? value.trim() : '';
  let seconds;
  if (/^\d+$/.test(text)) seconds = Math.min(MAX_SECONDS, Number(text));
  else if (/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) seconds = (Date.parse(text) - now) / 1000;
  if (!Number.isFinite(seconds)) return DEFAULT_SECONDS;
  return Math.max(1, Math.min(MAX_SECONDS, Math.ceil(seconds)));
}

// Account-level operational state lives outside profile/addon caches. Each
// in-flight account reserves its slot before fetch, so even a full registry can
// record its response's cooldown without evicting another active cooldown.
export class AccountBackoff {
  constructor({ maxEntries = 10000, now = Date.now } = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new TypeError('Invalid account backoff entry limit');
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map();
    this.expirations = [];
  }
  key(service, credential) {
    return createHash('sha256').update(JSON.stringify([service.toUpperCase(), credential])).digest('hex');
  }
  swap(a, b) {
    [this.expirations[a], this.expirations[b]] = [this.expirations[b], this.expirations[a]];
    this.expirations[a].index = a;
    this.expirations[b].index = b;
  }
  up(index) {
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.expirations[parent].until <= this.expirations[index].until) break;
      this.swap(parent, index); index = parent;
    }
    return index;
  }
  down(index) {
    for (;;) {
      const left = index * 2 + 1, right = left + 1;
      let next = index;
      if (left < this.expirations.length && this.expirations[left].until < this.expirations[next].until) next = left;
      if (right < this.expirations.length && this.expirations[right].until < this.expirations[next].until) next = right;
      if (next === index) break;
      this.swap(index, next); index = next;
    }
  }
  untrack(entry) {
    if (entry.index < 0) return;
    const index = entry.index, last = this.expirations.pop();
    entry.index = -1;
    if (last !== entry) {
      this.expirations[index] = last;
      last.index = index;
      this.down(this.up(index));
    }
  }
  track(entry) {
    if (entry.index < 0) {
      entry.index = this.expirations.length;
      this.expirations.push(entry);
      this.up(entry.index);
    } else this.down(entry.index); // Cooldowns only grow while tracked.
  }
  prune() {
    // Work per admission is bounded, including after a long idle period.
    for (let count = 0; count < 32; count++) {
      const entry = this.expirations[0];
      if (!entry || entry.until > this.now()) break;
      this.untrack(entry);
      entry.until = 0;
      if (!entry.active) this.entries.delete(entry.key);
    }
  }
  acquire(service, credential) {
    const code = service.toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{0,31}$/.test(code) || typeof credential !== 'string') throw new TypeError('Invalid upstream account identity');
    this.prune();
    const key = this.key(code, credential);
    let entry = this.entries.get(key);
    if (entry?.until > this.now()) throw limited(code, entry.until, this.now());
    if (!entry) {
      if (this.entries.size >= this.maxEntries) throw busy();
      entry = { key, active: 0, until: 0, index: -1 };
      this.entries.set(key, entry);
    } else if (entry.until) {
      this.untrack(entry);
      entry.until = 0;
    }
    entry.active++;
    let released = false;
    return {
      assertAllowed: () => { if (entry.until > this.now()) throw limited(code, entry.until, this.now()); },
      limit: retryAfter => {
        if (released) throw new Error('The upstream account lease was already released');
        entry.until = Math.max(entry.until, this.now() + retryAfterSeconds(retryAfter, this.now()) * 1000);
        this.track(entry);
        return limited(code, entry.until, this.now());
      },
      release: () => {
        if (released) return;
        released = true;
        entry.active--;
        if (!entry.active && entry.until <= this.now()) {
          this.untrack(entry);
          this.entries.delete(key);
        }
      },
    };
  }
}
