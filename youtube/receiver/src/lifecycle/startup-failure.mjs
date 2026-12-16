// Failed starts exit for systemd to retry, but the Pi's systemd (252) has no
// restart backoff, so a persistent cause (an upstream API change) would restart
// the receiver every few seconds for days. Each start costs several CPU seconds,
// so consecutive failures wait longer before exiting; a successful start resets.
export const STARTUP_FAILURE_KEY = 'startupFailures';
const FIRST_DELAY_MS = 5_000;
const MAX_DELAY_MS = 5 * 60_000;

export function startupRetryDelay(failures) {
  return Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * 2 ** Math.max(0, failures - 1));
}

export class StartupBackoff {
  constructor(store, { sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
    this.store = store;
    this.sleep = sleep;
  }

  async #count() {
    try {
      const count = (await this.store.get(STARTUP_FAILURE_KEY))?.count;
      return Number.isInteger(count) && count > 0 ? count : 0;
    } catch { return 0; }
  }

  // Records one more consecutive failure and returns how long to wait before exiting.
  async failed() {
    const count = await this.#count() + 1;
    await this.store.set(STARTUP_FAILURE_KEY, { count }).catch(() => {});
    return startupRetryDelay(count);
  }

  async succeeded() {
    if (await this.#count()) await this.store.set(STARTUP_FAILURE_KEY, { count: 0 }).catch(() => {});
  }
}

// Upstream errors nest the real cause (an HTTP 403, missing session data) under
// generic wrappers. Their messages are fixed templates, so the chain of names and
// messages is safe to log; the error objects themselves can carry lounge tokens.
export function describeStartupError(error, { depth = 6, length = 200 } = {}) {
  const parts = [];
  for (let current = error; current && parts.length < depth; current = current.cause) {
    const name = typeof current.name === 'string' ? current.name : 'Error';
    const message = typeof current.message === 'string' ? current.message.slice(0, length) : String(current).slice(0, length);
    const missing = Array.isArray(current.info?.missing) ? ` (missing ${current.info.missing.join(', ')})` : '';
    parts.push(`${name}: ${message}${missing}`);
  }
  return parts.join(' <- ') || 'unknown error';
}
