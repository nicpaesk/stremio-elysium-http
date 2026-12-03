import { loadConfig } from '../src/config.js';
import { createAddon } from '../src/addon.js';
import { Elysium } from '../src/elysium.js';
import { AllDebrid } from '../src/alldebrid.js';
import { publicError } from '../src/errors.js';

// Read-only by default. --resolve follows ONE release redirect and unlocks it;
// this increments Elysium's downloads_count but does not download the movie.
try {
  const config = loadConfig();
  const elysium = new Elysium(config.elysiumKey);
  await elysium.get('me');
  console.log('Elysium authentication: OK');
  const alldebrid = new AllDebrid(config.alldebridKey);
  const account = await alldebrid.call('user');
  console.log(`AllDebrid authentication: OK; premium: ${Boolean(account.user?.isPremium)}`);
  const addon = createAddon(config, { elysium, alldebrid });
  const id = process.env.SMOKE_ID || 'tt0133093';
  const type = id.includes(':') ? 'series' : 'movie';
  const { streams } = await addon.streams(type, id);
  console.log(`Stremio stream lookup: ${streams.length} results`);
  if (!streams.length) { console.log('No matching releases; playback was not checked.'); process.exitCode = 1; }
  if (process.argv.includes('--resolve') && streams.length) {
    const releaseId = new URL(streams[0].url).pathname.split('/').at(-1);
    await addon.play(releaseId);
    console.log('Selected release resolved to a playable HTTP URL. URL omitted; no media downloaded.');
  }
} catch (error) {
  const safe = publicError(error);
  console.error(`${safe.code}: ${safe.message}`);
  process.exitCode = 1;
}
