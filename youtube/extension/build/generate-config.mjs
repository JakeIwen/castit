import { createPublicKey } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function readLocalConfig(path) {
  let text;
  try { text = await readFile(path, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`Missing local config: ${path}. Copy ../local.example.json to ../local.json or set CASTIT_LOCAL_CONFIG.`);
    }
    throw new Error(`Cannot read local config: ${path} (${error.code}).`);
  }
  try { return JSON.parse(text); }
  catch { throw new Error(`Invalid JSON in local config: ${path}.`); }
}

export function senderConfig(local, { firefox = true } = {}) {
  const senders = local?.senders;
  if (!Array.isArray(senders?.receiverUrls) || senders.receiverUrls.length === 0) {
    throw new Error('senders.receiverUrls must be a non-empty array of HTTP(S) base URLs.');
  }
  const receiverUrls = senders.receiverUrls.map((value, index) => {
    let url;
    try { url = typeof value === 'string' ? new URL(value) : null; }
    catch { /* Report the field, not potentially private config contents. */ }
    if (!url || !['http:', 'https:'].includes(url.protocol)
        || url.username || url.password || url.search || url.hash) {
      throw new Error(`senders.receiverUrls[${index}] must be an HTTP(S) base URL without credentials, query or fragment.`);
    }
    return url.href.replace(/\/+$/, '');
  });
  if (firefox && (typeof senders.extensionId !== 'string' || !senders.extensionId.trim())) {
    throw new Error('senders.extensionId must be a non-empty string. Keep it unchanged when updating an installed extension.');
  }
  return { receiverUrls, extensionId: senders.extensionId };
}

function chromiumKey(local) {
  const key = local.senders.chromiumPublicKey;
  if (key == null) return undefined;
  try {
    const der = Buffer.from(key, 'base64');
    if (der.toString('base64') !== key) throw new Error();
    const publicKey = createPublicKey({ key: der, type: 'spki', format: 'der' });
    if (!publicKey.export({ type: 'spki', format: 'der' }).equals(der)) throw new Error();
  } catch {
    throw new Error('senders.chromiumPublicKey must be a base64 DER SubjectPublicKeyInfo public key or null.');
  }
  return key;
}

function chromiumManifest(template, hosts, key, { chromiumRemoteCommand, sidebarShortcut }) {
  const { browser_specific_settings, sidebar_action, browser_action, background, icons,
    permissions, commands, ...shared } = template;
  const { [sidebarShortcut.command]: firefoxSidebar, ...sharedCommands } = commands;
  return {
    ...shared,
    manifest_version: 3,
    // The worker uses the side panel API and Promise-based contextMenus.removeAll.
    minimum_chrome_version: '123',
    permissions: [...permissions.filter(value => !value.includes('://')), 'sidePanel'],
    host_permissions: [...new Set([...permissions.filter(value => value.includes('://')), ...hosts])],
    background: { service_worker: 'background/worker.mjs', type: 'module' },
    action: { ...browser_action, default_icon: 'icon.png' },
    side_panel: { default_path: sidebar_action.default_panel },
    icons: { 48: 'icon.png' },
    commands: { ...sharedCommands, [chromiumRemoteCommand]: { description: 'Open the Van TV remote' } },
    ...(key && { key }),
  };
}

async function generate(configPath, outputDir, target = 'firefox') {
  const firefox = target === 'firefox';
  const local = await readLocalConfig(configPath);
  const { receiverUrls, extensionId } = senderConfig(local, { firefox });
  const template = JSON.parse(await readFile(new URL('../manifest.template.json', import.meta.url), 'utf8'));
  const hosts = receiverUrls.map(value => {
    const url = new URL(value);
    // Extension host permissions cannot be limited to the receiver's port.
    return `${url.protocol}//${url.hostname}/*`;
  });
  let manifest;
  if (firefox) {
    template.browser_specific_settings.gecko.id = extensionId;
    template.permissions.push(...new Set(hosts));
    manifest = template;
  } else {
    // The iOS builder imports the sender config without extension runtime files.
    await import('../config.js');
    manifest = chromiumManifest(template, hosts, chromiumKey(local), globalThis.VAN_TV_CONFIG);
  }
  await writeFile(join(outputDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(join(outputDir, 'local-config.js'),
    `globalThis.VAN_TV_LOCAL = Object.freeze({ receiverUrls: Object.freeze(${JSON.stringify(receiverUrls)}) });\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await generate(process.argv[2], process.argv[3], process.argv[4]); }
  catch (error) { console.error(`Van TV build: ${error.message}`); process.exitCode = 1; }
}
