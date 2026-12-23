import { CommandTimeoutError } from '../host/process-command.mjs';

const PHASES = ['handoff', 'wake', 'mpv_start', 'resolve', 'load'];
export const MPV_LOAD_FAILURE = Object.freeze({
  ERROR: 'mpv could not load video',
  DISCONNECT: 'mpv disconnected during load',
});
const SAFE_FAILURES = new Set([
  'mpv IPC startup timeout', 'mpv failed to start', 'Video load timeout',
  'mpv command timeout', 'mpv connect timeout', ...Object.values(MPV_LOAD_FAILURE),
]);

export function playbackFailureReason(error) {
  if (error instanceof CommandTimeoutError) return 'command timeout';
  return SAFE_FAILURES.has(error?.message) ? error.message : null;
}

// Durations overlap; total is elapsed time, not the sum of the phases.
export class LoadTiming {
  constructor({ now = () => performance.now() } = {}) {
    this.now = now;
    this.started = now();
    this.durations = Object.fromEntries(PHASES.map(name => [name, 0]));
  }

  async measure(name, operation) {
    const started = this.now();
    try { return await operation(); }
    catch (error) { this.failedPhase ??= name; throw error; }
    finally { this.durations[name] = this.now() - started; }
  }

  report(log, outcome) {
    const phases = PHASES.map(name => `${name}=${Math.round(this.durations[name])}ms`);
    log.info?.(`Video load timing ${phases.join(' ')} total=${Math.round(this.now() - this.started)}ms outcome=${outcome}${this.path ? ` path=${this.path}` : ''}`);
  }
}
