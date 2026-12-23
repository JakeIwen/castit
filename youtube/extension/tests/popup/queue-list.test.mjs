import assert from 'node:assert/strict';
import test from 'node:test';
import { QueueList } from '../../popup/queue-list.mjs';
import { queueListModel } from '../../popup/state.mjs';

// A small DOM host exercises the component's actual listeners and geometry.
class Element {
  constructor(tag) {
    Object.assign(this, { tag, children: [], dataset: {}, style: {}, events: {}, attributes: new Map(),
      className: '', textContent: '', scrollTop: 0, clientHeight: 60, disabled: false });
    this.classList = {
      contains: name => this.className.split(' ').includes(name),
      add: (...names) => { this.className = [...new Set([...this.className.split(' '), ...names])].join(' '); },
      remove: (...names) => { this.className = this.className.split(' ').filter(name => !names.includes(name)).join(' '); },
      toggle: (name, enabled) => enabled ? this.classList.add(name) : this.classList.remove(name),
    };
  }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  addEventListener(type, callback) { this.events[type] = callback; }
  removeEventListener() {}
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  contains(node) { return node === this || this.children.some(child => child.contains(node)); }
  closest(tag) { return this.tag === tag ? this : this.parent?.closest(tag); }
  querySelectorAll(selector) {
    return this.children.flatMap(child => {
      const matches = selector.startsWith('.') ? child.classList.contains(selector.slice(1))
        : selector === '[data-control]' && child.dataset.control;
      return [...(matches ? [child] : []), ...child.querySelectorAll(selector)];
    });
  }
  get previousElementSibling() { return this.parent?.children[this.parent.children.indexOf(this) - 1] ?? null; }
  get lastElementChild() { return this.children.at(-1) ?? null; }
  get offsetTop() { return (this.parent?.children.indexOf(this) ?? 0) * 40; }
  get offsetHeight() { return 40; }
  getBoundingClientRect() { return { top: this.offsetTop, bottom: this.offsetTop + 40, height: 40 }; }
  setPointerCapture(id) { this.pointerId = id; }
  hasPointerCapture(id) { return this.pointerId === id; }
  releasePointerCapture() { this.pointerId = null; }
  focus() { globalThis.document.activeElement = this; }
  scrollTo({ top }) { this.scrollTop = top; }
}

function fixture(t) {
  const previous = { document: globalThis.document, window: globalThis.window,
    ResizeObserver: globalThis.ResizeObserver, requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame };
  globalThis.document = { createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag), activeElement: null };
  globalThis.window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: true }) };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  const list = new Element('ul');
  const section = new Element('section');
  const actions = [];
  const component = new QueueList({ list, section, jumpButton: new Element('button'),
    onAction: async action => { actions.push(action); }, onOpen() {} });
  t.after(() => { component.destroy(); Object.assign(globalThis, previous); });
  return { list, section, actions, component };
}

const item = key => ({ key, id: 'abcdefghijk', title: `Video ${key}` });
const status = (played = [], video = null, queue = []) => ({ played, video, queue });
const labels = list => list.children.filter(row => row.className === 'queue-label').map(row => row.textContent);
const event = fields => ({ preventDefault() {}, ...fields });
const tick = () => new Promise(resolve => setImmediate(resolve));

test('labels describe history and an empty upcoming queue without adding labels to an empty list', t => {
  const { list, section, component } = fixture(t);
  for (const [value, expected] of [
    [status(), []], [status([], null, [item(2)]), []], [status([item(1)]), ['History', 'Nothing queued']],
    [status([], item(3)), ['Nothing queued']], [status([item(1)], item(3), [item(2)]), ['History']],
  ]) {
    component.render(queueListModel(value));
    assert.deepEqual(labels(list), expected);
    assert.equal(section.hidden, !value.played.length && !value.video && !value.queue.length);
    if (value.played.length) {
      assert.equal(list.children[0].textContent, 'History');
      assert.equal(list.children[0].getAttribute('role'), 'presentation');
      assert.equal(list.children[1].dataset.kind, 'played');
    }
    const first = list.children[0];
    component.render(queueListModel(value));
    assert.equal(list.children[0], first, 'identical polls preserve existing DOM');
  }
});

test('anchor targets the current or first upcoming entry, not the history label', t => {
  const { list, component } = fixture(t);
  for (const video of [item(4), null]) {
    component.render(queueListModel(status([item(1)], video, [item(2)])));
    const target = list.children.find(row => row.dataset.kind === (video ? 'current' : 'upcoming'));
    assert.equal(list.scrollTop, target.offsetTop - 22);
  }
});

test('jump to end targets the last video rather than the empty-queue label', t => {
  const { list, component } = fixture(t);
  list.clientHeight = 80;
  for (const value of [status([item(1), item(2)], item(4)), status([item(1), item(2)]),
    status([item(1)], item(4), [item(2), item(3)])]) {
    component.render(queueListModel(value));
    const last = list.children.filter(row => row.dataset.kind).at(-1);
    const expected = Math.max(0, last.offsetTop + last.offsetHeight - list.clientHeight);
    list.scrollTop = 0;
    list.events.scroll();
    assert.equal(component.jumpButton.disabled, false);
    component.jumpToEnd();
    assert.equal(list.scrollTop, expected);
    list.events.scroll();
    assert.equal(component.jumpButton.disabled, true);
  }
});

test('history play and busy controls retain their behavior', t => {
  const { list, actions, component } = fixture(t);
  component.render(queueListModel(status([item(1)], item(4), [item(2)])));
  const play = list.querySelectorAll('.queue-play')[0];
  assert.match(play.title, /^Play again:/);
  component.setBusy(true);
  assert.equal(play.getAttribute('aria-disabled'), 'true');
  assert.ok(list.querySelectorAll('.queue-remove').every(button => button.disabled));
  assert.equal(list.querySelectorAll('.queue-drag')[0].getAttribute('aria-disabled'), 'true');
  play.events.click(event({}));
  assert.deepEqual(actions, []);
  component.setBusy(false);
  play.events.click(event({}));
  assert.deepEqual(actions, [{ action: 'play', key: 1 }]);
  assert.ok(list.querySelectorAll('.queue-remove').every(button => !button.disabled));
  assert.equal(list.querySelectorAll('.queue-drag')[0].getAttribute('aria-disabled'), 'false');
});

test('keyboard and pointer moves use upcoming indices with history labels', async t => {
  const { list, actions, component } = fixture(t);
  const model = queueListModel(status([item(1)], item(4), [item(2), item(3), item(5)]));
  component.render(model);
  let row = list.children.find(child => child.dataset.row === '2');
  row.events.keydown(event({ altKey: true, key: 'ArrowDown' }));
  await tick();
  assert.deepEqual(actions.shift(), { action: 'move', key: 2, index: 1 });
  row = list.children.find(child => child.dataset.row === '2');
  const handle = row.children[0];
  handle.events.pointerdown(event({ button: 0, pointerId: 7, clientX: 0, clientY: row.offsetTop }));
  component.pointerMove(event({ pointerId: 7, clientX: 0, clientY: 1000 }));
  component.finishDrag(true);
  await tick();
  assert.deepEqual(actions.shift(), { action: 'move', key: 2, index: 2 });
});
