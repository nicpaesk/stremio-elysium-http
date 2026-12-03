import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ProviderClient } from './common.js';
import { Cache } from '../cache.js';
import { AddonError } from '../errors.js';
import { httpUrl } from '../http.js';
import { isVideo } from '../matching.js';

const BASE = 'https://api.1fichier.com/v1/';
const busy = () => new AddonError('ONEFICHIER_BUSY', '1Fichier is busy handling other requests. Try again shortly.', 503);
const limited = state => Object.assign(new AddonError('ONEFICHIER_RATE_LIMITED', '1Fichier has temporarily limited API requests. Wait before trying again.', 503), {
  retryAfter: Math.max(1, Math.ceil((state.cooldownUntil - state.now()) / 1000)),
});

// One shared queue protects the server IP, not just an individual account.
// This also provides deterministic clocks/waits for isolated provider tests.
export class OneFichierState {
  constructor({ now = Date.now, wait = sleep, intervalMs = 2500, maxQueued = 4, maxWaitMs = 15000, maxAccounts = 300 } = {}) {
    Object.assign(this, { now, wait, intervalMs, maxQueued, maxWaitMs });
    this.accounts = new Cache(10 * 60 * 1000, maxAccounts, now);
    this.queue = [];
    this.running = false;
    this.nextAt = 0;
    this.cooldownUntil = 0;
  }
  cooldown(retryAfter, flood = false) {
    const floor = flood ? 10 * 60 * 1000 : 30 * 1000;
    const seconds = Number(retryAfter);
    const parsed = retryAfter && !Number.isFinite(seconds) ? Date.parse(retryAfter) - this.now() : seconds * 1000;
    const duration = Math.max(floor, Math.min(Number.isFinite(parsed) ? parsed : 0, 60 * 60 * 1000));
    this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + duration);
  }
  run(operation) {
    if (this.cooldownUntil > this.now()) return Promise.reject(limited(this));
    if (this.queue.length >= this.maxQueued) return Promise.reject(busy());
    return new Promise((resolve, reject) => {
      const task = { operation, resolve, reject, deadline: this.now() + this.maxWaitMs, cancelled: false, started: false };
      task.timer = setTimeout(() => {
        if (task.started) return;
        task.cancelled = true;
        this.queue = this.queue.filter(item => item !== task);
        reject(busy());
      }, this.maxWaitMs);
      this.queue.push(task);
      void this.drain();
    });
  }
  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const task = this.queue.shift();
        if (task.cancelled) continue;
        try {
          if (this.cooldownUntil > this.now()) throw limited(this);
          const delay = Math.max(0, this.nextAt - this.now());
          if (this.now() + delay >= task.deadline) throw busy();
          if (delay) await this.wait(delay);
          if (task.cancelled) continue;
          if (this.cooldownUntil > this.now()) throw limited(this);
          if (this.now() >= task.deadline) throw busy();
          task.started = true;
          clearTimeout(task.timer);
          this.nextAt = this.now() + this.intervalMs;
          task.resolve(await task.operation());
        } catch (error) { task.reject(error); }
        finally { clearTimeout(task.timer); }
      }
    } finally { this.running = false; }
  }
}
const sharedState = new OneFichierState();

function subscriptionEnd(value) {
  // The documented SDK response uses a SQL-style timestamp. Interpret its
  // unzoned value as UTC consistently, regardless of the host's local timezone.
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return NaN;
  const time = Date.parse(value.replace(' ', 'T') + 'Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19).replace('T', ' ') === value ? time : NaN;
}

export class OneFichier extends ProviderClient {
  constructor(apiKey, { state = sharedState, ...options } = {}) {
    super('1Fichier Premium', 'ONEFICHIER', BASE, apiKey, options);
    this.state = state;
    this.accountKey = createHash('sha256').update(apiKey).digest('hex');
  }
  async call(path, body = {}) {
    return this.state.run(async () => {
      const response = await this.request(new URL(path, BASE), {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
      });
      let data;
      try { data = await response.json(); } catch { data = null; }
      // Classify known errors without reflecting raw messages, URLs or keys.
      const message = typeof data?.message === 'string' ? data.message : '';
      const flood = /flood detected|(?:IP|User) Locked\s*#\d+/i.test(message);
      if (response.status === 429 || flood) {
        this.state.cooldown(response.headers.get('retry-after'), flood);
        throw limited(this.state);
      }
      if (response.status === 401 || /(?:Not authenticated|No such user)\s*#\d+/i.test(message)) {
        this.state.accounts.delete(this.accountKey);
        throw this.error('AUTH_INVALID', 'Check your 1Fichier API key.');
      }
      if (/Must be a customer/i.test(message)) {
        this.state.accounts.delete(this.accountKey);
        throw this.error('PREMIUM_REQUIRED', 'An active 1Fichier paid subscription with API access is required.');
      }
      if (response.status === 403) throw this.error('ACCESS_DENIED', '1Fichier denied this request. Check account, file and IP restrictions.');
      if (!response.ok) throw this.error('HTTP_ERROR', `1Fichier returned HTTP ${response.status}. Try again later.`);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw this.error('INVALID_RESPONSE', '1Fichier returned an invalid response.');
      if (data.status !== 'OK') {
        if (/Resource not found\s*#\d+/i.test(message)) throw this.error('FILE_UNAVAILABLE', 'This file is no longer available from 1Fichier.');
        if (/Invalid password|Password not provided/i.test(message)) throw this.error('PASSWORD_REQUIRED', 'Password-protected 1Fichier files are not supported.');
        throw this.error('ERROR', '1Fichier could not process this request. Check account and file availability.');
      }
      return data;
    });
  }
  async checkAccount() {
    const cachedEnd = this.state.accounts.get(this.accountKey);
    if (cachedEnd !== undefined && cachedEnd <= this.state.now()) this.state.accounts.delete(this.accountKey);
    const expires = await this.state.accounts.load(this.accountKey, async () => {
      const info = await this.call('user/info.cgi');
      const end = subscriptionEnd(info.subscription_end);
      if (!Number.isFinite(end)) throw this.error('INVALID_ACCOUNT', '1Fichier did not return a valid subscription expiry. Check your paid account.');
      if (end <= this.state.now()) throw this.error('PREMIUM_REQUIRED', 'An active 1Fichier paid subscription with API access is required.');
      return end;
    });
    if (expires <= this.state.now()) {
      this.state.accounts.delete(this.accountKey);
      throw this.error('PREMIUM_REQUIRED', 'An active 1Fichier paid subscription with API access is required.');
    }
  }
  async resolve(link) {
    const source = httpUrl(link, { httpsOnly: true });
    if (!source || !['1fichier.com', 'www.1fichier.com'].includes(source.hostname) || source.port) {
      throw this.error('INVALID_SOURCE', 'This is not a supported 1Fichier source URL.');
    }
    const file = await this.call('file/info.cgi', { url: source.href });
    if (file.pass === 1 || file.pass === '1') throw this.error('PASSWORD_REQUIRED', 'Password-protected 1Fichier files are not supported.');
    if (typeof file.filename !== 'string' || !isVideo(file.filename)) throw this.error('UNSUPPORTED_FILE', '1Fichier did not return a directly playable video file.');
    const result = await this.call('download/get_token.cgi', { url: source.href, single: 0, no_ssl: 0, cdn: 0 });
    const target = httpUrl(result.url, { httpsOnly: true });
    if (!target || target.port || !(target.hostname === '1fichier.com' || target.hostname.endsWith('.1fichier.com'))) {
      throw this.error('INVALID_LINK', '1Fichier did not return a safe HTTPS media link.');
    }
    const size = Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : undefined;
    return this.media(target.href, file.filename, size);
  }
}
