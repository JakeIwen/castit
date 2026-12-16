import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CLIENTS } from '../../node_modules/yt-cast-receiver/dist/lib/Constants.js';
import Message from '../../node_modules/yt-cast-receiver/dist/lib/app/Message.js';
import Session from '../../node_modules/yt-cast-receiver/dist/lib/app/Session.js';
import { PrivateDataStore } from '../../src/storage/private-data-store.mjs';

const pairingPath = '/api/lounge/pairing/';
const bindPath = '/api/lounge/bc/bind';
const freshScreen = { screenId: 's'.repeat(64), screenIdSecret: 'abc+/123==' };
const savedScreen = { deviceId: 'saved-device', screenId: 'saved-screen', screenIdSecret: 'saved+/==' };
const legacyId = 'l'.repeat(26);
const refreshIntervalInMillis = 60 * 60 * 1000;
const logger = { debug() {}, error() {} };

async function serveLounge(t, { generation = freshScreen, rejectedScreen } = {}) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const form = new URLSearchParams(Buffer.concat(chunks).toString());
    requests.push({ url, method: request.method, form });
    switch (url.pathname) {
      case `${pairingPath}generate_screen_id`:
        response.end(typeof generation === 'string' ? generation : JSON.stringify(generation));
        break;
      case `${pairingPath}get_lounge_token_batch`:
        response.end(JSON.stringify({ screens: form.get('screen_ids') === rejectedScreen ? [] : [
          { loungeToken: 'fixture-token', refreshIntervalInMillis },
        ] }));
        break;
      case bindPath:
        if (url.searchParams.get('RID') === 'rpc') {
          // Keep the response open like the real long poll, so it cannot reconnect mid-test.
          response.flushHeaders();
        } else {
          response.end(form.get('count') === '0' ? '[[0,["c","fixture-sid","",8]],[1,["S","fixture-gsessionid"]]]' : '');
        }
        break;
      case `${pairingPath}get_pairing_code`:
        response.end('123456789012');
        break;
      case `${pairingPath}register_pairing_code`:
        response.end();
        break;
      default:
        response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));

  const fetch = globalThis.fetch;
  const localOrigin = `http://127.0.0.1:${server.address().port}`;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://www.youtube.com');
    return fetch(localOrigin + url.pathname + url.search, options);
  });
  const setTimeout = globalThis.setTimeout;
  const refreshTimers = [];
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    const timer = setTimeout(callback, delay, ...args);
    if (delay === refreshIntervalInMillis) refreshTimers.push(timer);
    return timer;
  });
  // In 2.1.0, Session.end() does not clear the lounge-token refresh timer.
  t.after(() => refreshTimers.forEach(timer => clearTimeout(timer)));
  return requests;
}

function assertSecretParams(params, secret) {
  assert.deepEqual(params.getAll('screenIdSecret'), secret ? [secret] : []);
  assert.deepEqual(params.getAll('enforce_screen_id_secret_validation'), secret ? ['true'] : []);
}

async function runSession(t, { stored, client = CLIENTS.YT, ...options } = {}) {
  const requests = await serveLounge(t, options);
  const directory = await mkdtemp(join(tmpdir(), 'lounge-screen-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dataStore = new PrivateDataStore(directory);
  const key = `mdxContext.${client.theme}`;
  await dataStore.initialize();
  if (stored) await dataStore.set(key, stored);

  const session = new Session({ client, dataStore, screenName: 'Fixture TV', screenApp: 'ytcr', logger });
  try {
    await session.begin();
    assert.equal(await session.sendMessage(new Message(null, 'fixtureMessage')), true);
    const code = once(session.pairingCodeRequestService, 'response', { signal: AbortSignal.timeout(3000) });
    session.pairingCodeRequestService.start();
    assert.deepEqual(await code, ['123456789012']);
    await session.registerPairingCode('fixture-code');
  } finally {
    await session.end();
  }
  // The library queues the store write without awaiting it; get waits for pending writes.
  await dataStore.get(key);
  return { requests, context: await new PrivateDataStore(directory).get(key) };
}

function assertLoungeSession(requests, { screenId, screenIdSecret, tokenScreenIds, generated = true }) {
  const forPairing = name => requests.filter(request => request.url.pathname === pairingPath + name);
  const generation = forPairing('generate_screen_id');
  assert.equal(generation.length, generated ? 1 : 0);
  if (generated) {
    assert.equal(generation[0].method, 'GET');
    assert.equal(generation[0].url.searchParams.get('enable_screen_id_secret_generation'), 'true');
  }
  assert.deepEqual(forPairing('get_lounge_token_batch').map(({ url, form }) => {
    assertSecretParams(url.searchParams, undefined);
    assertSecretParams(form, undefined);
    return Object.fromEntries(form);
  }), tokenScreenIds.map(id => ({ screen_ids: id })));

  const binds = requests.filter(request => request.url.pathname === bindPath);
  assert.ok(binds.some(({ method, form }) => method === 'POST' && form.get('count') === '0'));
  assert.ok(binds.some(({ method, url }) => method === 'GET' && url.searchParams.get('RID') === 'rpc'));
  assert.ok(binds.some(({ form }) => form.get('req0__sc') === 'fixtureMessage'));
  for (const { url } of binds) assertSecretParams(url.searchParams, screenIdSecret);

  for (const name of ['get_pairing_code', 'register_pairing_code']) {
    const pairing = forPairing(name);
    assert.equal(pairing.length, 1);
    assert.equal(pairing[0].method, 'POST');
    assert.equal(pairing[0].form.get('screen_id'), screenId);
    assertSecretParams(pairing[0].form, screenIdSecret);
  }
  assert.equal(forPairing('get_pairing_code')[0].form.get('screenId'), screenIdSecret ? screenId : null);
}

test('legacy MDX context keeps its device ID, gets a new screen and secret, and the secret survives reopening the store', async t => {
  const stored = { deviceId: 'legacy-device', screenId: legacyId };
  const { requests, context } = await runSession(t, { stored });
  assertLoungeSession(requests, { ...freshScreen, tokenScreenIds: [freshScreen.screenId] });
  assert.deepEqual(context, { deviceId: stored.deviceId, ...freshScreen });
});

test('YouTube Music reuses a saved screen and secret without generating a new identity', async t => {
  const { requests, context } = await runSession(t, { client: CLIENTS.YTMUSIC, stored: savedScreen });
  assertLoungeSession(requests, { ...savedScreen, generated: false, tokenScreenIds: [savedScreen.screenId] });
  assert.deepEqual(context, savedScreen);
});

test('a failed token lookup for a stored screen regenerates both the screen ID and secret', async t => {
  const { requests, context } = await runSession(t, { stored: savedScreen, rejectedScreen: savedScreen.screenId });
  assertLoungeSession(requests, { ...freshScreen, tokenScreenIds: [savedScreen.screenId, freshScreen.screenId] });
  assert.deepEqual(context, { deviceId: savedScreen.deviceId, ...freshScreen });
});

for (const [name, generation] of [['plain text', legacyId], ['JSON without a secret', '{"screenId":"legacy"}']]) {
  test(`${name} falls back to the original text handling and sends no secret parameters`, async t => {
    const { requests, context } = await runSession(t, {
      generation, stored: savedScreen, rejectedScreen: savedScreen.screenId,
    });
    assertLoungeSession(requests, { screenId: generation, tokenScreenIds: [savedScreen.screenId, generation] });
    assert.deepEqual(context, { deviceId: savedScreen.deviceId, screenId: generation });
  });
}
