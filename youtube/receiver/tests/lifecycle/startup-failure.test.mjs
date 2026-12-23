import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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


test('Read-modify-write operations serialize even when the underlying store does not', async () => {
  let count = 1;
  let release;
  const writes = [];
  const backoff = new StartupBackoff({ get: async () => ({ count }), set: async (_key, value) => {
    if (!writes.length) await new Promise(resolve => { release = resolve; });
    count = value.count;
    writes.push(count);
  } });
  const first = backoff.failed();
  const second = backoff.failed();
  await new Promise(setImmediate);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(writes, [2, 3]);
});
