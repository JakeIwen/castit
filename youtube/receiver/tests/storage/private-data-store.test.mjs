import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrivateDataStore } from '../../src/storage/private-data-store.mjs';

test('Screen identity and settings survive reopening, remain private and reject corruption', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'yt-state-'));
  t.after(() => rm(directory, { recursive: true }));
  const store = new PrivateDataStore(directory);
  await store.initialize();
  const identity = { screenId: 'screen', deviceId: 'device' };
  await Promise.all([store.set('mdxContext.cl', identity), store.set('settings', { volume: 42 })]);
  const reopened = new PrivateDataStore(directory);
  assert.deepEqual(await reopened.get('mdxContext.cl'), identity);
  assert.deepEqual(await reopened.get('settings'), { volume: 42 });
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(directory, 'mdxContext.cl.json'))).mode & 0o777, 0o600);
  assert.equal(await reopened.get('missing'), null);
  await writeFile(join(directory, 'mdxContext.cl.json'), 'broken');
  await assert.rejects(reopened.get('mdxContext.cl'), SyntaxError);
  await assert.rejects(reopened.set('../escape', {}), /Invalid state key/);
});
