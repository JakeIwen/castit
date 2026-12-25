import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PairingCodes } from '../../src/pairing/pairing-codes.mjs';
import { config } from '../../src/config/receiver-config.mjs';
import { quiet } from '../playback/player-fixture.mjs';

test('Pairing code expires, supports refresh and does not expose invalid server text', async t => {
  const service = new EventEmitter();
  let starts = 0;
  service.start = () => { starts++; service.emit('request'); };
  service.stop = () => {};
  let now = 100;
  const pairing = new PairingCodes(service, { log: quiet, now: () => now });
  t.after(() => pairing.stop());
  pairing.start();
  assert.equal(pairing.refresh(), false);
  service.emit('response', '123456789012');
  assert.equal(pairing.snapshot().code, '123 456 789 012');
  now += config.pairingLifetimeMs;
  assert.equal(pairing.snapshot().code, null);
  assert.equal(pairing.refresh(), true);
  assert.equal(starts, 2);
  service.emit('response', '<html>private upstream error</html>');
  assert.equal(pairing.snapshot().code, null);
  assert.equal(pairing.snapshot().error, 'Pairing code unavailable; retrying');
});
