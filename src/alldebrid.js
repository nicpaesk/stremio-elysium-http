import { setTimeout as sleep } from 'node:timers/promises';
import { AddonError } from './errors.js';
import { createRequester, httpUrl } from './http.js';
import { JobRegistry, providerJobRecord } from './jobs.js';
import { abortableWait, currentSignal } from './work.js';

const MESSAGES = {
  AUTH_MISSING_APIKEY: 'Set your AllDebrid API key.', AUTH_BAD_APIKEY: 'The AllDebrid API key is invalid.',
  AUTH_BLOCKED: 'AllDebrid requires confirmation of this connection. Check your AllDebrid account email.',
  NO_SERVER: 'AllDebrid does not allow this server IP. Run the add-on on an allowed connection.',
  MUST_BE_PREMIUM: 'AllDebrid premium is required for this link.',
  LINK_DOWN: 'This file is no longer available.', LINK_PASS_PROTECTED: 'This file requires a password.',
  LINK_HOST_UNAVAILABLE: 'The file host is temporarily unavailable through AllDebrid.',
  LINK_HOST_LIMIT_REACHED: 'The AllDebrid limit for this file host has been reached.',
  LINK_TOO_MANY_DOWNLOADS: 'AllDebrid has too many active downloads.',
  LINK_TEMPORARY_UNAVAILABLE: 'This link is temporarily unavailable.',
};

export class AllDebrid {
  constructor(apiKey, { fetchImpl, wait = sleep, now = Date.now, delayedWaitMs = 25000, jobRegistry, accountBackoff } = {}) {
    this.request = createRequester(fetchImpl, 15000, { accountBackoff, service: 'ALLDEBRID', apiKey,
      isRateLimited: data => data?.status !== 'success' && ['LINK_HOST_LIMIT_REACHED', 'LINK_TOO_MANY_DOWNLOADS'].includes(data?.error?.code),
    });
    this.apiKey = apiKey;
    this.wait = wait;
    this.now = now;
    this.delayedWaitMs = delayedWaitMs;
    this.jobRegistry = jobRegistry || new JobRegistry({ now });
  }
  async call(path, params) {
    const response = await this.request(`https://api.alldebrid.com/v4/${path}`, {
      method: params ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${this.apiKey}`, Accept: 'application/json', ...(params ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      ...(params ? { body: new URLSearchParams(params) } : {}),
    });
    let payload;
    try { payload = await response.json(); }
    catch { throw new AddonError('ALLDEBRID_INVALID_RESPONSE', `AllDebrid returned HTTP ${response.status} with an invalid response.`); }
    if (!response.ok || payload.status !== 'success') {
      const code = Object.hasOwn(MESSAGES, payload.error?.code || '') ? payload.error.code : null;
      // Do not reflect upstream error messages: they can contain URLs or credentials.
      throw new AddonError(code ? `ALLDEBRID_${code}` : 'ALLDEBRID_ERROR', code ? MESSAGES[code] : 'AllDebrid could not process the request.', response.status === 429 ? 503 : 502);
    }
    if (!payload.data || typeof payload.data !== 'object') throw new AddonError('ALLDEBRID_INVALID_RESPONSE', 'AllDebrid returned an invalid response.');
    return payload.data;
  }
  async resolve(link, _cacheKey) {
    return this.jobRegistry.run('alldebrid', this.apiKey, link, 30 * 60 * 1000, async job => {
      let data = job.value;
      if (!data) data = await job.submit(async () => {
        const result = await this.call('link/unlock', { link });
        return providerJobRecord(result, 'ALLDEBRID');
      });
      if (data.delayed && data.status !== 2) {
        const deadline = this.now() + this.delayedWaitMs;
        while (this.now() + 5000 <= deadline) {
          await abortableWait(5000, this.wait);
          const status = await this.call('link/delayed', { id: data.delayed });
          if (status.status === 2) {
            data = providerJobRecord({ ...data, status: status.status, link: status.link, filename: status.filename ?? data.filename, filesize: status.filesize ?? data.filesize }, 'ALLDEBRID');
            job.save(data); break;
          }
          if (status.status !== 1) {
            job.complete();
            throw new AddonError('ALLDEBRID_DELAYED_FAILED', 'AllDebrid could not prepare this file.');
          }
        }
        if (data.status !== 2) throw new AddonError('ALLDEBRID_PREPARING', 'AllDebrid is still preparing the file. Try the stream again shortly.', 503);
      }
      const target = httpUrl(data.link);
      if (!target) { job.complete(); throw new AddonError('ALLDEBRID_INVALID_LINK', 'AllDebrid did not return a playable HTTP link.'); }
      currentSignal()?.throwIfAborted();
      job.complete();
      return { url: target.href, filename: data.filename || '', size: data.filesize };
    });
  }
  async checkAccount() { await this.call('user'); }
}
