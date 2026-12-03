export function parseVideoId(type, id) {
  if (!['movie', 'series'].includes(type) || typeof id !== 'string') return null;
  const match = /^(tt\d{7,10}|(?:tmdb|tvdb):[1-9]\d{0,11})(?::(\d{1,3}):(\d{1,4}))?$/.exec(id);
  if (!match || (type === 'movie' ? match[2] !== undefined : match[2] === undefined || Number(match[3]) < 1)) return null;
  const metaId = match[1];
  const identity = metaId.startsWith('tt') ? { imdbId: metaId }
    : metaId.startsWith('tmdb:') ? { tmdbId: metaId.slice(5) } : { tvdbId: metaId.slice(5) };
  return { type, apiType: type === 'movie' ? 'movie' : 'tv', ...identity,
    ...(type === 'series' ? { season: Number(match[2]), episode: Number(match[3]) } : {}) };
}

export const metadataId = video => video.imdbId || (video.tmdbId ? `tmdb:${video.tmdbId}` : `tvdb:${video.tvdbId}`);
const normalize = value => String(value || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const numericId = value => /^[1-9]\d{0,11}$/.test(String(value)) ? String(value) : undefined;
export function titleMatchCriteria(meta, video) {
  const expected = {
    imdb_id: video.imdbId || meta.imdb_id,
    tmdb_id: video.tmdbId || numericId(meta.moviedb_id ?? meta.tmdb_id),
    tvdb_id: video.tvdbId || numericId(meta.tvdb_id),
  };
  const year = String(meta.year || meta.releaseInfo || '').match(/^\d{4}/)?.[0];
  return { expected, year };
}
export function matchTitles(titles, meta, video) {
  const { expected, year } = titleMatchCriteria(meta, video);
  const fields = Object.keys(expected).filter(key => expected[key]);
  const conflicts = title => fields.some(key => title[key] && String(title[key]) !== expected[key]);
  const candidates = titles.filter(title => title.type === video.apiType && !conflicts(title));
  const byId = candidates.filter(title => fields.some(key => title[key] && String(title[key]) === expected[key]));
  if (byId.length) return byId;
  if (!year) return [];
  const fallback = candidates.filter(title => String(title.year) === year && normalize(title.title) === normalize(meta.name));
  // An ambiguous name/year match must not silently select a different work.
  return fallback.length === 1 ? fallback : [];
}

export function isArchive(filename = '') {
  return /(?:\.(?:rar|zip|7z|tar|tgz|gz|iso)(?:\.|$)|\.r\d{2}$|\.\d{3}$)/i.test(filename);
}
export function isVideo(filename = '') {
  return /\.(?:mkv|mp4|m4v|avi|mov|wmv|webm|ts|m2ts|mpg|mpeg)$/i.test(filename);
}
export function matchesEpisode(filename, season, episode) {
  // Accept a single explicit episode only; exclude packs and multi-episode files.
  const matches = [...String(filename).matchAll(/(?:^|[^a-z0-9])(?:s(\d{1,3})[ ._-]*e(\d{1,4})|(\d{1,3})x(\d{1,4}))(?=$|[^0-9])/gi)];
  if (matches.length !== 1) return false;
  const match = matches[0];
  const rest = filename.slice(match.index + match[0].length);
  if (/^(?:[ ._-]*e\d|[ ._-]*-[ ._-]*(?:e|s\d+e|\d)|[ ._-]*x\d)/i.test(rest)) return false;
  return Number(match[1] ?? match[3]) === season && Number(match[2] ?? match[4]) === episode;
}

export function usableRelease(release, video, titleIds) {
  if (!Number.isSafeInteger(release.id) || release.id <= 0 || !titleIds.has(release.title?.id)) return false;
  if (release.title.type !== video.apiType || !release.file_name || isArchive(release.file_name)) return false;
  return video.type === 'movie' || matchesEpisode(release.file_name, video.season, video.episode);
}
