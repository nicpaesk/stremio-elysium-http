import { isIP } from 'node:net';
import { AddonError } from './errors.js';

export function clientAddress(req, trustedHops = 0) {
  const socket = req.socket.remoteAddress || 'unknown';
  if (!trustedHops) return socket;
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map(value => value.trim()).filter(Boolean);
  const chain = [...forwarded, socket];
  const value = chain[chain.length - trustedHops - 1];
  return value && isIP(value) ? value : socket;
}

export class RateLimit {
  constructor(limit, windowMs, { now = Date.now, maxKeys = 10000 } = {}) {
    Object.assign(this, { limit, windowMs, now, maxKeys });
    this.entries = new Map();
  }
  reset(key) { this.entries.delete(key); }
  take(key) {
    const now = this.now();
    let entry = this.entries.get(key);
    if (!entry || entry.until <= now) {
      // Only scan for expired entries when the bounded map fills.
      if (this.entries.size >= this.maxKeys) for (const [k, item] of this.entries) if (item.until <= now) this.entries.delete(k);
      if (!this.entries.has(key) && this.entries.size >= this.maxKeys) throw new AddonError('RATE_LIMITED', 'The server is busy. Please try again later.', 429);
      entry = { count: 0, until: now + this.windowMs };
      this.entries.set(key, entry);
    }
    if (++entry.count > this.limit) throw new AddonError('RATE_LIMITED', 'Too many requests. Please try again later.', 429);
  }
}
