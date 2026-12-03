import { createHash } from 'node:crypto';
import { configuredProvider } from './providers/index.js';

const fingerprint = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');

// Installation ownership and data dependencies are separate from the revision
// used to reject stale requests. Harmless edits need not discard valid data.
export function cacheScopes(config) {
  const owner = config.addonToken;
  const metadata = config.aiometadataUrl || '';
  const provider = configuredProvider(config).id;
  const providerKey = config.debridKey ?? config.alldebridKey ?? '';
  const scope = (kind, ...dependencies) => fingerprint([owner, kind, ...dependencies]);
  return {
    metadata: scope('metadata', metadata),
    manifest: scope('manifest', metadata),
    titles: scope('titles', config.elysiumKey, metadata),
    releases: scope('releases', config.elysiumKey, config.language || ''),
    hoster: scope('hoster', config.elysiumKey),
    playback: scope('playback', config.elysiumKey, provider, providerKey),
    direct: scope('direct', config.elysiumKey),
  };
}

export function clearProfileCaches(runtime, previous, { next, group } = {}) {
  const before = cacheScopes(previous), after = next ? cacheScopes(next) : null;
  const selected = group === 'search' ? ['titles', 'releases']
    : group === 'playback' ? ['hoster', 'playback', 'direct'] : Object.keys(before);
  for (const kind of selected) {
    if (after && before[kind] === after[kind]) continue;
    if (kind === 'direct') runtime.playbackLinkCache?.clearScope(before[kind]);
    else runtime.lookupCache?.clearScope(before[kind]);
  }
}
