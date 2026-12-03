import { ProviderClient } from './common.js';

export class Premiumize extends ProviderClient {
  constructor(apiKey, options) { super('Premiumize', 'PREMIUMIZE', 'https://www.premiumize.me/api/', apiKey, options); }
  async call(path, options) {
    const data = await this.json(path, options);
    if (data.status !== 'success') throw this.error('ERROR', 'Premiumize could not process the request. Check your API key, fair-use balance, and direct-download host support.');
    return data;
  }
  async checkAccount() { await this.call('account/info'); }
  async resolve(link) {
    const data = await this.call('transfer/directdl', { method: 'POST', form: { src: link } });
    if (!Array.isArray(data.content)) throw this.error('INVALID_RESPONSE', 'Premiumize returned an invalid file list.');
    const file = this.oneVideo(data.content.map(row => ({ filename: row?.path, url: row?.link, size: row?.size })));
    return this.media(file.url, file.filename, file.size);
  }
}
