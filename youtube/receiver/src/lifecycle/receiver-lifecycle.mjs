import { Constants } from 'yt-cast-receiver';
import { randomUUID } from 'node:crypto';
import { config } from '../config/receiver-config.mjs';
import { PairingCodes } from '../pairing/pairing-codes.mjs';
import { listenStatus } from '../http/status-server.mjs';
import { PlayerStatus } from '../playback/player.mjs';
import { createPlayerControls, createQueueControls } from '../controls/player-controls.mjs';
import { WatchHistory } from '../history/watch-history.mjs';
import { StartupBackoff, describeStartupError } from './startup-failure.mjs';
import { LoungeLifecycle } from './lounge-lifecycle.mjs';

const SHUTDOWN_TIMEOUT_MS = 18_000;

function statusSnapshot({ receiver, player, instance, stopping, lounge, watchHistory }) {
  return {
    ok: !stopping, lounge: lounge.snapshot(),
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
  };
}

async function startLocal({ player, store, watchHistory, statusListener,
  snapshot, pairing, signal, log }) {
  await store.initialize();
  signal.throwIfAborted();
  await player.initialize();
  signal.throwIfAborted();
  watchHistory.start(player);
  const controls = createPlayerControls(player);
  const queueControls = createQueueControls(player, { log });
  const cast = async (videoId, position, title) => {
    if (signal.aborted) throw new Error('Receiver not running');
    const video = { id: videoId, title, client: Constants.CLIENTS.YT };
    void player.play(video, position).catch(() => log.warn('Direct cast failed'));
    if (!title) void player.resolveVideoTitle(video);
  };
  return statusListener({ snapshot, pairing, cast,
    refreshStorage: async () => { await player.videoStore?.refresh(); },
    library: () => player.videoStore?.list()
      ?? Promise.resolve({ available: false, freeBytes: null, channels: [], downloads: [] }),
    control: (action, fields) => controls[action](fields),
    queue: (action, fields) => queueControls[action](fields) });
}

export async function runReceiver({ receiver, player, store, log = console,
  watchHistory = new WatchHistory({ log }), statusListener = listenStatus,
  startupBackoff, probe, sleep, now, signals = process, exit = code => process.exit(code) }) {
  const instance = randomUUID();
  const pairing = new PairingCodes(receiver.getPairingCodeRequestService(), { log });
  const shutdown = new AbortController();
  const { signal } = shutdown;
  const backoff = startupBackoff ?? new StartupBackoff(store, { sleep });
  let closeStatus;
  let stopPromise;
  const stop = (code = 0, beforeCleanup) => {
    if (stopPromise) return stopPromise;
    shutdown.abort();
    stopPromise = (async () => {
      const deadline = setTimeout(() => exit(code || 1), SHUTDOWN_TIMEOUT_MS);
      try {
        pairing.stop();
        watchHistory.stop();
        await beforeCleanup;
        await player.endSession();
        await player.videoStore?.close();
        await receiver.stop();
        await closeStatus?.();
        await backoff.settled;
        await store.writes;
      } catch { code = 1; log.error('Receiver shutdown failed'); }
      clearTimeout(deadline);
      exit(code);
    })();
    return stopPromise;
  };
  const lounge = new LoungeLifecycle({ receiver, player, pairing, backoff, log, signal, stop, probe, sleep, now });
  const snapshot = () => statusSnapshot({ receiver, player, instance, stopping: signal.aborted, lounge, watchHistory });
  const onSignal = () => { void stop(); };
  const onError = () => log.warn('Receiver connection error');
  const onTerminate = error => { void lounge.terminate(error); };
  const onSenderDisconnect = (_sender, implicit) => {
    if (!signal.aborted && !implicit && receiver.getConnectedSenders().length === 0) {
      void player.endSession().catch(() => log.warn('Player disconnect cleanup failed'));
    }
  };
  signals.once('SIGTERM', onSignal);
  signals.once('SIGINT', onSignal);
  receiver.on('error', onError);
  receiver.on('terminate', onTerminate);
  receiver.on('senderDisconnect', onSenderDisconnect);
  try {
    try {
      closeStatus = await startLocal({ player, store, watchHistory, statusListener, snapshot, pairing, signal, log });
    } catch (error) {
      if (!signal.aborted) {
        log.error(`Receiver local startup failed: ${describeStartupError(error)}`);
        const failures = await backoff.failed();
        await backoff.wait({ failures, log, signal });
        await stop(1);
      }
      return;
    }
    if (signal.aborted) await closeStatus();
    else {
      log.info(`Van TV API ready; status port ${config.statusPort}`);
      await lounge.run();
    }
  } catch (error) {
    if (!signal.aborted) {
      log.error(`Receiver lifecycle failed: ${describeStartupError(error)}`);
      await stop(1);
    }
  } finally {
    await stopPromise;
    signals.off('SIGTERM', onSignal);
    signals.off('SIGINT', onSignal);
    receiver.off('error', onError);
    receiver.off('terminate', onTerminate);
    receiver.off('senderDisconnect', onSenderDisconnect);
  }
}
