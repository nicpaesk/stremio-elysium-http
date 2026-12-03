import { JobProvider } from './common.js';

export class DebridLink extends JobProvider {
  constructor(apiKey, options) { super('Debrid-Link', 'DEBRIDLINK', 'https://debrid-link.com/api/v2/', apiKey, options); }
  async call(path, options) {
    const data = await this.json(path, options);
    if (data.success !== true) throw this.error('ERROR', 'Debrid-Link could not process the request. Check the API key, host availability, and account limits.');
    return data.value;
  }
  async checkAccount() { await this.call('account/infos'); }
  async resolve(link, key) {
    let file = this.jobs.get(key);
    if (!file) {
      const result = await this.call('downloader/add', { method: 'POST', json: { url: link } });
      const rows = Array.isArray(result) ? result : [result];
      file = this.oneVideo(rows.map(row => ({ ...row, filename: row?.name })));
      if (file.id !== undefined) this.jobs.set(key, file);
    }
    if (file.isProcessing) {
      if (!file.id) throw this.error('INVALID_RESPONSE', 'Debrid-Link omitted the processing job ID.');
      file = await this.poll(async () => {
        const rows = await this.call('downloader/list', { query: { ids: file.id } });
        const row = Array.isArray(rows) && rows.find(row => row.id === file.id);
        if (!row) throw this.error('JOB_MISSING', 'The Debrid-Link job is unavailable. Check your provider dashboard.');
        if (row.expired) { this.jobs.delete(key); throw this.error('EXPIRED', 'The Debrid-Link link expired. Select the stream again.'); }
        return row.isProcessing ? null : { ...row, filename: row.name };
      });
      this.jobs.set(key, file);
    }
    if (file.expired) { this.jobs.delete(key); throw this.error('EXPIRED', 'The Debrid-Link link expired. Select the stream again.'); }
    // Completed URLs can expire; use the add-on's short playback cache, then regenerate.
    this.jobs.delete(key);
    return this.media(file.downloadUrl, file.filename, file.size);
  }
}
