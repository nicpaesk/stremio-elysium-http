import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ProviderClient } from './common.js';
import { Cache } from '../cache.js';
import { AddonError } from '../errors.js';
import { httpUrl } from '../http.js';
import { isVideo } from '../matching.js';
import { abortableWait, currentContext, currentSignal, runWithContext } from '../work.js';

const BASE = 'https://api.1fichier.com/v1/';
const busy = () => new AddonError('ONEFICHIER_BUSY', '1Fichier is busy handling other requests. Try again shortly.', 503);
const limited = (state, accountKey) => Object.assign(new AddonError('ONEFICHIER_RATE_LIMITED', '1Fichier has temporarily limited API requests. Wait before trying again.', 503), {
  retryAfter: Math.max(1, Math.ceil((Math.max(state.cooldownUntil, state.schedules.get(accountKey)?.cooldownUntil || 0) - state.now()) / 1000)),
});

// Normal pacing is per hashed account. Shared-IP limits are applied only after
// an IP-scoped or ambiguous upstream limit; the interval is local policy.
export class OneFichierState {
  constructor({ now = Date.now, wait = sleep, intervalMs = 2500, maxConcurrent = 8, maxQueued = 64, maxQueuedPerAccount = 4, maxWaitMs = 15000, maxAccounts = 10000 } = {}) {
    for (const [name, value] of Object.entries({ intervalMs, maxConcurrent, maxQueued, maxQueuedPerAccount, maxWaitMs, maxAccounts })) {
      if (!Number.isSafeInteger(value) || value < (name === 'intervalMs' ? 0 : 1)) throw new TypeError(`Invalid 1Fichier scheduling option: ${name}`);
    }
    Object.assign(this, { now, wait, intervalMs, maxConcurrent, maxQueued, maxQueuedPerAccount, maxWaitMs, maxAccounts });
    this.accounts = new Cache(10 * 60 * 1000, maxAccounts, now);
    this.schedules = new Map();
    this.nextPruneAt = 0;
    this.queue = [];
    this.active = 0;
    this.draining = false;
    this.cooldownUntil = 0;
  }
  cooldown(retryAfter, flood = false, accountKey) {
    const floor = flood ? 10 * 60 * 1000 : 30 * 1000;
    const seconds = Number(retryAfter);
    const parsed = retryAfter && !Number.isFinite(seconds) ? Date.parse(retryAfter) - this.now() : seconds * 1000;
    const duration = Math.max(floor, Math.min(Number.isFinite(parsed) ? parsed : 0, 60 * 60 * 1000));
    const target = accountKey === undefined ? this : this.schedules.get(accountKey);
    // Unknown account scope is handled conservatively as a shared limit.
    const state = target || this;
    state.cooldownUntil = Math.max(state.cooldownUntil, this.now() + duration);
    this.drain();
  }
  prune() {
    const now = this.now();
    if (now < this.nextPruneAt) return;
    this.nextPruneAt = Infinity;
    for (const [key, account] of this.schedules) {
      if (account.running || account.queued) continue;
      const idleAt = Math.max(account.nextAt, account.cooldownUntil);
      if (idleAt <= now) this.schedules.delete(key);
      else this.nextPruneAt = Math.min(this.nextPruneAt, idleAt);
    }
  }
  noteIdle(account) {
    if (!account.running && !account.queued) this.nextPruneAt = Math.min(this.nextPruneAt, Math.max(account.nextAt, account.cooldownUntil));
  }
  run(accountKey, operation, { signal = currentSignal() } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.cooldownUntil > this.now()) return Promise.reject(limited(this, accountKey));
    if (this.queue.length >= this.maxQueued) return Promise.reject(busy());
    let account = this.schedules.get(accountKey);
    if (!account) {
      // Filling the bounded map is O(1) per account. At capacity, a failed
      // admission need not scan again until an account can become evictable.
      if (this.schedules.size >= this.maxAccounts) this.prune();
      if (this.schedules.size >= this.maxAccounts) return Promise.reject(busy());
      account = { running: false, queued: 0, nextAt: 0, cooldownUntil: 0 };
      this.schedules.set(accountKey, account);
    }
    if (account.cooldownUntil > this.now()) return Promise.reject(limited(this, accountKey));
    if (account.queued >= this.maxQueuedPerAccount) return Promise.reject(busy());
    const context = currentContext();
    return new Promise((resolve, reject) => {
      const task = { accountKey, account, operation, context, signal, resolve, reject, deadline: this.now() + this.maxWaitMs, started: false, settled: false, waiting: false, waitController: new AbortController() };
      task.onAbort = () => { this.remove(task, signal.reason); this.drain(); };
      task.timer = setTimeout(() => { this.remove(task, busy()); this.drain(); }, this.maxWaitMs);
      signal?.addEventListener('abort', task.onAbort, { once: true });
      account.queued++;
      this.queue.push(task);
      this.drain();
    });
  }
  remove(task, error) {
    if (task.started || task.settled) return;
    task.settled = true;
    this.queue = this.queue.filter(item => item !== task);
    task.account.queued--;
    this.noteIdle(task.account);
    clearTimeout(task.timer);
    task.signal?.removeEventListener('abort', task.onAbort);
    task.waitController.abort(error);
    task.reject(error);
  }
  drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      const seen = new Set();
      for (const task of [...this.queue]) {
        const account = task.account;
        if (task.signal?.aborted) { this.remove(task, task.signal.reason); continue; }
        if (this.cooldownUntil > this.now() || account.cooldownUntil > this.now()) { this.remove(task, limited(this, task.accountKey)); continue; }
        if (this.now() >= task.deadline) { this.remove(task, busy()); continue; }
        if (seen.has(task.accountKey)) continue;
        seen.add(task.accountKey);
        if (account.running || task.waiting) continue;
        const delay = Math.max(0, account.nextAt - this.now());
        if (this.now() + delay >= task.deadline) { this.remove(task, busy()); seen.delete(task.accountKey); continue; }
        if (delay) {
          task.waiting = true;
          const signal = task.signal ? AbortSignal.any([task.signal, task.waitController.signal]) : task.waitController.signal;
          void abortableWait(delay, this.wait, signal).then(() => {
            task.waiting = false;
            this.drain();
          }, error => { this.remove(task, error); this.drain(); });
          continue;
        }
        if (this.active >= this.maxConcurrent) continue;
        this.queue = this.queue.filter(item => item !== task);
        account.queued--;
        task.started = true;
        clearTimeout(task.timer);
        task.signal?.removeEventListener('abort', task.onAbort);
        account.running = true;
        account.nextAt = this.now() + this.intervalMs;
        this.active++;
        // The task may have been queued by a different request than the one
        // releasing a slot. Preserve its own cancellation/deadline context.
        void Promise.resolve().then(() => {
          task.signal?.throwIfAborted();
          return runWithContext({ ...task.context, signal: task.signal }, task.operation);
        }).finally(() => {
            task.settled = true;
            account.running = false;
            this.noteIdle(account);
            this.active--;
            this.drain();
          }).then(task.resolve, task.reject);
      }
    } finally { this.draining = false; }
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
    return this.state.run(this.accountKey, async () => {
      const response = await this.request(new URL(path, BASE), {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
      });
      let data;
      try { data = await response.json(); } catch { data = null; }
      // Classify known errors without reflecting raw messages, URLs or keys.
      const message = typeof data?.message === 'string' ? data.message : '';
      const userLocked = /\bUser Locked\b/i.test(message);
      const ipLocked = /\bIP Locked\b/i.test(message);
      const flood = /flood detected/i.test(message) || userLocked || ipLocked;
      if (response.status === 429 || flood) {
        this.state.cooldown(response.headers.get('retry-after'), flood, userLocked && !ipLocked ? this.accountKey : undefined);
        throw limited(this.state, this.accountKey);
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
