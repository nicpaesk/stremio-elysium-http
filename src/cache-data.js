// Keep only data consumed by matching, episode validation, and stream output.
// Metadata identities must be validated and canonicalized before compaction:
// discarded aliases can otherwise conceal an upstream identity conflict.
function pick(value, fields) {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(fields.filter(field => Object.hasOwn(value, field))
    .map(field => [field, Array.isArray(value[field]) ? value[field].slice() : value[field]]));
}

export function compactMetadata(meta) {
  const result = pick(meta, ['name', 'type', 'id', 'imdb_id', 'tmdb_id', 'tvdb_id',
    'moviedb_id', 'year', 'releaseInfo', '_metaProvider']);
  if (Array.isArray(meta?.videos)) {
    // Keep invalid rows in place. Dropping every invalid row would turn a
    // nonempty, inconsistent episode list into an allowed missing list.
    result.videos = meta.videos.map(row => row && typeof row === 'object'
      ? pick(row, ['id', 'season', 'episode']) : null);
  }
  return result;
}

export function compactTitle(title) {
  return pick(title, ['id', 'title', 'type', 'year', 'imdb_id', 'tmdb_id', 'tvdb_id']);
}

export function compactRelease(release) {
  const result = pick(release, ['id', 'file_name', 'quality', 'language', 'subtitles', 'size_bytes']);
  if (release?.title && typeof release.title === 'object') result.title = pick(release.title, ['id', 'type']);
  return result;
}
