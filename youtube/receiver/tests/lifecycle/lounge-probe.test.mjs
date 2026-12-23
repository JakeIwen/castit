import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { probeLounge, PROBE_RESULT as RESULT } from '../../src/lifecycle/lounge-probe.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

function close(server) {
  return new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}

test('Probe uses GET, does not follow redirects and cancels rejected bodies', { timeout: 3000 }, async t => {
  const requests = [];
  const closed = new Map();
  const server = createServer((req, res) => {
    const status = Number(req.url.slice(1));
    requests.push([req.method, req.url]);
    if (status === 204 || req.url === '/destination') { res.writeHead(204).end(); return; }
    closed.set(status, once(res, 'close'));
    res.writeHead(status, status === 302 ? { Location: '/destination' } : {});
    res.write('Never finish this body');
  });
  const base = await listen(server);
  t.after(() => close(server));
  const { signal } = new AbortController();
  assert.deepEqual(await probeLounge(signal, { url: base + '/204' }), { result: RESULT.REACHABLE });
  for (const status of [200, 302, 403, 503]) {
    assert.deepEqual(await probeLounge(signal, { url: `${base}/${status}` }), { result: RESULT.REJECTED, status });
    await closed.get(status);
  }
  assert.deepEqual(requests, [204, 200, 302, 403, 503].map(status => ['GET', `/${status}`]));
});

test('Connection failure and timeout are transport failures; shutdown aborts the real request', { timeout: 3000 }, async t => {
  const server = createServer(() => {});
  const url = await listen(server);
  t.after(() => close(server));
  const abort = new AbortController();
  assert.deepEqual(await probeLounge(abort.signal, { url, timeoutMs: 50 }),
    { result: RESULT.UNREACHABLE, cause: 'TimeoutError' });
  const opened = once(server, 'request');
  const pending = probeLounge(abort.signal, { url });
  const [, response] = await opened;
  const cancelled = once(response, 'close');
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await cancelled;
  const closedServer = createServer();
  const refusedUrl = await listen(closedServer);
  await close(closedServer);
  const refused = await probeLounge(new AbortController().signal, { url: refusedUrl });
  assert.equal(refused.result, RESULT.UNREACHABLE);
  assert.match(refused.cause, /ECONNREFUSED/);
  assert.ok(!refused.cause.includes('127.0.0.1'));
});

for (const [name, code] of [['DNS', 'ENOTFOUND'], ['TLS', 'DEPTH_ZERO_SELF_SIGNED_CERT']]) {
  test(`${name} fetch failure is unreachable and exposes only its safe code`, async t => {
    // Node fetch rejects with this wrapped transport cause. Stub it so DNS policy
    // and the workstation trust store cannot turn these cases into network tests.
    const cause = Object.assign(new Error('private transport detail'), { code });
    const fetcher = t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('fetch failed', { cause }); });
    const result = await probeLounge(new AbortController().signal, { url: 'https://offline-probe.invalid' });
    assert.deepEqual(result, { result: RESULT.UNREACHABLE, cause: `Error (${code})` });
    assert.equal(fetcher.mock.callCount(), 1);
  });
}
