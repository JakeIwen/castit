import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { AppError, SessionError } from 'yt-cast-receiver';
import { listenStatus } from '../../src/http/status-server.mjs';
import { LOUNGE_STABLE_MS } from '../../src/lifecycle/lounge-lifecycle.mjs';
import { LOUNGE_STATE as STATE } from '../../src/lifecycle/lounge-state.mjs';
import { VIDEO, SECOND, settleUntil, playerFixture } from '../playback/player-fixture.mjs';
import { loungeFixture, memoryStore, REACHABLE, REJECTED, UNREACHABLE } from './lounge-fixture.mjs';

const requested = value => [202, { requested: value }];
const count = (events, name) => events.filter(event => event === name).length;

test('Offline boot serves HTTP, casts a local stream and handles queue/controls without starting the lounge', async t => {
  const loads = [];
  const playback = playerFixture({ resolver: { resolve: async id => { loads.push(id); return { local: true }; } } });
  const f = loungeFixture(t, { probe: () => UNREACHABLE, playback });
  await settleUntil(() => f.snapshot()?.lounge.retryAt);
  const [code, status] = await f.http('/api/status');
  assert.equal(code, 200);
  assert.equal(status.ok, true);
  assert.deepEqual(status.lounge, { state: STATE.OFFLINE, retryAt: new Date(f.clock.now() + 5_000).toISOString() });
  assert.equal(status.pairing.available, false);
  assert.equal((await f.http('/health'))[0], 503);
  assert.deepEqual(await f.http('/api/pairing', {}), requested(false));
  assert.deepEqual(await f.http('/api/cast', { videoId: VIDEO.id, position: 12, title: 'Saved clip' }),
    [202, { videoId: VIDEO.id, position: 12 }]);
  await settleUntil(() => f.instances[0]?.loaded);
  assert.deepEqual(f.instances[0].loaded, { id: VIDEO.id, position: 12 });
  assert.deepEqual(loads, [VIDEO.id]);
  assert.equal((await f.http('/api/status'))[1].video.title, 'Saved clip');
  assert.equal((await f.http('/api/queue', { action: 'add', videoId: SECOND.id, title: 'Next' }))[1].done, true);
  assert.equal((await f.http('/api/status'))[1].queue[0].id, SECOND.id);
  assert.equal((await f.http('/api/control', { action: 'pause' }))[1].done, true);
  assert.equal((await f.http('/api/status'))[1].player, 'PAUSED');
  const waits = [5, 10, 20, 40, 80, 160, 300, 300];
  for (const [index, seconds] of waits.entries()) {
    await settleUntil(() => f.clock.pending().includes(seconds * 1000));
    assert.equal(count(f.events, 'probe'), index + 1);
    await f.clock.fire(seconds * 1000);
  }
  assert.equal(count(f.events, 'start'), 0);
  assert.equal(count(f.events, 'pairing.start'), 0);
  assert.equal(f.logs.filter(line => line.includes('YouTube unreachable:')).length, 1);
  assert.deepEqual(f.exits, []);
});

test('Backoff leaves the API up; recovery through rejection and connection clears the count only after stability', async t => {
  let establish;
  const result = [UNREACHABLE, REJECTED];
  const f = loungeFixture(t, { store: memoryStore(2), probe: () => result.shift(),
    start: () => new Promise(resolve => { establish = resolve; }) });
  await settleUntil(() => f.snapshot()?.lounge.retryAt);
  assert.deepEqual(f.snapshot().lounge, { state: STATE.BACKOFF, retryAt: new Date(f.clock.now() + 10_000).toISOString() });
  assert.deepEqual(f.events, ['status']);
  assert.deepEqual(await f.http('/api/pairing', {}), requested(false));
  await f.clock.fire(10_000);
  await f.clock.fire(5_000);
  await settleUntil(() => establish);
  assert.deepEqual(f.snapshot().lounge, { state: STATE.CONNECTING, retryAt: null });
  assert.equal(f.snapshot().ok, true);
  assert.equal((await f.http('/health'))[0], 503);
  assert.deepEqual(await f.http('/api/pairing', {}), requested(false));
  assert.equal(count(f.events, 'pairing.start'), 0);
  await f.cast(VIDEO.id, 0, 'Connecting cast');
  await settleUntil(() => f.instances[0]?.loaded);
  establish();
  await settleUntil(() => f.state() === STATE.CONNECTED);
  assert.equal((await f.http('/health'))[0], 200);
  assert.equal((await f.http('/api/status'))[1].pairing.available, true);
  assert.deepEqual(await f.http('/api/pairing', {}), requested(true));
  assert.equal(count(f.events, 'start'), 1);
  assert.deepEqual(f.store.writes, []);
  await f.clock.fire(LOUNGE_STABLE_MS);
  await settleUntil(() => f.store.count() === 0);
  assert.deepEqual(f.store.writes, [0]);
  assert.ok(f.logs.includes('YouTube is reachable again'));
  assert.ok(f.logs.includes('YouTube reachability probe rejected (HTTP 403)'));
});

test('The idle gate re-probes after playback: an old successful probe cannot start the lounge', async t => {
  const result = [REACHABLE, UNREACHABLE, REACHABLE];
  const playback = playerFixture();
  await playback.player.play(VIDEO);
  const f = loungeFixture(t, { playback, probe: () => result.shift() });
  await settleUntil(() => f.state() === STATE.WAITING);
  assert.deepEqual(f.snapshot().lounge, { state: STATE.WAITING, retryAt: null });
  assert.deepEqual(await f.http('/api/pairing', {}), requested(false));
  assert.equal(count(f.events, 'start'), 0);
  await f.player.stop();
  await settleUntil(() => f.snapshot().lounge.retryAt);
  assert.equal(f.state(), STATE.OFFLINE);
  assert.equal(count(f.events, 'start'), 0);
  await f.clock.fire(5_000);
  await settleUntil(() => f.state() === STATE.CONNECTED);
  assert.deepEqual(f.events, ['status', 'probe', 'probe', 'probe', 'start', 'pairing.start']);
});

test('Start failure exits once, saving the counted failure before shutdown', async t => {
  const f = loungeFixture(t, { store: memoryStore(2), start: () => {
    throw new AppError('Failed to start YouTubeApp', new SessionError('(YouTube) Failed to establish session'));
  } });
  await f.clock.fire(10_000);
  await f.running;
  assert.deepEqual(f.exits, [1]);
  assert.deepEqual(f.store.writes, [3]);
  assert.equal(f.snapshot().ok, false);
  assert.deepEqual(f.events.filter(name => name !== 'pairing.stop'), ['status', 'probe', 'start', 'stop']);
  assert.ok(f.logs.includes('Receiver startup failed: AppError: Failed to start YouTubeApp'
    + ' <- SessionError: (YouTube) Failed to establish session'));
  assert.deepEqual(f.clock.pending(), []);
});

test('A timed-out start cannot become ready when its library promise resolves late', async t => {
  let establish;
  const f = loungeFixture(t, { start: () => new Promise(resolve => { establish = resolve; }) });
  await f.clock.fire(60_000);
  await f.running;
  establish();
  await new Promise(setImmediate);
  assert.deepEqual(f.exits, [1]);
  assert.deepEqual(f.store.writes, [1]);
  assert.equal(f.snapshot().ok, false);
  assert.equal(count(f.events, 'pairing.start'), 0);
  assert.ok(f.logs.includes('Receiver startup failed: StartupTimeoutError: Receiver startup timeout'));
});

test('Fatal local HTTP bind failures wait 5/10/20 seconds inside successive processes before exiting', async t => {
  const blocker = createServer();
  blocker.listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  t.after(() => new Promise(resolve => blocker.close(resolve)));
  const store = memoryStore();
  for (const ms of [5_000, 10_000, 20_000]) {
    const f = loungeFixture(t, { store, statusListener: options => listenStatus(options,
      { addresses: ['127.0.0.1'], extraAddresses: [], port: blocker.address().port }) });
    await settleUntil(() => f.clock.pending().includes(ms));
    assert.deepEqual(f.events, ['status']);
    assert.deepEqual(f.exits, []);
    assert.ok(f.logs.includes('Receiver local startup failed: Error (EADDRINUSE)'));
    await f.clock.fire(ms);
    await f.running;
    assert.deepEqual(f.exits, [1]);
    assert.ok(!f.events.includes('probe'));
  }
  assert.deepEqual(store.writes, [1, 2, 3]);
});

test('The waiting safety timer rechecks idleness even if an event was missed', async t => {
  const playback = playerFixture();
  await playback.player.play(VIDEO);
  const f = loungeFixture(t, { playback });
  await settleUntil(() => f.state() === STATE.WAITING && f.player.listenerCount('idle') === 1);
  // Simulate a lost notification without changing the real player's idle state.
  f.player.removeAllListeners('idle');
  await f.player.stop();
  assert.equal(f.player.isIdle, true);
  assert.equal(f.state(), STATE.WAITING);
  assert.ok(!f.events.includes('start'));
  await f.clock.fire(30_000);
  await settleUntil(() => f.state() === STATE.CONNECTED);
  assert.equal(count(f.events, 'probe'), 2);
  assert.equal(count(f.events, 'start'), 1);
});

test('An in-flight retry no longer advertises the elapsed retryAt', async t => {
  let polls = 0;
  const f = loungeFixture(t, { probe: signal => {
    if (++polls === 1) return UNREACHABLE;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  await settleUntil(() => f.snapshot()?.lounge.retryAt);
  assert.equal(f.snapshot().lounge.retryAt, new Date(f.clock.now() + 5_000).toISOString());
  await f.clock.fire(5_000);
  await settleUntil(() => polls === 2);
  const [code, status] = await f.http('/api/status');
  assert.equal(code, 200);
  assert.deepEqual(status.lounge, { state: STATE.OFFLINE, retryAt: null });
});
