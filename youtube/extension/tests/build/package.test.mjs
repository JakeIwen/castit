import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { copyFile, cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import '../../config.js';
import { startReceiver, videoId } from '../background/receiver-fixture.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const config = globalThis.VAN_TV_CONFIG;
const examplePath = new URL('../../../local.example.json', import.meta.url);
const execFileAsync = promisify(execFile);

async function checkout(t) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'castit-firefox-')));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const dir = join(workspace, 'firefox');
  // No private local.json or prior build output is present in this checkout.
  await cp(root, dir, { recursive: true, filter: path => !path.startsWith(`${root}dist`) });
  await copyFile(examplePath, join(workspace, 'local.example.json'));
  return dir;
}

function build(dir, localConfig = '../local.example.json', ...args) {
  return execFileSync('/bin/zsh', [join(dir, 'build.zsh'), ...args], {
    cwd: dir, env: { ...process.env, CASTIT_LOCAL_CONFIG: localConfig }, encoding: 'utf8',
  }).trim();
}

async function generated(dir, file) {
  return readFile(join(dir, 'dist/extension', file), 'utf8');
}

test('XPI and unpacked extension match the example config without a private local.json', async t => {
  const dir = await checkout(t);
  const example = JSON.parse(await readFile(examplePath, 'utf8')).senders;
  const output = build(dir);
  assert.equal(output, join(dir, 'dist/van-tv.xpi'));
  const files = execFileSync('/usr/bin/unzip', ['-Z1', output], { encoding: 'utf8' }).trim().split('\n');
  const manifest = JSON.parse(execFileSync('/usr/bin/unzip', ['-p', output, 'manifest.json'], { encoding: 'utf8' }));
  const template = JSON.parse(await readFile(join(root, 'manifest.template.json'), 'utf8'));
  const hosts = example.receiverUrls.map(value => {
    const url = new URL(value);
    return `${url.protocol}//${url.hostname}/*`;
  });
  template.browser_specific_settings.gecko.id = example.extensionId;
  template.permissions.push(...new Set(hosts));
  assert.deepEqual(manifest, template);
  assert.equal(manifest.manifest_version, 2);
  assert.equal(manifest.browser_action.default_popup, undefined);
  assert.equal(manifest.sidebar_action.open_at_install, false);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(manifest.content_scripts[0].matches, config.youtube.contentMatches);
  assert.deepEqual(Object.keys(manifest.commands), [config.command, config.sidebarShortcut.command]);
  assert.equal(manifest.commands[config.command].suggested_key.default, 'Alt+Shift+V');
  // commands.update can only rebind a declared command; its F16 default would fail manifest validation.
  assert.equal(manifest.commands[config.sidebarShortcut.command].suggested_key, undefined);
  const background = await generated(dir, manifest.background.page);
  const scripts = [...background.matchAll(/<script\b[^>]*src="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(scripts, ['../local-config.js', 'main.mjs']);
  const required = [manifest.background.page, ...scripts.map(path => join(dirname(manifest.background.page), path)), manifest.sidebar_action.default_panel,
    manifest.browser_action.default_icon, ...manifest.content_scripts.flatMap(item => [...item.js, ...item.css])];
  for (const path of required) assert.ok(files.includes(path), `Packaged ${path}`);
  for (const file of files) {
    const archived = execFileSync('/usr/bin/unzip', ['-p', output, file]);
    assert.deepEqual(archived, await readFile(join(dir, 'dist/extension', file)));
  }
  const context = {};
  runInNewContext(await generated(dir, 'local-config.js'), context);
  runInNewContext(await generated(dir, 'config.js'), context);
  assert.deepEqual(JSON.parse(JSON.stringify(context.VAN_TV_CONFIG.receiverUrls)), example.receiverUrls);
  assert.deepEqual(Object.keys(context.VAN_TV_LOCAL), ['receiverUrls']);
  assert.equal(Object.isFrozen(context.VAN_TV_CONFIG.receiverUrls), true);
  assert.ok(files.includes('background/receiver-client.mjs'));
  assert.ok(files.includes('popup/queue-list.mjs'));
  assert.ok(files.includes('youtube/video-url.mjs'));
  assert.ok(files.includes('playback/diagnostics.mjs'));
  assert.ok(files.every(path => !path.startsWith('tests/') && !path.endsWith('.test.mjs')));
  for (const excluded of ['build.zsh', 'build/generate-config.mjs', 'manifest.template.json', 'README.md', 'local.json']) {
    assert.equal(files.includes(excluded), false);
  }
  assert.equal(manifest.web_accessible_resources, undefined);
});

test('generated receiver URLs drive the default client through a real local HTTP cast', async t => {
  const dir = await checkout(t);
  const fixture = await startReceiver(t);
  const example = JSON.parse(await readFile(examplePath, 'utf8'));
  example.senders.receiverUrls = [fixture.url];
  const path = join(dir, 'test-local.json');
  await writeFile(path, JSON.stringify(example));
  build(dir, path);
  await execFileAsync(process.execPath, ['--input-type=module', '-e', `
    import './dist/extension/local-config.js';
    import { createReceiverClient } from './dist/extension/background/receiver-client.mjs';
    await createReceiverClient().cast('${videoId}', 12.5);
  `], { cwd: dir });
  assert.deepEqual(fixture.requests.map(request => [request.path, request.body]), [
    ['/api/status', null], ['/api/cast', { videoId, position: 12.5 }],
  ]);
});

test('build preserves HTTPS and URL order, strips trailing slashes and deduplicates host permissions', async t => {
  const dir = await checkout(t);
  const local = JSON.parse(await readFile(examplePath, 'utf8'));
  local.senders.receiverUrls = ['https://receiver.example:9443/', 'http://localhost:8795', 'https://receiver.example:9000'];
  const path = join(dir, 'test-local.json');
  await writeFile(path, JSON.stringify(local));
  build(dir, path);
  const manifest = JSON.parse(await generated(dir, 'manifest.json'));
  assert.deepEqual(manifest.permissions, ['contextMenus', 'tabs', 'https://www.youtube.com/*',
    'https://receiver.example/*', 'http://localhost/*']);
  const context = {};
  runInNewContext(await generated(dir, 'local-config.js'), context);
  assert.deepEqual(JSON.parse(JSON.stringify(context.VAN_TV_LOCAL.receiverUrls)), [
    'https://receiver.example:9443', 'http://localhost:8795', 'https://receiver.example:9000',
  ]);
});

test('invalid sender configuration fails clearly without exposing config contents', async t => {
  const dir = await checkout(t);
  const example = JSON.parse(await readFile(examplePath, 'utf8')).senders;
  const path = join(dir, 'test-local.json');
  const cases = [
    [null, /senders.receiverUrls/],
    [{ ...example, receiverUrls: [] }, /senders.receiverUrls/],
    [{ ...example, receiverUrls: 'http://localhost' }, /senders.receiverUrls/],
    ...[null, 42, 'not-a-url', 'ftp://localhost', 'http://user:secret@localhost',
      'http://localhost?secret=value', 'http://localhost/#secret'].map(url => [
      { ...example, receiverUrls: [url] }, /senders.receiverUrls\[0\]/,
    ]),
    ...[null, 42, '', '   '].map(extensionId => [{ ...example, extensionId }, /senders.extensionId/]),
  ];
  for (const [senders, error] of cases) {
    await writeFile(path, JSON.stringify({ senders, receiver: { private: 'do-not-print' } }));
    const result = spawnSync('/bin/zsh', [join(dir, 'build.zsh')], {
      cwd: dir, env: { ...process.env, CASTIT_LOCAL_CONFIG: path }, encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.doesNotMatch(result.stderr, /secret|do-not-print/);
    assert.equal(result.stdout, '');
  }
});

test('missing local config and malformed JSON have actionable build errors', async t => {
  const dir = await checkout(t);
  const path = join(dir, 'test-local.json');
  for (const [localConfig, error] of [['../local.json', /Missing local config:.*Copy.*local.example.json/],
    [path, /Invalid JSON in local config:/]]) {
    await writeFile(path, '{"private":"do-not-print",');
    const result = spawnSync('/bin/zsh', [join(dir, 'build.zsh')], {
      cwd: dir, env: { ...process.env, CASTIT_LOCAL_CONFIG: localConfig }, encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.doesNotMatch(result.stderr, /do-not-print/);
  }
});

test('Chromium builds MV3 from shared assets without replacing Firefox or requiring a Gecko ID', async t => {
  const dir = await checkout(t);
  const xpi = build(dir);
  const before = await readFile(xpi);
  const path = join(dir, 'test-local.json');
  await writeFile(path, JSON.stringify({ senders: { receiverUrls: ['https://receiver.example:9443',
    'https://receiver.example:9000', 'http://localhost:8795'], chromiumPublicKey: null } }));
  const output = build(dir, path, '--chromium');
  assert.equal(output, join(dir, 'dist/chromium'));
  const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.permissions, ['contextMenus', 'tabs', 'sidePanel']);
  assert.deepEqual(manifest.host_permissions, ['https://www.youtube.com/*', 'https://receiver.example/*', 'http://localhost/*']);
  assert.equal(manifest.background.type, 'module');
  assert.deepEqual(Object.keys(manifest.commands), [config.command, config.chromiumRemoteCommand]);
  assert.deepEqual(manifest.content_scripts[0].matches, config.youtube.contentMatches);
  for (const field of ['key', 'browser_action', 'sidebar_action', 'browser_specific_settings']) {
    assert.equal(Object.hasOwn(manifest, field), false);
  }
  const icon = await readFile(join(output, manifest.action.default_icon));
  assert.equal(icon.subarray(1, 4).toString(), 'PNG');
  for (const file of [manifest.side_panel.default_path, 'background/main.mjs',
    ...manifest.content_scripts.flatMap(({ js, css }) => [...js, ...css])]) {
    assert.deepEqual(await readFile(join(output, file), 'utf8'), await generated(dir, file));
  }
  assert.deepEqual(await readFile(xpi), before);
});

test('Chromium optionally embeds a stable public key without leaking invalid config', async t => {
  const dir = await checkout(t);
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const path = join(dir, 'test-local.json');
  const setup = chromiumPublicKey => writeFile(path, JSON.stringify({ senders: {
    receiverUrls: ['http://localhost:8795'], chromiumPublicKey,
  } }));
  await setup(key);
  const output = build(dir, path, '--chromium');
  const manifestPath = join(output, 'manifest.json');
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).key, key);
  await setup('do-not-print-secret');
  const failure = spawnSync('/bin/zsh', [join(dir, 'build.zsh'), '--chromium'], {
    env: { ...process.env, CASTIT_LOCAL_CONFIG: path }, encoding: 'utf8',
  });
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /senders.chromiumPublicKey/);
  assert.doesNotMatch(failure.stderr, /do-not-print-secret/);
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).key, key);
});

test('packaged Chromium worker handles an immediate message and registers persistent browser events', async t => {
  const dir = await checkout(t);
  const fixture = await startReceiver(t);
  const path = join(dir, 'test-local.json');
  await writeFile(path, JSON.stringify({ senders: { receiverUrls: [fixture.url] } }));
  const output = build(dir, path, '--chromium');
  const manifest = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'));
  await execFileAsync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    const event = () => ({ callbacks: [], addListener(fn) { this.callbacks.push(fn); },
      fire(...args) { return this.callbacks.map(fn => fn(...args)); } });
    const onMessage = event(), onInstalled = event(), onClicked = event(), onCommand = event();
    const menus = [], panels = [], toolbar = [];
    let finishCast;
    const castFinished = new Promise(resolve => { finishCast = resolve; });
    globalThis.chrome = {
      runtime: { onMessage, onInstalled }, commands: { onCommand },
      contextMenus: { onClicked, removeAll: async () => { menus.length = 0; },
        create: (item, done) => { menus.push(item); done(); } },
      sidePanel: { open: async data => { panels.push(data); },
        setPanelBehavior: async data => { toolbar.push(data); } },
      action: { setBadgeText: async () => {}, setTitle: async ({ title }) => { finishCast(title); } },
    };
    await import('./${manifest.background.service_worker}');
    assert.equal(onClicked.callbacks.length, 1);
    assert.equal(menus.length, 0);
    const tab = { windowId: 9 };
    assert.deepEqual(onMessage.fire({type: 'status'}, {tab}, () => assert.fail()), [undefined]);
    const result = await new Promise(resolve => {
      assert.deepEqual(onMessage.fire({type: 'status'}, {}, resolve), [true]);
    });
    assert.equal(result.ok, true);
    onCommand.fire('${config.chromiumRemoteCommand}', tab);
    assert.deepEqual(panels, [{windowId: 9}]);
    // Menus persist even when the worker hasn't seen an install event.
    onClicked.fire({menuItemId: 'cast-link', linkUrl: 'https://youtu.be/${videoId}?t=5'}, tab);
    assert.deepEqual(panels, [{windowId: 9}, {windowId: 9}]);
    assert.equal(await castFinished, 'Van TV — cast accepted');
    onInstalled.fire({reason: 'install'});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(toolbar, [{openPanelOnActionClick: true}]);
    assert.deepEqual(menus.map(item => [item.id, item.title]), [
      ['cast-link', 'Van TV: Cast Now'], ['cast-page', 'Van TV: Cast Now'],
    ]);
  `], { cwd: output, timeout: 10_000 });
  assert.deepEqual(fixture.requests.map(({ path, body }) => [path, body]), [
    ['/api/status', null], ['/api/status', null], ['/api/cast', { videoId, position: 5 }],
  ]);
});
