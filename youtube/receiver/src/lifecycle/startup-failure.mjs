import { YouTubeCastReceiverError } from 'yt-cast-receiver';

// Failed starts exit for systemd to retry, but the Pi's systemd (252) has no
// restart backoff, so a persistent cause (an upstream API change) would restart
// the receiver every few seconds for days. The wait happens at the start of the
// next process, before any network or API activity: a failed process exits at
// once, because the library's own retries keep running inside it.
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
  constructor(store, { sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
    this.store = store;
    this.sleep = sleep;
  }

  async failures() {
    try {
      const count = (await this.store.get(STARTUP_FAILURE_KEY))?.count;
      return Number.isInteger(count) && count > 0 ? count : 0;
    } catch { return 0; }
  }

  // Waits out the backoff earned by earlier consecutive failures; returns the wait.
  async wait({ log = console } = {}) {
    const failures = await this.failures();
    const delay = startupRetryDelay(failures);
    if (delay) {
      log.warn(`${failures} consecutive failed starts; waiting ${Math.round(delay / 1000)} s before starting`);
      await this.sleep(delay);
    }
    return delay;
  }

  async failed() {
    const count = await this.failures() + 1;
    await this.store.set(STARTUP_FAILURE_KEY, { count }).catch(() => {});
  }

  async succeeded() {
    if (await this.failures()) await this.store.set(STARTUP_FAILURE_KEY, { count: 0 }).catch(() => {});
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
