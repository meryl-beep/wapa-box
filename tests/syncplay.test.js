// Unit tests for watch together's clock and command timing (web/js/syncplay.js).
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ctx = vm.createContext({ console, URLSearchParams, crypto: globalThis.crypto, performance });
for (const file of ['core.js', 'syncplay.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'web', 'js', file), 'utf8'), ctx, { filename: file });
}
const h = vm.runInContext(`({
  parseUtc, timeSample, bestSample, planCommand, expectedPosition, driftFix, queueStart, sameId, plainId, queueItem, serverIso,
  DRIFT_LIMIT, QUEUE_MOVES,
})`, ctx);
const plain = x => JSON.parse(JSON.stringify(x));

const T0 = Date.UTC(2026, 11, 2, 20, 0, 0);   // 2 December 2026, 20:00 UTC
const iso = ms => new Date(ms).toISOString();

test('Jellyfin times are read with 7 decimals, without a zone, and with an offset', () => {
  assert.equal(h.parseUtc('2026-12-02T20:00:00.1234567Z'), T0 + 123);
  assert.equal(h.parseUtc('2026-12-02T20:00:00.5Z'), T0 + 500);
  assert.equal(h.parseUtc('2026-12-02T20:00:00Z'), T0);
  assert.equal(h.parseUtc('2026-12-02T20:00:00.25'), T0 + 250, 'no zone: UTC, as Jellyfin means');
  assert.equal(h.parseUtc('2026-12-02T21:00:00.000+01:00'), T0);
  assert.ok(Number.isNaN(h.parseUtc('')));
  assert.ok(Number.isNaN(h.parseUtc(null)));
});

test('one round trip: the clock offset and the time on the network', () => {
  // Jellyfin's clock is 5 s ahead; 40 ms each way; it took 2 ms to answer.
  const s = h.timeSample(T0, T0 + 5040, T0 + 5042, T0 + 82);
  assert.equal(s.offset, 5000);
  assert.equal(s.delay, 80);
  // Uneven legs (10 ms there, 70 back) put the estimate off by half the difference, 30 ms.
  const u = h.timeSample(T0, T0 + 5010, T0 + 5010, T0 + 80);
  assert.equal(u.offset, 4970);
  assert.equal(u.delay, 80);
  // Behind instead of ahead.
  assert.equal(h.timeSample(T0, T0 - 2980, T0 - 2980, T0 + 40).offset, -3000);
});

test('of several round trips, the quickest one is trusted', () => {
  const best = h.bestSample([
    { offset: 4900, delay: 300 }, { offset: 5003, delay: 12 }, { offset: 5100, delay: 90 }, { offset: NaN, delay: 1 }, null,
  ]);
  assert.deepEqual(plain(best), { offset: 5003, delay: 12 });
  assert.equal(h.bestSample([]), null);
  assert.equal(h.bestSample([{ offset: NaN, delay: 0 }]), null, 'an unreadable answer is skipped');
});

test('a play command for later waits for its moment, on our clock', () => {
  const offset = 5000;   // Jellyfin's clock is 5 s ahead of ours
  const now = T0;
  // Jellyfin says: play from 600 s at its 20:00:05.400, which is our 20:00:00.400.
  const cmd = { Command: 'Unpause', When: iso(T0 + 5400).replace('Z', '0000Z'), PositionTicks: 600 * 1e7 };
  assert.deepEqual(plain(h.planCommand(cmd, offset, now)), { action: 'play', position: 600, wait: 400 });
});

test('a play command that arrives late starts further on, by as much as it is late', () => {
  const cmd = { Command: 'Unpause', When: iso(T0 + 5000), PositionTicks: 600 * 1e7 };
  // Our clock says 250 ms past the moment.
  assert.deepEqual(plain(h.planCommand(cmd, 5000, T0 + 250)), { action: 'play', position: 600.25, wait: 0 });
  // Exactly on time.
  assert.deepEqual(plain(h.planCommand(cmd, 5000, T0)), { action: 'play', position: 600, wait: 0 });
});

test('the clock offset matters: without it the same command would be 5 s off', () => {
  const cmd = { Command: 'Unpause', When: iso(T0 + 5400), PositionTicks: 0 };
  assert.equal(h.planCommand(cmd, 5000, T0).wait, 400);
  assert.equal(h.planCommand(cmd, 0, T0).wait, 5400);
});

test('pause, seek and stop', () => {
  const pause = h.planCommand({ Command: 'Pause', When: iso(T0 + 5100), PositionTicks: 1234 * 1e7 }, 5000, T0);
  assert.deepEqual(plain(pause), { action: 'pause', position: 1234, wait: 100 });
  const latePause = h.planCommand({ Command: 'Pause', When: iso(T0), PositionTicks: 1234 * 1e7 }, 5000, T0);
  assert.equal(latePause.wait, 0, 'a late pause happens now, at the position it names');
  assert.equal(latePause.position, 1234);
  assert.deepEqual(plain(h.planCommand({ Command: 'Seek', When: iso(T0 + 9000), PositionTicks: 90 * 1e7 }, 5000, T0)),
    { action: 'seek', position: 90, wait: 0 });
  assert.equal(h.planCommand({ Command: 'Stop', When: iso(T0) }, 0, T0).action, 'stop');
  assert.equal(h.planCommand({ Command: 'Unpause', When: iso(T0) }, 0, T0 + 100).position, null, 'no position: stay put');
  assert.equal(h.planCommand({ Command: 'Dance', When: iso(T0) }, 0, T0), null);
  assert.equal(h.planCommand(null, 0, T0), null);
  assert.equal(h.planCommand({ Command: 'Unpause', PositionTicks: 0 }, 0, T0).wait, 0, 'no time given: now');
});

test('where a playing group is, and when to jump to it', () => {
  const anchor = { position: 600, at: T0 };
  assert.equal(h.expectedPosition(anchor, T0 + 2500), 602.5);
  assert.equal(h.expectedPosition(anchor, T0 - 300), 600, 'before it starts, it is where it starts');
  assert.equal(h.DRIFT_LIMIT, 1);
  assert.equal(h.driftFix(602.5, 602.1), null, 'a little off is left alone');
  assert.equal(h.driftFix(602.5, 601.4), 602.5, 'over a second behind: jump');
  assert.equal(h.driftFix(602.5, 604), 602.5, 'or ahead');
});

test('a group video starts where the group is', () => {
  const q = { StartPositionTicks: 754 * 1e7, IsPlaying: false, LastUpdate: iso(T0 + 5000) };
  assert.equal(h.queueStart(q, 5000, T0 + 60e3), 754, 'paused: where it stopped');
  const playing = { ...q, IsPlaying: true };
  assert.equal(h.queueStart(playing, 5000, T0 + 3000), 757, 'playing: plus the time since (Jellyfin clock)');
  assert.equal(h.queueStart({ ...playing, LastUpdate: iso(T0 + 9000) }, 5000, T0), 754, 'never before the start');
  assert.equal(h.queueStart({}, 0, T0), 0);
});

test('ids match with or without dashes, and the playing item is found', () => {
  assert.ok(h.sameId('F3A8E2B1-C4D5-4687-98A0-B1C2D3E4F5A6', 'f3a8e2b1c4d5468798a0b1c2d3e4f5a6'));
  assert.ok(!h.sameId('a', 'b'));
  assert.ok(!h.sameId(null, null), 'nothing never matches nothing');
  assert.equal(h.plainId('F3A8E2B1-C4D5'), 'f3a8e2b1c4d5');
  const q = { Playlist: [{ ItemId: 'a', PlaylistItemId: 'p1' }, { ItemId: 'b', PlaylistItemId: 'p2' }], PlayingItemIndex: 1 };
  assert.equal(h.queueItem(q).ItemId, 'b');
  assert.equal(h.queueItem({ Playlist: [{ ItemId: 'a' }] }).ItemId, 'a', 'no index: the first');
  assert.equal(h.queueItem(null), null);
  assert.ok(h.QUEUE_MOVES.has('NewPlaylist') && !h.QUEUE_MOVES.has('ShuffleMode'));
});

test('requests carry the time on Jellyfin\'s clock', () => {
  assert.equal(h.serverIso(5000, T0), iso(T0 + 5000));
  assert.equal(h.serverIso(-250, T0), iso(T0 - 250));
});

test('every SyncPlay request the app makes is one Jellyfin has', () => {
  // From Jellyfin's API description (10.10 and later): what web/js/syncplay.js may call.
  const KNOWN = ['List', 'New', 'Join', 'Leave', 'SetNewQueue', 'Pause', 'Unpause', 'Seek', 'Buffering', 'Ready', 'Ping',
    'Stop', 'NextItem', 'PreviousItem', 'Queue', 'SetPlaylistItem', 'RemoveFromPlaylist', 'MovePlaylistItem', 'SetRepeatMode',
    'SetShuffleMode', 'SetIgnoreWait'];
  const src = fs.readFileSync(path.join(__dirname, '..', 'web', 'js', 'syncplay.js'), 'utf8');
  const used = [...src.matchAll(/api\('\/SyncPlay\/(\w+)'/g)].map(m => m[1]);
  assert.ok(used.length >= 10);
  for (const u of used) assert.ok(KNOWN.includes(u), `/SyncPlay/${u}`);
  // Buffering and Ready say which video, where, and when: what Jellyfin's BufferRequestDto asks for.
  assert.match(src, /When: serverIso\(s\.offset\), PositionTicks: [^,]+,\s*IsPlaying: !video\.paused, PlaylistItemId: s\.playlistItemId/);
});
