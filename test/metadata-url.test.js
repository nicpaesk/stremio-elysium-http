import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { normalizeAiometadataUrl, requestMetadataJson } from '../src/metadata-url.js';
import { createRuntime } from '../src/runtime.js';
import { runWithContext } from '../src/work.js';

const MANIFEST = 'https://metadata.example.com/private-config/manifest.json';
const ENDPOINT = 'https://metadata.example.com/private-config/meta/movie/tt1234.json';
const PUBLIC = [{ address: '93.184.216.34', family: 4 }];

function transport({ status = 200, headers = {}, chunks = ['{"meta":{"name":"Example"}}'], hang = false, error } = {}) {
  const calls = [];
  const requestImpl = (url, options, onResponse) => {
    const request = new EventEmitter();
    request.destroyed = false;
    request.destroy = () => { request.destroyed = true; };
    request.end = () => queueMicrotask(() => {
      if (error) { request.emit('error', error); return; }
      if (hang) return;
      const response = new PassThrough();
      response.statusCode = status;
      response.headers = headers;
      calls.at(-1).response = response;
      onResponse(response);
      for (const chunk of chunks) {
        if (response.destroyed) break;
        response.write(Buffer.from(chunk));
      }
      if (!response.destroyed) response.end();
    });
    calls.push({ url, options, request });
    return request;
  };
  return { calls, requestImpl };
}

test('AIOMetadata manifest normalization allows only public HTTPS manifest URL shapes', () => {
  for (const value of [undefined, '', ' \t\n ']) assert.equal(normalizeAiometadataUrl(value), '');
  assert.equal(normalizeAiometadataUrl(' https://Metadata.Example.com:443/private-config/manifest.json '), MANIFEST);
  assert.equal(normalizeAiometadataUrl('https://metadata.example.com./manifest.json'), 'https://metadata.example.com/manifest.json');
  assert.equal(normalizeAiometadataUrl('https://metadata.example.com/user%3Fpart/manifest.json'), 'https://metadata.example.com/user%3Fpart/manifest.json');
  const invalid = [
    null, [], {}, 123, false, 'not a url', 'http://metadata.example.com/manifest.json',
    'https:metadata.example.com/manifest.json', 'https://metadata.example.com/configure',
    'https://metadata.example.com/manifest.json?key=private-config',
    'https://metadata.example.com/manifest.json?', 'https://metadata.example.com/manifest.json#',
    'https://metadata.example.com/manifest.json#private-config',
    'https://user:private-config@metadata.example.com/manifest.json',
    'https://@metadata.example.com/manifest.json', 'https://metadata.example.com:8443/manifest.json',
    'https://localhost/manifest.json', 'https://sub.localhost./manifest.json',
    'https://metadata.local/manifest.json', 'https://metadata.internal/manifest.json',
    'https://metadata.home.arpa/manifest.json', 'https://metadata.onion/manifest.json',
    'https://metadata/manifest.json', 'https://bad_label.example.com/manifest.json',
    'https://127.0.0.1/manifest.json', 'https://93.184.216.34/manifest.json',
    'https://2130706433/manifest.json', 'https://0x7f000001/manifest.json',
    'https://[::1]/manifest.json', 'https://[2606:4700:4700::1111]/manifest.json',
    'https://metadata.example.com\\@localhost/manifest.json',
    'https://metadata.example.com/pri\nvate-config/manifest.json',
    `https://metadata.example.com/${'x'.repeat(4096)}/manifest.json`,
  ];
  for (const value of invalid) assert.throws(() => normalizeAiometadataUrl(value), error =>
    error.code === 'AIOMETADATA_INVALID_URL' && error.status === 400 && !error.message.includes('private-config'));
});

test('metadata fetch validates all DNS answers and pins connections to the vetted address', async () => {
  const { calls, requestImpl } = transport();
  let resolutions = 0;
  const resolver = async (host, options) => {
    assert.equal(host, 'metadata.example.com');
    assert.deepEqual(options, { all: true, verbatim: true });
    resolutions++;
    return resolutions === 1 ? PUBLIC : [{ address: '127.0.0.1', family: 4 }];
  };
  assert.deepEqual(await requestMetadataJson(ENDPOINT, { resolver, requestImpl }), { meta: { name: 'Example' } });
  assert.equal(resolutions, 1);
  assert.equal(calls.length, 1);
  const { options, url } = calls[0];
  assert.equal(url.href, ENDPOINT);
  assert.equal(options.servername, 'metadata.example.com');
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.autoSelectFamily, false);
  assert.equal(options.headers['Accept-Encoding'], 'identity');
  assert.deepEqual(options.agent.options.proxyEnv, {});
  for (let i = 0; i < 2; i++) {
    options.lookup('metadata.example.com', {}, (error, address, family) => {
      assert.equal(error, null); assert.equal(address, PUBLIC[0].address); assert.equal(family, 4);
    });
    options.lookup('metadata.example.com', { all: true }, (error, addresses) => {
      assert.equal(error, null); assert.deepEqual(addresses, PUBLIC);
    });
  }
  assert.equal(resolutions, 1, 'socket lookup never re-resolves a potentially rebound hostname');
});

test('derived metadata paths can extend a maximum-length configured manifest', async () => {
  const prefix = 'https://metadata.example.com/';
  const suffix = '/manifest.json';
  const manifest = `${prefix}${'a'.repeat(4096 - prefix.length - suffix.length)}${suffix}`;
  assert.equal(normalizeAiometadataUrl(manifest).length, 4096);
  const endpoint = manifest.replace(/manifest\.json$/, 'meta/series/tmdb%3A123456%3A10%3A100.json');
  assert.ok(endpoint.length > 4096);
  const { calls, requestImpl } = transport();
  await requestMetadataJson(endpoint, { resolver: async () => PUBLIC, requestImpl });
  assert.equal(calls[0].url.href, endpoint);
  await assert.rejects(requestMetadataJson(`${prefix}${'a'.repeat(8192)}`, {
    resolver: async () => assert.fail('must reject before DNS'), requestImpl,
  }), { code: 'AIOMETADATA_INVALID_URL' });
  assert.equal(calls.length, 1);
});

test('private, local, reserved, mapped and mixed public/private DNS answers prevent any request', async () => {
  const { calls, requestImpl } = transport();
  const blocked = [
    ['0.1.2.3', 4], ['10.2.3.4', 4], ['100.64.1.2', 4], ['127.1.2.3', 4],
    ['169.254.169.254', 4], ['172.16.0.1', 4], ['172.31.255.255', 4], ['192.0.0.8', 4],
    ['192.0.2.1', 4], ['192.88.99.1', 4], ['192.168.1.1', 4], ['198.18.0.1', 4],
    ['198.19.255.255', 4], ['198.51.100.1', 4], ['203.0.113.1', 4], ['224.0.0.1', 4],
    ['255.255.255.255', 4], ['::', 6], ['::1', 6], ['fc00::1', 6], ['fe80::1', 6],
    ['fe80::1%eth0', 6], ['ff02::1', 6], ['::ffff:127.0.0.1', 6], ['::ffff:93.184.216.34', 6],
    ['64:ff9b::a00:1', 6], ['2001:db8::1', 6], ['2001::1', 6], ['2002:7f00:1::', 6],
    ['3fff::1', 6], ['not-an-address', 4], ['93.184.216.34', 6],
  ];
  for (const [address, family] of blocked) {
    await assert.rejects(requestMetadataJson(ENDPOINT, {
      resolver: async () => [...PUBLIC, { address, family }], requestImpl,
    }), { code: 'AIOMETADATA_UNSAFE_ADDRESS' });
  }
  for (const addresses of [[], null, [null]]) await assert.rejects(requestMetadataJson(ENDPOINT, {
    resolver: async () => addresses, requestImpl,
  }), { code: 'AIOMETADATA_UNSAFE_ADDRESS' });
  assert.equal(calls.length, 0);
});

test('public IPv6 DNS answers can be used without opening IPv4 transition ranges', async () => {
  const { calls, requestImpl } = transport();
  const address = '2606:4700:4700::1111';
  await requestMetadataJson(ENDPOINT, { resolver: async () => [{ address, family: 6 }], requestImpl });
  assert.equal(calls[0].options.family, 6);
  calls[0].options.lookup('metadata.example.com', {}, (error, actual, family) => {
    assert.equal(error, null); assert.equal(actual, address); assert.equal(family, 6);
  });
});

test('metadata redirects are refused without following Location or exposing private URL data', async () => {
  for (const status of [301, 302, 307, 308]) {
    const { calls, requestImpl } = transport({ status, headers: { location: 'https://127.0.0.1/private-config' } });
    await assert.rejects(requestMetadataJson(ENDPOINT, { resolver: async () => PUBLIC, requestImpl }), error =>
      error.code === 'AIOMETADATA_REDIRECT' && !JSON.stringify(error).includes('private-config'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].response.destroyed, true);
  }
});

test('metadata failures never include credentials, URL paths, response bodies or transport errors', async () => {
  for (const options of [
    { status: 401 }, { status: 403 }, { status: 429 }, { status: 500 },
    { chunks: ['private-config secret upstream body'] },
    { error: new Error(`Failed at ${ENDPOINT}`) },
  ]) {
    const { requestImpl } = transport(options);
    await assert.rejects(requestMetadataJson(ENDPOINT, { resolver: async () => PUBLIC, requestImpl }), error =>
      error.name === 'AddonError' && !error.message.includes('private-config') && !error.message.includes('secret'));
  }
  await assert.rejects(requestMetadataJson(ENDPOINT, {
    resolver: async () => { throw new Error(ENDPOINT); }, requestImpl: () => assert.fail('must not connect'),
  }), error => error.code === 'AIOMETADATA_UNREACHABLE' && !error.message.includes('private-config'));
});

test('metadata body limits apply to announced and streamed bytes and close oversized responses', async () => {
  for (const options of [
    { headers: { 'content-length': '100' } },
    { headers: { 'content-length': 'invalid' } },
    { chunks: ['{"x":"', 'x'.repeat(30), '"}'] },
  ]) {
    const { calls, requestImpl } = transport(options);
    await assert.rejects(requestMetadataJson(ENDPOINT, { resolver: async () => PUBLIC, requestImpl, maxBytes: 20 }),
      { code: 'AIOMETADATA_RESPONSE_TOO_LARGE' });
    assert.equal(calls[0].response.destroyed, true);
  }
});

test('metadata timeout covers DNS and never launches a late request after resolution', async () => {
  let resolveDns;
  const lookup = new Promise(resolve => { resolveDns = resolve; });
  const { calls, requestImpl } = transport();
  await assert.rejects(requestMetadataJson(ENDPOINT, {
    resolver: () => lookup, requestImpl, timeoutMs: 10,
  }), { code: 'AIOMETADATA_TIMEOUT', status: 503 });
  resolveDns(PUBLIC);
  await sleep(5);
  assert.equal(calls.length, 0);
});

test('metadata timeout closes an unresponsive connected request', async () => {
  const { calls, requestImpl } = transport({ hang: true });
  await assert.rejects(requestMetadataJson(ENDPOINT, {
    resolver: async () => PUBLIC, requestImpl, timeoutMs: 10,
  }), { code: 'AIOMETADATA_TIMEOUT', status: 503 });
  assert.equal(calls[0].request.destroyed, true);
});

test('pinned metadata transport joins the shared upstream queue and cancels before connecting', async () => {
  const runtime = createRuntime({ upstreamMaxConcurrent: 1 });
  const release = await runtime.upstream.acquire();
  const controller = new AbortController();
  const { calls, requestImpl } = transport();
  const operation = runWithContext({ runtime, signal: controller.signal }, () => requestMetadataJson(ENDPOINT, {
    resolver: async () => PUBLIC, requestImpl,
  }));
  assert.equal(runtime.upstream.queue.length, 1);
  const rejected = assert.rejects(operation, { name: 'AbortError' });
  controller.abort();
  await rejected;
  assert.equal(runtime.upstream.queue.length, 0);
  assert.equal(calls.length, 0);
  release();
  assert.equal(runtime.upstream.active, 0);
});

test('pinned metadata transport honors operation cancellation and cumulative response limits', async () => {
  const runtime = createRuntime();
  const controller = new AbortController();
  const hanging = transport({ hang: true });
  const operation = runWithContext({ runtime, signal: controller.signal }, () => requestMetadataJson(ENDPOINT, {
    resolver: async () => PUBLIC, requestImpl: hanging.requestImpl,
  }));
  await sleep(0);
  const rejected = assert.rejects(operation, { name: 'AbortError' });
  controller.abort();
  await rejected;
  assert.equal(hanging.calls[0].request.destroyed, true);
  assert.equal(runtime.upstream.active, 0);

  const small = transport({ chunks: ['{"x":1}'] });
  await runWithContext({ runtime, responseBudget: { used: 0, max: 10 } }, async () => {
    await requestMetadataJson(ENDPOINT, { resolver: async () => PUBLIC, requestImpl: small.requestImpl });
    await assert.rejects(requestMetadataJson(ENDPOINT, { resolver: async () => PUBLIC, requestImpl: small.requestImpl }), { code: 'WORK_RESPONSE_LIMIT' });
  });
  assert.equal(runtime.upstream.active, 0);
});
