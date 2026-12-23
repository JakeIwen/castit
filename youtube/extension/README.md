# Van TV browser extension

Cast YouTube videos and their playback position to the [receiver](../receiver/README.md),
or control playback from the toolbar-opened side panel. Requires a reachable receiver with
`/api/status`, `/api/cast` and `/api/control`; no YouTube pairing or account is used.
Brave is the only maintained and tested target. Chrome uses the same build.

## Configure and build

From this directory, if you do not already have a `local.json`:

```sh
cp ../local.example.json ../local.json
```

Edit `senders` in `../local.json`:

- `receiverUrls`: non-empty array of HTTP(S) receiver base URLs, primary first.
  Additional URLs are read-failure fallbacks. Omit credentials, query strings
  and fragments; the receiver's status port is normally 8795.
- `chromiumPublicKey`: optional base64 DER SubjectPublicKeyInfo public key.
  Leave it `null` to use Chromium's path-based ID; keep `dist/brave/` at the
  same absolute path when rebuilding. Use the same public key if you need to
  keep the ID across checkouts or machines. Set it before first load; changing
  strategies or keys changes the ID. Never use a private key. The receiver
  accepts either browser's extension origin and does not authenticate by ID.

`local.json` is ignored by Git. To use another file, set `CASTIT_LOCAL_CONFIG`;
relative paths resolve from this directory when building.

## Install in Brave

```sh
zsh build.zsh
```

The default is `brave`; `zsh build.zsh brave` is equivalent. The Mac build
requires Node.js and `/usr/bin/sips` to render the shared SVG icon as a PNG;
no npm packages are needed. It merges `manifest.base.json` with the Brave
fragment and adds the receiver URLs to `local-config.js`. The printed absolute
path points to `dist/brave/`, an ignored directory containing local receiver
addresses. Review those before sharing any build. Set the release version in
`manifest.base.json`.

1. In Brave (Chromium 123 or newer), open `brave://extensions` and enable
   **Developer mode**. The worker uses the side panel API and Promise-based
   `contextMenus.removeAll`.
2. Click **Load unpacked** and select the printed directory. Pin **Van TV**
   from the Extensions menu, and reload any open YouTube tabs. If an existing
   Van TV card loads from a different directory, click **Remove** on it first:
   **Reload** rereads the old directory, and two enabled copies both inject the
   YouTube cast button. Loading from a new directory changes the extension ID
   unless `chromiumPublicKey` is set, so pin Van TV and set its shortcuts again.
3. After each rebuild, click **Reload** on the extension card, then reload
   YouTube. Check **Errors** on the card or inspect its service worker if needed.

The toolbar action opens the side panel; Brave owns the panel close control.
At `brave://extensions/shortcuts` you can assign **Open the Van TV remote**;
it opens the panel in the active window and does not toggle it. **Alt+Shift+V**
casts the active YouTube tab if the shortcut is available.
Brave's context menu casts now; use **Queue** in the remote to queue the active
video since Chromium does not report Shift-click on this menu.

The MV3 worker starts on demand. Receiver selection is re-probed on a cold
start, and YouTube metadata is fetched again if its in-memory cache went away.
Actual playback, queue, and settings still live on the receiver. No extension
storage permission is needed.

## Optional watch history

`zsh ../cookies/push-youtube-cookies.zsh` uses a signed-in Brave profile by default.
For Firefox, pass `--browser firefox`. For Brave, optionally add
`--profile 'Profile 1'` (the profile folder name or path from `brave://version`).
Without `--profile`, the exporter proceeds only if exactly one Brave profile
has a cookie database. It snapshots that database privately, excludes partitioned
and expired rows, and checks yt-dlp's offline YouTube sign-in criteria. It uses
Homebrew yt-dlp's Python environment or `python3` with yt-dlp installed; set
`CASTIT_YTDLP_PYTHON` to override the interpreter. macOS may ask for access to
**Brave Safe Storage**; verify the prompt and grant access only if you want to
export the signed-in session. Only current YouTube/Google cookies are written.
Add `--output <file>` for a local-only check (owner-only; delete it after use).
The default installs on the configured receiver; `--remove` disables watch
history by removing that file, regardless of the browser used to create it.

## Controls

- The YouTube player's **Van TV** button casts the current playhead. Local
  playback pauses only after the receiver accepts the request. Green feedback
  means accepted, not that receiver playback has started; errors appear on hover.
- In Brave, right-click a YouTube video link or watch-page background and
  select **Van TV: Cast Now**. A link's timestamp or the page's playhead is
  preserved; page playback pauses after acceptance. **Queue** in the remote adds
  the active video, and **Save** saves the open tab's video without interrupting
  playback. The queue and played history persist across Stop and restarts;
  they never start by themselves.
- Cast and queue requests include a title when one is available, so updated receivers
  show it while the stream loads. Player/tab casts prefer the watch page's title,
  falling back to the tab title without YouTube's suffix or notification count;
  tab queueing uses that cleaned tab title. Link menus use link text, ignoring
  blank or duration-only thumbnail labels. Titles are plain text capped at 200
  characters; older receivers can ignore the optional field.
- **Info** expands playback diagnostics, action messages and watch-history issues.
  A warning symbol remains visible when collapsed. If YouTube is unreachable or
  reconnecting, Info explains why phones can't cast while the remote and saved
  videos remain usable. Buffering is confirmed from
  mpv; bandwidth is described as a suspicion only after repeated low-rate samples.
  Rendering/decoding drops and unknown buffering causes have separate messages.
  Measurements show buffered seconds, incoming rate and estimated demand. Older
  receivers get an explicit update message instead of invented diagnostics.
- The sidebar's title opens the video on YouTube; under it, the channel's avatar,
  name, verified badge and subscriber count link to the channel.
  The toolbar button opens the side panel. The queue uses the remaining height
  and scrolls only when its entries do not fit. Routine polling updates changed
  values without flashing the activity indicator or rebuilding unchanged rows.
- The sidebar shows state, title and a scrubber. Drag or use arrow keys
  to seek; click total time to toggle remaining time. Controls include previous/next,
  play/pause, ±20 seconds and stop. Previous walks backward through played videos,
  putting each departed video next in the queue so Next returns to it. It restarts
  the video when nothing came before it. A full upcoming queue prevents moving
  backward until an entry is removed. Next is disabled when there is no next video in the cast or
  phone queue (including enabled phone autoplay). Older receivers fall back to
  the cast queue. Previous, available Next and Stop remain usable during loading; a newer
  navigation cancels unfinished loading. The playhead stops advancing during buffering.
  The bottom row's **Cast** (this tab) also accepts short links, shorts, live and embed URLs;
  without a content script, it uses the URL's start time and cannot pause the page.
- With the sidebar focused, YouTube's player keys work: Space or K play/pause,
  ←/→ skip 5 s, Shift+←/→ 20 s, J/L 10 s, 0–9 jump to 0–90%, ↑/↓ volume,
  M mute, C subtitles, `<`/`>` speed, Shift+P/Shift+N previous/next video;
  `/` shows or hides the list. Each acts only when its sidebar control would.
  Q opens a quality picker: arrows mark a choice, Enter or **Apply** reloads
  at it, Escape or **Cancel** keeps the current one, since a change reloads
  the video. Ctrl, Cmd and Alt combinations, text fields and the quality menu
  keep their own keys; while a dialog is open only its key and Escape act.
- The download icon beside CC saves the loaded video. Hover for download progress,
  saving, saved or error details; click again to retry an error. It is hidden when
  no video is loaded or the library is unavailable.
- **Saved** expands channel groups (alphabetical), with title, duration and size.
  **Play** casts from the beginning, **Queue** adds the video, and **Delete** asks
  for a second inline confirmation. The section refreshes on opening and after
  actions, and while open downloads are active, not on every playback poll.
  **Info** also shows the current source: saved copy, disk cache or YouTube.
  The Mac CLI has `vantv download [youtube-url|id]` (default: loaded video) and
  `vantv saved` (list by channel).
- **CC** toggles the receiver's saved subtitles live, including while idle.
  English is the default language; uploaded captions take priority over automatic
  captions. Hover CC for language, loading, missing-track and failure status. Change language
  on the receiver's status page or with `vantv subs <lang>`; turning CC off keeps it.
  Older receivers without subtitle support leave CC disabled.
- **Quality** selects Auto or a maximum resolution (1080p, 720p, 480p, 360p),
  with explicit choices limited to 30 fps. The receiver saves it and reloads the
  current video at its position, keeping pause and other settings. Auto retains
  the receiver's original format policy. Applying and failure states are shown;
  use Retry after a failed reload. Options come from receiver capabilities, and older
  receivers without quality support leave the selector disabled.
- **Volume** steps by 5 and mutes; **Speed** steps by 0.25× and resets to 1×.
- **A/V offset** nudges the receiver's saved offset by 50 ms or resets it.
  Use minus when voices come after lips move. Volume, speed and offset are saved
  on the receiver and work without a loaded cast.
- **Queue** is one scrolling list: played videos above the highlighted current
  video, then upcoming videos. It opens at the current video (or first upcoming
  video), with a little history peeking above. Scroll up for earlier videos;
  polling leaves your scroll position alone until the current video changes.
  Click a played title to replay from the start, or an upcoming title to play now.
  × removes any row: a played or upcoming video leaves the list, and the current
  video stops and the next queued video starts (playback stops when none is
  queued). **Jump to end** scrolls to the last queued video; **Clear** removes
  every played and upcoming video, leaving the current one playing.
  The bottom row's **Queue** adds the active tab's video.
- Each row's external-link button opens YouTube while keeping the sidebar. **⌘/Ctrl-click**
  or **middle-click** a played/upcoming title to open YouTube in a background tab
  without changing receiver playback.
- Drag an upcoming row's grip to reorder it; the list scrolls near its edges and
  **Escape** cancels. With an upcoming row or one of its controls focused,
  **Alt+ArrowUp/Down** moves it one place instead.
- During loading, updated receivers replace the seek/time area with **Finding the
  stream**, **Starting the player** or **Buffering**, plus elapsed seconds. The clock
  advances between polls. A progress bar uses the receiver's median recent load
  time when available, stops short of completion at 95%, and pulses instead once
  that estimate is exceeded or no estimate exists. This is an estimate, not a
  countdown; the scrubber returns when loading ends. Older receivers without load
  timing keep the normal disabled scrubber.
- The state pill shows **Loading…** during a load and **Working…** while awaiting
  other user actions; reduced-motion settings keep both indicators and the load
  bar static. Older receivers without played history still show the current
  video and their upcoming queue.
- **Alt+Shift+V** (Option+Shift+V on Mac) casts the active YouTube tab.
  Reassign it in `about:addons` → gear menu → **Manage Extension Shortcuts**,
  or at `brave://extensions/shortcuts`.
  Shortcut/menu failures put `!` on the toolbar; its tooltip gives the error.

## Permissions and network behavior

- `contextMenus`: the video-link and watch-page cast/queue actions.
- `tabs`: active-tab URL for casting and URL-only fallback; no saved history.
- `https://www.youtube.com/*`: the background reads the playing video's
  channel (oEmbed for name and link, the channel page once per channel for
  avatar, subscriber count and verified badge) without cookies. The avatar
  image loads from YouTube's image host.
- Receiver host permissions are derived from `receiverUrls`, preserving HTTP
  or HTTPS. Extension host patterns cannot restrict access to a particular port;
  requests use only the configured base URLs.
- Content scripts run on `*://www.youtube.com/*` and send extension messages,
  not HTTP requests. No web-accessible resources, cookies, storage, downloads,
  scripting or notification permission is declared. The Chromium target puts
  hosts in `host_permissions` and adds `sidePanel` for the remote.

Only the background page or worker performs receiver HTTP. Failed reads can try another configured
URL; an ambiguous POST failure is never retried, preventing duplicate writes.
Requests omit cookies, reject redirects and time out. Receiver text is never
rendered as HTML. The receiver must allow absent, `null`, `moz-extension://` or `chrome-extension://`
origins for JSON POSTs. These unauthenticated endpoints belong on a trusted
network, not the public internet.

## Files and tests

`build/generate-config.mjs` owns config validation and generation; root `config.js`
owns extension-wide YouTube patterns, messages and controls. Each target’s
`platforms/` subdirectory holds its manifest fragment and background entry point.
The build overlays that entry point into `background/` so it can load the generated
root `local-config.js` before `background/main.mjs`.
`background/receiver-client.mjs` owns HTTP, `background/video-details.mjs` owns
YouTube channel lookups, `background/tab-casting.mjs` handles playhead handoff and
tab queuing, and `background/actions.mjs` handles messages, menus and shortcuts.
`youtube/video-url.mjs` parses URLs for the background and popup contexts.
`youtube/video-title.js` is the classic-script title cleaner shared by background
modules and the content script; it loads before the player button in the manifest.
`content/player-button.js` and `content/player-button.css` own the player button;
`popup/popup.html`, `popup/popup.mjs` and `popup/popup.css` own the sidebar remote.
`popup/queue-list.mjs` owns queue/history rendering, anchoring and drag interactions;
`popup/state.mjs` owns pure view state, load-progress labels/estimates and reorder math.
`popup/load-progress.mjs` and its CSS own the seek-area loading display and clock
interpolation; `background/receiver-client.mjs` validates optional `status.loading`
(`phase`, nonnegative `elapsed` seconds, positive `expected` seconds or `null`).
`popup/quality-selector.mjs` and its CSS own the quality menu. Shared colors and sizes
live in `theme/tokens.css`. `playback/diagnostics.mjs` validates receiver measurements;
`popup/playback-messages.mjs` and its CSS own the collapsible messages and warnings.
`popup/dom-state.mjs` avoids redundant text, attribute
and property writes during polling. `tests/` mirrors these feature folders; the receiver
fixture lives beside its background tests.
`build.zsh` keeps the same feature folders in both browser builds.

```sh
node --test 'tests/**/*.test.mjs'
```

Tests need no private `local.json` or running receiver. Packaging tests set
`CASTIT_LOCAL_CONFIG` themselves and build in temporary checkouts; HTTP tests
use loopback servers. They cover menu titles/order, history decoding, move
validation/message routing, combined list models, working state and reorder math.
For a browser smoke check in Brave, try the player button across YouTube
navigation, playhead handoff, side-panel controls, queue dragging and keyboard
shortcuts, and verify the remote reports an unreachable receiver.

## Firefox (unmaintained, untested, best effort)

Set `senders.firefoxExtensionId` in `../local.json` to a non-empty Gecko add-on ID.
Keep the installed ID unchanged to update an existing add-on. If you already
have a Gecko add-on ID in your config, put that same value in this field.

```sh
zsh build.zsh firefox
```

Requires Node.js and `/usr/bin/zip`. The build prints the path to the unsigned
`dist/firefox/van-tv.xpi` and also writes `dist/firefox/unpacked/`. Both include
your local receiver addresses and add-on ID, and neither replaces `dist/brave/`.

- For a temporary load, open `about:debugging#/runtime/this-firefox`, choose
  **Load Temporary Add-on…**, and select `dist/firefox/unpacked/manifest.json`.
  The install lasts until Firefox exits. Reload the extension and any open
  YouTube tabs after rebuilding.
- For an unsigned install in Firefox Developer Edition, set
  `xpinstall.signatures.required` to `false` in `about:config`, then run
  `open -a "Firefox Developer Edition" dist/firefox/van-tv.xpi`. You can also
  run `npm run depf` from `youtube/` to build and open the confirmation prompt.
  Accept the confirmation and reload YouTube. Disabling the signature
  requirement allows unsigned extensions generally; install only add-ons you
  trust. Release Firefox does not support this install route.

In Firefox, the toolbar button and F16 toggle the sidebar. The context menu’s
**Van TV: Cast Now (Shift: Add to Queue)** casts normally or queues on Shift-click;
both open the sidebar. The sidebar does not close automatically when leaving
YouTube because [`sidebarAction.close()` requires a user action](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/sidebarAction/close).
