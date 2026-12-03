import { AddonError } from './errors.js';
import { chargeResponseBytes, currentContext, currentSignal, waitFor } from './work.js';

export function createRequester(fetchImpl = globalThis.fetch, timeoutMs = 15000, { accountBackoff, service, apiKey, rateLimitPassthrough = false, isRateLimited } = {}) {
  return async function request(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new AddonError('UPSTREAM_TIMEOUT', 'The upstream service timed out. Try again.', 503)), timeoutMs);
    const signals = [controller.signal, currentSignal(), options.signal].filter(Boolean);
    const signal = AbortSignal.any(signals);
    const runtime = currentContext().runtime;
    const maxBytes = runtime?.maxResponseBytes ?? 2 * 1024 * 1024;
    let requestStarted = false;
    let account;
    const fetchBody = async () => {
      signal.throwIfAborted();
      account?.assertAllowed();
      requestStarted = true;
      const fetching = Promise.resolve(fetchImpl(url, { ...options, redirect: 'manual', signal }));
      // Clean up a late response from an injected/nonstandard fetch as well.
      fetching.then(response => { if (signal.aborted) void response.body?.cancel().catch(() => {}); }, () => {});
      const response = await waitFor(fetching, signal);
      const reader = response.body?.getReader();
      const chunks = [];
      let size = 0;
      try {
        if (account && (response.status === 429 || (response.status === 503 && response.headers.has('retry-after')))) {
          const error = account.limit(response.headers.get('retry-after'));
          if (response.status === 429) error.providerRejected = true;
          if (!rateLimitPassthrough || response.status !== 429) throw error;
        }
        const declared = Number(response.headers.get('content-length'));
        if (declared > maxBytes) throw new AddonError('UPSTREAM_RESPONSE_TOO_LARGE', 'The upstream response exceeded the server limit.', 502);
        if (reader) for (;;) {
          const { value, done } = await waitFor(reader.read(), signal);
          if (done) break;
          size += value.byteLength;
          if (size > maxBytes) throw new AddonError('UPSTREAM_RESPONSE_TOO_LARGE', 'The upstream response exceeded the server limit.', 502);
          chargeResponseBytes(value.byteLength);
          chunks.push(value);
        }
        signal.throwIfAborted();
        const body = reader && ![204, 205, 304].includes(response.status) ? Buffer.concat(chunks, size) : null;
        if (account && isRateLimited && body) {
          let data;
          try { data = JSON.parse(body.toString('utf8')); } catch { /* The provider reports malformed JSON. */ }
          if (isRateLimited(data, response)) {
            const error = account.limit(response.headers.get('retry-after'));
            error.providerRejected = true;
            throw error;
          }
        }
        return new Response(body,
          { status: response.status, statusText: response.statusText, headers: response.headers });
      } finally {
        // Do not wait on a misbehaving stream's cancel callback.
        if (reader) void reader.cancel().catch(() => {});
      }
    };
    try {
      signal.throwIfAborted();
      const registry = accountBackoff || runtime?.accountBackoff;
      if (registry && service && apiKey !== undefined) account = registry.acquire(service, apiKey);
      return await (runtime ? runtime.upstream.run(fetchBody, signal) : fetchBody());
    } catch (error) {
      const source = signal.aborted && signal.reason instanceof AddonError ? signal.reason : error;
      if (source instanceof AddonError) {
        const safe = new AddonError(source.code, source.message, source.status);
        safe.requestStarted = requestStarted;
        if (source.retryAfter) safe.retryAfter = source.retryAfter;
        if (source.providerRejected) safe.providerRejected = true;
        throw safe;
      }
      const timedOut = ['AbortError', 'TimeoutError'].includes(error?.name);
      throw Object.assign(new AddonError(timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREACHABLE',
        timedOut ? 'The upstream service timed out. Try again.' : 'The upstream service could not be reached.', 503), { requestStarted });
    } finally { clearTimeout(timer); account?.release(); }
  };
}

export async function readJson(response, service) {
  if (!response.ok) {
    await response.body?.cancel();
    const status = response.status;
    const code = status === 401 ? 'AUTH_INVALID' : status === 403 ? 'ACCESS_DENIED' : status === 429 ? 'RATE_LIMITED' : 'HTTP_ERROR';
    throw new AddonError(`${service}_${code}`, `${service} returned HTTP ${status}.`, status === 429 ? 503 : 502);
  }
  try { return await response.json(); }
  catch { throw new AddonError(`${service}_INVALID_RESPONSE`, `${service} returned an invalid response.`); }
}

export function httpUrl(value, { httpsOnly = false } = {}) {
  try {
    const url = new URL(value);
    if (!(httpsOnly ? ['https:'] : ['http:', 'https:']).includes(url.protocol) || url.username || url.password) return null;
    return url;
  } catch { return null; }
}
