import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from '../config/receiver-config.mjs';
import { LOUNGE_STATE } from './lounge-state.mjs';
import { probeLounge, PROBE_RESULT } from './lounge-probe.mjs';
import { StartupTimeoutError, describeStartupError, startupRetryDelay } from './startup-failure.mjs';

const STARTUP_TIMEOUT_MS = 60_000;
const IDLE_CHECK_MS = 30_000;
const WATCHDOG_INTERVAL_MS = 60_000;
const WATCHDOG_MISSES = 3;
export const LOUNGE_STABLE_MS = 10 * 60_000;

export class LoungeLifecycle {
  constructor({ receiver, player, pairing, backoff, log, signal, stop,
    sleep = delay, probe = probeLounge, now = Date.now }) {
    Object.assign(this, { receiver, player, pairing, backoff, log, signal, stop, sleep, probe, now });
    this.state = LOUNGE_STATE.BACKOFF;
    this.retryAt = null;
    this.stability = new AbortController();
    this.rejections = new Set();
  }

  snapshot() { return { state: this.state, retryAt: this.retryAt }; }

  transition(state, delayMs = 0) {
    this.state = state;
    this.retryAt = delayMs ? new Date(this.now() + delayMs).toISOString() : null;
  }

  sleepFor(ms, signal = this.signal) { return this.sleep(ms, undefined, { signal }); }

  async waitForIdle() {
    while (!this.player.isIdle) {
      const poll = new AbortController();
      const signal = AbortSignal.any([this.signal, poll.signal]);
      try {
        await Promise.race([once(this.player, 'idle', { signal }), this.sleepFor(IDLE_CHECK_MS, signal)]);
      } finally { poll.abort(); }
      this.signal.throwIfAborted();
    }
  }

  async measureReachability() {
    this.signal.throwIfAborted();
    const result = await this.probe(this.signal);
    this.signal.throwIfAborted();
    if (result.result === PROBE_RESULT.REJECTED && !this.rejections.has(result.status)) {
      this.rejections.add(result.status);
      this.log.warn(`YouTube reachability probe rejected (HTTP ${result.status})`);
    }
    return result;
  }

  async waitForReachability() {
    let misses = 0;
    while (true) {
      const { result, cause } = await this.measureReachability();
      if (result !== PROBE_RESULT.UNREACHABLE) {
        if (misses) this.log.info('YouTube is reachable again');
        return;
      }
      if (!misses) this.log.warn(`YouTube unreachable: ${cause}`);
      const ms = startupRetryDelay(++misses);
      this.transition(LOUNGE_STATE.OFFLINE, ms);
      await this.sleepFor(ms);
      this.transition(LOUNGE_STATE.OFFLINE);
    }
  }

  async startWithinDeadline() {
    const timeout = new AbortController();
    const signal = AbortSignal.any([this.signal, timeout.signal]);
    const deadline = this.sleepFor(STARTUP_TIMEOUT_MS, signal).then(() => { throw new StartupTimeoutError(); });
    const start = async () => this.receiver.start();
    try { await Promise.race([deadline, start()]); }
    finally { timeout.abort(); }
  }

  fail(message) {
    this.stability.abort();
    this.log.error(message);
    const failure = this.backoff.recordLoungeFailure();
    return this.stop(1, failure);
  }

  terminate(error) {
    if (!this.signal.aborted) return this.fail(`YouTube lounge terminated: ${describeStartupError(error)}`);
  }

  async resetAfterStability() {
    const signal = AbortSignal.any([this.signal, this.stability.signal]);
    try {
      await this.sleepFor(LOUNGE_STABLE_MS, signal);
      await this.backoff.succeeded(() => !signal.aborted && this.state === LOUNGE_STATE.CONNECTED);
    } catch (error) {
      if (!signal.aborted) this.log.warn(`YouTube lounge stability check failed: ${describeStartupError(error)}`);
    }
  }

  async watchConnection() {
    let misses = 0;
    while (misses < WATCHDOG_MISSES) {
      await this.sleepFor(WATCHDOG_INTERVAL_MS);
      const { result } = await this.measureReachability();
      misses = result === PROBE_RESULT.UNREACHABLE ? misses + 1 : 0;
    }
    this.stability.abort();
    this.transition(LOUNGE_STATE.LOST);
    this.pairing.stop();
    this.log.warn('YouTube lounge lost after sustained network loss; restarting when playback stops');
    await this.backoff.recordLoungeFailure();
    // A cast can arrive between the idle event and its waiter resuming.
    while (!this.player.isIdle) await this.waitForIdle();
    if (!this.signal.aborted) await this.stop(1);
  }

  async run() {
    try {
      await this.backoff.wait({ log: this.log, signal: this.signal,
        onWait: ms => this.transition(LOUNGE_STATE.BACKOFF, ms) });
      this.transition(LOUNGE_STATE.OFFLINE);
      while (true) {
        await this.waitForReachability();
        this.signal.throwIfAborted();
        if (this.player.isIdle) break;
        this.transition(LOUNGE_STATE.WAITING);
        await this.waitForIdle();
      }
      this.transition(LOUNGE_STATE.CONNECTING);
      await this.startWithinDeadline();
      this.signal.throwIfAborted();
      this.transition(LOUNGE_STATE.CONNECTED);
      this.pairing.start();
      this.log.info(`YouTube lounge connected; DIAL port ${config.dialPort}`);
      const stability = this.resetAfterStability();
      try { await this.watchConnection(); }
      finally { this.stability.abort(); await stability; }
    } catch (error) {
      if (!this.signal.aborted) await this.fail(`Receiver startup failed: ${describeStartupError(error)}`);
    }
  }
}
