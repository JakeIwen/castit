import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LOUNGE_STATE } from '../../src/lifecycle/lounge-state.mjs';

const helper = fileURLToPath(new URL('../../controller-health.sh', import.meta.url));
const connected = { ok: true, name: 'Van TV', pid: 42, instance: 'test', receiver: 'running', player: 'IDLE',
  lounge: { state: LOUNGE_STATE.CONNECTED, retryAt: null } };
const offline = { ...connected, receiver: 'stopped',
  lounge: { state: LOUNGE_STATE.OFFLINE, retryAt: '2026-12-22T10:20:30.000Z' } };

function policy(mode, status, body, dial = 'no') {
  const script = mode === 'restart' ? 'source "$1"; shift; should_restart_on_start "$1" "$2" "$3" "$4"'
    : 'source "$1"; shift; health_policy "$@"';
  const result = spawnSync('bash', ['-c', script, 'policy', helper, ...(mode === 'restart' ? [] : [mode]),
    status, typeof body === 'string' ? body : JSON.stringify(body), '42', ...(mode === 'restart' ? [] : [dial]), 'Van TV'],
  { encoding: 'utf8', env: { ...process.env, CASTIT_NODE: process.execPath } });
  assert.equal(result.error, undefined);
  assert.equal(result.stderr, '');
  return { code: result.status, output: result.stdout.trim() };
}

test('Controller status retains full health; start keeps any PID-validated API-ready receiver', () => {
  const cases = [
    ['200', { ...connected, pid: 41 }, 'yes', false, false],
    ['200', { ...connected, ok: false }, 'yes', false, false],
    ['200', { ...connected, name: 'Wrong' }, 'yes', false, false],
    ['200', { ...connected, instance: '' }, 'yes', false, false],
    ['200', '{invalid', 'yes', false, false],
    ['000', '', 'no', false, false],
    ['503', offline, 'no', true, false],
    ['200', offline, 'yes', true, false],
    ['503', connected, 'yes', true, false],
    ['200', connected, 'no', true, false],
    ['200', connected, 'yes', true, true],
  ];
  for (const [status, body, dial, ready, healthy] of cases) {
    const detail = `${status} ${JSON.stringify(body)}, DIAL=${dial}`;
    assert.equal(policy('ready', status, body, dial).code === 0, ready, detail);
    assert.equal(policy('healthy', status, body, dial).code === 0, healthy, detail);
    assert.equal(policy('restart', status, body, dial).code === 0, !ready, detail);
  }
  assert.deepEqual(policy('ready', '503', offline), { code: 0, output: LOUNGE_STATE.OFFLINE });
  assert.deepEqual(policy('healthy', '200', connected, 'yes'),
    { code: 0, output: 'Van TV healthy: PID 42, receiver running, player IDLE' });
});

test('Failed health diagnostics print only lounge state, retry time and receiver, never the response body', () => {
  assert.deepEqual(JSON.parse(policy('summary', '503', { ...offline, video: { title: 'private' } }).output),
    { 'lounge.state': LOUNGE_STATE.OFFLINE, retryAt: offline.lounge.retryAt, receiver: 'stopped' });
  assert.deepEqual(JSON.parse(policy('summary', '000', '{invalid').output),
    { 'lounge.state': null, retryAt: null, receiver: null });
});

test('Every controller source file ships in both the staging and final release copy lists', () => {
  const read = name => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8').replace(/\\\n/g, ' ');
  const controller = read('controller.sh');
  const stages = [
    ['deploy.sh staging', read('deploy.sh').match(/^\s*scp -q -r [^\n]+/m)?.[0]],
    ['controller.sh release', controller.match(/^\s*cp -R [^\n]+/m)?.[0]],
  ];
  const sources = [...controller.matchAll(/^\s*(?:source|\.)\s+([^\n]+)/gm)];
  assert.ok(sources.length > 0, 'expected controller to source its health helper');
  for (const [, argument] of sources) {
    const file = argument.match(/^"\$here\/([^"$]+)"\s*$/)?.[1];
    assert.ok(file, `unrecognized controller source: ${argument}`);
    for (const [stage, command] of stages) assert.ok(command?.includes(`"$here/${file}"`), `${stage} omits ${file}`);
  }
});
