import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PlayerStatus } from '../../src/playback/player.mjs';
import { LOUNGE_STATE } from '../../src/lifecycle/lounge-state.mjs';
import { loungeFixture } from '../lifecycle/lounge-fixture.mjs';
import { playerFixture, FakeMpv, VIDEO, settleUntil } from './player-fixture.mjs';

function untilIdle(player) { return once(player, 'idle', { signal: AbortSignal.timeout(1_000) }); }

test('Pending play counts as busy and cancellation before LOADING notifies idle without a state event', async t => {
  const { player, events, instances } = playerFixture();
  t.after(() => player.endSession());
  const idle = untilIdle(player);
  assert.equal(player.isIdle, true);
  const playing = player.play(VIDEO);
  assert.equal(player.isIdle, false);
  assert.deepEqual(events, []);
  const stopping = player.stop();
  assert.equal(player.isIdle, false);
  assert.equal(await playing, false);
  await stopping;
  await idle;
  assert.equal(player.isIdle, true);
  assert.deepEqual(events, []);
  assert.deepEqual(instances, []);
});

test('A failed load emits idle after STOPPED and releases the lounge idle waiter', async t => {
  let rejectLoad;
  class FailingMpv extends FakeMpv {
    load() { return new Promise((_resolve, reject) => { rejectLoad = reject; }); }
  }
  const playback = playerFixture({ createMpv: () => new FailingMpv() });
  const playing = playback.player.play(VIDEO);
  await settleUntil(() => rejectLoad);
  try {
    const f = loungeFixture(t, { playback });
    await settleUntil(() => f.state() === LOUNGE_STATE.WAITING);
    const idle = untilIdle(f.player);
    assert.equal(f.player.isIdle, false);
    rejectLoad(new Error('unavailable'));
    assert.equal(await playing, false);
    await idle;
    assert.equal(f.player.isIdle, true);
    assert.equal(f.player.status, PlayerStatus.STOPPED);
    await settleUntil(() => f.state() === LOUNGE_STATE.CONNECTED);
  } finally { rejectLoad(new Error('fixture cleanup')); }
});

test('A failed quality reload emits idle but retains the paused retry target', async t => {
  let rejectLoad;
  let fail = false;
  class ReloadMpv extends FakeMpv {
    load(...args) {
      return fail ? new Promise((_resolve, reject) => { rejectLoad = reject; }) : super.load(...args);
    }
  }
  const playback = playerFixture({ createMpv: () => new ReloadMpv() });
  const { player } = playback;
  assert.equal(await player.play(VIDEO, 23), true);
  assert.equal(await player.pause(), true);
  assert.equal(player.isIdle, false);
  fail = true;
  assert.equal(await player.setQuality('360'), true);
  await settleUntil(() => rejectLoad);
  try {
    const f = loungeFixture(t, { playback });
    await settleUntil(() => f.state() === LOUNGE_STATE.WAITING);
    const idle = untilIdle(player);
    rejectLoad(new Error('unavailable'));
    await idle;
    assert.equal(player.isIdle, true);
    await settleUntil(() => player.quality.error && f.state() === LOUNGE_STATE.CONNECTED);
    fail = false;
    assert.equal(await player.setQuality('360'), true);
    await settleUntil(() => !player.quality.loading);
    assert.equal(player.status, PlayerStatus.PAUSED);
    assert.equal(player.video.id, VIDEO.id);
    assert.equal(player.position, 23);
    const stopped = untilIdle(player);
    await player.stop();
    await stopped;
    assert.equal(player.isIdle, true);
  } finally { rejectLoad(new Error('fixture cleanup')); }
});
