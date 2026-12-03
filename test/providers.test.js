import test from 'node:test';
import assert from 'node:assert/strict';
import { Elysium } from '../src/elysium.js';
import { AllDebrid } from '../src/alldebrid.js';
import { createRequester } from '../src/http.js';

const json = (body, status = 200) => Response.json(body, { status });
test('Elysium traverses pages and deduplicates IDs without putting credentials in URLs', async () => {
  const seen = [];
  const provider = new Elysium('test-elysium-secret', { fetchImpl: async (url, options) => {
    url = new URL(url); seen.push(url);
    assert.equal(options.headers.Authorization, 'Bearer test-elysium-secret');
    assert.equal(options.redirect, 'manual');
    assert.equal(url.searchParams.get('type'), 'tv');
    return json({ data: Number(url.searchParams.get('page')) === 1 ? [{ id: 1 }, { id: 2 }] : [{ id: 2 }, { id: 3 }], meta: { last_page: 2 } });
  } });
  assert.deepEqual(await provider.searchTitles('A & B', 'tv'), [{ id: 1 }, { id: 2 }, { id: 3 }]);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].searchParams.get('q'), 'A & B');
  assert.ok(seen.every(url => !url.href.includes('secret')));
});

test('Elysium fails visibly instead of silently returning truncated results', async () => {
  const provider = new Elysium('secret', { maxPages: 1, fetchImpl: async () => json({ data: [{ id: 1 }], meta: { last_page: 2 } }) });
  await assert.rejects(provider.searchTitles('Title', 'movie'), { code: 'ELYSIUM_PAGE_LIMIT' });
});

test('Elysium captures the redirect without sending its bearer token to 1Fichier', async () => {
  const calls = [];
  const provider = new Elysium('secret', { fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return new Response(null, { status: 302, headers: { Location: 'https://1fichier.com/?example' } });
  } });
  assert.equal(await provider.hosterLink(123), 'https://1fichier.com/?example');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://elysium-les5zamis.com/api/v1/ddls/123/download');
  assert.equal(calls[0].options.redirect, 'manual');
});

test('Elysium rejects invalid IDs and untrusted redirect destinations', async () => {
  for (const target of ['http://1fichier.com/?x', 'https://1fichier.com.attacker.test/?x', 'https://user:pass@1fichier.com/?x', 'https://localhost/private']) {
    const provider = new Elysium('secret', { fetchImpl: async () => new Response(null, { status: 302, headers: { Location: target } }) });
    await assert.rejects(provider.hosterLink(123), { code: 'ELYSIUM_INVALID_REDIRECT' });
    await assert.rejects(provider.hosterLink('../me'), { code: 'INVALID_RELEASE' });
  }
});

test('AllDebrid unlock uses a bearer header and POST form data', async () => {
  const provider = new AllDebrid('test-ad-secret', { fetchImpl: async (url, options) => {
    assert.equal(url, 'https://api.alldebrid.com/v4/link/unlock');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer test-ad-secret');
    assert.equal(options.body.get('link'), 'https://1fichier.com/?example');
    return json({ status: 'success', data: { link: 'https://cdn.example/video.mkv', filename: 'video.mkv', filesize: 500 } });
  } });
  assert.deepEqual(await provider.resolve('https://1fichier.com/?example', '1'), { url: 'https://cdn.example/video.mkv', filename: 'video.mkv', size: 500 });
});

test('AllDebrid polls delayed links at five-second intervals and resumes on retry', async () => {
  let now = 0, unlocks = 0, polls = 0;
  const provider = new AllDebrid('secret', {
    now: () => now, wait: async ms => { assert.equal(ms, 5000); now += ms; }, delayedWaitMs: 5000,
    fetchImpl: async (url) => {
      if (url.endsWith('unlock')) { unlocks++; return json({ status: 'success', data: { delayed: 42, filename: 'video.mkv' } }); }
      polls++;
      return json({ status: 'success', data: polls === 1 ? { status: 1 } : { status: 2, link: 'https://cdn.example/video.mkv' } });
    },
  });
  await assert.rejects(provider.resolve('https://1fichier.com/?example', '1'), { code: 'ALLDEBRID_PREPARING' });
  assert.equal((await provider.resolve('https://1fichier.com/?example', '1')).filename, 'video.mkv');
  assert.equal(unlocks, 1); assert.equal(polls, 2);
});

test('provider errors report safe messages without reflecting keys or hoster URLs', async () => {
  const provider = new AllDebrid('secret', { fetchImpl: async () => json({ status: 'error', error: { code: 'AUTH_BLOCKED', message: 'secret https://1fichier.com/?secret' } }, 403) });
  await assert.rejects(provider.resolve('https://1fichier.com/?example', '1'), error => error.code === 'ALLDEBRID_AUTH_BLOCKED' && !error.message.includes('secret'));
  const elysium = new Elysium('secret', { fetchImpl: async () => json({ token: 'secret' }, 401) });
  await assert.rejects(elysium.get('me'), { code: 'ELYSIUM_AUTH_INVALID' });
  const request = createRequester(async () => { throw new DOMException('secret URL', 'TimeoutError'); });
  await assert.rejects(request('https://example.test'), { code: 'UPSTREAM_TIMEOUT' });
});

test('AllDebrid account approval errors stay distinct and allow an immediate explicit retry', async () => {
  for (const status of [200, 403]) {
    let approved = false, calls = 0;
    const secret = 'account-approval-test-key';
    const provider = new AllDebrid(secret, { fetchImpl: async (url, options) => {
      calls++;
      assert.equal(url, 'https://api.alldebrid.com/v4/user');
      assert.equal(options.method, 'GET');
      assert.equal(options.headers.Authorization, `Bearer ${secret}`);
      return approved
        ? json({ status: 'success', data: { user: {} } })
        : json({ status: 'error', error: { code: 'AUTH_BLOCKED', message: `${secret} https://1fichier.com/?private-file` } }, status);
    } });
    await assert.rejects(provider.checkAccount(), error => {
      assert.equal(error.code, 'ALLDEBRID_AUTH_BLOCKED');
      assert.equal(error.status, 502);
      assert.match(error.message, /email/i);
      assert.ok(!error.message.includes(secret));
      assert.ok(!error.message.includes('private-file'));
      return true;
    });
    assert.equal(calls, 1, 'An approval error must not trigger automatic retries');
    approved = true;
    await provider.checkAccount();
    assert.equal(calls, 2, 'Explicit retry must recheck the account after approval');
  }
});
