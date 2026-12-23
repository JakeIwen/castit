import assert from 'node:assert/strict';
import test from 'node:test';

function makeElement() {
  const listeners = new Map();
  const classes = new Set();
  return {
    disabled: false, textContent: '',
    classList: { toggle: (name, on) => on ? classes.add(name) : classes.delete(name) },
    addEventListener: (name, listener) => listeners.set(name, listener),
    click: () => listeners.get('click')(),
    add() {}, replaceChildren() {}, setAttribute() {},
  };
}

const status = {
  receiver: 'Van TV', ok: true, player: 'IDLE', position: 0, duration: 0, senders: 0, audioDelay: 0, speed: 1,
  volume: { level: 50, muted: false },
  quality: { selected: 'auto', options: [{ value: 'auto', label: 'Auto' }] },
};

test('the receiver status page disables only pairing while YouTube is unreachable', async t => {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, makeElement());
    return elements.get(id);
  };
  Object.assign(globalThis, {
    document: { getElementById: element, querySelectorAll: () => [] },
    Option: class {},
  });
  t.after(() => { delete globalThis.document; delete globalThis.Option; });
  let poll;
  t.mock.method(globalThis, 'setInterval', callback => { poll = callback; });
  const pending = { code: null, error: null, requesting: false };
  const unavailable = { ...pending, available: false, code: '123456', error: 'Old pairing error' };
  let pairing = unavailable;
  let resolvePost;
  t.mock.method(globalThis, 'fetch', async path => {
    if (path === '/api/status') return Response.json({ ...status, pairing });
    assert.equal(path, '/api/pairing');
    return new Promise(resolve => { resolvePost = resolve; });
  });

  await import('../../web/status.mjs');
  const code = element('code');
  const refresh = element('refresh');
  assert.equal(code.textContent, 'Phone pairing unavailable while YouTube is unreachable');
  assert.equal(element('message').textContent, '');
  assert.equal(refresh.disabled, true);
  assert.equal(element('quality').disabled, false);
  await refresh.click();
  assert.equal(resolvePost, undefined);

  pairing = { ...pending, available: true };
  await poll();
  assert.equal(code.textContent, 'Requesting code…');
  assert.equal(refresh.disabled, false);

  const request = refresh.click();
  assert.equal(refresh.disabled, true);
  pairing = unavailable;
  await poll();
  resolvePost(new Response(null, { status: 503 }));
  await request;
  assert.equal(code.textContent, 'Phone pairing unavailable while YouTube is unreachable');
  assert.equal(refresh.disabled, true);

  pairing = { ...pending, code: '654321' }; // Legacy receiver omits available.
  await poll();
  assert.equal(code.textContent, '654321');
  assert.equal(refresh.disabled, false);
  pairing = { ...pending, requesting: true };
  await poll();
  assert.equal(code.textContent, 'Requesting code…');
  assert.equal(refresh.disabled, true);

  pairing = pending;
  await poll();
  const declined = refresh.click();
  pairing = unavailable;
  resolvePost(Response.json({ requested: false }));
  await declined;
  assert.equal(code.textContent, 'Phone pairing unavailable while YouTube is unreachable');
  assert.equal(refresh.disabled, true);
});
