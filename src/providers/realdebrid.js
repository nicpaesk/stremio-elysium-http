import { ProviderClient } from './common.js';

export class RealDebrid extends ProviderClient {
  constructor(apiKey, options) { super('Real-Debrid', 'REALDEBRID', 'https://api.real-debrid.com/rest/1.0/', apiKey, options); }
  async call(path, options) {
    const data = await this.json(path, options);
    if (data.error || data.error_code !== undefined) throw this.error('ERROR', 'Real-Debrid could not process the link. Check host availability, account limits, and allowed IPs.');
    return data;
  }
  async checkAccount() { await this.call('user'); }
  async resolve(link) {
    const data = await this.call('unrestrict/link', { method: 'POST', form: { link } });
    const file = this.oneVideo((Array.isArray(data) ? data : [data]).map(row => ({ filename: row?.filename, url: row?.download, size: row?.filesize })));
    return this.media(file.url, file.filename, file.size);
  }
}
