import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Constants } from 'yt-cast-receiver';
import { runReceiver } from '../../src/lifecycle/receiver-lifecycle.mjs';
import { AppError, DataError, IncompleteAPIDataError, SessionError, BadResponseError } from 'yt-cast-receiver';
import { StartupBackoff, describeStartupError, startupRetryDelay } from '../../src/lifecycle/startup-failure.mjs';
import { PrivateDataStore } from '../../src/storage/private-data-store.mjs';

async function tempStore(t) {
  const directory = await mkdtemp(join(tmpdir(), 'yt-startup-'));
  t.after(() => rm(directory, { recursive: true }));
  const store = new PrivateDataStore(directory);
  await store.initialize();
  return { store, directory };
}

test('Consecutive startup failures back off exponentially up to five minutes', () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(startupRetryDelay), [0, 5_000, 10_000, 20_000, 40_000]);
  assert.equal(startupRetryDelay(7), 300_000);
  assert.equal(startupRetryDelay(500), 300_000);
});

test('Failure count survives restarts, sets the next wait, resets on success and tolerates a damaged record', async t => {
  const { store, directory } = await tempStore(t);
  const slept = [];
  const backoff = () => new StartupBackoff(store, { sleep: async ms => { slept.push(ms); } });
  const log = { warn() {} };
  assert.equal(await backoff().wait({ log }), 0);
  for (let attempt = 0; attempt < 3; attempt++) await backoff().failed();
  assert.equal(await backoff().wait({ log }), 20_000);
  await backoff().succeeded();
  assert.equal(await backoff().wait({ log }), 0);
  await writeFile(join(directory, 'startupFailures.json'), 'broken');
  assert.equal(await backoff().wait({ log }), 0);
  await backoff().failed();
  assert.equal(await backoff().wait({ log }), 5_000);
  assert.deepEqual(slept, [20_000, 5_000]);
});

test('Startup error description logs library templates but only the names of other causes', () => {
  const parse = new SyntaxError('Unexpected token in JSON at position 3: {"screenIdSecret":"private');
  const missing = new IncompleteAPIDataError('(YouTube) Query string test failed', ['SID', 'gsessionid']);
  const app = new AppError('Failed to start YouTubeApp', new SessionError('(YouTube) Failed to establish session', missing));
  assert.equal(describeStartupError(app), 'AppError: Failed to start YouTubeApp <- SessionError: (YouTube) Failed to establish session'
    + ' <- IncompleteAPIDataError: (YouTube) Query string test failed (missing SID, gsessionid)');
  const leaked = describeStartupError(new AppError('Failed to start YouTubeApp', new DataError('(YouTube) Lounge token data error', parse)));
  assert.equal(leaked, 'AppError: Failed to start YouTubeApp <- DataError: (YouTube) Lounge token data error <- SyntaxError');
  assert.equal(describeStartupError(new BadResponseError('(YouTube) Failed to register pairing code', 'https://x/?loungeIdToken=t', { status: 403 })),
    'BadResponseError: (YouTube) Failed to register pairing code (HTTP 403)');
  assert.equal(describeStartupError(Object.assign(new Error('connect 10.0.0.1:443'), { code: 'ECONNREFUSED' })), 'Error (ECONNREFUSED)');
  assert.equal(describeStartupError(undefined), 'unknown error');
});

function lifecycleFixture(t, { start }) {
  const signals = new Map(['SIGINT', 'SIGTERM'].map(name => [name, process.listeners(name)]));
  t.after(() => {
    for (const [name, before] of signals) {
      for (const listener of process.listeners(name)) if (!before.includes(listener)) process.removeListener(name, listener);
    }
  });
  let exited;
  const exit = new Promise(resolve => { exited = resolve; });
  t.mock.method(process, 'exit', code => exited(code));
  const events = [];
  const pairingService = Object.assign(new EventEmitter(), { start() {}, stop() {} });
  const receiver = Object.assign(new EventEmitter(), { status: 'stopped',
    getPairingCodeRequestService: () => pairingService, getConnectedSenders: () => [],
    start: async () => { events.push('start'); return start(); }, stop: async () => { events.push('stop'); } });
  const player = { initialize: async () => {}, endSession: async () => {},
    castQueue: { snapshot: () => [], playedSnapshot: () => [] } };
  const errors = [];
  const log = { error: m => errors.push(m), warn() {}, info() {} };
  return { exit, events, receiver, player, errors, log };
}

test('A failed start logs its cause and exits at once; the next process waits before touching the network', async t => {
  const { store } = await tempStore(t);
  await store.set('startupFailures', { count: 2 });
  const { exit, events, receiver, player, errors, log } = lifecycleFixture(t, { start: async () => {
    throw new AppError('Failed to start YouTubeApp', new SessionError('(YouTube) Failed to establish session'));
  } });
  let api;
  await runReceiver({ receiver, player, store, log,
    watchHistory: { start() {}, stop() {}, snapshot: () => ({}) },
    statusListener: async options => { api = options; events.push('status'); return async () => {}; },
    startupBackoff: new StartupBackoff(store, { sleep: async ms => { events.push(`sleep ${ms}`); } }) });
  assert.equal(await exit, 1);
  // The wait precedes every endpoint and lounge request; nothing waits after the failure.
  assert.deepEqual(events, ['sleep 10000', 'status', 'start', 'stop']);
  assert.equal(api.snapshot().ok, false);
  assert.deepEqual(errors, ['Receiver startup failed: AppError: Failed to start YouTubeApp'
    + ' <- SessionError: (YouTube) Failed to establish session']);
  assert.deepEqual(await store.get('startupFailures'), { count: 3 });
});

test('A start that outlives the timeout fails, and its late success cannot make the receiver ready', async t => {
  const { store } = await tempStore(t);
  let finish;
  const { exit, events, receiver, player, errors, log } = lifecycleFixture(t, {
    start: () => new Promise(resolve => { finish = resolve; }) });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let api;
  const started = runReceiver({ receiver, player, store, log,
    watchHistory: { start() {}, stop() {}, snapshot: () => ({}) },
    statusListener: async options => { api = options; return async () => {}; },
    startupBackoff: new StartupBackoff(store, { sleep: async () => {} }) });
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(60_000);
  assert.equal(await exit, 1);
  await started;
  receiver.status = Constants.STATUSES.RUNNING;
  finish();
  assert.equal(api.snapshot().ok, false);
  await assert.rejects(api.cast('dQw4w9WgXcQ', 0, 'title'), /Receiver not running/);
  assert.deepEqual(errors, ['Receiver startup failed: StartupTimeoutError: Receiver startup timeout']);
  assert.deepEqual(await store.get('startupFailures'), { count: 1 });
  assert.ok(events.includes('stop'));
});
