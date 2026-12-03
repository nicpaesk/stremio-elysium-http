import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createAddon, manifest } from './addon.js';
import { Cache } from './cache.js';
import { AddonError, publicError } from './errors.js';
import { Elysium } from './elysium.js';
import { createProvider } from './providers/index.js';
import { ProfileStore, validateProfile, publicProfile } from './profiles.js';
import { RateLimit, clientAddress } from './limits.js';

const assets = new Map([
  ['/', ['configure.html', 'text/html; charset=utf-8']],
  ['/configure', ['configure.html', 'text/html; charset=utf-8']],
  ['/assets/configure.css', ['configure.css', 'text/css; charset=utf-8']],
  ['/assets/configure.js', ['configure.js', 'text/javascript; charset=utf-8']],
]);

function readBody(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw new AddonError('CONTENT_TYPE', 'Send JSON configuration data.', 415);
  if (Number(req.headers['content-length']) > 16384) { req.resume(); throw new AddonError('BODY_TOO_LARGE', 'Configuration is too large.', 413); }
  return new Promise((resolve, reject) => {
    let length = 0, failed = false;
    const chunks = [];
    req.on('data', chunk => {
      if (failed) return;
      length += chunk.length;
      if (length > 16384) { failed = true; chunks.length = 0; reject(new AddonError('BODY_TOO_LARGE', 'Configuration is too large.', 413)); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new AddonError('INVALID_JSON', 'The configuration could not be read.', 400)); }
    });
    req.on('error', () => reject(new AddonError('REQUEST_FAILED', 'The request could not be read.', 400)));
  });
}

export function createHostedServer(config, options = {}) {
  const { logger = console, addonFactory = createAddon } = options;
  const store = options.store || new ProfileStore(config);
  const verifyProfile = options.verifyProfile || (async settings => {
    await new Elysium(settings.elysiumKey).get('me');
    await createProvider(settings).checkAccount();
  });
  const cache = new Cache(30 * 60 * 1000, 100);
  const createLimit = new RateLimit(10, 10 * 60 * 1000);
  const manageLimit = new RateLimit(60, 10 * 60 * 1000);
  const requestLimit = new RateLimit(240, 60 * 1000);
  const loadedAssets = new Map([...assets].map(([route, [file, type]]) => [route, { type, body: readFileSync(new URL(`../public/${file}`, import.meta.url)) }]));
  let verifying = 0;
  async function check(settings) {
    if (verifying >= 20) throw new AddonError('SERVER_BUSY', 'The server is busy checking accounts. Try again shortly.', 503);
    verifying++;
    try { await verifyProfile(settings); } finally { verifying--; }
  }
  function links(profile) {
    const manifestUrl = `${config.publicBaseUrl}/${profile.installToken}/manifest.json`;
    return { manifestUrl, installUrl: manifestUrl.replace(/^https?:\/\//, 'stremio://'),
      ...(profile.managementToken ? { managementUrl: `${config.publicBaseUrl}/configure#manage=${profile.managementToken}` } : {}),
      settings: publicProfile(profile.settings) };
  }
  const server = http.createServer({ requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 16384 }, async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    const send = (status, data) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(data));
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      const isApi = url.pathname.startsWith('/api/');
      if (!isApi) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
      }
      if (req.method === 'OPTIONS' && !isApi) { res.writeHead(204); return res.end(); }
      if (req.method === 'GET' && url.pathname === '/api/site') return send(200, { mode: 'multi' });
      if (isApi) {
        if (!['POST', 'PATCH', 'DELETE'].includes(req.method)) return send(405, { error: { message: 'Method not allowed.' } });
        // JSON + exact browser Origin prevents cross-site form submission and DNS rebinding.
        if (req.headers.origin !== config.publicBaseUrl) throw new AddonError('ORIGIN_DENIED', 'Open the configuration page at the configured public address.', 403);
        const address = clientAddress(req, config.trustedProxyHops);
        manageLimit.take(address);
        if (url.pathname === '/api/profiles' && req.method === 'POST') createLimit.take(address);
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AddonError('INVALID_CONFIG', 'Enter configuration details.', 400);
        if (url.pathname === '/api/profiles' && req.method === 'POST') {
          const settings = validateProfile(body);
          await check(settings);
          return send(201, links(store.create(settings)));
        }
        if (url.pathname === '/api/profiles/read' && req.method === 'POST') {
          const profile = store.getByManagement(body.managementToken);
          return send(200, links(profile));
        }
        if (url.pathname === '/api/profiles' && req.method === 'PATCH') {
          const previous = store.getByManagement(body.managementToken);
          const settings = validateProfile(body, previous.settings);
          await check(settings);
          const profile = store.update(body.managementToken, previous.id, settings);
          cache.delete(previous.id);
          return send(200, links(profile));
        }
        if (url.pathname === '/api/profiles' && req.method === 'DELETE') {
          cache.delete(store.remove(body.managementToken));
          return send(200, { deleted: true });
        }
        return send(404, { error: { message: 'Not found.' } });
      }
      if (!['GET', 'HEAD'].includes(req.method)) { res.setHeader('Allow', 'GET, HEAD, OPTIONS'); return send(405, { error: 'Method not allowed' }); }
      if (url.pathname === '/health') return send(200, { status: 'ok' });
      const asset = loadedAssets.get(url.pathname);
      if (asset) {
        res.writeHead(200, { 'Content-Type': asset.type });
        return res.end(req.method === 'HEAD' ? undefined : asset.body);
      }
      if (url.pathname === '/manifest.json') {
        return send(200, { ...manifest, description: 'Configure your own Elysium and debrid accounts to install.',
          behaviorHints: { ...manifest.behaviorHints, configurable: true, configurationRequired: true } });
      }
      const parts = url.pathname.split('/').slice(1).map(decodeURIComponent);
      const installToken = parts.shift();
      // Check the route before touching the database or instantiating an add-on.
      const manifestRoute = parts.length === 1 && parts[0] === 'manifest.json';
      const streamRoute = parts.length === 3 && parts[0] === 'stream' && parts[2].endsWith('.json');
      const playRoute = parts.length === 3 && parts[0] === 'play' && /^[1-9]\d{0,14}$/.test(parts[2]);
      if (!manifestRoute && !streamRoute && !playRoute) return send(404, { error: 'Not found' });
      requestLimit.take(clientAddress(req, config.trustedProxyHops));
      const profile = store.getByInstall(installToken);
      let addon = cache.get(profile.id);
      if (!addon) {
        addon = addonFactory({ ...profile.settings, publicBaseUrl: config.publicBaseUrl, addonToken: installToken });
        cache.set(profile.id, addon);
      }
      if (manifestRoute) return send(200, { ...addon.manifest, behaviorHints: { ...addon.manifest.behaviorHints, configurable: false, configurationRequired: false } });
      if (streamRoute) return send(200, req.method === 'HEAD' ? {} : await addon.streams(parts[1], parts[2].slice(0, -5)));
      if (parts[1] !== profile.settings.debridProvider) throw new AddonError('PROVIDER_CHANGED', 'Refresh the stream list for the configured provider.', 404);
      if (req.method === 'HEAD') { res.writeHead(200); return res.end(); }
      const location = await addon.play(parts[2], parts[1]);
      // A revoked profile cannot issue a new redirect after an in-flight resolve.
      store.getByInstall(installToken);
      res.writeHead(302, { Location: location });
      return res.end();
    } catch (error) {
      if (error instanceof URIError) return send(400, { error: { code: 'INVALID_URL', message: 'Malformed URL.' } });
      const safe = publicError(error);
      if (safe.status >= 500) logger.error(`[addon] ${safe.code}`);
      if ([429, 503].includes(safe.status)) res.setHeader('Retry-After', safe.status === 429 ? '60' : '10');
      return send(safe.status, { streams: [], error: { code: safe.code, message: safe.message }, cacheMaxAge: 0 });
    }
  });
  if (!options.store) server.on('close', () => store.close());
  return server;
}
