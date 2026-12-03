import { lookup as resolveHost } from 'node:dns/promises';
import { Agent, request as httpsRequest } from 'node:https';
import { isDirectOneFichierUrl } from './elysium.js';
import { isPublicAddress } from './metadata-url.js';
import { cancelled, currentContext, currentSignal, waitFor } from './work.js';

const MAX_TIMEOUT_MS = 2500;
const MAX_URL_LENGTH = 8192;

// A probe is advisory: transport failure says nothing about whether a player
// can use the cached URL. Only a received HTTP status is conclusive here.
export async function checkDirectLink(value, { resolver = resolveHost, requestImpl = httpsRequest, timeoutMs = MAX_TIMEOUT_MS } = {}) {
  const caller = currentSignal();
  caller?.throwIfAborted();
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) throw new TypeError('Invalid playback probe timeout');
  const text = value instanceof URL ? value.href : value;
  if (typeof text !== 'string' || text.length > MAX_URL_LENGTH || !isDirectOneFichierUrl(text)) return null;
  const url = new URL(text);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = AbortSignal.any([controller.signal, caller].filter(Boolean));
  const runtime = currentContext().runtime;
  try {
    const probe = async () => {
      let dnsTail = Promise.resolve();
      try {
        return await headStatus(url, { requestImpl, signal, resolver: (...args) => {
          const lookup = Promise.resolve(resolver(...args));
          dnsTail = lookup.then(() => {}, () => {});
          return lookup;
        } });
      } finally {
        // dns.lookup cannot be cancelled. Return the advisory timeout promptly,
        // but retain upstream admission until the actual DNS task settles.
        await dnsTail;
      }
    };
    // This immutable probe owns no addon state. Do not put its DNS-only tail
    // in the request tracker: that would delay playback beyond this timeout.
    // The upstream semaphore still bounds every pending DNS operation.
    const task = runtime ? runtime.upstream.run(probe, signal) : probe();
    const status = await waitFor(task, signal);
    caller?.throwIfAborted();
    return status;
  } catch {
    if (caller?.aborted) throw caller.reason || cancelled();
    return null;
  } finally { clearTimeout(timer); }
}

function headStatus(url, { resolver, requestImpl, signal }) {
  return new Promise(resolve => {
    let settled = false, req, response, agent;
    const finish = (status = null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      response?.destroy();
      req?.destroy();
      agent?.destroy();
      resolve(status);
    };
    const abort = () => finish();
    if (signal.aborted) { finish(); return; }
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve().then(() => settled ? undefined : resolver(url.hostname, { all: true, verbatim: true })).then(addresses => {
      if (settled) return;
      if (!Array.isArray(addresses) || !addresses.length
        || addresses.some(entry => !entry || !isPublicAddress(entry.address, entry.family))) {
        finish(); return;
      }
      const selected = addresses.find(entry => entry.family === 4) || addresses[0];
      // Avoid environment proxies and a second DNS lookup that could point at
      // a different address. Keep normal hostname and TLS certificate checks.
      agent = new Agent({ keepAlive: false, proxyEnv: {} });
      const lookup = (_hostname, options, callback) => {
        if (typeof options === 'function') { callback = options; options = {}; }
        if (options?.all) callback(null, [{ address: selected.address, family: selected.family }]);
        else callback(null, selected.address, selected.family);
      };
      req = requestImpl(url, {
        method: 'HEAD', agent, lookup, family: selected.family,
        autoSelectFamily: false, servername: url.hostname, rejectUnauthorized: true,
        maxHeaderSize: 16384, headers: { Accept: '*/*' },
      }, incoming => {
        response = incoming;
        // Destroying a stream can emit an error later; do not expose its text.
        incoming.on('error', () => finish());
        if (settled) { incoming.destroy(); return; }
        const status = incoming.statusCode;
        // Never follow Location or consume a body, including for HEAD 405.
        finish(Number.isInteger(status) && status >= 100 && status <= 599 ? status : null);
      });
      req.on('error', () => finish());
      req.on('close', () => finish());
      if (settled) req.destroy(); else req.end();
    }).catch(() => finish());
  });
}
