import { createReceiverClient } from './receiver-client.mjs';
import { createMessageHandler, installCommands, installContextMenus, installRemoteAction, installSidebarShortcut } from './actions.mjs';
import { createVideoDetails } from './video-details.mjs';

const receiver = createReceiverClient();
const api = globalThis.browser ?? globalThis.chrome;
const handle = createMessageHandler(api, receiver, createVideoDetails());
if (api.sidePanel) {
  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const result = handle(message, sender);
    if (!result) return undefined;
    void result.then(sendResponse);
    return true; // Keep the response channel open on Chromium versions without Promise listeners.
  });
} else {
  api.runtime.onMessage.addListener(handle);
  installSidebarShortcut(api);
}
installCommands(api, receiver);
installRemoteAction(api);
void installContextMenus(api, receiver).catch(error => {
  console.error('Van TV context menu setup failed', error);
});
