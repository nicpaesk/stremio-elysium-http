import { createHash } from 'node:crypto';
import { Cache } from './cache.js';
import { AddonError } from './errors.js';
import { isDirectOneFichierUrl } from './elysium.js';
import { checkDirectLink } from './playback-probe.js';
import { currentSignal, shareWork, waitFor } from './work.js';

const busy = () => new AddonError('PLAYBACK_CACHE_BUSY', 'Too many playback links are being checked. Try again shortly.', 503);

/** Retain direct links until confirmed unavailable, subject to memory limits. */
export class PlaybackLinkCache {
  #cache;
  #pending = new Map();
  #scopes = new Map();
  #entryScopes = new Map();

  constructor({ maxEntries = 10000, maxPending = 1000, budget, now = Date.now, checkIntervalMs = 60000, checkLink = checkDirectLink } = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 0
      || !Number.isSafeInteger(maxPending) || maxPending < 1
      || !Number.isSafeInteger(checkIntervalMs) || checkIntervalMs < 0
      || typeof now !== 'function' || typeof checkLink !== 'function') {
      throw new TypeError('Invalid playback cache settings');
    }
    this.maxPending = maxPending;
    this.now = now;
    this.checkIntervalMs = checkIntervalMs;
    this.checkLink = checkLink;
    this.#cache = new Cache(Infinity, maxEntries, now, { budget, onEvict: (_value, key) => {
      const state = this.#entryScopes.get(key);
      if (!state) return;
      this.#entryScopes.delete(key);
      state.entries.delete(key);
      this.#pruneScope(state);
    } });
  }

  #scopeKey(scope) {
    return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  }

  #entryKey(scope, id) {
    return createHash('sha256').update(JSON.stringify([scope, String(id)])).digest('hex');
  }

  #pruneScope(state) {
    if (!state.entries.size && !state.work.size && this.#scopes.get(state.key) === state) this.#scopes.delete(state.key);
  }

  peek(scope, id) {
    if (currentSignal()?.aborted || !this.#scopes.has(this.#scopeKey(scope))) return undefined;
    const cached = this.#cache.get(this.#entryKey(scope, id));
    return cached && this.now() - cached.checkedAt < this.checkIntervalMs ? cached.url : undefined;
  }

  async load(scope, id, factory, { producerScope = scope } = {}) {
    currentSignal()?.throwIfAborted();
    const scopeKey = this.#scopeKey(scope), key = this.#entryKey(scope, id);
    // Completed Elysium links are independent of the optional provider. A
    // pending factory is not: before resolving the source it may still need
    // that provider/account. Do not join a previous account's producer.
    const workKey = this.#entryKey(producerScope, id);
    let state = this.#scopes.get(scopeKey);
    let pendingKey = state?.work.get(workKey);
    if (!pendingKey && this.#pending.size >= this.maxPending) throw busy();
    if (!state) {
      state = { key: scopeKey, entries: new Set(), work: new Map() };
      this.#scopes.set(scopeKey, state);
    }
    if (!pendingKey) {
      // Object identity separates new work after invalidation. Detached work
      // stays in #pending until it settles, so clearing cannot evade its bound.
      pendingKey = {};
      state.work.set(workKey, pendingKey);
    }
    const current = () => this.#scopes.get(scopeKey) === state;
    return shareWork(this.#pending, pendingKey, async () => {
      try {
        currentSignal()?.throwIfAborted();
        const cached = current() ? this.#cache.get(key) : undefined;
        if (cached) {
          if (this.now() - cached.checkedAt < this.checkIntervalMs) return cached.url;
          let status;
          try { status = await waitFor(this.checkLink(cached.url)); }
          catch (error) {
            currentSignal()?.throwIfAborted();
            // A timeout, unsupported HEAD, or other inconclusive check must not
            // turn into an extra Elysium download generation.
            status = null;
          } finally {
            if (!currentSignal()?.aborted && current() && this.#cache.get(key) === cached) {
              cached.checkedAt = this.now();
            }
          }
          currentSignal()?.throwIfAborted();
          if (status !== 404 && status !== 410) return cached.url;
          if (current() && this.#cache.get(key) === cached) this.#cache.delete(key);
        }

        // A scope can be cleared while an advisory HEAD is outstanding. Do
        // not let that obsolete check start a new resolution after the clear.
        if (!current()) throw new AddonError('PROFILE_CHANGED', 'This configuration changed. Reload it and try again.', 409);
        const result = await factory();
        currentSignal()?.throwIfAborted();
        if (!result || typeof result.url !== 'string') {
          throw new AddonError('INVALID_PLAYBACK_URL', 'The playback link could not be resolved.', 502);
        }
        if (current() && result.direct === true && isDirectOneFichierUrl(result.url)) {
          this.#cache.set(key, { url: result.url, checkedAt: this.now() });
          if (this.#cache.entries.has(key)) {
            state.entries.add(key);
            this.#entryScopes.set(key, state);
          }
        }
        return result.url;
      } finally {
        if (state.work.get(workKey) === pendingKey) state.work.delete(workKey);
        this.#pruneScope(state);
      }
    });
  }

  clearScope(scope) {
    const scopeKey = this.#scopeKey(scope), state = this.#scopes.get(scopeKey);
    if (!state) return;
    this.#scopes.delete(scopeKey);
    for (const key of state.entries) this.#cache.delete(key);
  }

  clear() {
    this.#scopes.clear();
    this.#cache.clear();
  }
}
