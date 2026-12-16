import { Constants } from 'yt-cast-receiver';
import { randomUUID } from 'node:crypto';
import { config } from '../config/receiver-config.mjs';
import { PairingCodes } from '../pairing/pairing-codes.mjs';
import { listenStatus } from '../http/status-server.mjs';
import { PlayerStatus } from '../playback/player.mjs';
import { createPlayerControls, createQueueControls } from '../controls/player-controls.mjs';
import { WatchHistory } from '../history/watch-history.mjs';
import { StartupBackoff, StartupTimeoutError, describeStartupError } from './startup-failure.mjs';

const STARTUP_TIMEOUT_MS = 60_000;

export async function runReceiver({ receiver, player, store, log = console,
  watchHistory = new WatchHistory({ log }), statusListener = listenStatus,
  startupBackoff = new StartupBackoff(store) }) {
  const instance = randomUUID();
  const pairing = new PairingCodes(receiver.getPairingCodeRequestService(), { log });
  let stopping = false;
  let closeStatus;
  let stopPromise;
  const snapshot = () => ({
    ok: !stopping && receiver.status === Constants.STATUSES.RUNNING,
    name: config.name, pid: process.pid, instance, receiver: receiver.status,
    player: Object.keys(PlayerStatus).find(key => PlayerStatus[key] === player.status) || 'UNKNOWN',
    video: player.video, position: player.position, duration: player.duration, audioDelay: player.audioDelay,
    diagnostics: player.diagnostics, loading: player.loading,
    ...(player.videoStore?.snapshot(player.video?.id)
      ?? { source: null, download: null, library: { available: false } }),
    quality: player.quality, subtitles: player.subtitles, speed: player.speed, volume: player.volume, queue: player.castQueue.snapshot(),
    played: player.castQueue.playedSnapshot(player.video),
    canPlayNext: player.canPlayNext,
    senders: receiver.getConnectedSenders().length,
    watchHistory: watchHistory.snapshot(),
  });
  const stop = (code = 0) => {
    if (stopPromise) return stopPromise;
    stopping = true;
    stopPromise = (async () => {
      const deadline = setTimeout(() => process.exit(code || 1), 18_000);
      try {
        pairing.stop();
        watchHistory.stop();
        await player.endSession();
        await player.videoStore?.close();
        await receiver.stop();
        await closeStatus?.();
        await store.writes;
      } catch { code = 1; log.error('Receiver shutdown failed'); }
      clearTimeout(deadline);
      process.exit(code);
    })();
    return stopPromise;
  };
  process.once('SIGTERM', () => void stop());
  process.once('SIGINT', () => void stop());
  receiver.on('error', () => log.warn('Receiver connection error'));
  receiver.on('terminate', () => { log.error('Receiver terminated; supervisor will retry'); void stop(1); });
  receiver.on('senderDisconnect', (_sender, implicit) => {
    if (!implicit && receiver.getConnectedSenders().length === 0) {
      void player.endSession().catch(() => log.warn('Player disconnect cleanup failed'));
    }
  });
  try {
    await store.initialize();
    await startupBackoff.wait({ log });
    if (stopping) return;
    await player.initialize();
    watchHistory.start(player);
    const controls = createPlayerControls(player);
    const queueControls = createQueueControls(player, { log });
    const cast = async (videoId, position, title) => {
      if (stopping || receiver.status !== Constants.STATUSES.RUNNING) throw new Error('Receiver not running');
      const video = { id: videoId, title, client: Constants.CLIENTS.YT };
      void player.play(video, position).catch(() => log.warn('Direct cast failed'));
      if (!title) void player.resolveVideoTitle(video);
    };
    closeStatus = await statusListener({ snapshot, pairing, cast,
      refreshStorage: async () => { await player.videoStore?.refresh(); },
      library: () => player.videoStore?.list()
        ?? Promise.resolve({ available: false, freeBytes: null, channels: [], downloads: [] }),
      control: (action, fields) => controls[action](fields),
      queue: (action, fields) => queueControls[action](fields) });
    let startup;
    const timeout = new Promise((_resolve, reject) => {
      startup = setTimeout(() => reject(new StartupTimeoutError()), STARTUP_TIMEOUT_MS);
    });
    try { await Promise.race([receiver.start(), timeout]); } finally { clearTimeout(startup); }
    if (stopping) return;
    pairing.start();
    await startupBackoff.succeeded();
    log.info(`Van TV ready; status port ${config.statusPort}, DIAL port ${config.dialPort}`);
  } catch (error) {
    if (stopping) return;
    // Unhealthy at once; the count is saved before stop() can exit the process.
    stopping = true;
    log.error(`Receiver startup failed: ${describeStartupError(error)}`);
    await startupBackoff.failed();
    await stop(1);
  }
}
