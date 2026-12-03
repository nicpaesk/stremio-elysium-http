import { Cache } from './cache.js';
import { createHash } from 'node:crypto';
import { normalizeCacheTtl, normalizePlaybackCacheMode } from './cache-settings.js';
import { PlaybackLinkCache } from './playback-cache.js';
import { AddonError } from './errors.js';
import { Elysium, isDirectOneFichierUrl } from './elysium.js';
import { createProvider, configuredProvider } from './providers/index.js';
import { httpUrl } from './http.js';
import { createMetadataResolver, episodeIsConsistent } from './metadata.js';
import { parseVideoId, metadataId, matchTitles, usableRelease, isVideo, isArchive } from './matching.js';
import { WorkTracker, currentContext, runWithContext, trackWork } from './work.js';

export const manifest = {
  id: 'org.nicpaesk.elysium.http', version: '0.9.0', name: 'Elysium HTTP',
  description: 'HTTP streams from Elysium. Ready-to-play links stream directly; share links use your selected playback provider.',
  resources: [{ name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt'] }],
  types: ['movie', 'series'], catalogs: [], idPrefixes: ['tt'],
  behaviorHints: { p2p: false },
};

const values = value => Array.isArray(value) ? value.join(', ') : typeof value === 'string' ? value : '';
const qualityRank = release => Number(`${release.quality} ${release.file_name}`.match(/(2160|1080|720|480)p/i)?.[1] || 0);

export function createAddon(config, { fetchImpl, elysium, debrid, metadata, metadataRequest, cacheBudget, publicMetadataCache, playbackLinkCache, accountBackoff, jobRegistry, state, now = Date.now } = {}) {
  const provider = configuredProvider(config);
  const tracker = new WorkTracker();
  elysium ||= new Elysium(config.elysiumKey, { fetchImpl, language: config.language, accountBackoff });
  debrid = provider.id === 'none' ? null : debrid || createProvider(config, { fetchImpl, jobRegistry, state, accountBackoff });
  const ttl = normalizeCacheTtl(config.cacheTtl);
  const playbackMode = normalizePlaybackCacheMode(config.playbackCacheMode, config.cacheTtl);
  const retainedLinks = playbackLinkCache || new PlaybackLinkCache({ maxEntries: 100, budget: cacheBudget, now });
  // Retention is independent of profile-instance lifetime, but never crosses
  // installation tokens, account credentials, or saved profile revisions.
  const playbackScope = createHash('sha256').update(JSON.stringify([
    config.addonToken, config.elysiumKey, provider.id, config.debridKey ?? config.alldebridKey,
    config.playbackCacheRevision ?? 0,
  ])).digest('hex');
  const metaCache = new Cache(ttl.metadata * 1000, 300, now, { budget: cacheBudget });
  const releaseCache = new Cache(ttl.releases * 1000, 300, now, { budget: cacheBudget });
  const playbackCache = new Cache(ttl.playback * 1000, 100, now, { budget: cacheBudget });
  const hosterCache = new Cache(ttl.hoster * 1000, 100, now, { budget: cacheBudget });
  metadata ||= createMetadataResolver(config, { fetchImpl, metadataRequest, now, cacheBudget, publicMetadataCache });
  const idPrefixes = config.aiometadataUrl ? ['tt', 'tmdb:', 'tvdb:'] : ['tt'];

  async function streams(type, id) {
    const video = parseVideoId(type, id);
    if (!video || (!config.aiometadataUrl && !video.imdbId)) return { streams: [], cacheMaxAge: 0 };
    const releases = await releaseCache.load(`${type}:${metadataId(video)}`, async () => {
      // The public cache applies this profile's TTL to the original fetch time.
      // A second local metadata cache would incorrectly start that age again.
      const meta = metadata.sharedPublicCache ? await metadata(type, metadataId(video))
        : await metaCache.load(`${type}:${metadataId(video)}`, () => metadata(type, metadataId(video)));
      const results = await elysium.searchTitles(meta.name, video.apiType);
      const titles = matchTitles(results, meta, video);
      const rows = new Map();
      // Sequential requests respect upstream limits and avoid a fan-out for ambiguous names.
      for (const title of titles) {
        for (const release of await elysium.releases(title.id, video.apiType)) {
          if (release.title?.id === title.id) rows.set(release.id, release);
        }
      }
      return { meta, rows: [...rows.values()], titleIds: new Set(titles.map(title => title.id)) };
    });
    if (!episodeIsConsistent(releases.meta, video, { requireVideo: Boolean(config.aiometadataUrl) })) return { streams: [], cacheMaxAge: 0 };
    const matching = releases.rows
      .filter(release => usableRelease(release, video, releases.titleIds))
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
    const hoster = await hosterCache.load(id, () => elysium.hosterLink(id));
    const direct = isDirectOneFichierUrl(hoster);
    let result;
    if (direct) {
      // Generated download URLs have their own reuse/validation policy;
      // ordinary share-link retention must not bypass that policy.
      hosterCache.delete(id);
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
    if (playbackMode === 'ttl') return (await playbackCache.load(id, () => resolvePlayback(id))).url;
    return retainedLinks.load(playbackScope, String(id), async () => {
      const result = await playbackCache.load(id, () => resolvePlayback(id));
      // Only Elysium-generated direct links use indefinite, checked retention.
      // Optional provider links retain their configured fixed-duration policy.
      if (result.direct) playbackCache.delete(id);
      return result;
    });
  }
  function dispose() {
    for (const cache of [metaCache, releaseCache, playbackCache, hosterCache]) { cache.ttlMs = 0; cache.clear(); }
    if (!playbackLinkCache) retainedLinks.clear();
    metadata.dispose?.();
  }
  const tracked = operation => (...args) => runWithContext({ ...currentContext(), instanceTracker: tracker }, () => trackWork(operation(...args)));
  return { manifest: { ...manifest, idPrefixes, resources: [{ name: 'stream', types: ['movie', 'series'], idPrefixes }], name: provider.id === 'none' ? manifest.name : `Elysium HTTP · ${provider.name}` },
    streams: tracked(streams), play: tracked(play), dispose, whenIdle: () => tracker.whenIdle() };
}
