import { loadConfig } from '../src/config.js';
import { createAddon } from '../src/addon.js';
import { Elysium } from '../src/elysium.js';
import { createProvider, providerInfo } from '../src/providers/index.js';
import { AddonError, publicError } from '../src/errors.js';
import { httpUrl } from '../src/http.js';
import { parseVideoId } from '../src/matching.js';

// Read-only by default. --resolve unlocks ONE release but never downloads media.
async function request(url) {
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(90000) });
  if (!response.ok) throw new AddonError('SMOKE_HTTP', `The add-on returned HTTP ${response.status}. Check the saved profile and server.`, response.status);
  return response.json();
}
async function hosted(manifestUrl, type, id, resolve) {
  const url = httpUrl(manifestUrl);
  if (!url || !/^\/[A-Za-z0-9_-]{32,128}\/manifest\.json$/.test(url.pathname) || url.search || url.hash) {
    throw new AddonError('SMOKE_CONFIG', 'Set SMOKE_MANIFEST_URL to the private HTTP(S) manifest URL from your configuration page.', 400);
  }
  const manifest = await request(url);
  if (manifest.behaviorHints?.configurationRequired || !manifest.resources?.some(resource => resource === 'stream' || resource.name === 'stream')) {
    throw new AddonError('SMOKE_MANIFEST', 'This manifest is not a configured stream add-on.', 400);
  }
  console.log('Private manifest: OK');
  const base = new URL('./', url);
  const data = await request(new URL(`stream/${type}/${encodeURIComponent(id)}.json`, base));
  if (!Array.isArray(data.streams)) throw new AddonError('SMOKE_STREAMS', 'The add-on did not return a stream list.');
  console.log(`Stremio stream lookup: ${data.streams.length} results`);
  if (!data.streams.length) { console.log('No matching releases; playback was not checked.'); process.exitCode = 1; return; }
  if (!resolve) return;
  const play = httpUrl(data.streams[0].url);
  if (!play || play.origin !== base.origin || !play.pathname.startsWith(`${base.pathname}play/`)) throw new AddonError('SMOKE_URL', 'The add-on returned an unexpected playback endpoint.');
  const response = await fetch(play, { redirect: 'manual', signal: AbortSignal.timeout(90000) });
  if (response.status !== 302 || !httpUrl(response.headers.get('location'))) {
    throw new AddonError('SMOKE_RESOLVE', `Playback did not return a valid media redirect (HTTP ${response.status}).`);
  }
  console.log('Selected release resolved to an HTTP media URL. URL omitted; no media downloaded.');
}

try {
  const id = process.env.SMOKE_ID || 'tt0133093';
  const type = parseVideoId('movie', id) ? 'movie' : parseVideoId('series', id) ? 'series' : null;
  if (!type) throw new AddonError('SMOKE_CONFIG', 'Set SMOKE_ID to an IMDb, TMDB or TVDB movie ID or an explicit season/episode ID.', 400);
  const resolve = process.argv.includes('--resolve');
  if (process.env.SMOKE_MANIFEST_URL) {
    await hosted(process.env.SMOKE_MANIFEST_URL, type, id, resolve);
  } else {
    if (process.env.APP_MODE !== 'single' && !(!process.env.APP_MODE && process.env.ADDON_TOKEN)) {
      throw new AddonError('SMOKE_CONFIG', 'Create a profile in the configuration page, then set SMOKE_MANIFEST_URL in your private .env.', 400);
    }
    const config = loadConfig();
    const elysium = new Elysium(config.elysiumKey);
    await elysium.get('me');
    console.log('Elysium authentication: OK');
    const debrid = createProvider(config);
    if (debrid) {
      await debrid.checkAccount();
      console.log(`${providerInfo(config.debridProvider).name} authentication: OK (host access is checked during resolution)`);
    } else console.log('Elysium direct: no extra provider account configured');
    const addon = createAddon(config, { elysium, debrid });
    const { streams } = await addon.streams(type, id);
    console.log(`Stremio stream lookup: ${streams.length} results`);
    if (!streams.length) { console.log('No matching releases; playback was not checked.'); process.exitCode = 1; }
    if (resolve && streams.length) {
      const releaseId = new URL(streams[0].url).pathname.split('/').at(-1);
      await addon.play(releaseId);
      console.log('Selected release resolved to an HTTP media URL. URL omitted; no media downloaded.');
    }
  }
} catch (error) {
  const safe = publicError(error);
  console.error(`${safe.code}: ${safe.message}`);
  process.exitCode = 1;
}
