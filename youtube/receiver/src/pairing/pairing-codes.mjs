import { config } from '../config/receiver-config.mjs';

export class PairingCodes {
  constructor(service, { log = console, now = Date.now } = {}) {
    Object.assign(this, { service, log, now });
    this.code = null;
    this.expiresAt = 0;
    this.requesting = false;
    this.error = null;
    this.available = false;
    this.closed = false;
    service.on('request', () => {
      if (this.available) { this.requesting = true; this.error = null; }
    });
    service.on('response', code => this.received(code));
    service.on('error', () => this.failed());
  }

  received(raw) {
    if (!this.available) { queueMicrotask(() => this.service.stop()); return; }
    const code = String(raw).replace(/\s/g, '');
    if (!/^\d{12}$/.test(code)) { this.failed(); return; }
    this.code = code.replace(/(.{3})(?=.)/g, '$1 ');
    this.expiresAt = this.now() + config.pairingLifetimeMs;
    this.requesting = false;
    this.error = null;
  }

  failed() {
    if (!this.available) return;
    this.requesting = false;
    this.code = null;
    this.error = 'Pairing code unavailable; retrying';
    this.log.warn('Pairing code request failed');
    // The library schedules its next refresh after emitting response, even if invalid.
    queueMicrotask(() => this.service.stop());
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.refresh(), config.pairingRetryMs);
  }

  snapshot() {
    return { available: this.available, code: this.now() < this.expiresAt ? this.code : null,
      expiresAt: this.expiresAt, requesting: this.requesting, error: this.error };
  }

  refresh() {
    if (!this.available || this.requesting) return false;
    clearTimeout(this.retry);
    this.code = null;
    this.error = null;
    this.service.stop();
    this.service.start();
    return true;
  }

  start() {
    if (this.closed || this.available) return;
    this.available = true;
    this.service.start();
  }
  stop() {
    if (this.closed) return;
    this.closed = true;
    this.available = false;
    clearTimeout(this.retry);
    // If upstream is requesting, a late response schedules its next timer only
    // after emitting. Stop in received() after that timer exists instead.
    if (!this.requesting) this.service.stop();
    this.requesting = false;
    this.code = this.error = null;
    this.expiresAt = 0;
  }
}
