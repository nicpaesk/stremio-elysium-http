import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createAddon, cachedPlayback } from './addon.js';
import { loadConfig } from './config.js';
import { publicError } from './errors.js';
import { createHostedServer } from './hosted-server.js';
import { createRuntime } from './runtime.js';
import { configuredProvider } from './providers/index.js';

function tokenMatches(actual, expected) {
  const a = Buffer.from(actual || '');
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createServer(config, options = {}) {
  return config.mode === 'multi' ? createHostedServer(config, options) : createSingleServer(config, options);
}

function createSingleServer(config, { addon, logger = console, runtime = createRuntime(config) } = {}) {
  const selectedProvider = configuredProvider(config).id;
  addon ||= createAddon(config, { cacheBudget: runtime.cacheBudget, publicMetadataCache: runtime.publicMetadataCache,
    lookupCache: runtime.lookupCache,
    playbackLinkCache: runtime.playbackLinkCache,
    accountBackoff: runtime.accountBackoff, jobRegistry: runtime.jobRegistry, state: runtime.oneFichierState });
  return http.createServer({ requestTimeout: 60000, headersTimeout: 10000, maxHeaderSize: 16384 }, async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status, data) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(data));
    };
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (!['GET', 'HEAD'].includes(req.method)) { res.setHeader('Allow', 'GET, HEAD, OPTIONS'); return send(405, { error: 'Method not allowed' }); }
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/health') return send(200, { status: 'ok' });
      if (url.pathname === '/api/site') return send(200, { mode: 'single' });
      if (url.pathname === '/') return send(200, { name: 'Elysium HTTP', installation: 'Use /<ADDON_TOKEN>/manifest.json as the Stremio add-on URL.' });
      const parts = url.pathname.split('/').slice(1).map(decodeURIComponent);
      if (!tokenMatches(parts.shift(), config.addonToken)) return send(404, { error: 'Not found' });
      if (parts.length === 1 && parts[0] === 'manifest.json') return send(200, addon.manifest);
      if (parts.length === 3 && parts[0] === 'stream' && parts[2].endsWith('.json')) {
        if (req.method === 'HEAD') return send(200, {});
        return send(200, await runtime.run(req, res, 'search', () => addon.streams(parts[1], parts[2].slice(0, -5)), 'single'));
      }
      const legacyPlay = parts.length === 2 && parts[0] === 'play';
      const namedPlay = parts.length === 3 && parts[0] === 'play';
      const providerId = legacyPlay ? 'alldebrid' : parts[1];
      const releaseId = legacyPlay ? parts[1] : parts[2];
      if ((legacyPlay || namedPlay) && /^[1-9]\d{0,14}$/.test(releaseId)) {
        if (providerId !== selectedProvider) return send(404, { error: 'Provider changed; refresh the stream list.' });
        // A preflight HEAD must not consume an Elysium download or provider unlock.
        if (req.method === 'HEAD') { res.writeHead(200); return res.end(); }
        const cached = cachedPlayback(config, runtime, releaseId);
        if (cached !== undefined) { res.writeHead(302, { Location: cached }); return res.end(); }
        const target = await runtime.run(req, res, 'play', () => addon.play(releaseId, providerId), 'single');
        if (res.destroyed) return;
        res.writeHead(302, { Location: target });
        return res.end();
      }
      return send(404, { error: 'Not found' });
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (error instanceof URIError) return send(400, { error: 'Malformed URL' });
      const safe = publicError(error);
      logger.error(`[addon] ${safe.code}`); // No request URLs, upstream messages, API keys, or signed links.
      if (safe.status === 503) res.setHeader('Retry-After', String(safe.retryAfter || 10));
      return send(safe.status, { streams: [], error: { code: safe.code, message: safe.message }, cacheMaxAge: 0 });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.umask(0o077);
    const config = loadConfig();
    const server = createServer(config);
    server.listen(config.port, config.host, () => console.log(`Elysium HTTP listening on port ${config.port} in ${config.mode} mode. See README for setup.`));
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
