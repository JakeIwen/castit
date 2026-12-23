// A classic script lets content scripts share these constants without exposing
// extension modules as web-accessible resources. ES modules import it for effect.
globalThis.VAN_TV_CONFIG = Object.freeze({
  // Only the background entry point loads generated receiver addresses before this script.
  receiverUrls: Object.freeze(globalThis.VAN_TV_LOCAL?.receiverUrls ?? []),
  requestTimeoutMs: 3000,
  pollIntervalMs: 2000,
  progressIntervalMs: 250,
  feedbackDurationMs: 3500,
  youtube: Object.freeze({
    origin: 'https://www.youtube.com',
    hosts: Object.freeze(['www.youtube.com', 'youtube.com', 'm.youtube.com']),
    shortHosts: Object.freeze(['youtu.be', 'www.youtu.be']),
    contentMatches: Object.freeze(['*://www.youtube.com/*']),
    watchPath: '/watch',
    videoPaths: Object.freeze(['/shorts/', '/live/', '/embed/']),
    videoIdPattern: /^[A-Za-z0-9_-]{11}$/,
  }),
  message: Object.freeze({
    cast: 'cast', castTab: 'cast-tab', tabVideo: 'tab-video',
    status: 'status', control: 'control', getVideo: 'get-video',
    castAccepted: 'cast-accepted', queue: 'queue', queueTab: 'queue-tab',
    videoDetails: 'video-details', library: 'library', saveTab: 'save-tab',
  }),
  // The receiver's watchHistory.reason values the popup explains.
  historyReason: Object.freeze({
    signedOut: 'signed-out', rejectedFile: 'rejected-file', error: 'error',
  }),
  loungeState: Object.freeze({
    backoff: 'backoff', offline: 'offline', waiting: 'waiting',
    connecting: 'connecting', connected: 'connected', lost: 'lost',
  }),
  player: Object.freeze({
    idle: 'IDLE', loading: 'LOADING', playing: 'PLAYING',
    paused: 'PAUSED', stopped: 'STOPPED',
  }),
  source: Object.freeze({ web: 'web', cache: 'cache', saved: 'saved' }),
  downloadState: Object.freeze({ waiting: 'waiting', downloading: 'downloading', finalizing: 'finalizing', saved: 'saved', error: 'error' }),
  loadingPhase: Object.freeze({ resolve: 'resolve', start: 'start', buffer: 'buffer' }),
  control: Object.freeze({
    pause: 'pause', resume: 'resume', toggle: 'toggle', stop: 'stop',
    next: 'next', previous: 'previous', seek: 'seek', audioDelay: 'audio_delay',
    speed: 'speed', volume: 'volume', mute: 'mute', subtitles: 'subtitles', quality: 'quality',
    download: 'download', deleteSaved: 'delete_saved',
  }),
  queue: Object.freeze({ add: 'add', remove: 'remove', play: 'play', clear: 'clear', move: 'move' }),
  subtitleLanguagePattern: /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/i,
  // Seconds per lip-sync nudge; positive plays sound later.
  audioDelayStep: 0.05,
  speedStep: 0.25,
  volumeStep: 5,
  skipOffsets: Object.freeze({
    backwardTwentySeconds: -20, forwardTwentySeconds: 20,
  }),
  command: 'cast-active-tab',
  chromiumRemoteCommand: 'open-remote',
  // Firefox rejects F13–F19 as a manifest suggested_key but accepts them from
  // commands.update. Not F13–F15: Firefox on macOS reports those keys as
  // PrintScreen, ScrollLock and Pause, so such a shortcut never fires.
  // `since` is the version that set this default; updates from before it reassign it.
  sidebarShortcut: Object.freeze({ command: '_execute_sidebar_action', key: 'F16', since: '1.22.0' }),
});
