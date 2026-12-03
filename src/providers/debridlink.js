import { JobProvider } from './common.js';
import { currentSignal } from '../work.js';
import { providerJobRecord } from '../jobs.js';

export class DebridLink extends JobProvider {
  constructor(apiKey, options) { super('Debrid-Link', 'DEBRIDLINK', 'https://debrid-link.com/api/v2/', apiKey, options); }
  async call(path, options) {
    const data = await this.json(path, options);
    if (data.success !== true) throw this.error('ERROR', 'Debrid-Link could not process the request. Check the API key, host availability, and account limits.');
    return data.value;
  }
  async checkAccount() { await this.call('account/infos'); }
  async resolve(link, _key) {
    return this.jobRegistry.run('debridlink', this.apiKey, link, 24 * 60 * 60 * 1000, async job => {
      let file = job.value;
      if (!file) {
        file = await job.submit(async () => {
          const result = await this.call('downloader/add', { method: 'POST', json: { url: link } });
          const rows = Array.isArray(result) ? result : [result];
          const selected = this.oneVideo(rows.map(row => ({ ...row, filename: row?.name })));
          if (selected.isProcessing && !selected.id) throw this.error('INVALID_RESPONSE', 'Debrid-Link omitted the processing job ID.');
          return providerJobRecord(selected, 'DEBRIDLINK');
        });
      }
      if (file.isProcessing) {
        file = await this.poll(async () => {
          const rows = await this.call('downloader/list', { query: { ids: file.id } });
          const row = Array.isArray(rows) && rows.find(row => row.id === file.id);
          if (!row) throw this.error('JOB_MISSING', 'The Debrid-Link job is unavailable. Check your provider dashboard.');
          if (row.expired) { job.complete(); throw this.error('EXPIRED', 'The Debrid-Link link expired. Select the stream again.'); }
          if (row.isProcessing) return null;
          const completed = providerJobRecord({ ...row, filename: row.name }, 'DEBRIDLINK');
          job.save(completed);
          return completed;
        });
      }
      if (file.expired) { job.complete(); throw this.error('EXPIRED', 'The Debrid-Link link expired. Select the stream again.'); }
      let result;
      try { result = this.media(file.downloadUrl, file.filename, file.size); }
      catch (error) { job.complete(); throw error; }
      currentSignal()?.throwIfAborted();
      // The registry tracks pending work only; completed media remains subject
      // to the caller's configurable playback cache.
      job.complete();
      return result;
    });
  }
}
