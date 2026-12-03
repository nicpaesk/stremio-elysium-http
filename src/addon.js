import { ScopedCache } from './scoped-cache.js';
import { cacheScopes } from './cache-scopes.js';
import { compactMetadata, compactTitle, compactRelease } from './cache-data.js';
import { normalizeCacheTtl, normalizePlaybackCacheMode } from './cache-settings.js';
import { PlaybackLinkCache } from './playback-cache.js';
import { AddonError } from './errors.js';
import { Elysium, isDirectOneFichierUrl } from './elysium.js';
import { createProvider, configuredProvider } from './providers/index.js';
import { httpUrl } from './http.js';
import { createMetadataResolver, episodeIsConsistent } from './metadata.js';
import { parseVideoId, metadataId, titleMatchCriteria, matchTitles, usableRelease, isVideo, isArchive } from './matching.js';
import { WorkTracker, currentContext, runWithContext, trackWork } from './work.js';

export const manifest = {
  id: 'org.nicpaesk.elysium.http', version: '0.10.0', name: 'Elysium HTTP',
  description: 'HTTP streams from Elysium. Ready-to-play links stream directly; share links use your selected playback provider.',
  resources: [{ name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt'] }],
  types: ['movie', 'series'], catalogs: [], idPrefixes: ['tt'],
  behaviorHints: { p2p: false },
};

const values = value => Array.isArray(value) ? value.join(', ') : typeof value === 'string' ? value : '';
const qualityRank = release => Number(`${release.quality} ${release.file_name}`.match(/(2160|1080|720|480)p/i)?.[1] || 0);

export function cachedPlayback(config, { lookupCache, playbackLinkCache }, id) {
  const scopes = cacheScopes(config), ttl = normalizeCacheTtl(config.cacheTtl);
  const reuse = normalizePlaybackCacheMode(config.playbackCacheMode, config.cacheTtl) === 'reuse';
  if (reuse) {
    const direct = playbackLinkCache?.peek(scopes.direct, String(id));
    if (direct !== undefined) return direct;
  }
  const timed = lookupCache?.get(scopes.playback, String(id), ttl.playback * 1000);
  return reuse && timed?.direct === true ? undefined : timed?.url;
}

export function createAddon(config, { fetchImpl, elysium, debrid, metadata, metadataRequest, cacheBudget, publicMetadataCache, lookupCache, playbackLinkCache, accountBackoff, jobRegistry, state, now = Date.now } = {}) {
  const provider = configuredProvider(config);
  const tracker = new WorkTracker();
  elysium ||= new Elysium(config.elysiumKey, { fetchImpl, language: config.language, accountBackoff });
  debrid = provider.id === 'none' ? null : debrid || createProvider(config, { fetchImpl, jobRegistry, state, accountBackoff });
  const ttl = normalizeCacheTtl(config.cacheTtl);
  const playbackMode = normalizePlaybackCacheMode(config.playbackCacheMode, config.cacheTtl);
  const retainedLinks = playbackLinkCache || new PlaybackLinkCache({ maxEntries: 100, budget: cacheBudget, now });
  const lookups = lookupCache || new ScopedCache({ maxEntries: 1000, budget: cacheBudget, now });
  const scopes = cacheScopes(config);
  metadata ||= createMetadataResolver(config, { fetchImpl, metadataRequest, now, cacheBudget, publicMetadataCache,
    lookupCache: lookups, cacheScopes: scopes });
  const idPrefixes = config.aiometadataUrl ? ['tt', 'tmdb:', 'tvdb:'] : ['tt'];

  async function streams(type, id) {
    const video = parseVideoId(type, id);
    if (!video || (!config.aiometadataUrl && !video.imdbId)) return { streams: [], cacheMaxAge: 0 };
    // Metadata freshness is checked independently of title matching/releases.
    const meta = metadata.sharedPublicCache ? await metadata(type, metadataId(video))
      : await lookups.load(scopes.metadata, `${type}:${metadataId(video)}`, ttl.metadata * 1000,
        async () => compactMetadata(await metadata(type, metadataId(video))));
    currentContext().assertCurrent?.();
    if (!episodeIsConsistent(meta, video, { requireVideo: Boolean(config.aiometadataUrl) })) return { streams: [], cacheMaxAge: 0 };
    const { expected, year } = titleMatchCriteria(meta, video);
    const titleKey = JSON.stringify([video.apiType, meta.name, year,
      expected.imdb_id, expected.tmdb_id, expected.tvdb_id]);
    const candidates = await lookups.load(scopes.titles, titleKey, ttl.titles * 1000, async () =>
      matchTitles(await elysium.searchTitles(meta.name, video.apiType), meta, video).map(compactTitle),
    { emptyTtlMs: Math.min(ttl.titles, ttl.releases) * 1000 });
    currentContext().assertCurrent?.();
    // Keep conflict checking even when an identifier alias hits a title mapping.
    const titles = matchTitles(candidates, meta, video);
    const titleIds = new Set(titles.map(title => title.id)), rows = new Map();
    for (const title of titles) {
      const releases = await lookups.load(scopes.releases, `${video.apiType}:${title.id}`, ttl.releases * 1000,
        async () => (await elysium.releases(title.id, video.apiType))
          .filter(release => release.title?.id === title.id).map(compactRelease));
      currentContext().assertCurrent?.();
      for (const release of releases) rows.set(release.id, release);
    }
    const matching = [...rows.values()]
      .filter(release => usableRelease(release, video, titleIds))
      .sort((a, b) => qualityRank(b) - qualityRank(a) || b.id - a.id)
      .slice(0, config.maxStreams);
    return {
      streams: matching.map(release => {
        const quality = release.quality || 'HTTP';
        const language = values(release.language);
        const subs = values(release.subtitles);
        const size = Number(release.size_bytes);
        const description = [release.file_name, language && `Audio: ${language}`, subs && `Subs: ${subs}`, size > 0 && `${(size / 1024 ** 3).toFixed(2)} GiB`].filter(Boolean).join('\n');
        return {
          // Stremio treats title as an alias of description and rejects both together.
          name: `Elysium · ${provider.tag}\n${quality}`, title: description,
          url: `${config.publicBaseUrl}/${config.addonToken}/play/${provider.id}/${release.id}`,
          behaviorHints: {
            notWebReady: true, filename: release.file_name,
            ...(Number.isSafeInteger(size) && size > 0 ? { videoSize: size } : {}),
            bingeGroup: `elysium-${provider.id}-${quality}-${language}`,
          },
        };
      }),
      cacheMaxAge: 0, // Personal responses and playback URLs must not be shared by intermediary caches.
    };
  }

  async function resolvePlayback(id) {
    const hoster = await lookups.load(scopes.hoster, String(id), ttl.hoster * 1000, () => elysium.hosterLink(id));
    const direct = isDirectOneFichierUrl(hoster);
    let result;
    if (direct) {
      // Generated download URLs have their own reuse/validation policy;
      // ordinary share-link retention must not bypass that policy.
      lookups.delete(scopes.hoster, String(id));
      const release = await elysium.get(`ddls/${id}`);
      if (!release || !Number.isSafeInteger(release.id) || String(release.id) !== String(id)) {
        throw new AddonError('ELYSIUM_INVALID_RESPONSE', 'Elysium returned invalid release details.');
      }
      // Elysium release labels may omit the extension, so retain the same
      // movie/episode and archive checks used when listing its releases.
      if (!['movie', 'tv'].includes(release.title?.type) || typeof release.file_name !== 'string'
        || !release.file_name.trim() || isArchive(release.file_name)) {
        throw new AddonError('UNSUPPORTED_FILE', 'This Elysium release is not a supported movie or episode file.');
      }
      result = { url: hoster, filename: release.file_name };
    } else {
      if (!debrid) throw new AddonError('PROVIDER_REQUIRED', 'Elysium returned a share link instead of a direct download. Configure an optional playback provider to use this release.', 422);
      result = await debrid.resolve(hoster, id);
    }
    const target = httpUrl(result.url);
    let decoded;
    try { decoded = decodeURIComponent(target?.href || ''); } catch { decoded = null; }
    const secrets = [config.elysiumKey, config.debridKey ?? config.alldebridKey].filter(Boolean);
    if (!target || decoded === null || secrets.some(key => target.href.includes(key) || decoded.includes(key))) {
      throw new AddonError('INVALID_PLAYBACK_URL', 'The provider did not return a safe HTTP media URL.');
    }
    if (!direct && !isVideo(result.filename)) throw new AddonError('UNSUPPORTED_FILE', 'This release is not a directly playable video file. Archives and season packs are not supported.');
    return { url: target.href, direct };
  }
  async function play(id, providerId = provider.id) {
    // Cached Stremio options from a previous configuration must not use a different account.
    if (providerId !== provider.id) throw new AddonError('PROVIDER_CHANGED', 'The selected playback provider has changed. Refresh the stream list.', 404);
    if (playbackMode === 'ttl') return (await lookups.load(scopes.playback, String(id), ttl.playback * 1000, () => resolvePlayback(id))).url;
    // A previous fixed-TTL policy may have retained an unchecked direct link.
    // Resolve it under the reuse policy instead of treating it as newly issued.
    if (lookups.get(scopes.playback, String(id), ttl.playback * 1000)?.direct === true) {
      lookups.delete(scopes.playback, String(id));
    }
    return retainedLinks.load(scopes.direct, String(id), async () => {
      const result = await lookups.load(scopes.playback, String(id), ttl.playback * 1000, () => resolvePlayback(id));
      // Only Elysium-generated direct links use indefinite, checked retention.
      // Optional provider links retain their configured fixed-duration policy.
      if (result.direct) lookups.delete(scopes.playback, String(id));
      return result;
    }, { producerScope: scopes.playback });
  }
  function dispose() {
    if (!lookupCache) lookups.clear();
    if (!playbackLinkCache) retainedLinks.clear();
    metadata.dispose?.();
  }
  const tracked = operation => (...args) => runWithContext({ ...currentContext(), instanceTracker: tracker }, () => trackWork(operation(...args)));
  return { manifest: { ...manifest, idPrefixes, resources: [{ name: 'stream', types: ['movie', 'series'], idPrefixes }], name: provider.id === 'none' ? manifest.name : `Elysium HTTP · ${provider.name}` },
    streams: tracked(streams), play: tracked(play), dispose, whenIdle: () => tracker.whenIdle() };
}
