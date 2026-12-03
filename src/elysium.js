import { AddonError } from './errors.js';
import { createRequester, readJson, httpUrl } from './http.js';

const BASE = 'https://elysium-les5zamis.com/api/v1/';

export function isDirectOneFichierUrl(value) {
  const url = httpUrl(value, { httpsOnly: true });
  return Boolean(url && !url.port && !url.search && !url.hash
    && /^[a-z]-\d+\.1fichier\.com$/i.test(url.hostname)
    && /^\/[a-z0-9]+$/i.test(url.pathname));
}

export class Elysium {
  constructor(apiKey, { fetchImpl, language = '', maxPages = 30, accountBackoff } = {}) {
    this.request = createRequester(fetchImpl, 15000, { accountBackoff, service: 'ELYSIUM', apiKey });
    this.headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };
    this.language = language;
    this.maxPages = maxPages;
  }
  async get(path, params = {}) {
    const url = new URL(path, BASE);
    url.search = new URLSearchParams(params).toString();
    return readJson(await this.request(url, { headers: this.headers }), 'ELYSIUM');
  }
  async list(path, params) {
    const rows = new Map();
    for (let page = 1; page <= this.maxPages; page++) {
      const data = await this.get(path, { ...params, page, per_page: 500 });
      if (!Array.isArray(data.data)) throw new AddonError('ELYSIUM_INVALID_RESPONSE', 'Elysium returned an invalid list.');
      for (const row of data.data) if (row && Number.isSafeInteger(row.id) && row.id > 0) rows.set(row.id, row);
      const last = Number(data.meta?.last_page);
      if (!Number.isSafeInteger(last) || last < 1) throw new AddonError('ELYSIUM_INVALID_RESPONSE', 'Elysium pagination metadata is missing or invalid.');
      if (page >= last || data.data.length === 0) return [...rows.values()];
    }
    throw new AddonError('ELYSIUM_PAGE_LIMIT', 'This search has too many pages. Narrow the language filter.');
  }
  searchTitles(query, type) { return this.list('titles', { q: query, type }); }
  releases(titleId, type) {
    return this.list('ddls', { title_id: titleId, type, ...(this.language ? { language: this.language } : {}) });
  }
  async hosterLink(ddlId) {
    if (!/^[1-9]\d{0,14}$/.test(String(ddlId))) throw new AddonError('INVALID_RELEASE', 'Invalid release ID.', 400);
    // Construct the URL ourselves: never forward credentials to a download_url from API data.
    const response = await this.request(`${BASE}ddls/${ddlId}/download`, { headers: this.headers });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      if (!response.ok) await readJson(response, 'ELYSIUM');
      await response.body?.cancel();
      throw new AddonError('ELYSIUM_INVALID_REDIRECT', 'Elysium did not return a hoster redirect.');
    }
    const target = httpUrl(response.headers.get('location'), { httpsOnly: true });
    await response.body?.cancel();
    if (!target || target.port || (!['1fichier.com', 'www.1fichier.com'].includes(target.hostname) && !isDirectOneFichierUrl(target))) {
      throw new AddonError('ELYSIUM_INVALID_REDIRECT', 'Elysium returned an unexpected hoster URL.');
    }
    return target.href;
  }
}
