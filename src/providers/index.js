import { AllDebrid } from '../alldebrid.js';
import { RealDebrid } from './realdebrid.js';
import { DebridLink } from './debridlink.js';
import { Premiumize } from './premiumize.js';
import { OneFichier } from './onefichier.js';

export const PROVIDERS = Object.freeze({
  alldebrid: { name: 'AllDebrid', tag: 'AD', env: 'ALLDEBRID_API_KEY', Client: AllDebrid },
  realdebrid: { name: 'Real-Debrid', tag: 'RD', env: 'REALDEBRID_API_KEY', Client: RealDebrid },
  debridlink: { name: 'Debrid-Link', tag: 'DL', env: 'DEBRIDLINK_API_KEY', Client: DebridLink },
  premiumize: { name: 'Premiumize', tag: 'PM', env: 'PREMIUMIZE_API_KEY', Client: Premiumize },
  onefichier: { name: '1Fichier Premium', tag: '1F', env: 'ONEFICHIER_API_KEY', Client: OneFichier },
});

export function providerInfo(value = 'alldebrid') {
  const normalized = value.trim().toLowerCase().replace(/[-_]/g, '');
  const id = normalized === '1fichier' ? 'onefichier' : normalized;
  if (!Object.hasOwn(PROVIDERS, id)) throw new Error(`DEBRID_PROVIDER must be one of: ${Object.keys(PROVIDERS).join(', ')}.`);
  return { id, ...PROVIDERS[id] };
}
export function createProvider(config, options) {
  const { Client } = providerInfo(config.debridProvider);
  return new Client(config.debridKey ?? config.alldebridKey, options);
}
