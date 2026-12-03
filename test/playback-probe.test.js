import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { checkDirectLink } from '../src/playback-probe.js';
import { runWithContext, Semaphore, WorkTracker } from '../src/work.js';

const LINK = 'https://a-123.1fichier.com/privatedownloadtoken';
const PUBLIC = [{ address: '93.184.216.34', family: 4 }];
const resolver = async () => PUBLIC;

function transport({ status = 200, headers = {}, fail = false, hang = false } = {}) {
  const calls = [];
  const requestImpl = (url, options, onResponse) => {
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    req.end = () => queueMicrotask(() => {
      if (fail) { req.emit('error', new Error(`private upstream failure: ${LINK}`)); return; }
      if (hang) return;
      const response = new EventEmitter();
      response.statusCode = status;
      response.headers = headers;
      response.destroyed = false;
      response.destroy = () => { response.destroyed = true; };
      const on = response.on.bind(response);
      response.on = (event, listener) => { assert.notEqual(event, 'data', 'HEAD probe must never consume media'); return on(event, listener); };
      calls.at(-1).response = response;
      onResponse(response);
      assert.equal(response.destroyed, true, 'response must be destroyed before its callback returns');
    });
    let agentDestroyed = false;
    const destroyAgent = options.agent.destroy.bind(options.agent);
    options.agent.destroy = () => { agentDestroyed = true; destroyAgent(); };
    calls.push({ url, options, req, onResponse, get agentDestroyed() { return agentDestroyed; } });
    return req;
  };
  return { calls, requestImpl };
}

test('direct-link probe sends only HEAD with public DNS pinned and independent verified HTTPS', async () => {
  const { calls, requestImpl } = transport();
  let resolutions = 0;
  const status = await checkDirectLink(LINK, { requestImpl, resolver: async (hostname, options) => {
    assert.equal(hostname, 'a-123.1fichier.com');
    assert.deepEqual(options, { all: true, verbatim: true });
    resolutions++;
    return resolutions === 1 ? PUBLIC : [{ address: '127.0.0.1', family: 4 }];
  } });
  assert.equal(status, 200);
  assert.equal(calls.length, 1);
  const { url, options, req, response, agentDestroyed } = calls[0];
  assert.equal(url.href, LINK);
  assert.equal(options.method, 'HEAD');
  assert.equal(options.servername, url.hostname);
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.autoSelectFamily, false);
  assert.equal(options.family, 4);
  assert.equal(options.agent.keepAlive, false);
  assert.deepEqual(options.agent.options.proxyEnv, {});
  assert.deepEqual(options.headers, { Accept: '*/*' });
  assert.equal(req.destroyed, true);
  assert.equal(response.destroyed, true);
  assert.equal(agentDestroyed, true);
  options.lookup(url.hostname, {}, (error, address, family) => {
    assert.equal(error, null); assert.equal(address, PUBLIC[0].address); assert.equal(family, 4);
  });
  options.lookup(url.hostname, { all: true }, (error, addresses) => {
    assert.equal(error, null); assert.deepEqual(addresses, PUBLIC);
  });
  assert.equal(resolutions, 1);
});

test('probe rejects unsupported URL shapes before DNS or HTTP', async () => {
  for (const value of [undefined, null, {}, 123, 'bad', 'http://a-123.1fichier.com/token',
    'https://1fichier.com/?file', 'https://www.1fichier.com/token', 'https://a-123.1fichier.com.evil.example/token',
    'https://user:password@a-123.1fichier.com/token', 'https://a-123.1fichier.com:8443/token',
    'https://a-123.1fichier.com/token?secret=1', 'https://a-123.1fichier.com/token#secret',
    'https://127.0.0.1/token', `https://a-123.1fichier.com/${'x'.repeat(8192)}`]) {
    assert.equal(await checkDirectLink(value, {
      resolver: () => assert.fail('Unexpected DNS'), requestImpl: () => assert.fail('Unexpected HTTP'),
    }), null);
  }
});

test('all DNS answers must be valid public addresses before any HTTP request', async () => {
  const blocked = [
    ['127.0.0.1', 4], ['10.0.0.1', 4], ['169.254.169.254', 4], ['100.64.0.1', 4],
    ['192.168.1.1', 4], ['192.0.2.1', 4], ['224.0.0.1', 4], ['::1', 6], ['fc00::1', 6],
    ['2001:db8::1', 6], ['::ffff:127.0.0.1', 6], ['2002:7f00:1::', 6], ['nonsense', 4], ['93.184.216.34', 6],
  ];
  const answers = [[], null, [null], ...blocked.map(([address, family]) => [...PUBLIC, { address, family }])];
  for (const addresses of answers) assert.equal(await checkDirectLink(LINK, {
    resolver: async () => addresses, requestImpl: () => assert.fail('Unexpected HTTP'),
  }), null);
  const { calls, requestImpl } = transport();
  const address = '2606:4700:4700::1111';
  assert.equal(await checkDirectLink(LINK, { resolver: async () => [{ address, family: 6 }], requestImpl }), 200);
  assert.equal(calls[0].options.family, 6);
  calls[0].options.lookup('a-123.1fichier.com', (error, selected, family) => {
    assert.equal(error, null); assert.equal(selected, address); assert.equal(family, 6);
  });
});

test('HTTP status is returned without redirects, body reading or a GET fallback', async () => {
  for (const status of [200, 206, 301, 302, 307, 308, 401, 403, 404, 405, 410, 429, 500, 503]) {
    const { calls, requestImpl } = transport({ status, headers: { location: 'http://127.0.0.1/private' } });
    assert.equal(await checkDirectLink(LINK, { resolver, requestImpl }), status);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.method, 'HEAD');
  }
  for (const status of [undefined, null, '200', 99, 600, 200.5, NaN]) {
    const { requestImpl } = transport({ status: status === undefined ? null : status });
    assert.equal(await checkDirectLink(LINK, { resolver, requestImpl }), null);
  }
});

test('DNS, connection and request failures are inconclusive without leaking upstream error text', async () => {
  assert.equal(await checkDirectLink(LINK, {
    resolver: async () => { throw new Error(LINK); }, requestImpl: () => assert.fail('Unexpected HTTP'),
  }), null);
  assert.equal(await checkDirectLink(LINK, { resolver, requestImpl: () => { throw new Error(LINK); } }), null);
  const { calls, requestImpl } = transport({ fail: true });
  assert.equal(await checkDirectLink(LINK, { resolver, requestImpl }), null);
  assert.equal(calls[0].req.destroyed, true);
  assert.equal(calls[0].agentDestroyed, true);
});

test('one deadline covers DNS and connection waits; late DNS cannot start a request', async () => {
  const dns = Promise.withResolvers();
  const status = await checkDirectLink(LINK, {
    resolver: () => dns.promise, requestImpl: () => assert.fail('Late DNS must not cause HTTP'), timeoutMs: 10,
  });
  assert.equal(status, null);
  dns.resolve(PUBLIC);
  await tick();
  const { calls, requestImpl } = transport({ hang: true });
  assert.equal(await checkDirectLink(LINK, { resolver, requestImpl, timeoutMs: 10 }), null);
  assert.equal(calls[0].req.destroyed, true);
  assert.equal(calls[0].agentDestroyed, true);
});

test('a late response after timeout is destroyed without changing the result or leaving unhandled errors', async () => {
  const { calls, requestImpl } = transport({ hang: true });
  assert.equal(await checkDirectLink(LINK, { resolver, requestImpl, timeoutMs: 10 }), null);
  const response = new EventEmitter();
  response.statusCode = 404;
  let destroyed = false;
  response.destroy = () => { destroyed = true; };
  calls[0].onResponse(response);
  assert.equal(destroyed, true);
  response.emit('error', new Error(LINK));
  calls[0].req.emit('error', new Error(LINK));
});

test('caller cancellation propagates before DNS and during an active request', async () => {
  const controller = new AbortController();
  const reason = new Error('caller cancelled');
  controller.abort(reason);
  await assert.rejects(runWithContext({ signal: controller.signal }, () => checkDirectLink(LINK, {
    resolver: () => assert.fail('Unexpected DNS'), requestImpl: () => assert.fail('Unexpected HTTP'),
  })), error => error === reason);
  const active = new AbortController();
  const { calls, requestImpl } = transport({ hang: true });
  const pending = runWithContext({ signal: active.signal }, () => checkDirectLink(LINK, { resolver, requestImpl }));
  const rejected = assert.rejects(pending, error => error === reason);
  await tick();
  active.abort(reason);
  await rejected;
  assert.equal(calls[0].req.destroyed, true);
  assert.equal(calls[0].agentDestroyed, true);
  assert.equal(getEventListeners(active.signal, 'abort').length, 0);
});

test('runtime upstream admission includes queue time and never starts expired or cancelled queued probes', async () => {
  const upstream = new Semaphore(1, 1);
  const release = await upstream.acquire();
  const options = { resolver: () => assert.fail('Queued probe must not resolve DNS'), requestImpl: () => assert.fail('Unexpected HTTP'), timeoutMs: 10 };
  assert.equal(await runWithContext({ runtime: { upstream } }, () => checkDirectLink(LINK, options)), null);
  assert.equal(upstream.queue.length, 0);
  const controller = new AbortController();
  const reason = new Error('queue cancelled');
  const pending = runWithContext({ runtime: { upstream }, signal: controller.signal }, () => checkDirectLink(LINK, { ...options, timeoutMs: 2500 }));
  const rejected = assert.rejects(pending, error => error === reason);
  controller.abort(reason);
  await rejected;
  assert.equal(upstream.queue.length, 0);
  release();
  const { requestImpl } = transport();
  assert.equal(await runWithContext({ runtime: { upstream } }, () => checkDirectLink(LINK, { resolver, requestImpl })), 200);
  assert.equal(upstream.active, 0);
});

test('a full upstream queue is inconclusive without issuing an unbudgeted request', async () => {
  const upstream = new Semaphore(1, 0);
  const release = await upstream.acquire();
  try {
    assert.equal(await runWithContext({ runtime: { upstream } }, () => checkDirectLink(LINK, {
      resolver: () => assert.fail('Unexpected DNS'), requestImpl: () => assert.fail('Unexpected HTTP'),
    })), null);
    assert.equal(upstream.active, 1);
  } finally { release(); }
});

test('timed-out DNS retains its upstream slot without blocking the request tracker', async () => {
  const dns = Promise.withResolvers();
  const upstream = new Semaphore(1, 0), taskTracker = new WorkTracker();
  let lookups = 0;
  const options = {
    resolver: () => { lookups++; return dns.promise; },
    requestImpl: () => assert.fail('Timed-out DNS must never start HTTP'), timeoutMs: 10,
  };
  const context = { runtime: { upstream }, taskTracker };
  assert.equal(await runWithContext(context, () => checkDirectLink(LINK, options)), null);
  assert.equal(upstream.active, 1);
  assert.equal(taskTracker.pending.size, 0, 'advisory DNS tails must not hold the playback response');
  assert.equal(await runWithContext(context, () => checkDirectLink(LINK, options)), null);
  assert.equal(lookups, 1, 'another probe cannot bypass the occupied DNS admission slot');
  dns.resolve(PUBLIC);
  await tick();
  assert.equal(upstream.active, 0);
  assert.equal(taskTracker.pending.size, 0);
});
