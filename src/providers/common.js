import { setTimeout as sleep } from 'node:timers/promises';
import { AddonError } from '../errors.js';
import { createRequester, httpUrl } from '../http.js';
import { isVideo } from '../matching.js';
import { JobRegistry } from '../jobs.js';
import { abortableWait, currentSignal } from '../work.js';

export class ProviderClient {
  constructor(name, code, base, apiKey, { fetchImpl, accountBackoff } = {}) {
    Object.assign(this, { name, code, base, apiKey });
    this.request = createRequester(fetchImpl, 15000, { accountBackoff, service: code, apiKey,
      // 1Fichier must inspect its response to apply explicit user/IP scope and
      // its stronger flood cooldown in addition to generic account backoff.
      rateLimitPassthrough: code === 'ONEFICHIER',
    });
  }
  error(suffix, message, status = 502) {
    return new AddonError(`${this.code}_${suffix}`, message || `${this.name} could not process this request.`, status);
  }
  async json(path, { method = 'GET', query = {}, form, json } = {}) {
    const url = new URL(path, this.base);
    url.search = new URLSearchParams(query).toString();
    const response = await this.request(url, {
      method,
      headers: { Accept: 'application/json', Authorization: `Bearer ${this.apiKey}`,
        ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...(json ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(form ? { body: new URLSearchParams(form) } : {}),
      ...(json ? { body: JSON.stringify(json) } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw this.error('AUTH_INVALID', `Check your ${this.name} API key.`);
      if (response.status === 429) throw this.error('RATE_LIMITED', `${this.name} has reached a request or account limit. Try again later.`, 503);
      throw this.error('HTTP_ERROR', `${this.name} returned HTTP ${response.status}. Check account permissions and host availability.`);
    }
    let data;
    try { data = await response.json(); }
    catch { throw this.error('INVALID_RESPONSE', `${this.name} returned an invalid response.`); }
    if (!data || typeof data !== 'object') throw this.error('INVALID_RESPONSE', `${this.name} returned an invalid response.`);
    return data;
  }
  media(url, filename, size) {
    const target = httpUrl(url);
    let decoded = '';
    try { decoded = decodeURIComponent(target?.href || ''); }
    catch { throw this.error('INVALID_LINK', `${this.name} returned a malformed media link.`); }
    // Never hand the account credential to a player, even if reflected by an upstream.
    if (!target || target.href.includes(this.apiKey) || decoded.includes(this.apiKey)) {
      throw this.error('INVALID_LINK', `${this.name} did not return a safe HTTP media link.`);
    }
    if (!isVideo(filename)) throw this.error('UNSUPPORTED_FILE', `${this.name} did not return a directly playable video file.`);
    return { url: target.href, filename, size };
  }
  oneVideo(files) {
    if (!Array.isArray(files)) throw this.error('INVALID_RESPONSE', `${this.name} returned an invalid file list.`);
    const videos = files.filter(file => file && isVideo(file.filename));
    if (videos.length !== 1) throw this.error('UNSUPPORTED_FILES', `${this.name} returned ${videos.length ? 'multiple video files' : 'no directly playable video'}. Choose a single-file release.`);
    return videos[0];
  }
}

// Store job IDs beyond individual player requests. A retry resumes processing;
// it must not repeatedly create processing jobs. State is private to this process.
export class JobProvider extends ProviderClient {
  constructor(name, code, base, apiKey, options = {}) {
    super(name, code, base, apiKey, options);
    this.wait = options.wait || sleep;
    this.now = options.now || Date.now;
    this.waitMs = options.waitMs ?? 25000;
    this.jobRegistry = options.jobRegistry || new JobRegistry({ now: this.now });
  }
  async poll(check) {
    const deadline = this.now() + this.waitMs;
    for (;;) {
      currentSignal()?.throwIfAborted();
      const result = await check();
      if (result) return result;
      if (this.now() + 5000 > deadline) throw this.error('PREPARING', `${this.name} is still preparing the file. Try the stream again shortly.`, 503);
      await abortableWait(5000, this.wait);
    }
  }
}
