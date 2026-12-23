import test from 'node:test';
import assert from 'node:assert/strict';
import { LOUNGE_STABLE_MS } from '../../src/lifecycle/lounge-lifecycle.mjs';
import { STARTUP_FAILURE_KEY } from '../../src/lifecycle/startup-failure.mjs';
import { LOUNGE_STATE as STATE } from '../../src/lifecycle/lounge-state.mjs';
import { VIDEO, SECOND, settleUntil, playerFixture } from '../playback/player-fixture.mjs';
import { loungeFixture, memoryStore, REACHABLE, REJECTED, UNREACHABLE } from './lounge-fixture.mjs';

test('Three connected misses are required; success and HTTP rejection both reset misses', async t => {
  const results = [REJECTED, UNREACHABLE, UNREACHABLE, REACHABLE, UNREACHABLE, UNREACHABLE, REJECTED,
    UNREACHABLE, UNREACHABLE, UNREACHABLE];
  let probes = 0;
  const f = loungeFixture(t, { probe: () => results[probes++] });
  await settleUntil(() => f.state() === STATE.CONNECTED);
  for (let n = 2; n <= results.length; n++) {
    await f.clock.fire(60_000);
    if (n < results.length) {
      await settleUntil(() => probes === n && f.clock.pending().includes(60_000));
      assert.equal(f.state(), STATE.CONNECTED);
      assert.deepEqual(f.store.writes, []);
    }
  }
  await f.running;
  assert.equal(f.state(), STATE.LOST);
  assert.equal(probes, results.length);
  assert.equal(f.logs.filter(line => line.includes('probe rejected')).length, 1);
  assert.deepEqual(f.exits, [1]);
  assert.deepEqual(f.store.writes, [1]);
  assert.deepEqual(f.clock.pending(), []);
});

for (const terminate of [false, true]) {
  test(`Sustained loss preserves paused playback until ${terminate ? 'library terminate' : 'user stop'}`, async t => {
    let initial = true;
    const f = loungeFixture(t, { probe: () => {
      if (initial) { initial = false; return REACHABLE; }
      return UNREACHABLE;
    } });
    await settleUntil(() => f.state() === STATE.CONNECTED);
    assert.equal(await f.player.play(VIDEO), true);
    assert.equal(await f.player.pause(), true);
    for (let n = 0; n < 3; n++) await f.clock.fire(60_000);
    await settleUntil(() => f.store.count() === 1 && f.player.listenerCount('idle') > 0);
    assert.deepEqual(f.snapshot().lounge, { state: STATE.LOST, retryAt: null });
    assert.equal(f.snapshot().ok, true);
    assert.equal((await f.http('/health'))[0], 503);
    assert.deepEqual(await f.http('/api/pairing', {}), [202, { requested: false }]);
    assert.deepEqual(f.clock.pending(), [30_000]);
    assert.equal(f.player.video.id, VIDEO.id);
    assert.deepEqual(f.exits, []);
    if (terminate) f.receiver.emit('terminate', new TypeError('private upstream text'));
    else await f.player.stop();
    await f.running;
    assert.deepEqual(f.exits, [1]);
    assert.deepEqual(f.store.writes, [1]);
    assert.deepEqual(f.clock.pending(), []);
    if (terminate) assert.ok(f.logs.includes('YouTube lounge terminated: TypeError'));
  });
}

test('Terminate during the stability reset read keeps the original count and adds exactly one failure', async t => {
  const store = memoryStore(3);
  const get = store.get;
  let release;
  let hold = false;
  store.get = async key => {
    const result = await get(key);
    if (hold && key === STARTUP_FAILURE_KEY) {
      hold = false;
      await new Promise(resolve => { release = resolve; });
    }
    return result;
  };
  const f = loungeFixture(t, { store });
  await f.clock.fire(20_000);
  await settleUntil(() => f.state() === STATE.CONNECTED);
  hold = true;
  await f.clock.fire(LOUNGE_STABLE_MS);
  await settleUntil(() => release);
  f.receiver.emit('terminate', Object.assign(new Error('private'), { code: 'ECONNRESET' }));
  assert.equal(f.snapshot().ok, false);
  assert.deepEqual(f.exits, []);
  release();
  await f.running;
  assert.deepEqual(store.writes, [4]);
  assert.equal(store.count(), 4);
  assert.deepEqual(f.exits, [1]);
  assert.ok(f.logs.includes('YouTube lounge terminated: Error (ECONNRESET)'));
});

for (const state of [STATE.BACKOFF, STATE.OFFLINE, STATE.WAITING, 'in-flight probe']) {
  test(`Shutdown cancels work in ${state} before exiting`, async t => {
    let probing = false;
    const playback = playerFixture();
    if (state === STATE.WAITING) await playback.player.play(VIDEO);
    const probe = signal => {
      if (state === STATE.OFFLINE) return UNREACHABLE;
      if (state !== 'in-flight probe') return REACHABLE;
      probing = true;
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
        probing = false;
        reject(signal.reason);
      }, { once: true }));
    };
    const f = loungeFixture(t, { playback, probe, store: memoryStore(state === STATE.BACKOFF ? 1 : 0) });
    await settleUntil(() => state === 'in-flight probe' ? probing
      : f.state() === state && f.clock.pending().length > 0);
    await f.stop();
    assert.deepEqual(f.exits, [0]);
    assert.deepEqual(f.store.writes, []);
    assert.deepEqual(f.clock.pending(), []);
    assert.equal(f.player.listenerCount('idle'), 0);
    assert.equal(probing, false);
    assert.ok(!f.events.includes('start'));
  });
}

for (const [name, path, body] of [
  ['queue add', '/api/queue', { action: 'add', videoId: SECOND.id, title: 'Late' }],
  ['queue play', '/api/queue', { action: 'play' }],
  ['control Next', '/api/control', { action: 'next' }],
  ['cast', '/api/cast', { videoId: VIDEO.id, title: 'Late cast' }],
  ['pairing', '/api/pairing', {}],
]) {
  test(`Watchdog shutdown rejects ${name} while receiver.stop is still pending`, async t => {
    let probes = 0;
    let releaseStop;
    const holdStop = new Promise(resolve => { releaseStop = resolve; });
    const f = loungeFixture(t, { probe: () => ++probes === 1 ? REACHABLE : UNREACHABLE, stop: () => holdStop });
    try {
      await settleUntil(() => f.state() === STATE.CONNECTED);
      const queued = f.player.castQueue.add(VIDEO.id, 'Keep queued');
      const queue = f.player.castQueue.snapshot();
      for (let n = 0; n < 3; n++) await f.clock.fire(60_000);
      await settleUntil(() => f.events.includes('stop'));
      assert.deepEqual(f.exits, []);
      const [code, status] = await f.http('/api/status');
      assert.equal(code, 200);
      assert.equal(status.ok, false);
      assert.equal((await f.http('/health'))[0], 503);
      assert.equal((await f.http('/api/library'))[0], 200);
      assert.deepEqual(await f.http(path, name === 'queue play' ? { ...body, key: queued.key } : body),
        [503, { error: 'Receiver stopping' }]);
      assert.deepEqual(f.player.castQueue.snapshot(), queue);
      assert.deepEqual(f.instances, []);
      assert.equal(f.player.isIdle, true);
    } finally { releaseStop(); }
    await f.running;
    assert.deepEqual(f.exits, [1]);
  });
}
