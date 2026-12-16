import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runReceiver } from '../../src/lifecycle/receiver-lifecycle.mjs';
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
  assert.deepEqual([1, 2, 3, 4].map(startupRetryDelay), [5_000, 10_000, 20_000, 40_000]);
  assert.equal(startupRetryDelay(7), 300_000);
  assert.equal(startupRetryDelay(500), 300_000);
});

test('Failure count survives restarts, resets on success and tolerates a damaged record', async t => {
  const { store, directory } = await tempStore(t);
  const delays = [];
  for (let attempt = 0; attempt < 3; attempt++) delays.push(await new StartupBackoff(store).failed());
  assert.deepEqual(delays, [5_000, 10_000, 20_000]);
  await new StartupBackoff(store).succeeded();
  assert.equal(await new StartupBackoff(store).failed(), 5_000);
  await writeFile(join(directory, 'startupFailures.json'), 'broken');
  assert.equal(await new StartupBackoff(store).failed(), 5_000);
});

test('Startup error description follows the cause chain without the error objects', () => {
  const missing = Object.assign(new Error('(YouTube) Query string test failed'),
    { name: 'IncompleteAPIDataError', info: { missing: ['SID', 'gsessionid'] }, loungeToken: 'secret-token' });
  const session = Object.assign(new Error('(YouTube) Failed to establish session', { cause: missing }), { name: 'SessionError' });
  const app = Object.assign(new Error('Failed to start YouTubeApp', { cause: session }), { name: 'AppError' });
  const text = describeStartupError(app);
  assert.equal(text, 'AppError: Failed to start YouTubeApp <- SessionError: (YouTube) Failed to establish session'
    + ' <- IncompleteAPIDataError: (YouTube) Query string test failed (missing SID, gsessionid)');
  assert.doesNotMatch(text, /secret-token/);
  assert.equal(describeStartupError(undefined), 'unknown error');
});

test('A failed start logs its cause, waits out the backoff, then exits nonzero', async t => {
  const { store } = await tempStore(t);
  await store.set('startupFailures', { count: 2 });
  const signals = new Map(['SIGINT', 'SIGTERM'].map(name => [name, process.listeners(name)]));
  t.after(() => {
    for (const [name, before] of signals) {
      for (const listener of process.listeners(name)) if (!before.includes(listener)) process.removeListener(name, listener);
    }
  });
  let exited;
  const exitedPromise = new Promise(resolve => { exited = resolve; });
  t.mock.method(process, 'exit', code => exited(code));
  const pairingService = Object.assign(new EventEmitter(), { start() {}, stop() {} });
  const cause = Object.assign(new Error('(YouTube) Failed to establish session'), { name: 'SessionError' });
  const receiver = Object.assign(new EventEmitter(), { status: 'stopped',
    getPairingCodeRequestService: () => pairingService, getConnectedSenders: () => [],
    start: async () => { throw Object.assign(new Error('Failed to start YouTubeApp', { cause }), { name: 'AppError' }); },
    stop: async () => {} });
  const player = { initialize: async () => {}, endSession: async () => {} };
  const errors = [];
  const slept = [];
  await runReceiver({ receiver, player, store, log: { error: m => errors.push(m), warn() {}, info() {} },
    watchHistory: { start() {}, stop() {}, snapshot: () => ({}) },
    statusListener: async () => async () => {},
    startupBackoff: new StartupBackoff(store, { sleep: async ms => { slept.push(ms); } }) });
  assert.equal(await exitedPromise, 1);
  assert.deepEqual(slept, [20_000]);
  assert.deepEqual(errors, ['Receiver startup failed: AppError: Failed to start YouTubeApp'
    + ' <- SessionError: (YouTube) Failed to establish session; exiting in 20 s']);
  assert.deepEqual(await store.get('startupFailures'), { count: 3 });
});
