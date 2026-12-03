import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createAddon, manifest, cachedPlayback } from './addon.js';
import { clearProfileCaches } from './cache-scopes.js';
import { normalizeCacheTtl } from './cache-settings.js';
import { AddonError, publicError } from './errors.js';
import { Elysium } from './elysium.js';
import { verifyMetadataManifest } from './metadata.js';
import { createProvider } from './providers/index.js';
import { ProfileStore, validateProfile, publicProfile, sameProfileSettings } from './profiles.js';
import { hashPassword, verifyPassword, validatePassword } from './passwords.js';
import { RateLimit, clientAddress } from './limits.js';
import { createRuntime } from './runtime.js';
import { ProfilePool } from './profile-pool.js';
import { WorkTracker, currentContext, runWithContext } from './work.js';

const assets = new Map([
  ['/', ['configure.html', 'text/html; charset=utf-8']],
  ['/configure', ['configure.html', 'text/html; charset=utf-8']],
  ['/assets/configure.css', ['configure.css', 'text/css; charset=utf-8']],
  ['/assets/configure.js', ['configure.js', 'text/javascript; charset=utf-8']],
  ['/assets/logos/alldebrid.svg', ['logos/alldebrid.svg', 'image/svg+xml']],
  ['/assets/logos/realdebrid.svg', ['logos/realdebrid.svg', 'image/svg+xml']],
  ['/assets/logos/debridlink.svg', ['logos/debridlink.svg', 'image/svg+xml']],
  ['/assets/logos/premiumize.svg', ['logos/premiumize.svg', 'image/svg+xml']],
  ['/assets/logos/onefichier.svg', ['logos/onefichier.svg', 'image/svg+xml']],
]);
const unauthorized = () => new AddonError('UNAUTHORIZED', 'Sign in with the configuration UUID and password.', 401);
const changed = () => new AddonError('PROFILE_CHANGED', 'This configuration changed. Reload it and try again.', 409);
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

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
function rememberChoice(body) {
  if (body.remember !== undefined && typeof body.remember !== 'boolean') throw new AddonError('INVALID_CONFIG', 'Choose whether to remember this browser.', 400);
  return body.remember === true;
}
function expectedRevision(body) {
  if (!Number.isSafeInteger(body.revision) || body.revision < 1) throw changed();
  return body.revision;
}

export function createHostedServer(config, options = {}) {
  const { logger = console, addonFactory = createAddon } = options;
  const runtime = options.runtime || createRuntime(config);
  const store = options.store || new ProfileStore({ ...config, cacheBudget: runtime.cacheBudget });
  const sharedOptions = {
    cacheBudget: runtime.cacheBudget, jobRegistry: runtime.jobRegistry, state: runtime.oneFichierState,
    ...(runtime.playbackLinkCache ? { playbackLinkCache: runtime.playbackLinkCache } : {}),
    ...(runtime.lookupCache ? { lookupCache: runtime.lookupCache } : {}),
    ...(runtime.publicMetadataCache ? { publicMetadataCache: runtime.publicMetadataCache } : {}),
    ...(runtime.accountBackoff ? { accountBackoff: runtime.accountBackoff } : {}),
  };
  const verifyProfile = options.verifyProfile || (async (settings, changed) => {
    if (changed.elysium) await new Elysium(settings.elysiumKey, { accountBackoff: runtime.accountBackoff }).get('me');
    if (changed.provider) await createProvider(settings, sharedOptions)?.checkAccount();
    if (changed.metadata) await verifyMetadataManifest(settings.aiometadataUrl);
  });
  const pool = new ProfilePool({
    maxIdle: config.profileCacheMaxEntries ?? 100,
    maxActive: (runtime.work?.maxConcurrent ?? config.workMaxConcurrent ?? 64) + (runtime.work?.maxQueued ?? config.workMaxQueued ?? 256),
    now: options.now || Date.now,
  });
  const cacheKey = profile => `${profile.uuid}:${profile.revision}`;
  const idleTtl = profile => Math.max(1800, ...Object.values(normalizeCacheTtl(profile.settings.cacheTtl))) * 1000;
  const addonConfig = (profile, installToken = profile.installToken) => ({ ...profile.settings,
    publicBaseUrl: config.publicBaseUrl, addonToken: installToken });
  const makeAddon = (profile, installToken) => addonFactory(addonConfig(profile, installToken), sharedOptions);
  async function useAddon(profile, installToken, operation) {
    const lease = pool.acquire(cacheKey(profile), () => makeAddon(profile, installToken), idleTtl(profile));
    const taskTracker = new WorkTracker();
    try { return await runWithContext({ ...currentContext(), taskTracker,
      assertCurrent: () => stillCurrent(profile, installToken) }, () => operation(lease.value)); }
    finally {
      // The caller can stop waiting before a shared factory or detached provider
      // transaction finishes. Keep its instance and work slot until that tail ends.
      try { await taskTracker.whenIdle(); } finally { lease.release(); }
    }
  }
  const limitOptions = { now: options.now || Date.now };
  const profileLimitOptions = { ...limitOptions, maxKeys: Math.max(10000, config.maxProfiles ?? 10000) };
  const createLimit = new RateLimit(10, 10 * 60 * 1000, limitOptions);
  const manageLimit = new RateLimit(60, 10 * 60 * 1000, limitOptions);
  const profileManageLimit = new RateLimit(60, 10 * 60 * 1000, profileLimitOptions);
  const loginLimit = new RateLimit(30, 15 * 60 * 1000, limitOptions);
  const identityLimit = new RateLimit(5, 15 * 60 * 1000, limitOptions);
  const passwordLimit = new RateLimit(5, 15 * 60 * 1000, profileLimitOptions);
  const ipRequestLimit = new RateLimit(config.ipRequestsPerMinute ?? 120000, 60 * 1000, limitOptions);
  const profileRequestLimit = new RateLimit(config.profileRequestsPerMinute ?? 240, 60 * 1000, profileLimitOptions);
  const loadedAssets = new Map([...assets].map(([route, [file, type]]) => [route, { type, body: readFileSync(new URL(`../public/${file}`, import.meta.url)) }]));
  let verifying = 0;
  const check = (settings, req, res, scope, changed = { elysium: true, provider: true, metadata: true }) => runtime.run(req, res, 'verify', async () => {
    if (verifying >= 20) throw new AddonError('SERVER_BUSY', 'The server is busy checking accounts. Try again shortly.', 503);
    verifying++;
    try { await verifyProfile(settings, changed); } finally { verifying--; }
  }, scope);
  function links(profile) {
    const manifestUrl = `${config.publicBaseUrl}/${profile.installToken}/manifest.json`;
    return { uuid: profile.uuid, revision: profile.revision, legacy: !profile.passwordHash,
      manifestUrl, installUrl: manifestUrl.replace(/^https?:\/\//, 'stremio://'),
      configureUrl: `${config.publicBaseUrl}/${profile.installToken}/configure`, settings: publicProfile(profile.settings) };
  }
  const cookieName = () => config.publicBaseUrl.startsWith('https:') ? '__Host-elysium_session' : 'elysium_session';
  function cookieToken(req) {
    const name = cookieName() + '=';
    const values = (req.headers.cookie || '').split(';').map(value => value.trim()).filter(value => value.startsWith(name));
    return values.length === 1 ? values[0].slice(name.length) : undefined;
  }
  function setCookie(res, session) {
    const secure = config.publicBaseUrl.startsWith('https:');
    const fields = [`${cookieName()}=${session?.token || ''}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
    if (secure) fields.push('Secure');
    if (!session) fields.push('Max-Age=0');
    else if (session.remember) fields.push(`Max-Age=${Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000))}`);
    res.setHeader('Set-Cookie', fields.join('; '));
  }
  function signIn(req, res, profile, remember) {
    const session = store.issueSession(profile.uuid, profile.authVersion, { remember });
    store.revokeSession(cookieToken(req));
    setCookie(res, session);
    return links(profile);
  }
  function authenticate(req, body, optionalUuid = false) {
    const profile = store.getBySession(cookieToken(req));
    if ((!optionalUuid || body.uuid !== undefined) && (typeof body.uuid !== 'string' || body.uuid.toLowerCase() !== profile.uuid)) throw unauthorized();
    return profile;
  }
  function passwordAttempt(address, uuid) {
    loginLimit.take(address);
    const key = `${address}/${typeof uuid === 'string' && uuidPattern.test(uuid) ? uuid.toLowerCase() : 'invalid'}`;
    identityLimit.take(key);
    return key;
  }
  async function currentPassword(req, body, profile) {
    passwordLimit.take(profile.uuid);
    if (!await verifyPassword(body.currentPassword, profile.passwordHash)) throw unauthorized();
    // A concurrent password change or logout must invalidate this pending action.
    const fresh = authenticate(req, body);
    if (fresh.authVersion !== profile.authVersion) throw unauthorized();
    passwordLimit.reset(profile.uuid);
    return fresh;
  }
  function stillCurrent(profile, installToken) {
    if (typeof store.assertCurrent === 'function') return store.assertCurrent(installToken, profile);
    const current = store.getByInstall(installToken);
    if (current.revision !== profile.revision) throw changed();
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
    let managementAddress, managementAdmitted = false;
    const admitManagement = profile => {
      if (managementAdmitted) return;
      managementAdmitted = true;
      if (profile) profileManageLimit.take(profile.uuid);
      else manageLimit.take(managementAddress);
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
        // Cookies are scoped to this site. Exact Origin + JSON prevent cross-site writes.
        if (req.headers.origin !== config.publicBaseUrl) throw new AddonError('ORIGIN_DENIED', 'Open the configuration page at the configured public address.', 403);
        const address = clientAddress(req, config.trustedProxyHops);
        ipRequestLimit.take(address);
        managementAddress = address;
        // Creation and login remain IP-limited; authenticated management is
        // charged once to the stored UUID before accepting the body. Legacy
        // body-carried management tokens retain the unauthenticated IP guard.
        const sessionRoute = (req.method === 'POST' && ['/api/session', '/api/logout', '/api/profiles/rotate', '/api/profiles/password', '/api/profiles/cache'].includes(url.pathname)) ||
          (url.pathname === '/api/profiles' && ['PATCH', 'DELETE'].includes(req.method));
        let sessionProfile;
        if (sessionRoute) {
          try { sessionProfile = typeof store.getSessionIdentity === 'function' ? store.getSessionIdentity(cookieToken(req)) : store.getBySession(cookieToken(req)); }
          catch (error) { if (error.code !== 'AUTH_REQUIRED') throw error; }
        }
        admitManagement(sessionProfile);
        if (url.pathname === '/api/profiles' && req.method === 'POST') createLimit.take(address);
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AddonError('INVALID_CONFIG', 'Enter configuration details.', 400);
        if (url.pathname === '/api/profiles' && req.method === 'POST') {
          const settings = validateProfile(body), remember = rememberChoice(body);
          validatePassword(body.password);
          const passwordHash = await hashPassword(body.password);
          await check(settings, req, res);
          const profile = store.create(settings, passwordHash);
          return send(201, signIn(req, res, profile, remember));
        }
        if (url.pathname === '/api/login' && req.method === 'POST') {
          const key = passwordAttempt(address, body.uuid), remember = rememberChoice(body);
          let profile;
          try { profile = store.getByUuid(typeof body.uuid === 'string' ? body.uuid.toLowerCase() : ''); }
          catch (error) { if (error.code !== 'PROFILE_NOT_FOUND') throw error; }
          const valid = await verifyPassword(body.password, profile?.passwordHash);
          if (!valid || !profile?.passwordHash) throw unauthorized();
          const fresh = store.getByUuid(profile.uuid);
          if (fresh.authVersion !== profile.authVersion) throw unauthorized();
          identityLimit.reset(key);
          return send(200, signIn(req, res, fresh, remember));
        }
        if (url.pathname === '/api/session' && req.method === 'POST') {
          const profile = authenticate(req, body, true);
          admitManagement(profile);
          return send(200, links(profile));
        }
        if (url.pathname === '/api/logout' && req.method === 'POST') {
          let profile;
          try { profile = store.getBySession(cookieToken(req)); }
          catch (error) { if (error.code !== 'AUTH_REQUIRED') throw error; }
          admitManagement(profile);
          store.revokeSession(cookieToken(req));
          setCookie(res, null);
          return send(200, { signedOut: true });
        }
        if (url.pathname === '/api/profiles/read' && req.method === 'POST') {
          // Legacy links work only to inspect a profile and claim it with a password.
          const profile = store.getByManagement(body.managementToken);
          profileManageLimit.take(profile.uuid);
          return send(200, links(profile));
        }
        if (url.pathname === '/api/profiles/claim' && req.method === 'POST') {
          const remember = rememberChoice(body);
          validatePassword(body.password);
          const previous = store.getByManagement(body.managementToken);
          profileManageLimit.take(previous.uuid);
          passwordLimit.take(previous.uuid);
          const passwordHash = await hashPassword(body.password);
          const profile = store.claim(body.managementToken, previous.revision, passwordHash);
          pool.retire(cacheKey(previous));
          return send(200, signIn(req, res, profile, remember));
        }
        if (url.pathname === '/api/profiles' && req.method === 'PATCH') {
          const previous = authenticate(req, body);
          admitManagement(previous);
          const revision = expectedRevision(body);
          if (previous.revision !== revision) throw changed();
          const settings = validateProfile(body, previous.settings);
          if (sameProfileSettings(settings, previous.settings)) return send(200, links(previous));
          const verification = {
            elysium: settings.elysiumKey !== previous.settings.elysiumKey,
            provider: settings.debridProvider !== 'none' && (settings.debridProvider !== previous.settings.debridProvider || settings.debridKey !== previous.settings.debridKey),
            metadata: Boolean(settings.aiometadataUrl) && settings.aiometadataUrl !== previous.settings.aiometadataUrl,
          };
          if (Object.values(verification).some(Boolean)) await check(settings, req, res, previous.uuid, verification);
          authenticate(req, body);
          const profile = store.update(previous.uuid, revision, settings);
          clearProfileCaches(runtime, addonConfig(previous), { next: addonConfig(profile) });
          pool.retire(cacheKey(previous));
          return send(200, links(profile));
        }
        if (url.pathname === '/api/profiles/cache' && req.method === 'POST') {
          const previous = authenticate(req, body);
          admitManagement(previous);
          const revision = expectedRevision(body);
          if (previous.revision !== revision) throw changed();
          if (!['search', 'playback'].includes(body.cache)) throw new AddonError('INVALID_CONFIG', 'Choose search or playback cache.', 400);
          const profile = store.bumpRevision(previous.uuid, revision);
          clearProfileCaches(runtime, addonConfig(previous), { group: body.cache });
          pool.retire(cacheKey(previous));
          return send(200, links(profile));
        }
        if (url.pathname === '/api/profiles/rotate' && req.method === 'POST') {
          const previous = authenticate(req, body);
          admitManagement(previous);
          const revision = expectedRevision(body);
          await currentPassword(req, body, previous);
          const profile = store.rotate(previous.uuid, revision);
          clearProfileCaches(runtime, addonConfig(previous));
          pool.retire(cacheKey(previous));
          return send(200, links(profile));
        }
        if (url.pathname === '/api/profiles/password' && req.method === 'POST') {
          const previous = authenticate(req, body);
          admitManagement(previous);
          const remember = rememberChoice(body);
          validatePassword(body.newPassword);
          await currentPassword(req, body, previous);
          const passwordHash = await hashPassword(body.newPassword);
          authenticate(req, body);
          const profile = store.changePassword(previous.uuid, previous.authVersion, passwordHash);
          pool.retire(cacheKey(previous));
          return send(200, signIn(req, res, profile, remember));
        }
        if (url.pathname === '/api/profiles' && req.method === 'DELETE') {
          const previous = authenticate(req, body);
          admitManagement(previous);
          const revision = expectedRevision(body);
          await currentPassword(req, body, previous);
          store.remove(previous.uuid, revision);
          clearProfileCaches(runtime, addonConfig(previous));
          pool.retire(cacheKey(previous));
          setCookie(res, null);
          return send(200, { deleted: true });
        }
        admitManagement();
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
        return send(200, { ...manifest, description: 'Configure your Elysium account to install. Extra playback providers are optional.',
          behaviorHints: { ...manifest.behaviorHints, configurable: true, configurationRequired: true } });
      }
      const parts = url.pathname.split('/').slice(1).map(decodeURIComponent);
      const installToken = parts.shift();
      const manifestRoute = parts.length === 1 && parts[0] === 'manifest.json';
      const configureRoute = parts.length === 1 && parts[0] === 'configure';
      const streamRoute = parts.length === 3 && parts[0] === 'stream' && parts[2].endsWith('.json');
      const playRoute = parts.length === 3 && parts[0] === 'play' && /^[1-9]\d{0,14}$/.test(parts[2]);
      if (!manifestRoute && !configureRoute && !streamRoute && !playRoute) return send(404, { error: 'Not found' });
      ipRequestLimit.take(clientAddress(req, config.trustedProxyHops));
      const profile = store.getByInstall(installToken);
      profileRequestLimit.take(profile.uuid);
      if (configureRoute) {
        res.writeHead(302, { Location: `${config.publicBaseUrl}/configure#profile=${profile.uuid}${profile.passwordHash ? '' : '&legacy=1'}` });
        return res.end();
      }
      if (manifestRoute) {
        const manifest = pool.read(cacheKey(profile), () => makeAddon(profile, installToken), idleTtl(profile), addon => addon.manifest);
        return send(200, { ...manifest, behaviorHints: { ...manifest.behaviorHints, configurable: true, configurationRequired: false } });
      }
      if (streamRoute) {
        const result = req.method === 'HEAD' ? {} : await runtime.run(req, res, 'search', () => {
          stillCurrent(profile, installToken);
          return useAddon(profile, installToken, addon => addon.streams(parts[1], parts[2].slice(0, -5)));
        }, profile.uuid);
        stillCurrent(profile, installToken);
        return send(200, result);
      }
      if (parts[1] !== profile.settings.debridProvider) throw new AddonError('PROVIDER_CHANGED', 'Refresh the stream list for the configured provider.', 404);
      if (req.method === 'HEAD') { res.writeHead(200); return res.end(); }
      // This synchronous path performs no upstream work and needs no work-queue
      // slot. All token, profile and IP limits above still apply to every hit.
      const cached = cachedPlayback(addonConfig(profile, installToken), runtime, parts[2]);
      if (cached !== undefined) {
        stillCurrent(profile, installToken);
        res.writeHead(302, { Location: cached });
        return res.end();
      }
      const location = await runtime.run(req, res, 'play', () => {
        stillCurrent(profile, installToken);
        return useAddon(profile, installToken, addon => addon.play(parts[2], parts[1]));
      }, profile.uuid);
      stillCurrent(profile, installToken);
      res.writeHead(302, { Location: location });
      return res.end();
    } catch (error) {
      // Rejected authentication never consumes the named victim's allowance.
      if (managementAddress !== undefined && !managementAdmitted) {
        try { admitManagement(); } catch (limited) { error = limited; }
      }
      if (res.destroyed || res.writableEnded) return;
      if (error instanceof URIError) return send(400, { error: { code: 'INVALID_URL', message: 'Malformed URL.' } });
      const safe = publicError(error);
      if (safe.status >= 500) logger.error(`[addon] ${safe.code}`);
      if ([429, 503].includes(safe.status)) res.setHeader('Retry-After', String(safe.retryAfter || (safe.status === 429 ? 900 : 10)));
      return send(safe.status, { streams: [], error: { code: safe.code, message: safe.message }, cacheMaxAge: 0 });
    }
  });
  server.on('close', () => pool.close());
  if (!options.store) server.on('close', () => store.close());
  return server;
}
