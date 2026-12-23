import { Player, Constants } from 'yt-cast-receiver';
import { MpvProcess } from './mpv/process.mjs';
import { fetchSegments, SponsorSkipper } from './sponsor-block.mjs';
import { RoomPreparation } from '../host/room-preparation.mjs';
import { stopVideoLibrary } from '../host/vlc-handoff.mjs';
import { CommandTimeoutError } from '../host/process-command.mjs';
import { isVideoId } from '../youtube/video-id.mjs';
import { normalizeVideoTitle, isPlaceholderTitle } from '../youtube/video-title.mjs';
import { CastQueue } from '../queue/cast-queue.mjs';
import { LoadTiming, MPV_LOAD_FAILURE, playbackFailureReason } from './load-timing.mjs';
import { LoadProgress } from './load-progress.mjs';
import { StreamResolver } from './stream-resolver.mjs';
import { SubtitlePlayback } from './subtitle-playback.mjs';
import { savedSubtitles, subtitleArguments } from './subtitles.mjs';
import { QualityPlayback } from './quality-playback.mjs';
import { savedQuality, qualityFormat } from './quality.mjs';
import { QueuePrefetch } from './queue-prefetch.mjs';
import { MpvDiagnostics } from './mpv/diagnostics.mjs';
import { MeteredPermissions } from '../host/metered-permissions.mjs';

export const PlayerStatus = Constants.PLAYER_STATUSES;

function normalizeAudioDelay(delay) {
  if (!Number.isFinite(delay)) return 0;
  return Math.round(Math.max(-1, Math.min(1, delay)) * 100) / 100 || 0;
}

// mpv keeps pitch at any speed (scaletempo2); past 3x speech stops being useful.
export const SPEED_LIMITS = Object.freeze({ min: 0.25, max: 3 });

function normalizeSpeed(speed) {
  if (!Number.isFinite(speed)) return 1;
  return Math.round(Math.max(SPEED_LIMITS.min, Math.min(SPEED_LIMITS.max, speed)) * 100) / 100;
}

// Saved playback settings and the mpv property each one drives.
const MPV_SETTINGS = Object.freeze({ audioDelay: 'audio-delay', speed: 'speed' });

export class MpvPlayer extends Player {
  #operations = 0;

  constructor({ createMpv = () => new MpvProcess(), room = new RoomPreparation(),
    handoff = stopVideoLibrary, segments = fetchSegments, store, log = console,
    castQueue = new CastQueue(), resolver = new StreamResolver(), videoStore = null,
    permissions = new MeteredPermissions() } = {}) {
    super();
    Object.assign(this, { createMpv, room, handoff, segments, store, log, castQueue, resolver, videoStore, permissions });
    this.qualityPlayback = new QualityPlayback(this);
    this.subtitlePlayback = new SubtitlePlayback(resolver, log);
    this.playbackDiagnostics = new MpvDiagnostics();
    this.loadProgress = new LoadProgress();
    this.prefetch = new QueuePrefetch(videoStore ? { resolve: (...args) => videoStore.prefetch(...args) } : resolver,
      () => this.castQueue.snapshot(), () => this.subtitleLanguage, () => this.qualityPlayback.effective);
    this.volume = { level: 70, muted: false };
    this.audioDelay = 0;
    this.speed = 1;
    this.position = 0;
    this.duration = 0;
    this.video = null;
    this.playTail = Promise.resolve();
    this.request = 0;
  }

  async initialize() {
    const settings = await this.store?.get('settings');
    this.audioDelay = normalizeAudioDelay(settings?.audioDelay);
    this.speed = normalizeSpeed(settings?.speed);
    this.qualityPlayback.selected = this.qualityPlayback.saved = savedQuality(settings?.quality);
    this.subtitlePlayback.configure(savedSubtitles(settings?.subtitles));
    if (Number.isFinite(settings?.volume?.level) && typeof settings.volume.muted === 'boolean') {
      this.volume = { level: Math.min(100, Math.max(0, settings.volume.level)), muted: settings.volume.muted };
    }
    await this.castQueue.load();
    await this.videoStore?.initialize();
  }

  // A retry target is retained after a quality failure; only active work or a loaded video is busy.
  get isIdle() { return this.#operations === 0 && !this.video; }

  async #whileBusy(work) {
    ++this.#operations;
    try { return await work(); }
    finally {
      --this.#operations;
      if (this.isIdle) this.emit('idle');
    }
  }

  #queuePlay(work) {
    const operation = this.#whileBusy(() => this.playTail.catch(() => {}).then(work));
    this.playTail = operation;
    return operation;
  }

  play(video, position = 0, aid, queuedEntry) {
    if (!isVideoId(video?.id) || !Number.isFinite(position) || position < 0) return Promise.resolve(false);
    this.qualityPlayback.cancel();
    this.loadProgress.cancel();
    this.playTarget = { video, position, queuedEntry, recorded: false };
    const request = ++this.request;
    this.abort?.abort();
    return this.#queuePlay(async () => {
      if (request !== this.request) return false;
      // The base play() stops an already playing track; do it without invalidating this request.
      if (this.status === PlayerStatus.PLAYING) await super.stop();
      this.activeRequest = request;
      const started = await super.play(video, position, aid);
      if (!started && request === this.request) this.playTarget = null;
      if (started) {
        this.castQueue.recordPlayed(this.video || video, queuedEntry);
        if (request === this.request) this.playTarget.recorded = true;
        if (request === this.request && !this.abort?.signal.aborted) this.room.afterPlayback();
      }
      return started;
    });
  }

  // Direct casts need metadata too, but a late lookup must not rename a replay
  // of the same id or replace a title already supplied by extraction/mpv.
  async resolveVideoTitle(video) {
    const request = this.request;
    try {
      const local = this.videoStore ? await this.videoStore.local(video.id, this.quality.selected) : null;
      const title = normalizeVideoTitle(local?.title ?? await this.castQueue.lookupTitle(video.id));
      if (!title || request !== this.request) return;
      if (this.videoRequest === request) {
        if (this.video?.title !== video.id) return;
        this.video.title = title;
      }
      if (!video.title || video.title === video.id) video.title = title;
    } catch {}
  }

  stop(aid) {
    this.qualityPlayback.cancel();
    this.loadProgress.cancel();
    this.playTarget = null;
    ++this.request;
    this.abort?.abort();
    this.room.cancelPending();
    return this.#whileBusy(() => super.stop(aid));
  }

  doPlay(video, position, paused = false) {
    return this.#whileBusy(() => this.loadProgress.track(progress => this.loadVideo(video, position, paused, progress)));
  }

  async loadVideo(video, position, paused, progress) {
    const timing = new LoadTiming();
    await this.release();
    if (this.activeRequest !== this.request) return false;
    const abort = this.abort = new AbortController();
    const signal = abort.signal;
    const mpv = this.mpv = this.createMpv();
    this.videoRequest = this.activeRequest;
    this.video = { id: video.id, title: video.title || video.id };
    this.position = position;
    this.skipper = new SponsorSkipper();
    void this.segments(video.id, { signal }).then(segments => {
      if (this.mpv === mpv && !signal.aborted) this.skipper = new SponsorSkipper(segments);
    }).catch(() => {});
    let outcome;
    let failure;
    const fail = reason => {
      if (outcome) return this.failedPlayback();
      // Record the cause before stop aborts the load, even if mpv just sent file-loaded.
      failure = { reason };
      return this.failedPlayback({ duringLoad: true });
    };
    try {
      const quality = await this.qualityPlayback.forVideo(signal);
      const resolving = timing.measure('resolve', async () => {
        try {
          return await (this.videoStore ?? this.resolver)
            .resolve(video.id, { signal, language: this.subtitleLanguage, quality });
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof CommandTimeoutError) throw error;
          return null;
        }
      }).finally(() => progress.resolved());
      const wake = timing.measure('wake', () => this.room.beforeVideo(signal));
      const starting = timing.measure('handoff', () => this.handoff({ signal })).then(() =>
        timing.measure('mpv_start', async () => {
          signal.throwIfAborted();
          await mpv.start(signal);
          signal.throwIfAborted();
          mpv.on('event', event => {
            if (this.mpv === mpv && !signal.aborted) {
              void this.onMpvEvent(event, mpv, fail).catch(() => this.log.warn('mpv state update failed'));
            }
          });
          mpv.on('disconnect', closingFailure => {
            if (this.mpv === mpv && !signal.aborted) {
              void fail(closingFailure ? closingFailure.reason : MPV_LOAD_FAILURE.DISCONNECT);
            }
          });
          // An earlier stop can finish during this load; LOADING is not a
          // startup-default guard. Seed both values before any observations.
          await this.applyVolume(mpv);
          for (const [index, property] of ['time-pos', 'duration', 'pause', 'volume', 'mute', 'media-title'].entries()) {
            await mpv.command(['observe_property', index + 1, property]);
          }
          await mpv.command(['set_property', 'ytdl-format', qualityFormat(quality)]);
          if (paused) await mpv.command(['set_property', 'pause', true]);
          for (const [name, property] of Object.entries(MPV_SETTINGS)) {
            await mpv.command(['set_property', property, this[name]]);
          }
        }));
      const preparing = [resolving, wake, starting];
      this.pendingPreparation = Promise.allSettled(preparing);
      const [stream] = await Promise.all(preparing);
      signal.throwIfAborted();
      timing.path = stream ? 'direct' : 'hook';
      if (stream?.title) this.video.title = stream.title;
      progress.buffering();
      await timing.measure('load', () => mpv.load(video.id, position, signal, stream));
      signal.throwIfAborted();
      this.playbackDiagnostics.start(mpv, signal);
      this.subtitlePlayback.loaded(mpv, video.id, signal, stream, quality);
      if (!stream?.local) this.prefetch.start(signal);
      if (failure) signal.throwIfAborted();
      outcome = 'loaded';
      return true;
    } catch (error) {
      outcome = signal.aborted && !failure ? 'cancelled' : 'failed';
      // Neither extractor output nor sender metadata belongs in the journal.
      if (outcome === 'failed') {
        const phase = timing.failedPhase ?? (failure ? 'load' : null);
        const reason = failure ? failure.reason : playbackFailureReason(error);
        this.log.warn(`Video playback failed${phase ? ` in ${phase}` : ''}${reason ? `: ${reason}` : ''}`);
      }
      if (this.mpv === mpv) await this.release();
      else await this.pendingPreparation;
      return false;
    } finally { timing.report(this.log, outcome); }
  }

  release() { return this.#whileBusy(() => this.#release()); }

  async #release() {
    this.playbackDiagnostics.stop();
    this.subtitlePlayback.reset();
    this.abort?.abort();
    this.room.cancelPending();
    const mpv = this.mpv;
    const preparing = this.pendingPreparation;
    this.mpv = null;
    this.video = null;
    this.position = this.duration = 0;
    this.releasing = Promise.all([this.releasing, mpv?.close(), preparing, this.prefetch.stop()]);
    await this.releasing;
    await this.videoStore?.release();
  }

  async doStop() {
    await this.release();
    this.room.endSession();
    return true;
  }
  async doPause() { return this.send(['set_property', 'pause', true]); }
  async doResume() {
    const mpv = this.mpv;
    const request = this.request;
    const resumed = await this.send(['set_property', 'pause', false]);
    if (resumed && this.mpv === mpv && request === this.request) this.room.afterPlayback();
    return resumed;
  }
  async doSeek(position) {
    if (!Number.isFinite(position) || position < 0) return false;
    const result = await this.send(['seek', position, 'absolute+exact']);
    if (result) this.position = position;
    return result;
  }

  async send(command) {
    try {
      if (!this.mpv) return false;
      await this.mpv.command(command);
      return true;
    } catch { return false; }
  }

  async applyVolume(mpv = this.mpv) {
    await mpv.command(['set_property', 'volume', this.volume.level]);
    await mpv.command(['set_property', 'mute', this.volume.muted]);
  }

  async doSetVolume(volume) {
    if (!Number.isFinite(volume.level) || typeof volume.muted !== 'boolean') return false;
    this.volume = { level: Math.max(0, Math.min(100, volume.level)), muted: volume.muted };
    try {
      if (this.mpv) await this.applyVolume();
      await this.saveSettings();
      return true;
    } catch { this.log.warn('Volume update failed'); return false; }
  }

  async saveSettings() {
    await this.store?.set('settings', { volume: this.volume, audioDelay: this.audioDelay,
      speed: this.speed, quality: this.quality.selected, subtitles: this.subtitlePlayback.setting });
  }

  async updateSetting(name, value) {
    this[name] = value;
    try {
      await this.saveSettings();
      if (this.mpv) await this.mpv.command(['set_property', MPV_SETTINGS[name], value]);
      return true;
    } catch { this.log.warn(`Setting ${name} update failed`); return false; }
  }

  setAudioDelay(delay) {
    return Number.isFinite(delay) ? this.updateSetting('audioDelay', normalizeAudioDelay(delay)) : Promise.resolve(false);
  }

  setSpeed(speed) {
    return Number.isFinite(speed) ? this.updateSetting('speed', normalizeSpeed(speed)) : Promise.resolve(false);
  }

  get quality() { return this.qualityPlayback.snapshot(); }
  get diagnostics() { return this.playbackDiagnostics.snapshot(); }
  get loading() { return this.loadProgress.snapshot(); }
  get qualityReloading() { return Boolean(this.qualityPlayback.target); }
  setQuality(value) {
    const set = () => this.qualityPlayback.set(value);
    return this.playTarget ? this.#whileBusy(set) : set();
  }

  qualityTarget() {
    if (!this.playTarget) return null;
    const current = this.videoRequest === this.request && this.video?.id === this.playTarget.video.id;
    return { ...this.playTarget, position: current ? this.position : this.playTarget.position,
      paused: current ? this.status === PlayerStatus.PAUSED : Boolean(this.playTarget.paused) };
  }

  reloadQuality(target) {
    this.loadProgress.cancel();
    const request = ++this.request;
    this.abort?.abort();
    this.playTarget = target;
    return this.#queuePlay(async () => {
      if (request !== this.request) return false;
      this.activeRequest = request;
      await this.notifyExternalStateChange(PlayerStatus.LOADING);
      const started = await this.doPlay(target.video, target.position, target.paused);
      if (request !== this.request) return false;
      if (started && !target.recorded) {
        this.castQueue.recordPlayed(this.video || target.video, target.queuedEntry);
        target.recorded = true;
      }
      await this.notifyExternalStateChange(started
        ? (target.paused ? PlayerStatus.PAUSED : PlayerStatus.PLAYING) : PlayerStatus.STOPPED);
      if (started && !target.paused) this.room.afterPlayback();
      return started;
    });
  }

  get subtitles() { return this.subtitlePlayback.snapshot(); }
  get subtitleLanguage() { return this.subtitles.enabled ? this.subtitles.language : null; }

  async setSubtitles(fields) {
    const parsed = subtitleArguments(fields);
    if (!parsed) return false;
    this.subtitlePlayback.configure({ ...this.subtitlePlayback.setting, ...parsed });
    this.prefetch.tick();
    try { await this.saveSettings(); return true; }
    catch { this.log.warn('Subtitle setting update failed'); return false; }
  }

  // Used once the explicitly queued videos have finished.
  get phoneHasNext() {
    return this.queue.hasNext
      || (this.autoplayMode === Constants.AUTOPLAY_MODES.ENABLED && Boolean(this.queue.autoplay));
  }

  get canPlayNext() { return Boolean(this.castQueue.length || this.phoneHasNext); }

  // Resolves false, leaving playback alone, when there is nothing to play.
  playNext() {
    if (this.castQueue.length) return this.playQueued();
    return this.phoneHasNext ? this.next() : Promise.resolve(false);
  }

  playPrevious() {
    const target = this.qualityTarget();
    const previous = this.castQueue.previousPlayed(target?.video);
    if (!target || !previous) return Promise.resolve(false);
    const current = this.video?.id === target.video.id ? this.video : target.video;
    const returned = this.castQueue.returnNext(current);
    if (!returned) return Promise.resolve(false);
    const pending = this.backNavigation?.request === this.request ? this.backNavigation : null;
    const departures = [...(pending?.departures ?? []), returned];
    const operation = this.play({ id: previous.id, title: previous.title, client: Constants.CLIENTS.YT },
      0, undefined, previous);
    const navigation = this.backNavigation = { request: this.request, departures };
    const finish = started => {
      // Consecutive Previous requests share their pending forward entries; only
      // the newest request commits them or rolls them back after extraction.
      if (this.backNavigation !== navigation) return started;
      this.backNavigation = null;
      if (started && this.request === navigation.request) {
        this.castQueue.forgetPlayed(departures.map(entry => entry.id));
      } else {
        for (const entry of departures) this.castQueue.take(entry.key);
      }
      return started;
    };
    return operation.then(finish, error => { finish(false); throw error; });
  }

  // Plays the first cast-queue entry, or an upcoming/played entry with `key`.
  playQueued(key) {
    const entry = this.castQueue.take(key)
      ?? (key === undefined ? null : this.castQueue.findPlayed(key, this.video));
    if (!entry) return Promise.resolve(false);
    return this.play({ id: entry.id, title: entry.title, client: Constants.CLIENTS.YT }, 0, undefined, entry);
  }

  async doGetVolume() { return { ...this.volume }; }
  async doGetPosition() { return this.position; }
  async doGetDuration() { return this.duration; }

  async onMpvEvent(event, source, fail) {
    if (event.event === 'end-file') {
      if (event.reason === 'eof') {
        await this.notifyExternalStateChange(PlayerStatus.PAUSED);
        if (this.mpv !== source) return;
        if (!await this.playNext()) await this.stop();
      } else if (event.reason === 'error') await fail(MPV_LOAD_FAILURE.ERROR);
      return;
    }
    if (event.event !== 'property-change' || event.data == null) return;
    const handlers = {
      'time-pos': async value => {
        if (!Number.isFinite(value)) return;
        this.position = value;
        if (this.status === PlayerStatus.PLAYING) await this.skipper?.tick(value, target => this.seek(target));
      },
      duration: value => { if (Number.isFinite(value)) this.duration = value; },
      'media-title': value => {
        const title = String(value);
        if (this.video && !isPlaceholderTitle(title, this.video.id)) this.video.title = title;
      },
      pause: async value => {
        if (this.status === PlayerStatus.PLAYING || this.status === PlayerStatus.PAUSED) {
          await this.notifyExternalStateChange(value ? PlayerStatus.PAUSED : PlayerStatus.PLAYING);
        }
      },
      volume: value => {
        if (this.status !== PlayerStatus.LOADING && Number.isFinite(value)) this.volume.level = Math.max(0, Math.min(100, value));
      },
      mute: value => { if (this.status !== PlayerStatus.LOADING) this.volume.muted = Boolean(value); },
    };
    await handlers[event.name]?.(event.data);
    if (event.name === 'volume' || event.name === 'mute') await this.notifyExternalStateChange();
  }

  async failedPlayback({ duringLoad = false } = {}) {
    if (!duringLoad) this.log.warn('mpv playback ended unexpectedly');
    await this.stop();
  }

  endSession() { return this.#whileBusy(() => this.#endSession()); }

  async #endSession() {
    const stopping = this.stop();
    const request = this.request;
    const pendingPlay = this.playTail;
    await stopping;
    await pendingPlay.catch(() => {});
    // A newly connected sender may already have started another session.
    if (request !== this.request) return;
    await this.release();
    this.room.endSession();
  }
}
