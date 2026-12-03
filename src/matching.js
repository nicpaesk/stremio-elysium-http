export function parseVideoId(type, id) {
  const movie = /^(tt\d{7,10})$/.exec(id);
  const series = /^(tt\d{7,10}):(\d{1,3}):(\d{1,4})$/.exec(id);
  if (type === 'movie' && movie) return { type, apiType: 'movie', imdbId: movie[1] };
  if (type === 'series' && series && Number(series[3]) > 0) {
    return { type, apiType: 'tv', imdbId: series[1], season: Number(series[2]), episode: Number(series[3]) };
  }
  return null;
}

const normalize = value => String(value || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const numericId = value => /^\d+$/.test(String(value)) && Number(value) > 0 ? Number(value) : null;
export function matchTitles(titles, meta, video) {
  const tmdb = numericId(meta.moviedb_id ?? meta.tmdb_id);
  const candidates = titles.filter(title => title.type === video.apiType);
  const byId = candidates.filter(title => {
    const candidateTmdb = numericId(title.tmdb_id);
    if (tmdb && candidateTmdb) return candidateTmdb === tmdb;
    return title.imdb_id === video.imdbId;
  });
  if (byId.length) return byId;
  const year = String(meta.year || meta.releaseInfo || '').match(/^\d{4}/)?.[0];
  if (!year) return [];
  const fallback = candidates.filter(title => {
    if (title.imdb_id && title.imdb_id !== video.imdbId) return false;
    if (tmdb && numericId(title.tmdb_id)) return false;
    return String(title.year) === year && normalize(title.title) === normalize(meta.name);
  });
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
