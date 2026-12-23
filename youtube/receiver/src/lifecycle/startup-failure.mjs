import { setTimeout as delay } from 'node:timers/promises';
import { YouTubeCastReceiverError } from 'yt-cast-receiver';

// The Pi's systemd has no restart backoff. Local failures wait before exit;
// failed library starts exit promptly, since upstream retries can outlive start().
export const STARTUP_FAILURE_KEY = 'startupFailures';
const FIRST_DELAY_MS = 5_000;
const MAX_DELAY_MS = 5 * 60_000;

export class StartupTimeoutError extends Error {
  constructor() { super('Receiver startup timeout'); this.name = 'StartupTimeoutError'; }
}

export function startupRetryDelay(failures) {
  return failures > 0 ? Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * 2 ** (failures - 1)) : 0;
}

export class StartupBackoff {
  #writes = Promise.resolve();
  #loungeFailure;

  constructor(store, { sleep = delay } = {}) {
    this.store = store;
    this.sleep = sleep;
  }

  async failures() {
    try {
      const count = (await this.store.get(STARTUP_FAILURE_KEY))?.count;
      return Number.isInteger(count) && count > 0 ? count : 0;
    } catch { return 0; }
  }

  async wait({ log = console, signal, onWait, failures } = {}) {
    const count = failures ?? await this.failures();
    signal?.throwIfAborted();
    const ms = startupRetryDelay(count);
    if (ms) {
      onWait?.(ms);
      log.warn(`${count} consecutive failed starts; waiting ${Math.round(ms / 1000)} s before retry`);
      await this.sleep(ms, undefined, { signal });
    }
    return ms;
  }

  #mutate(update) {
    const operation = this.#writes.then(update);
    this.#writes = operation.catch(() => {});
    return operation;
  }

  get settled() { return this.#writes; }

  failed() {
    return this.#mutate(async () => {
      const count = await this.failures() + 1;
      try { await this.store.set(STARTUP_FAILURE_KEY, { count }); } catch {}
      return count;
    });
  }

  recordLoungeFailure() {
    // Latch before the queued read/write can run, including when a stability read is in flight.
    return this.#loungeFailure ??= this.failed();
  }

  succeeded(stillConnected = () => true) {
    return this.#mutate(async () => {
      if (this.#loungeFailure || !stillConnected()) return;
      if (await this.failures() && !this.#loungeFailure && stillConnected()) {
        try { await this.store.set(STARTUP_FAILURE_KEY, { count: 0 }); } catch {}
      }
    });
  }
}

// Upstream errors nest the real cause under generic wrappers. Only messages from
// the library's own error classes (fixed templates) and this module are logged;
// any other cause, such as a JSON SyntaxError quoting private state, logs its
// name only. Error objects themselves can carry lounge tokens and are never logged.
function trusted(error) {
  return error instanceof YouTubeCastReceiverError || error instanceof StartupTimeoutError;
}

export function describeStartupError(error, { depth = 6 } = {}) {
  const parts = [];
  for (let current = error; current && parts.length < depth; current = current.cause) {
    const name = typeof current.name === 'string' && /^\w{1,60}$/.test(current.name) ? current.name : 'Error';
    let part = trusted(current) && typeof current.message === 'string' ? `${name}: ${current.message.slice(0, 200)}` : name;
    const missing = current.info?.missing;
    if (trusted(current) && Array.isArray(missing) && missing.every(field => /^\w{1,40}$/.test(field))) {
      part += ` (missing ${missing.join(', ')})`;
    }
    const status = current.info?.response?.status;
    if (Number.isInteger(status)) part += ` (HTTP ${status})`;
    if (typeof current.code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(current.code)) part += ` (${current.code})`;
    parts.push(part);
  }
  return parts.join(' <- ') || 'unknown error';
}
