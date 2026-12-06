import '../config.js';
import '../youtube/video-title.js';
import { activeTab, castTab, queueTab, tabVideo } from './tab-casting.mjs';
import { parseYouTubeVideo, youtubeMenuPatterns } from '../youtube/video-url.mjs';

const config = globalThis.VAN_TV_CONFIG;
const cleanVideoTitle = globalThis.VAN_TV_CLEAN_VIDEO_TITLE;
// Firefox nests an extension's items in a submenu once a context has more than
// one, so each context gets only this item; saving lives in the sidebar.
const menu = Object.freeze({ link: 'cast-link', page: 'cast-page' });
const menuTitle = 'Van TV: Cast Now (Shift: Add to Queue)';

function controlFields(message) {
  const fields = {};
  for (const name of ['id', 'position', 'delay', 'offset', 'speed', 'level', 'muted', 'videoId', 'title', 'key', 'current', 'index', 'quality', 'enabled', 'language']) {
    if (Object.hasOwn(message, name)) fields[name] = message[name];
  }
  return fields;
}

export function createMessageHandler(browserApi, receiver, videoDetails) {
  const routes = {
    [config.message.status]: () => receiver.status(),
    [config.message.library]: () => receiver.library(),
    [config.message.control]: message => receiver.control(message.action, controlFields(message)),
    [config.message.cast]: message => receiver.cast(message.videoId, message.position, message.title),
    [config.message.tabVideo]: async () => tabVideo(browserApi, await activeTab(browserApi)),
    [config.message.castTab]: async () => castTab(browserApi, receiver, await activeTab(browserApi)),
    [config.message.queue]: message => receiver.queue(message.action, controlFields(message)),
    [config.message.queueTab]: async () => queueTab(browserApi, receiver, await activeTab(browserApi)),
    [config.message.saveTab]: async () => saveVideo(receiver, (await activeTab(browserApi))?.url),
    [config.message.videoDetails]: message => videoDetails.details(message.videoId),
  };
  return (message, sender) => {
    const route = message && Object.hasOwn(routes, message.type) && routes[message.type];
    if (!route) return undefined;
    // Only the player cast message belongs to a content script; receiver
    // controls and status are private to extension pages, not the website.
    if (sender?.tab && message.type !== config.message.cast) return undefined;
    return Promise.resolve().then(() => route(message)).then(
      data => ({ ok: true, data }),
      error => ({ ok: false, error: error.message || 'Van TV request failed' }),
    );
  };
}

export async function showCastResult(browserApi, operation, success = 'Van TV — cast accepted') {
  const toolbar = browserApi.action ?? browserApi.browserAction;
  try {
    await operation();
    await toolbar.setBadgeText({ text: '' });
    await toolbar.setTitle({ title: success });
  } catch (error) {
    await toolbar.setBadgeText({ text: '!' });
    await toolbar.setTitle({ title: error.message || 'Van TV request failed' });
  }
}

async function createContextMenus(browserApi, chromium) {
  const patterns = youtubeMenuPatterns();
  const title = chromium ? 'Van TV: Cast Now' : menuTitle;
  await browserApi.contextMenus.removeAll();
  for (const item of [
    { id: menu.link, title, contexts: ['link'], targetUrlPatterns: patterns.link },
    { id: menu.page, title, contexts: ['page'], documentUrlPatterns: patterns.page },
  ]) {
    if (chromium) {
      await new Promise((resolve, reject) => browserApi.contextMenus.create(item, () => {
        const error = browserApi.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve();
      }));
    } else browserApi.contextMenus.create(item);
  }
}

export function installContextMenus(browserApi, receiver) {
  const chromium = Boolean(browserApi.sidePanel);
  const create = () => createContextMenus(browserApi, chromium);
  // MV3 menus survive worker shutdown, but the click listener must be restored
  // synchronously on every wake, not after an asynchronous menu rebuild.
  if (chromium) browserApi.runtime.onInstalled.addListener(() => {
    void create().catch(error => console.error('Van TV context menu setup failed', error));
  });
  const linkVideo = info => {
    const video = parseYouTubeVideo(info.linkUrl);
    if (!video) throw new Error('This link is not a YouTube video');
    return { ...video, title: cleanVideoTitle(info.linkText, { link: true }) };
  };
  const queued = result => {
    if (!result.done) throw new Error('The Van TV queue is full');
  };
  const actions = {
    [menu.link]: {
      cast: async info => {
        const video = linkVideo(info);
        await receiver.cast(video.videoId, video.position, video.title);
      },
      queue: async info => {
        const video = linkVideo(info);
        queued(await receiver.queue(config.queue.add, { videoId: video.videoId, title: video.title }));
      },
    },
    [menu.page]: {
      cast: async (_info, tab) => castTab(browserApi, receiver, tab),
      queue: async (_info, tab) => queued(await queueTab(browserApi, receiver, tab)),
    },
  };
  const onClick = (info, tab) => {
    const item = actions[info.menuItemId];
    if (!item) return;
    // Opening a sidebar requires the menu gesture, before the request yields.
    // A sidebar failure must not prevent the cast or queue operation.
    openRemote(browserApi, tab);
    const queue = !chromium && info.modifiers?.includes('Shift');
    const operation = queue ? item.queue : item.cast;
    const success = queue ? 'Van TV — added to the queue' : 'Van TV — cast accepted';
    void showCastResult(browserApi, () => operation(info, tab), success);
  };
  const listen = () => browserApi.contextMenus.onClicked.addListener(onClick);
  if (!chromium) return create().then(listen);
  listen();
  return Promise.resolve();
}

async function saveVideo(receiver, url) {
  const video = parseYouTubeVideo(url);
  if (!video) throw new Error('This is not a YouTube video');
  const result = await receiver.control(config.control.download, { id: video.videoId });
  if (!result.done) throw new Error('Van TV could not start the download');
  return result;
}

function openRemote(browserApi, tab) {
  const panel = browserApi.sidePanel;
  if (panel && !Number.isInteger(tab?.windowId)) return;
  const opened = panel ? panel.open({ windowId: tab.windowId }) : browserApi.sidebarAction.open();
  void opened.catch(error => console.warn('Van TV sidebar could not open', error));
}

export function installRemoteAction(browserApi) {
  if (browserApi.sidePanel) {
    browserApi.runtime.onInstalled.addListener(() => {
      void browserApi.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
        .catch(error => console.warn('Van TV toolbar side panel could not be set', error));
    });
    return;
  }
  browserApi.browserAction.onClicked.addListener(() => {
    void browserApi.sidebarAction.toggle().catch(error => {
      console.warn('Van TV sidebar could not toggle', error);
    });
  });
}

function versionBefore(version, other) {
  const [left, right] = [version, other].map(value => value.split('.').map(Number));
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) return difference < 0;
  }
  return false;
}

// The pane toggle gets its default key once: on install, or on the first update
// to the version that set the current default. Later updates keep what the user set or cleared in Manage Extension
// Shortcuts. Firefox runs the toggle itself, so it counts as a user action.
export function installSidebarShortcut(browserApi) {
  const { command, key, since } = config.sidebarShortcut;
  browserApi.runtime.onInstalled.addListener(({ reason, previousVersion }) => {
    const added = reason === 'install' || (reason === 'update' && versionBefore(previousVersion, since));
    if (!added) return;
    void browserApi.commands.update({ name: command, shortcut: key }).catch(error => {
      console.warn('Van TV sidebar shortcut could not be set', error);
    });
  });
}

export function installCommands(browserApi, receiver) {
  browserApi.commands.onCommand.addListener((command, tab) => {
    if (browserApi.sidePanel && command === config.chromiumRemoteCommand) {
      openRemote(browserApi, tab);
      return;
    }
    if (command !== config.command) return;
    void showCastResult(browserApi, async () => castTab(browserApi, receiver, await activeTab(browserApi)));
  });
}
