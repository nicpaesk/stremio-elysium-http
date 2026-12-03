import { Cache } from './cache.js';
import { normalizeCacheTtl } from './cache-settings.js';
import { AddonError } from './errors.js';
import { createRequester, readJson } from './http.js';
import { parseVideoId, metadataId } from './matching.js';
import { normalizeAiometadataUrl, requestMetadataJson } from './metadata-url.js';
import { compactMetadata } from './cache-data.js';

const invalid = () => new AddonError('METADATA_INVALID_RESPONSE', 'The metadata source returned missing or conflicting title identifiers.');
const numeric = value => /^[1-9]\d{0,11}$/.test(String(value)) ? String(value) : undefined;
const imdb = value => /^tt\d{7,10}$/.test(String(value)) ? String(value) : undefined;

// AIOMetadata stamps _* IDs even when its public id is in a different namespace.
export function metadataIdentity(meta) {
  const primary = typeof meta.id === 'string' ? parseVideoId('movie', meta.id) : null;
  const values = {
    imdbId: [primary?.imdbId, meta.imdb_id, meta._imdbId, meta.imdbId, meta.ids?.imdb, meta.external_ids?.imdb_id].map(imdb),
    tmdbId: [primary?.tmdbId, meta.moviedb_id, meta.tmdb_id, meta._tmdbId, meta.tmdbId, meta.ids?.tmdb].map(numeric),
    tvdbId: [primary?.tvdbId, meta.tvdb_id, meta._tvdbId, meta.tvdbId, meta.ids?.tvdb, meta.external_ids?.tvdb_id].map(numeric),
  };
  return Object.fromEntries(Object.entries(values).map(([key, candidates]) => {
    const unique = [...new Set(candidates.filter(Boolean))];
    if (unique.length > 1) throw invalid();
    return [key, unique[0]];
  }));
}

export function validateMetadata(meta, type, id) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) || typeof meta.name !== 'string' || !meta.name.trim() || meta.name.length > 1000 || (meta.type && meta.type !== type)) throw invalid();
  const requested = parseVideoId('movie', id);
  const identity = metadataIdentity(meta);
  if (!requested || !['imdbId', 'tmdbId', 'tvdbId'].some(key => requested[key] && identity[key] === requested[key])) throw invalid();
  return compactMetadata({ ...meta, name: meta.name.trim(), imdb_id: identity.imdbId, tmdb_id: identity.tmdbId, tvdb_id: identity.tvdbId });
}

function metaResources(manifest) {
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.resources)) return [];
  return manifest.resources.filter(resource => resource === 'meta' || resource?.name === 'meta')
    .map(resource => ({ types: typeof resource === 'string' ? manifest.types : resource.types ?? manifest.types,
      prefixes: typeof resource === 'string' ? manifest.idPrefixes : resource.idPrefixes ?? manifest.idPrefixes }));
}
function validManifest(manifest) {
  if (!metaResources(manifest).some(resource => Array.isArray(resource.types) && resource.types.some(type => ['movie', 'series'].includes(type)))) {
    throw new AddonError('METADATA_MANIFEST_INVALID', 'Use a metadata add-on manifest that supports movies or series.', 400);
  }
  return manifest;
}
function supports(manifest, type, id) {
  return metaResources(manifest).some(resource => Array.isArray(resource.types) && resource.types.includes(type)
    && (resource.prefixes === undefined || (Array.isArray(resource.prefixes) && resource.prefixes.some(prefix => typeof prefix === 'string' && id.startsWith(prefix)))));
}

export async function verifyMetadataManifest(value, { metadataRequest = requestMetadataJson } = {}) {
  const url = normalizeAiometadataUrl(value);
  if (url) return validManifest(await metadataRequest(url));
}

export function createMetadataResolver(config, { fetchImpl, metadataRequest = requestMetadataJson, now = Date.now, cacheBudget, publicMetadataCache, lookupCache, cacheScopes } = {}) {
  const url = normalizeAiometadataUrl(config.aiometadataUrl);
  const request = createRequester(fetchImpl);
  const metadataTtl = normalizeCacheTtl(config.cacheTtl).metadata * 1000;
  const manifestCache = new Cache(metadataTtl, 1, now, { budget: cacheBudget });
  const resolve = async (type, id) => {
    if (!url) {
      if (!id.startsWith('tt')) throw new AddonError('METADATA_SOURCE_REQUIRED', 'Configure an AIOMetadata manifest URL to look up TMDB or TVDB identifiers.', 400);
      const fetchMetadata = async () => {
        const data = await readJson(await request(`https://v3-cinemeta.strem.io/meta/${type}/${encodeURIComponent(id)}.json`), 'CINEMETA');
        return validateMetadata(data.meta, type, id);
      };
      return publicMetadataCache ? publicMetadataCache.load(type, id, metadataTtl, fetchMetadata) : fetchMetadata();
    }
    const fetchManifest = () => verifyMetadataManifest(url, { metadataRequest });
    // The caller supplies the private configuration scope. Disposing this
    // resolver must not discard shared capabilities needed by its replacement.
    const manifest = lookupCache && typeof cacheScopes?.manifest === 'string'
      ? await lookupCache.load(cacheScopes.manifest, 'manifest', metadataTtl, fetchManifest)
      : await manifestCache.load('manifest', fetchManifest);
    if (!supports(manifest, type, id)) throw new AddonError('METADATA_ID_UNSUPPORTED', 'The configured metadata source does not support this type of identifier.');
    // Replace only the manifest filename, preserving the private configuration path.
    const endpoint = new URL(url);
    endpoint.pathname = endpoint.pathname.slice(0, -'manifest.json'.length) + `meta/${type}/${encodeURIComponent(id)}.json`;
    const data = await metadataRequest(endpoint.href);
    return validateMetadata(data?.meta, type, id);
  };
  resolve.sharedPublicCache = !url && !!publicMetadataCache;
  resolve.dispose = () => { manifestCache.ttlMs = 0; manifestCache.clear(); };
  return resolve;
}

// Different episode orders cannot safely be inferred from a title-level ID mapping.
// A configured source must supply a unique matching video with consistent S/E fields.
export function episodeIsConsistent(meta, video, { requireVideo = false } = {}) {
  if (video.type !== 'series') return true;
  if (!Array.isArray(meta.videos) || !meta.videos.length) return !requireVideo;
  const identity = metadataIdentity(meta);
  const requested = parseVideoId('movie', metadataId(video));
  for (const key of ['imdbId', 'tmdbId', 'tvdbId']) identity[key] ||= requested[key];
  const source = video.tmdbId ? 'tmdb' : video.tvdbId ? 'tvdb' : 'imdb';
  const matches = meta.videos.filter(row => {
    const parsed = row && parseVideoId('series', row.id);
    // An alias in another namespace needs an explicit source-order marker.
    // Equal S/E numbers alone cannot bridge TMDB and TVDB episode orders.
    return parsed && (metadataId(parsed) === metadataId(video) || meta._metaProvider === source)
      && parsed.season === video.season && parsed.episode === video.episode
      && ['imdbId', 'tmdbId', 'tvdbId'].some(key => parsed[key] && parsed[key] === identity[key]);
  });
  if (matches.length !== 1) return false;
  const row = matches[0];
  const season = Number(row.season), episode = Number(row.episode);
  return /^\d{1,3}$/.test(String(row.season)) && /^[1-9]\d{0,3}$/.test(String(row.episode)) && Number.isInteger(season) && Number.isInteger(episode)
    && season === video.season && episode === video.episode;
}
