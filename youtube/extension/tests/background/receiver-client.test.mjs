import assert from 'node:assert/strict';
import test from 'node:test';
import { createReceiverClient, decodeStatus } from '../../background/receiver-client.mjs';
import { defaultStatus, startReceiver, videoId } from './receiver-fixture.mjs';

test('background HTTP round trip sends JSON casts and controls without cookies or pairing data', async t => {
  const fixture = await startReceiver(t);
  const receiver = createReceiverClient({ baseUrls: [fixture.url] });
  const status = await receiver.status();
  assert.equal(status.video.title, 'A test video');
  assert.equal(status.pairing, undefined);
  assert.deepEqual(await receiver.cast(videoId, 12.5), { videoId, position: 12.5 });
  assert.deepEqual(await receiver.control('pause'), { action: 'pause', done: true });
  assert.deepEqual(await receiver.control('toggle'), { action: 'toggle', done: true });
  assert.deepEqual(await receiver.control('seek', { position: 27 }), { action: 'seek', done: true });
  assert.deepEqual(await receiver.control('seek', { offset: -20 }), { action: 'seek', done: true });
  const posts = fixture.requests.filter(request => request.method === 'POST');
  assert.deepEqual(posts.map(request => [request.path, request.body]), [
    ['/api/cast', { videoId, position: 12.5 }],
    ['/api/control', { action: 'pause' }],
    ['/api/control', { action: 'toggle' }],
    ['/api/control', { action: 'seek', position: 27 }],
    ['/api/control', { action: 'seek', offset: -20 }],
  ]);
  for (const request of posts) {
    assert.equal(request.headers['content-type'], 'application/json');
    assert.equal(request.headers.cookie, undefined);
  }
});

test('cast and queue add send bounded titles and omit absent, blank or non-string titles', async t => {
  const fixture = await startReceiver(t);
  const receiver = createReceiverClient({ baseUrls: [fixture.url] });
  for (const title of ['  A title  ', 'x'.repeat(220), undefined, null, '', '  ', 42, {}]) {
    await receiver.cast(videoId, 0, title);
    await receiver.queue('add', { videoId, title });
  }
  const posts = fixture.requests.filter(request => request.method === 'POST');
  const titles = ['A title', 'x'.repeat(200), ...Array(6).fill(undefined)];
  assert.deepEqual(posts.map(request => request.body), titles.flatMap(title => {
    const field = title ? { title } : {};
    return [{ videoId, position: 0, ...field }, { action: 'add', videoId, ...field }];
  }));
});

test('A/V offset controls send one absolute delay or relative offset', async t => {
  const fixture = await startReceiver(t);
  const receiver = createReceiverClient({ baseUrls: [fixture.url] });
  assert.deepEqual(await receiver.control('audio_delay', { offset: -0.05 }), { action: 'audio_delay', done: true });
  assert.deepEqual(await receiver.control('audio_delay', { delay: 0 }), { action: 'audio_delay', done: true });
  for (const fields of [{}, { delay: 0, offset: 0.05 }, { delay: '0' }, { offset: NaN }, { position: 3 }]) {
    await assert.rejects(receiver.control('audio_delay', fields), /Invalid audio delay fields/);
  }
  assert.deepEqual(fixture.requests.filter(request => request.method === 'POST').map(request => request.body), [
    { action: 'audio_delay', offset: -0.05 },
    { action: 'audio_delay', delay: 0 },
  ]);
});

test('status keeps a reported A/V offset and marks an older receiver as lacking one', () => {
  assert.equal(decodeStatus({ ...defaultStatus, audioDelay: -0.12 }).audioDelay, -0.12);
  assert.equal(decodeStatus(defaultStatus).audioDelay, null);
  assert.equal(decodeStatus({ ...defaultStatus, audioDelay: 'loud' }).audioDelay, null);
});

test('status loading retains only valid phase and timing fields, with older receivers treated as idle', () => {
  for (const phase of Object.values(globalThis.VAN_TV_CONFIG.loadingPhase)) {
    for (const expected of [null, 22.5]) {
      const loading = { phase, elapsed: 0, expected };
      assert.deepEqual(decodeStatus({ ...defaultStatus, loading: { ...loading, extra: 'discard' } }).loading, loading);
    }
  }
  const valid = { phase: 'resolve', elapsed: 6.5, expected: 20 };
  assert.deepEqual(decodeStatus({ ...defaultStatus, loading: valid }).loading, valid);
  for (const loading of [undefined, null, {}, [], 'loading',
    ...[{ phase: 'other' }, { phase: 'toString' }, { elapsed: -1 }, { elapsed: NaN }, { elapsed: Infinity },
      { elapsed: '6' }, { expected: 0 }, { expected: -1 }, { expected: Infinity }, { expected: NaN },
      { expected: undefined }, { expected: '20' }].map(patch => ({ ...valid, ...patch }))]) {
    assert.equal(decodeStatus({ ...defaultStatus, loading }).loading, null);
  }
});

test('status rejects only the optional lounge field if its shape is malformed', () => {
  const retryAt = '2026-12-22T19:00:00.000Z';
  for (const state of ['backoff', 'offline', 'waiting', 'connecting', 'connected', 'lost']) {
    const lounge = { state, retryAt: ['backoff', 'offline'].includes(state) ? retryAt : null };
    assert.deepEqual(decodeStatus({ ...defaultStatus, lounge: { ...lounge, extra: 'discard' } }).lounge, lounge);
  }
  for (const lounge of [undefined, null, [], 'offline', {}, { state: 'offline' },
    { state: 'unknown', retryAt }, { state: 'toString', retryAt }, { state: 'offline', retryAt: 42 }]) {
    const status = decodeStatus({ ...defaultStatus, lounge });
    assert.equal(status.lounge, null);
    assert.equal(status.ok, defaultStatus.ok);
  }
});

test('status preserves explicit Next availability and treats missing or malformed values as unknown', () => {
  for (const canPlayNext of [true, false]) {
    assert.equal(decodeStatus({ ...defaultStatus, canPlayNext }).canPlayNext, canPlayNext);
  }
  for (const canPlayNext of [undefined, null, 'true', 1, [], {}]) {
    assert.equal(decodeStatus({ ...defaultStatus, canPlayNext }).canPlayNext, null);
  }
});

test('speed, volume and mute controls send one absolute value or offset; mute may toggle', async t => {
  const fixture = await startReceiver(t);
  const receiver = createReceiverClient({ baseUrls: [fixture.url] });
  await receiver.control('speed', { speed: 1.5 });
  await receiver.control('speed', { offset: -0.25 });
  await receiver.control('volume', { offset: 5 });
  await receiver.control('mute');
  await receiver.control('mute', { muted: false });
  await assert.rejects(receiver.control('speed', {}), /Invalid speed fields/);
  await assert.rejects(receiver.control('volume', { level: 'max' }), /Invalid volume fields/);
  await assert.rejects(receiver.control('mute', { muted: 'yes' }), /Invalid mute fields/);
  assert.deepEqual(fixture.requests.filter(request => request.method === 'POST').map(request => request.body), [
    { action: 'speed', speed: 1.5 }, { action: 'speed', offset: -0.25 }, { action: 'volume', offset: 5 },
    { action: 'mute' }, { action: 'mute', muted: false },
  ]);
});

test('queue requests carry a video id to add, an entry key to play or remove, or the current id to remove', async t => {
  const fixture = await startReceiver(t);
  const receiver = createReceiverClient({ baseUrls: [fixture.url] });
  assert.deepEqual(await receiver.queue('add', { videoId }), { action: 'add', done: true });
  await receiver.queue('play', { key: 3 });
  await receiver.queue('remove', { key: 4 });
  await receiver.queue('remove', { current: videoId });
  await receiver.queue('clear');
  await assert.rejects(receiver.queue('add', { videoId: 'nope' }), /Invalid YouTube video/);
  await assert.rejects(receiver.queue('remove', {}), /Invalid queue entry/);
  await assert.rejects(receiver.queue('remove', { current: 'nope' }), /Invalid YouTube video/);
  await assert.rejects(receiver.queue('shuffle'), /Unknown queue action/);
  assert.deepEqual(fixture.requests.filter(request => request.method === 'POST').map(request => [request.path, request.body]), [
    ['/api/queue', { action: 'add', videoId }], ['/api/queue', { action: 'play', key: 3 }],
    ['/api/queue', { action: 'remove', key: 4 }], ['/api/queue', { action: 'remove', current: videoId }],
    ['/api/queue', { action: 'clear' }],
  ]);
});

test('status decodes speed, volume and queue, treating malformed or missing ones as unsupported', () => {
  const queue = [{ key: 2, id: videoId, title: 'Next up' }, { key: 3, id: videoId, title: null }];
  const status = decodeStatus({ ...defaultStatus, speed: 1.5, volume: { level: 40, muted: true }, queue });
  assert.deepEqual([status.speed, status.volume, status.queue], [1.5, { level: 40, muted: true }, queue]);
  const older = decodeStatus(defaultStatus);
  assert.deepEqual([older.speed, older.volume, older.queue], [null, null, null]);
  const malformed = decodeStatus({ ...defaultStatus, speed: '2', volume: { level: 40 }, queue: [{ key: 'a', id: videoId }] });
  assert.deepEqual([malformed.speed, malformed.volume, malformed.queue], [null, null, null]);
});

test('move sends a stable key and nonnegative final index, including a no-longer-queued response', async t => {
  const fixture = await startReceiver(t, { respond(request, response) {
    if (request.path !== '/api/queue') return false;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ action: 'move', done: false }));
    return true;
  } });
  const receiver = createReceiverClient({ baseUrls: [fixture.url] });
  assert.deepEqual(await receiver.queue('move', { key: 7, index: 0 }), { action: 'move', done: false });
  await receiver.queue('move', { key: 8, index: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(fixture.requests.filter(request => request.method === 'POST').map(request => request.body), [
    { action: 'move', key: 7, index: 0 }, { action: 'move', key: 8, index: Number.MAX_SAFE_INTEGER },
  ]);
});

test('invalid move fields fail before any HTTP request', async t => {
  const fixture = await startReceiver(t);
  const receiver = createReceiverClient({ baseUrls: [fixture.url] });
  for (const index of [undefined, null, -1, 0.5, '1', Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(receiver.queue('move', { key: 7, index }), /Invalid queue index/);
  }
  for (const key of [undefined, null, '7', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(receiver.queue('move', { key, index: 0 }), /Invalid queue entry/);
  }
  await assert.rejects(receiver.queue('move', null), /Invalid queue entry/);
  assert.equal(fixture.requests.length, 0);
});

test('status decodes played entries like upcoming entries without retaining extra fields', () => {
  const entries = [{ key: 2, id: videoId, title: 'Earlier', private: 'discard' },
    { key: 3, id: videoId, title: null }];
  const expected = [{ key: 2, id: videoId, title: 'Earlier' }, { key: 3, id: videoId, title: null }];
  const status = decodeStatus({ ...defaultStatus, queue: entries, played: entries });
  assert.deepEqual(status.played, expected);
  assert.deepEqual(status.queue, expected);
  assert.notStrictEqual(status.played[0], entries[0]);
  for (const field of ['queue', 'played']) {
    for (const value of [undefined, null, {}, '[]', [{ key: '2', id: videoId, title: null }],
      [{ key: 2, id: 'invalid', title: 'Title' }], [{ key: 2, id: videoId }],
      [{ key: Number.MAX_SAFE_INTEGER + 1, id: videoId, title: null }]]) {
      assert.equal(decodeStatus({ ...defaultStatus, [field]: value })[field], null);
    }
    assert.deepEqual(decodeStatus({ ...defaultStatus, [field]: [] })[field], []);
  }
});

test('unreachable primary falls back on a read and performs exactly one cast', async t => {
  const fixture = await startReceiver(t);
  const receiver = createReceiverClient({ baseUrls: ['http://127.0.0.1:1', fixture.url] });
  await receiver.cast(videoId);
  assert.deepEqual(fixture.requests.map(request => request.path), ['/api/status', '/api/cast']);
  assert.equal(fixture.requests[1].body.position, 0);
});

test('ambiguous POST connection loss is reported and never replayed through another address', async t => {
  const primary = await startReceiver(t, { respond(request, response) {
    if (request.method !== 'POST') return false;
    response.destroy();
    return true;
  } });
  const fallback = await startReceiver(t);
  const receiver = createReceiverClient({ baseUrls: [primary.url, fallback.url] });
  await assert.rejects(receiver.cast(videoId, 20), /request may have been accepted/);
  assert.equal(primary.requests.filter(request => request.method === 'POST').length, 1);
  assert.equal(fallback.requests.length, 0);
});

test('invalid IDs, positions and actions fail before any network request', async t => {
  const fixture = await startReceiver(t);
  const receiver = createReceiverClient({ baseUrls: [fixture.url] });
  for (const [id, position] of [['bad', 0], [videoId, -1], [videoId, Infinity], [videoId, '12']]) {
    await assert.rejects(receiver.cast(id, position), /Invalid YouTube/);
  }
  await assert.rejects(receiver.control('rewind'), /Unknown playback action/);
  assert.equal(fixture.requests.length, 0);
});

test('invalid seek fields fail before any network request', async t => {
  const fixture = await startReceiver(t);
  const receiver = createReceiverClient({ baseUrls: [fixture.url] });
  const invalidFields = [
    undefined, null, [], {}, { position: 0, offset: 0 }, { position: -1 },
    { position: Infinity }, { position: '12' }, { position: undefined },
    { offset: Infinity }, { offset: '-20' }, { offset: undefined },
  ];
  for (const fields of invalidFields) {
    await assert.rejects(receiver.control('seek', fields), /Invalid seek fields/);
  }
  assert.equal(fixture.requests.length, 0);
});

test('receiver HTTP errors are surfaced without endpoint failover', async t => {
  const primary = await startReceiver(t, { respond(request, response) {
    if (request.method !== 'POST') return false;
    response.writeHead(503); response.end('{}'); return true;
  } });
  const fallback = await startReceiver(t);
  const receiver = createReceiverClient({ baseUrls: [primary.url, fallback.url] });
  await assert.rejects(receiver.cast(videoId), /receiver is not running/);
  assert.equal(fallback.requests.length, 0);
});

test('bounded status reads abort a receiver that never answers', async t => {
  const fixture = await startReceiver(t, { respond: () => true });
  const receiver = createReceiverClient({ baseUrls: [fixture.url], timeoutMs: 30 });
  await assert.rejects(receiver.status(), /Van TV unreachable/);
});

test('malformed status and POST acknowledgements do not count as success', async t => {
  for (const patch of [{ player: 'BOGUS' }, { position: null }, { duration: -1 },
    { ok: 'yes' }, { video: { id: videoId, title: null } }]) {
    assert.throws(() => decodeStatus({ ...defaultStatus, ...patch }), /Invalid Van TV status/);
  }
  const fixture = await startReceiver(t, { respond(request, response) {
    if (request.method !== 'POST') return false;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{}'); return true;
  } });
  const receiver = createReceiverClient({ baseUrls: [fixture.url] });
  await assert.rejects(receiver.cast(videoId), /Invalid Van TV cast response/);
  await assert.rejects(receiver.control('stop'), /Invalid Van TV control response/);
});

test('redirects are refused instead of following an unapproved receiver destination', async t => {
  const destination = await startReceiver(t);
  const fixture = await startReceiver(t, { respond(request, response) {
    response.writeHead(302, { Location: `${destination.url}/api/status` });
    response.end(); return true;
  } });
  const receiver = createReceiverClient({ baseUrls: [fixture.url] });
  await assert.rejects(receiver.status(), /Van TV unreachable/);
  assert.equal(destination.requests.length, 0);
});

test('status keeps only the watch-history state the popup explains', () => {
  const history = { enabled: true, state: 'failed', reason: 'signed-out', lastMarkedAt: null };
  assert.deepEqual(decodeStatus({ ...defaultStatus, watchHistory: history }).watchHistory,
    { enabled: true, reason: 'signed-out' });
  assert.equal(decodeStatus(defaultStatus).watchHistory, null);
  assert.equal(decodeStatus({ ...defaultStatus, watchHistory: { enabled: true, reason: 'other' } }).watchHistory, null);
});

test('Subtitle controls send explicit booleans/languages and reject malformed values before HTTP', async t => {
  const fixture = await startReceiver(t);
  const receiver = createReceiverClient({ baseUrls: [fixture.url] });
  await receiver.control('subtitles', { enabled: true });
  await receiver.control('subtitles', { enabled: false });
  await receiver.control('subtitles', { language: 'es' });
  for (const fields of [{}, { enabled: 'yes' }, { language: 'all' }, { language: 'en.*' }, { language: null }]) {
    await assert.rejects(receiver.control('subtitles', fields), /Invalid subtitle fields/);
  }
  assert.deepEqual(fixture.requests.filter(r => r.method === 'POST').map(r => r.body), [
    { action: 'subtitles', enabled: true }, { action: 'subtitles', enabled: false },
    { action: 'subtitles', enabled: true, language: 'es' },
  ]);
});

test('Subtitle status validates availability and gracefully disables CC for older receivers', () => {
  const subtitles = { enabled: true, language: 'en', available: false, loading: false, error: false };
  assert.deepEqual(decodeStatus({ ...defaultStatus, subtitles }).subtitles, subtitles);
  assert.equal(decodeStatus(defaultStatus).subtitles, null);
  for (const malformed of [{ ...subtitles, enabled: 'yes' }, { ...subtitles, language: '../' },
    { ...subtitles, available: 'yes' }, { ...subtitles, loading: 1 }]) {
    assert.equal(decodeStatus({ ...defaultStatus, subtitles: malformed }).subtitles, null);
  }
});
