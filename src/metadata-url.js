import { lookup as resolveHost } from 'node:dns/promises';
import { Agent, request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { AddonError } from './errors.js';
import { chargeResponseBytes, currentContext, currentSignal, runWithContext } from './work.js';

const MAX_URL_LENGTH = 4096;
const MAX_REQUEST_URL_LENGTH = 8192;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15000;

function invalidUrl() {
  return new AddonError('AIOMETADATA_INVALID_URL',
    'Enter a public HTTPS AIOMetadata manifest URL without a query string or fragment.', 400);
}

function parsePublicUrl(value, manifest = false, maxLength = MAX_URL_LENGTH) {
  if (typeof value !== 'string' || value.length > maxLength) throw invalidUrl();
  const text = value.trim();
  if (!/^https:\/\//i.test(text) || /[\s\u0000-\u001f\u007f\\?#]/u.test(text)
    || text.slice(text.indexOf('://') + 3).split('/')[0].includes('@')) throw invalidUrl();
  let url;
  try { url = new URL(text); } catch { throw invalidUrl(); }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash
    || isIP(hostname) || hostname.includes(':') || hostname.length > 253
    || !hostname.includes('.') || /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|test|invalid|example|onion|arpa|alt)$/.test(hostname)
    || hostname.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    || (manifest && !url.pathname.endsWith('/manifest.json'))) throw invalidUrl();
  url.hostname = hostname;
  if (url.href.length > maxLength) throw invalidUrl();
  return url;
}

export function normalizeAiometadataUrl(value) {
  if (value === undefined) return '';
  if (typeof value !== 'string') throw invalidUrl();
  if (!value.trim() && value.length <= MAX_URL_LENGTH) return '';
  return parsePublicUrl(value, true).href;
}

function ipv4Number(address) {
  return address.split('.').reduce((result, part) => result * 256 + Number(part), 0);
}

function inIpv4Range(value, prefix, bits) {
  const divisor = 2 ** (32 - bits);
  return Math.floor(value / divisor) === Math.floor(prefix / divisor);
}

const blockedIpv4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([prefix, bits]) => [ipv4Number(prefix), bits]);

function ipv6Number(address) {
  const normalized = address.replace(/\d+\.\d+\.\d+\.\d+$/, tail => {
    const number = ipv4Number(tail);
    return `${Math.floor(number / 65536).toString(16)}:${(number % 65536).toString(16)}`;
  });
  const [left, right] = normalized.split('::');
  const start = left ? left.split(':') : [];
  const end = right ? right.split(':') : [];
  const words = right === undefined ? start : [...start, ...Array(8 - start.length - end.length).fill('0'), ...end];
  return words.reduce((number, word) => (number << 16n) + BigInt(`0x${word}`), 0n);
}

function inIpv6Range(value, prefix, bits) {
  const shift = BigInt(128 - bits);
  return value >> shift === ipv6Number(prefix) >> shift;
}

export function isPublicAddress(address, family) {
  if (typeof address !== 'string' || address.includes('%') || isIP(address) !== family) return false;
  if (family === 4) return !blockedIpv4.some(([prefix, bits]) => inIpv4Range(ipv4Number(address), prefix, bits));
  if (family !== 6) return false;
  const number = ipv6Number(address);
  // Only global-unicast IPv6; also exclude special-purpose, documentation and
  // transition ranges (including 6to4, which can embed a private IPv4 address).
  return inIpv6Range(number, '2000::', 3)
    && ![['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]
      .some(([prefix, bits]) => inIpv6Range(number, prefix, bits));
}

function upstreamError(code = 'UNREACHABLE', status = 502) {
  const messages = {
    UNREACHABLE: 'The AIOMetadata service could not be reached.',
    UNSAFE_ADDRESS: 'The AIOMetadata service must resolve only to public internet addresses.',
    TIMEOUT: 'The AIOMetadata service timed out. Try again.',
    REDIRECT: 'The AIOMetadata service returned a redirect. Use its final HTTPS manifest URL.',
    HTTP_ERROR: 'The AIOMetadata service returned an unsuccessful response.',
    INVALID_RESPONSE: 'The AIOMetadata service returned an invalid response.',
    RESPONSE_TOO_LARGE: 'The AIOMetadata response was too large.',
  };
  return new AddonError(`AIOMETADATA_${code}`, messages[code], status);
}

/**
 * Fetch a public HTTPS metadata endpoint directly, without redirects or proxies.
 * resolver(host, { all: true, verbatim: true }) must return {address,family}[].
 * requestImpl(url, options, onResponse) follows node:https.request's contract.
 * These dependencies and smaller timeoutMs/maxBytes limits are injectable for
 * tests. The deadline covers DNS, connection, and the complete response body.
 */
export async function requestMetadataJson(value, options = {}) {
  const context = currentContext();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(upstreamError('TIMEOUT', 503)), options.timeoutMs ?? TIMEOUT_MS);
  const signal = AbortSignal.any([controller.signal, currentSignal()].filter(Boolean));
  const run = () => runWithContext({ ...context, signal }, () => requestMetadataBody(value, {
    ...options, maxBytes: Math.min(options.maxBytes ?? MAX_BODY_BYTES, context.runtime?.maxResponseBytes ?? MAX_BODY_BYTES),
  }));
  try { return await (context.runtime ? context.runtime.upstream.run(run, signal) : run()); }
  finally { clearTimeout(timer); }
}

async function requestMetadataBody(value, {
  resolver = resolveHost,
  requestImpl = httpsRequest,
  timeoutMs = TIMEOUT_MS,
  maxBytes = MAX_BODY_BYTES,
} = {}) {
  // Metadata IDs extend the configured manifest path, so the derived request
  // can legitimately be longer than the 4096-character configuration limit.
  const url = parsePublicUrl(value instanceof URL ? value.href : value, false, MAX_REQUEST_URL_LENGTH);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > TIMEOUT_MS
    || !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_BODY_BYTES) {
    throw new TypeError('Invalid metadata request limits.');
  }
  return new Promise((resolve, reject) => {
    let settled = false, req, response, agent;
    const signal = currentSignal();
    const abort = () => finish(signal.reason || upstreamError('TIMEOUT', 503));
    const finish = (error, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) { response?.destroy(); req?.destroy(); }
      agent?.destroy();
      if (error) reject(error); else resolve(data);
    };
    const timer = setTimeout(() => finish(upstreamError('TIMEOUT', 503)), timeoutMs);
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    (async () => {
      let addresses;
      try { addresses = await resolver(url.hostname, { all: true, verbatim: true }); }
      catch { finish(upstreamError('UNREACHABLE', 503)); return; }
      if (settled) return;
      if (!Array.isArray(addresses) || !addresses.length
        || addresses.some(entry => !entry || !isPublicAddress(entry.address, entry.family))) {
        finish(upstreamError('UNSAFE_ADDRESS')); return;
      }
      const selected = addresses.find(entry => entry.family === 4) || addresses[0];
      // An independent Agent with an empty proxy environment avoids Node's
      // --use-env-proxy/globalAgent path bypassing our validated DNS lookup.
      // This intentionally needs direct HTTPS egress: a deployment requiring
      // HTTP(S)_PROXY cannot use this fetcher without a separately vetted proxy
      // design. Do not silently fall back to a proxy that re-resolves the host.
      agent = new Agent({ keepAlive: false, proxyEnv: {} });
      const lookup = (_hostname, options, callback) => {
        if (typeof options === 'function') { callback = options; options = {}; }
        if (options?.all) callback(null, [{ address: selected.address, family: selected.family }]);
        else callback(null, selected.address, selected.family);
      };
      try {
        req = requestImpl(url, {
          method: 'GET', agent, lookup, family: selected.family,
          autoSelectFamily: false, servername: url.hostname, rejectUnauthorized: true,
          headers: { Accept: 'application/json', 'Accept-Encoding': 'identity' },
        }, incoming => {
          response = incoming;
          if (settled) { incoming.destroy(); return; }
          // Keep an error listener even when rejecting/destroying the stream.
          incoming.on('error', () => finish(upstreamError()));
          incoming.on('aborted', () => finish(upstreamError()));
          const status = incoming.statusCode;
          if (status >= 300 && status < 400) { finish(upstreamError('REDIRECT')); return; }
          if (!(status >= 200 && status < 300)) { finish(upstreamError('HTTP_ERROR')); return; }
          const declared = incoming.headers['content-length'];
          if (declared !== undefined && (!/^\d+$/.test(String(declared)) || Number(declared) > maxBytes)) {
            finish(upstreamError('RESPONSE_TOO_LARGE')); return;
          }
          const chunks = [];
          let bytes = 0;
          incoming.on('data', chunk => {
            if (settled) return;
            bytes += chunk.length;
            if (bytes > maxBytes) { finish(upstreamError('RESPONSE_TOO_LARGE')); return; }
            try { chargeResponseBytes(chunk.length); } catch (error) { finish(error); return; }
            chunks.push(chunk);
          });
          incoming.on('end', () => {
            if (settled) return;
            try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
            catch { finish(upstreamError('INVALID_RESPONSE')); }
          });
        });
        req.on('error', () => finish(upstreamError('UNREACHABLE', 503)));
        if (settled) req.destroy(); else req.end();
      } catch { finish(upstreamError('UNREACHABLE', 503)); }
    })().catch(() => finish(upstreamError('UNREACHABLE', 503)));
  });
}
