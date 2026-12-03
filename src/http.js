import { AddonError } from './errors.js';

export function createRequester(fetchImpl = globalThis.fetch, timeoutMs = 15000) {
  return async function request(url, options = {}) {
    try {
      return await fetchImpl(url, {
        ...options,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = ['AbortError', 'TimeoutError'].includes(error?.name);
      throw new AddonError(timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREACHABLE',
        timedOut ? 'The upstream service timed out. Try again.' : 'The upstream service could not be reached.', 503);
    }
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
