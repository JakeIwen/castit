# YouTube receiver

YouTube DIAL/Lounge receiver for a Raspberry Pi with an HDMI display. Phones
control playback and the queue; yt-dlp resolves streams for mpv. SponsorBlock
skips `sponsor` and `selfpromo` segments when available. The receiver appears as
**Van TV**. This is not a general Google Cast or AirPlay receiver.

## Requirements and configuration

The Pi needs Node >= 20, npm, mpv, Python 3 with venv/pip, curl, `wlopm`,
`dbus-send`, and an active `pi` labwc (Wayland) session with Xwayland on `:0`;
mpv draws through Xwayland and `wlopm` wakes the screen. The deployment machine needs
Node, SSH and SCP. The controller checks prerequisites without installing OS
packages. On Debian-based systems, the media prerequisites include:

```sh
sudo apt-get install mpv python3-venv python3-pip wlopm dbus-bin
```

From this directory, copy the shared example and edit its `receiver` section:

```sh
cp ../local.example.json ../local.json
```

`../local.json` is gitignored. Keep machine-specific values out of source:

- `sshTarget`: SSH host or `user@host` used by `deploy.sh`.
- `hostnames`: extra trusted HTTP Host names, without ports. Loopback names and
  `lanAddress` and configured `tailscaleAddress` are always trusted.
- `lanAddress`: Pi IPv4 LAN address for discovery and status binding.
  `YOUTUBE_CAST_LAN_ADDRESS` overrides it at runtime.
- `tailscaleAddress`: optional Pi Tailscale IPv4 address for status/API binding;
  omitted or `null` disables it. If unavailable at boot, a warning is logged and
  binding retries every five seconds without delaying loopback or LAN startup.
- `audioDevice`: mpv audio-device value; inspect devices with `mpv --audio-device=help`.
- `roomCommand`: optional argv array for an idempotent command run ~1.5 s after
  each playback start and resume, with an 18-second timeout. It must be cheap
  when the room is already correct and repair routing/grouping only as needed.
  Playback never waits for it; failures and timeouts are logged and ignored.
  Checks coalesce without overlapping. Stop cancels pending checks, not a running
  command. `null` disables checks. Each video still wakes the screen before loading.
  If the command sets an amplifier's volume, give it a level suited to YouTube's
  loudness-normalized audio (louder than most films) and trim from there with
  the receiver's own volume.
- `meteredCommand`: optional absolute path to the metered-permission CLI; defaults to
  `/home/pi/scripts/vanpi-metered`. The receiver calls `allows <consumer>` with a
  two-second timeout and caches each consumer's answer for 15 seconds. This avoids
  subprocesses on repeated playback paths while bounding stale admission. Only exit
  zero permits traffic; denial, invalid/missing/stale state, missing CLI and timeout
  all deny. The CLI owns HostState freshness and permission-lease validation.
- `videoStore`: optional absolute directory directly below a mounted drive, or
  `null` to disable disk buffering and downloads. The example uses
  `/mnt/EXFAT512/van-tv`; storage needs `ffmpeg`. See [Video store](docs/video-store.md)
  for the mount guard, free-space floor, retention, offline playback and API.
- `videoLibrary`: `null` disables playback handoff. Otherwise set `controlUrl`
  to a bookmarking HTTP stop endpoint and `unit` to its systemd user service.
  The receiver checks that unit, POSTs form `action=stop`, and expects JSON
  `{"ok":true}`. If HTTP fails, it tries VLC MPRIS Quit and stops only the
  configured unit; a failed fallback prevents competing playback.

The `senders` section is used by [the shell sender](../vantv.zsh) and
[browser extension](../extension/). The receiver validates only `receiver`.
Missing or invalid configuration fails startup with the affected key named.
`src/config/local-config.mjs` loads `CASTIT_LOCAL_CONFIG`, or `local.json` beside
`src/` in a deployed release. To run from this source directory:

```sh
npm ci
CASTIT_LOCAL_CONFIG=../local.json npm start
```

`npm start` and `npm test` first run `patch-dependencies.sh`, which applies
`patches/` to `node_modules` (needs `patch`). yt-cast-receiver 2.1.0 lacks
YouTube's December 2026 screen id secret, without which every lounge request
gets a 403; running `node src/index.mjs` straight after `npm ci` uses the
unpatched library. Drop the patch once an upstream release carries the change.

`src/config/receiver-config.mjs` owns fixed ports, paths and playback tuning. Its video-output defaults and
`src/playback/quality.mjs` format policy target Pi 4 hardware; re-measure for another device.
OpenGL ES (`vo=gpu`, `gpu-context=x11egl`, `opengl-es=yes`) avoids the video
backlog and A/V drift seen with xv on the rotated X screen; hardware decoding
remains `v4l2m2m-copy`. `mpvArguments()` is the single player argv builder.

## Load path and timings

Each load resolves streams with the same yt-dlp selector, Deno runtime and hook
options while screen wake and VLC handoff run independently. mpv starts only
after handoff releases the audio device, and loading waits for the screen wake,
not `roomCommand`. The room check runs after playback starts so it can repair
routing/grouping that optical audio may reset. A replacement or Stop cancels
and drains old load work. mpv still closes on each replacement; its process is
not reused.

`src/playback/stream-resolver.mjs` runs bounded subprocess groups at nice 10.
Simple selected HTTP(S) video/audio tracks load directly using mpv 0.35's
per-file option map, with external audio and ytdl disabled only for that file.
Non-timeout extraction errors and hook-dependent results (live/fragmented streams
or incompatible per-track headers) use the original watch-URL/ytdl-hook path.
A 60-second resolver deadline instead fails that load: the hook would start the same
extraction again from scratch. Stop or a replacement still cancels and drains
the subprocess; a subsequent cast can try again.
The in-memory cache holds at most 16 results, expiring one minute before the
earliest stream or subtitle URL expiration, keyed by video, subtitle language and quality.
Subtitles never force a hook fallback; disabled subtitles are ignored. The first upcoming cast-queue entry is
prefetched at nice 19 while playing; polling notices additions every two seconds,
never runs two prefetches at once, and never consumes or reorders the queue.
Prefetch uses the same deadline; a failed attempt is not retried every poll and
does not poison the cache, so a later foreground load can try again.
The phone's queue is not prefetched. Quality changes cancel old prefetch work and use separate cache entries. No account
cookies are added to playback extraction.

A configured mounted video store serves saved files first, then complete cache
entries without extraction. Other direct streams pass through a loopback range
cache; Stop or moving on expires unmarked bytes after ten minutes. Download
keeps missing ranges, muxes a saved copy and makes it browsable through
`GET /api/library`. Storage failure falls back to direct streaming, not SD-card
writes. Details and limits are in [Video store](docs/video-store.md).

Each attempted load writes one `Video load timing` line with `handoff`, `wake`,
`mpv_start` (including property setup), `resolve`, `load` and `total` milliseconds,
plus a loaded/failed/cancelled outcome and `path=direct` or `path=hook` once
stream resolution finishes. `wake` measures only screen wake; the
post-start room check is outside the load timing. Total covers `doPlay`, not sender/network
latency or a prior base-player stop. Phases overlap, so their sum exceeds total;
`load` includes extraction on fallback. Logs contain no URLs, IDs or titles.

## Deployment and lifecycle

From this directory on the deployment machine:

```sh
bash deploy.sh prepare
bash deploy.sh install
bash deploy.sh status
```

The deployer reads `../local.json` and ships it as the release's `local.json`.
It stages `controller.sh` and its `controller-health.sh` policy alongside the
receiver code, web assets, dependency manifests and systemd unit; both scripts
are copied into each installed release.
`prepare` validates configuration, prerequisites, JavaScript syntax and the
systemd unit without registering a service. `install` creates a release under
`/home/pi/youtube-cast/`, runs `npm ci --omit=dev`, updates a shared venv with
`yt-dlp[default]` and Deno, then switches `current` and checks health. Application
packages are never installed as root. The root-owned system unit is
`youtube-cast.service`, running as `pi` with private state and runtime directories.

Other `deploy.sh` verbs are `start`, `stop`, `restart`, `verify`, `uninstall`
and `update-ytdlp`. Start enables the unit and waits for the API. It keeps an
existing API-ready process even if YouTube is offline, so saved playback can
continue. Status, install, restart and verify require full lounge/DIAL health.
Stop disables boot startup; uninstall removes registration
but preserves releases, dependencies and paired screen identity. Verify kills
the main process and requires a replacement healthy PID, briefly interrupting
playback. On the Pi, use the same verbs through the installed controller:

```sh
bash /home/pi/youtube-cast/current/controller.sh status
journalctl -u youtube-cast.service -n 80 --no-pager
```

Older releases remain available; `previous` points to the last healthy one.
Failed installations print the prior path rather than automatically rolling
back the shared yt-dlp environment. A code rollback must restore that release's
`current` link and root-owned unit, reload systemd, restart and check status;
never restore an older screen identity. The yt-dlp venv is independent.

YouTube can break old extractors. Run `update-ytdlp` when needed, preferably
while idle. An optional **pi-user** crontab entry (not installed by the deployer):

```cron
0 6 * * 0 /bin/bash /home/pi/youtube-cast/current/controller.sh update-ytdlp
```

## Pairing, ports and state

On the same LAN, select **Van TV** in the YouTube app's Cast menu. Discovery
needs multicast SSDP UDP 1900 and DIAL TCP **8794**. Alternatively open the Pi's
status page on port **8795**, then enter its temporary TV code in YouTube's
Settings → Watch on TV → Enter TV code. TV-code pairing needs internet on both
devices, not direct phone-to-Pi connectivity. Codes refresh every five minutes when the lounge is connected.
Chrome's built-in Google Cast button does not discover this receiver.

The status page listens on loopback, the configured LAN address and optional
`tailscaleAddress`. Tailscale gives tailnet devices access to the status/API port;
DIAL discovery still uses the LAN address. DIAL's
upstream HTTP listener binds all interfaces; its discovery-interface setting
does not restrict that listener. Both ports are for trusted networks only:
there is no login. Do not forward them to the internet; use a host firewall if
additional isolation is needed.

Private state lives in `/home/pi/.local/state/youtube-cast/` (directory mode 700,
files 600); yt-dlp's cache uses its `cache/` subfolder, surviving service restarts.
mpv sockets and temporary files use `/run/youtube-cast/`. Keep state across updates
and restarts to preserve pairing, volume, speed, quality, subtitles and A/V offset. Corrupt identity files
fail closed. Stopping or the last sender's explicit disconnect closes mpv and
its resolver children. Starting another player later does not stop this one.

## HTTP API, settings and queue

- `GET /health`: supervisor health without pairing codes or identity. Returns
  HTTP 200 only if the local API is usable and the lounge is connected; otherwise
  HTTP 503 with the same status fields. `ok` reports local API readiness (false
  during shutdown), not YouTube connectivity.
- Both `/health` and `/api/status` report `lounge: {state, retryAt}`. `backoff`
  means the receiver is waiting to retry after a failed start, `offline` means
  it is checking reachability, `waiting` means it is waiting for playback to
  stop before rechecking, `connecting` means it is starting the lounge,
  `connected` enables phone casting, and `lost` means it detected sustained
  network loss and will restart when playback is idle. `retryAt` is the next
  scheduled retry as an ISO timestamp, or null when no retry is scheduled.
  Local controls and saved playback work without the lounge. A library
  termination can interrupt playback and briefly restart the API; the watchdog
  detects sustained network loss, not a stalled library on a working network.
- `POST /api/pairing`: requests a fresh phone pairing code. When the lounge is
  unavailable it returns HTTP 202 with `{requested: false}` and does not start
  a pairing request. While the receiver is shutting down, this and every other
  state-changing route (`/api/cast`, `/api/queue`, `/api/control`) return 503.
- `GET /api/status`: receiver/player state, video, position, duration, pairing
  status (including `pairing.available`, true only while the lounge is connected),
  `audioDelay` in seconds, `speed`, `volume` (`{level, muted}`) and
  `subtitles` (`{enabled, language, available, loading, error}`),
  `quality` (`{selected, options: [{value, label}], loading, error}`), and
  `queue` (`[{key, id, title}]`, title null until supplied or looked up). `played`
  has the same entry shape: up to 20 videos that started on this receiver, oldest
  first, excluding the currently loaded video. Repeated video ids move to the
  end; titles follow mpv, falling back to the queued video's oEmbed title. Entry
  keys are unique across both lists.
  `canPlayNext` is true when the cast queue, phone queue or enabled phone
  autoplay has another video; senders can disable Next when it is false.
  `loading` is null outside a load, otherwise `{phase, elapsed, expected}`. Phase
  is `resolve` while yt-dlp resolution is pending, `start` while screen wake,
  handoff or mpv startup is pending after resolution, then `buffer` while mpv
  opens/buffers the stream. `elapsed` is total seconds rounded to 0.1; `expected`
  is the median total seconds of the last up to ten successful loads in this
  process, or null before the first success. Failed/cancelled loads
  do not count. Queue navigation and quality reloads report the same progress;
  a superseding request or Stop clears old progress immediately.
  `diagnostics` reports `available`, `buffering`, a suspected `reason`
  (`bandwidth`, `rendering`, `unknown`, or null), `bufferSeconds`,
  `inputBytesPerSecond`, `requiredBytesPerSecond`, `frameDrops` and `decoderDrops`.
  Missing measurements are null. Drops are increases within the recent 10-second
  window. mpv sampling waits two seconds after each completed round and never overlaps.
  Bandwidth suspicion needs at least three low-rate samples spanning four seconds
  while the current buffer is low; these measurements do not prove an ISP or CPU fault.
  Pause, seeks, new loads and disconnects clear stale warnings or baselines.
- `POST /api/cast`: JSON with exactly one of `videoId` or `url`, for example
  `{"videoId":"dQw4w9WgXcQ","position":12.5,"title":"Video title"}` or
  `{"url":"https://youtu.be/dQw4w9WgXcQ?t=1m30s"}`. Optional `title` is shown
  immediately; without it, a best-effort oEmbed lookup runs alongside the load
  and only fills a still-current placeholder. mpv URL placeholders never replace
  a known title. An optional non-negative
  `position` in seconds overrides the link's timestamp; otherwise links use their
  timestamp and bare ids start at zero. Returns 202 with `{videoId, position}`
  while loading; poll status for the result. Invalid links return 400 with
  `{"error":"Not a YouTube video link"}`; both or neither id/link also return 400.
- `POST /api/control`: JSON with `action`: `pause`, `resume`, `toggle`, `stop`,
  `next` or `previous`. Stop resets the phone's queue; the cast queue stays. Next plays the first cast-queue entry,
  then the phone's next video (or its autoplay pick); with neither it does nothing.
  Previous walks backward through local played history, putting the departed video
  first in upcoming so Next returns to it. With no local predecessor, it uses the
  phone's Previous or restarts the current video. A full upcoming queue rejects
  local backward navigation without changing playback or dropping entries.
  Failed or cancelled backward loads keep history and remove temporary forward entries.
  Next/Previous acknowledge accepted navigation before extraction completes;
  poll status for the outcome. A new navigation can cancel an unfinished load.
  `seek` requires exactly one of absolute `position` (>= 0) or relative
  `offset`, in seconds, clamped to the video.
- `GET /api/library`: `{available, freeBytes, channels, downloads}`; channels
  contain saved videos newest first. `/api/status` also adds `source`
  (`web`, `cache`, `saved`, null), current-video `download` (`{state, progress,
  error}` or null), and `library: {available}`.
- `POST /api/control` with `{"action":"download"}` saves the current video;
  optional `id` selects another video. `{"action":"delete_saved","id":"…"}`
  removes a saved file. Both return `{action, done}`; Download continues in the
  background. See [the exact storage API](docs/video-store.md#http-contract).
- `POST /api/control` with `{"action":"audio_delay","delay":-0.12}` sets the
  A/V offset. Use exactly one of absolute `delay` or relative `offset`, in finite
  seconds. Values clamp to −1…+1 second and round to 0.01 second; positive values
  delay audio. Changes apply live and persist while idle and across restarts.
  The page's Sound earlier/later buttons step by 50 ms; Reset restores zero.
- `speed` takes exactly one of absolute `speed` or relative `offset`; values
  clamp to 0.25–3 and round to 0.01. mpv keeps the pitch. Faster playback needs
  proportionally more bandwidth and decoding; check for dropped frames at 1080p.
- `volume` takes exactly one of absolute `level` (0–100) or relative `offset`,
  and unmutes. `mute` takes an optional boolean `muted`; without it, it toggles.
  This is mpv's software volume, shared with the phone's volume control.
- `quality` takes a string: `{"action":"quality","quality":"720"}`. Options are
  `auto` (default), `1080`, `720`, `480`, `360`; explicit choices are maximum heights
  at up to 30 fps. H.264/AAC is preferred; every fallback stays within the selected
  height and frame-rate caps. No matching format produces a playback error rather
  than silently exceeding the cap. Auto uses the original Pi selector only when
  `pi.castit_hd` is permitted; otherwise it uses the same strict 720p/30 fps cap as
  explicit `720`. Status and the quality menus show `Auto (720p, metered)` for that
  load without changing the saved `auto` selection. Permission is checked on each
  new video (using the short cache); a permission change never reloads an ongoing
  video. Explicit selections, including manual 1080p, always remain honored. Auto
  is not adaptive streaming.
  Choose quality on the status page, in the extension remote, or with
  `vantv quality [auto|1080|720|480|360]`. Changes save while idle and across restarts.
  During playback they reload at the current position, keeping pause, volume,
  speed, subtitles, queues and played history. There is a short playback interruption.
  The HTTP `done:true` acknowledges the saved setting; poll `quality.loading` and
  `quality.error` for the reload outcome. Retry repeats a failed reload; the API also accepts the same selection again.
  Stop or a new cast cancels stale reloads; rapid choices keep only the latest one.
  The ytdl hook uses the same selected format as direct extraction.
- `subtitles` takes a boolean `enabled` and/or a `language` code (such as `en`,
  `es`, `pt-BR`). A language alone enables subtitles; on/off keeps the saved
  language. Examples: `{"action":"subtitles","enabled":true}` and
  `{"action":"subtitles","language":"es"}`. Default: off, English (`en`).
  Uploaded captions are preferred, then YouTube automatic captions in that exact
  language. The receiver requests one language and chooses VTT, srv3, ASS or SRT.
  CC on the status page and extension remote toggles live; the page also accepts a
  language. From the Mac use `vantv subs`, `vantv subs on`, `vantv subs off`, or
  `vantv subs es`. Large white text, a black border/shadow and bottom placement
  are defined by `subtitleStyle` in receiver-config, scaled to the display.
  The HTTP response acknowledges the saved setting; loading a track continues
  asynchronously without restarting or seeking the video. Status `available`
  is true/false after checking the current language, or null while unknown,
  idle or disabled; `loading` and `error` distinguish pending/failed loads from
  a video with no matching track. A caption failure leaves video playback alone;
  toggle CC off/on to retry. Prefetch follows the setting too.
- The installed `yt-cast-receiver` 2.1.0 library exposes no subtitle/caption
  event or control, so the YouTube phone app's own CC button cannot change this
  setting. Use the receiver page, extension remote or CLI, including for phone casts.
- Speed, volume, quality, subtitles and A/V offset apply live, can be set while idle, and are saved
  in `settings.json` across sessions and restarts.
- `POST /api/queue`: the cast queue, for senders without a phone session.
  `{"action":"add","videoId":"…"}` or `{"action":"add","url":"https://youtu.be/…"}`
  inserts next to play (up to 50), with exactly one of `videoId` or `url`; `url`
  may be any text containing a YouTube video link. Optional `title` is stored
  immediately and skips oEmbed lookup; without one, the existing best-effort
  lookup supplies the title. The reply adds `message`
  ("Added to the Van TV queue" or "The Van TV queue is full") beside `done`.
  Queued videos always start at zero, ignoring link timestamps. An addition
  starts at once when the player is idle or stopped, even with older entries
  waiting.
  Playing or paused videos stay in place until they finish or Next is pressed.
  `play` and `remove` take an entry `key` from status; `remove` takes a `played`
  key too, or instead `current` with the loaded video's id, which forgets that
  video and plays the next queued one (or stops when none is queued).
  `play` also accepts a `played` key to replay from the start; it stays in history
  until playback starts again, when it gets a new key at the end. `move` takes
  `key` and a non-negative safe integer `index`: the upcoming entry's final
  zero-based position, clamped to the queue's last position. `play`, `remove`
  and `move` return `done:false` for missing keys (and `remove` for a `current`
  id that is no longer loaded); played entries cannot be moved. `clear` empties
  the upcoming queue and played history, keeping only the loaded video's entry. Queued videos play before the
  phone's own queue, at the end of each video or on Next. Both lists are saved
  in `queue.json` in the private state directory and survive Stop, the last
  sender's disconnect and restarts; restoring them never starts playback. Queue titles come from the sender or YouTube's
  oEmbed endpoint. The status page shows recently played videos newest first.
- The library ignores sender messages it doesn't implement. The receiver logs
  each one's name (never its payload) as `Unhandled sender message: <name>` in
  the journal, to show what a phone feature such as its speed menu sends. Each
  name is logged once per receiver run, so repeated keepalives (`noop`) don't
  fill the journal.

Links must be a single HTTP(S) URL on `youtube.com`, `www.youtube.com`,
`m.youtube.com` or `music.youtube.com` (`/watch?v=ID`, `/shorts/ID`, `/live/ID`,
`/embed/ID`), or `youtu.be`/`www.youtu.be` (`/ID`). Credentials and explicit ports
are rejected. Surrounding whitespace is trimmed; text containing a link is not
accepted. Extra parameters such as `si`, `feature` and `list` are ignored.
Timestamps use `t`, then `start`, then `#t=`, in seconds (including decimals) or
forms such as `1h2m3s`; invalid timestamps start at zero. `url` must be a string
of at most 2048 characters; JSON bodies over 4096 bytes return 413. The status
page's YouTube link box casts on Enter or **Cast**, or queues next with **Add to Queue**.

For cast and queue `add`, a present `title` must be a string (otherwise 400,
`{"error":"Title must be a string"}`). Control/format characters are stripped,
whitespace collapses, ends are trimmed, and titles cap at 200 Unicode characters.
An empty normalized title is treated as absent. Older senders need no changes.
The cast response remains `{videoId, position}`; queue responses keep their
existing `action`, `done` and (for `add`) `message` fields.

POSTs require `Content-Type: application/json` and an absent, `null`, extension
or same-server Origin. Foreign Hosts and web origins are rejected; cross-origin
CORS preflight is not supported. Control responses include `action` and `done`.

## Watch history (optional)

With account cookies installed, `src/history/watch-history.mjs` requests a
YouTube watch-history mark after 20 seconds in the Player's `PLAYING` state.
Loading and paused time do not count; seeking does not advance this clock.
Each play gets one attempt, including a later replay. A quality reload pauses the
clock and preserves that play’s attempt. It runs yt-dlp separately
at low priority with a two-minute timeout, never awaiting it on the playback
path. Only one attempt runs at once; the newest qualified video replaces any
older pending attempt, without interrupting the active one.

On the Mac, sign in to YouTube in Firefox or Brave, then run from this directory:

```sh
zsh ../cookies/push-youtube-cookies.zsh                      # Brave (default)
zsh ../cookies/push-youtube-cookies.zsh --browser firefox    # Firefox
zsh ../cookies/push-youtube-cookies.zsh --remove            # disable history
```

The exporter installs only Google/YouTube cookies in a mode-600
`youtube-cookies.txt` in the receiver's private state directory, using
`../local.json`'s SSH target. `--remove` deletes it; no restart is needed.
Use `--output <file>` to export locally instead of contacting the receiver.
Keep exported files outside this public repository; never commit or share them.

- **Firefox:** `--profile <dir>` selects the profile's default container.
  Otherwise the script uses `senders.ffProfile` in `youtube/local.json` (or
  `CASTIT_LOCAL_CONFIG`). Set it to the Root Directory shown in Developer
  Edition’s `about:profiles`. When absent or null, the script uses `profiles.ini`.
- **Brave:** `--profile <name-or-dir>` selects the profile folder shown in
  `brave://version`. It is required if multiple profiles have cookie databases.
  The exporter uses yt-dlp on the Mac and may need Keychain access to Brave Safe
  Storage. It excludes expired and partitioned cookies and refuses to install
  a snapshot that fails yt-dlp's offline YouTube authentication check.

Without the file, history is off. Non-regular files, symlinks, another owner's
file or any mode other than 600 are rejected. Status includes only
`watchHistory: { enabled, state, reason, lastMarkedAt }`: state is `off`, `ok`
or `failed`; reason is null, `signed-out`, `rejected-file` or `error`.
`lastMarkedAt` is an ISO timestamp of the last successful attempt this process,
not confirmation from your account's history page. No video details or yt-dlp
output are included in that record or history logs.

YouTube rotates cookies, so this can stop working. If status says `signed-out`,
further attempts wait until you re-run the exporter. yt-dlp recommends exporting
from a private window and then closing it to keep the session valid longer;
this exporter reads on-disk profiles only, not private-window sessions.

**Account risk:** yt-dlp warns that automated access with account cookies can
get an account flagged. One attempt per video play is light use, not a safety
guarantee; enabling it is your choice.

## Tests and limitations

```sh
npm ci
npm test
```

Tests use `../local.example.json`, temporary stores, local HTTP/IPC fixtures and
fake playback processes; no real room command or media handoff runs. Video-store
tests also mux tiny generated clips with real ffmpeg/ffprobe (`brew install ffmpeg`
on macOS; `sudo apt-get install ffmpeg` on Debian).
`src/config/local-config.mjs` validates installation settings; `src/index.mjs` wires the receiver;
`src/playback/player.mjs` implements playback, with process/IPC in `src/playback/mpv/`,
room preparation and VLC handoff in `src/host/`, and the cast queue in
`src/queue/cast-queue.mjs`. Pairing (`src/pairing/`), private persistence
(`src/storage/`), status (`src/http/`) and SponsorBlock (`src/playback/sponsor-block.mjs`)
also have dedicated modules.

`yt-cast-receiver` is pinned to 2.1.0. Security overrides pin `query-string`
9.5.1 and `uuid` 11.1.1; re-test DIAL and cloud pairing when upgrading them.
The unofficial Lounge protocol and YouTube extraction can change without notice.
Sign-in-required, private, age-restricted and regional videos are not guaranteed.
SponsorBlock is best-effort; upstream can invalidate a persisted screen identity.
