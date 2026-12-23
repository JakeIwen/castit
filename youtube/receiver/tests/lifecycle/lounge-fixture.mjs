import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { Constants } from 'yt-cast-receiver';
import { runReceiver } from '../../src/lifecycle/receiver-lifecycle.mjs';
import { PROBE_RESULT } from '../../src/lifecycle/lounge-probe.mjs';
import { STARTUP_FAILURE_KEY } from '../../src/lifecycle/startup-failure.mjs';
import { createStatusServer } from '../../src/http/status-server.mjs';
import { playerFixture, settleUntil } from '../playback/player-fixture.mjs';

export const REACHABLE = { result: PROBE_RESULT.REACHABLE };
export const REJECTED = { result: PROBE_RESULT.REJECTED, status: 403 };
export const UNREACHABLE = { result: PROBE_RESULT.UNREACHABLE, cause: 'Error (ECONNREFUSED)' };

function clockFixture() {
  let time = Date.UTC(2026, 11, 22);
  const timers = new Set();
  const sleep = (ms, _value, { signal } = {}) => new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const finish = error => {
      timers.delete(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else { time += ms; resolve(); }
    };
    const timer = { ms, finish };
    const abort = () => finish(signal.reason);
    timers.add(timer);
    signal?.addEventListener('abort', abort, { once: true });
  });
  return { now: () => time, sleep, pending: () => [...timers].map(timer => timer.ms),
    fire: async ms => {
      await settleUntil(() => [...timers].some(timer => timer.ms === ms));
      [...timers].find(timer => timer.ms === ms).finish();
    } };
}

export function memoryStore(failures = 0) {
  const writes = [];
  return { writes, count: () => failures, initialize: async () => {},
    get: async key => key === STARTUP_FAILURE_KEY ? { count: failures } : null,
    set: async (key, { count }) => {
      assert.equal(key, STARTUP_FAILURE_KEY);
      writes.push(failures = count);
    } };
}

export function loungeFixture(t, options = {}) {
  const playback = options.playback ?? playerFixture();
  const { player } = playback;
  const store = options.store ?? memoryStore();
  const clock = clockFixture();
  const events = [];
  const exits = [];
  const logs = [];
  const signals = new EventEmitter();
  const pairing = Object.assign(new EventEmitter(), {
    start: () => events.push('pairing.start'), stop: () => events.push('pairing.stop'),
  });
  const receiver = Object.assign(new EventEmitter(), { status: Constants.STATUSES.STOPPED,
    start: async () => {
      events.push('start');
      receiver.status = Constants.STATUSES.STARTING;
      await options.start?.();
      receiver.status = Constants.STATUSES.RUNNING;
    },
    stop: async () => {
      events.push('stop');
      await options.stop?.();
      receiver.status = Constants.STATUSES.STOPPED;
    },
    getConnectedSenders: () => [], getPairingCodeRequestService: () => pairing });
  let api, base;
  const running = runReceiver({ receiver, player, store, signals, exit: code => exits.push(code),
    log: Object.fromEntries(['warn', 'info', 'error'].map(level => [level, line => logs.push(line)])),
    watchHistory: { start() {}, stop() {}, snapshot: () => ({}) },
    sleep: clock.sleep, now: clock.now,
    probe: signal => { events.push('probe'); return (options.probe ?? (() => REACHABLE))(signal); },
    statusListener: async callbacks => {
      events.push('status');
      api = callbacks;
      if (options.statusListener) return options.statusListener(callbacks);
      const server = await createStatusServer(callbacks);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      base = `http://127.0.0.1:${server.address().port}`;
      return () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    } });
  const stop = async () => { signals.emit('SIGTERM'); await running; };
  t.after(stop);
  const http = async (path, data) => {
    await settleUntil(() => base);
    const response = await fetch(base + path, data === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    return [response.status, await response.json()];
  };
  return { ...playback, clock, store, events, exits, logs, receiver, pairing, running, stop, http,
    snapshot: () => api?.snapshot(), cast: (...args) => api.cast(...args),
    state: () => api?.snapshot().lounge.state };
}
