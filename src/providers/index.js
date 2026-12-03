import { AllDebrid } from '../alldebrid.js';
import { RealDebrid } from './realdebrid.js';
import { DebridLink } from './debridlink.js';
import { Premiumize } from './premiumize.js';
import { OneFichier } from './onefichier.js';

// Optional, experimental resolvers for ordinary share links. Elysium's
// already-resolved download URLs do not use any of these services.
export const PROVIDERS = Object.freeze({
  alldebrid: { name: 'AllDebrid', tag: 'AD', env: 'ALLDEBRID_API_KEY', Client: AllDebrid },
  realdebrid: { name: 'Real-Debrid', tag: 'RD', env: 'REALDEBRID_API_KEY', Client: RealDebrid },
  debridlink: { name: 'Debrid-Link', tag: 'DL', env: 'DEBRIDLINK_API_KEY', Client: DebridLink },
  premiumize: { name: 'Premiumize', tag: 'PM', env: 'PREMIUMIZE_API_KEY', Client: Premiumize },
  onefichier: { name: '1Fichier Premium', tag: '1F', env: 'ONEFICHIER_API_KEY', Client: OneFichier },
});

export function providerInfo(value = 'none') {
  const normalized = value.trim().toLowerCase().replace(/[-_]/g, '');
  const id = normalized === '1fichier' ? 'onefichier' : normalized;
  if (id === 'none') return { id, name: 'Elysium direct', tag: 'HTTP', env: null, Client: null };
  if (!Object.hasOwn(PROVIDERS, id)) throw new Error(`DEBRID_PROVIDER must be one of: none, ${Object.keys(PROVIDERS).join(', ')}.`);
  return { id, ...PROVIDERS[id] };
}

export function configuredProvider(config) {
  // Preserve old in-process/single-account configurations that supplied only
  // an AllDebrid key. New configurations without a provider account are direct.
  return providerInfo(config.debridProvider ?? (config.debridKey || config.alldebridKey ? 'alldebrid' : 'none'));
}

export function createProvider(config, options) {
  const { Client } = configuredProvider(config);
  return Client ? new Client(config.debridKey ?? config.alldebridKey, options) : null;
}
