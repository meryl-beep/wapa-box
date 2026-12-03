// Unit tests for the status wording in web/js/requests.js: what a title or a request is called
// from Jellyseerr's media status, request status, and download queue. Run with: node --test tests/*.test.js
// "Available" is only said when the title is in the library with nothing still downloading
// (TEST-NOTES.md, note 15: a request at 1% showed as available).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ctx = vm.createContext({ console, URLSearchParams, crypto: globalThis.crypto });
for (const file of ['core.js', 'requests.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'web', 'js', file), 'utf8'), ctx, { filename: file });
}
const h = vm.runInContext('({ MEDIA, REQUEST, downloadProgress, mediaState, mediaLabel, mediaArrived, seasonChoices, requestedMedia, requestState, requestArrived })', ctx);
const { MEDIA, REQUEST } = h;
// Values made inside the VM have its own Array, so compare them as plain data.
const plain = v => JSON.parse(JSON.stringify(v));

// A queue item as Jellyseerr passes on Sonarr's or Radarr's.
const dl = (size, sizeLeft, season) => ({ size, sizeLeft, status: 'downloading', ...(season ? { episode: { seasonNumber: season, episodeNumber: 1 } } : {}) });

test('download progress adds up the queue; nothing queued is null', () => {
  assert.equal(h.downloadProgress(null), null);
  assert.equal(h.downloadProgress({ status: MEDIA.AVAILABLE }), null);
  assert.equal(h.downloadProgress({ downloadStatus: [] }), null);
  assert.equal(h.downloadProgress({ downloadStatus: [dl(1000, 990)] }).percent, 1);
  assert.equal(h.downloadProgress({ downloadStatus: [dl(1000, 0), dl(1000, 1000)] }).percent, 50);
  assert.equal(h.downloadProgress({ downloadStatus: [dl(1000, 1)] }).percent, 99, 'never rounds up to done');
  assert.equal(h.downloadProgress({ downloadStatus: [dl(1000, 0)] }).percent, 100);
  assert.equal(h.downloadProgress({ downloadStatus: [dl(0, 0)] }).percent, null, 'sizes not known yet');
  assert.equal(h.downloadProgress({ downloadStatus: [{ status: 'queued' }] }).percent, null);
  assert.equal(h.downloadProgress({ downloadStatus: [dl(1000, 2000)] }).percent, 0, 'odd numbers stay in range');
});

test('a title: each Jellyseerr status has its own label', () => {
  assert.deepEqual(plain(h.mediaState({ status: MEDIA.PENDING })), ['Requested', 'wait']);
  assert.deepEqual(plain(h.mediaState({ status: MEDIA.PROCESSING })), ['Processing', 'busy']);
  assert.deepEqual(plain(h.mediaState({ status: MEDIA.PARTIAL })), ['Partly available', 'good']);
  assert.deepEqual(plain(h.mediaState({ status: MEDIA.AVAILABLE })), ['Available', 'good']);
  assert.deepEqual(plain(h.mediaState({ status: MEDIA.BLOCKED })), ['Blocked', 'bad']);
  // Not known to Jellyseerr (or status 1, unknown): no label, it can be requested.
  assert.equal(h.mediaLabel(undefined), '');
  assert.equal(h.mediaLabel({}), '');
  assert.equal(h.mediaLabel({ status: 1 }), '');
});

test('a title that is still downloading says so, with the percentage, whatever Jellyseerr calls it', () => {
  for (const status of [MEDIA.PENDING, MEDIA.PROCESSING, MEDIA.PARTIAL, MEDIA.AVAILABLE]) {
    assert.deepEqual(plain(h.mediaState({ status, downloadStatus: [dl(1000, 990)] })), ['Downloading 1%', 'busy'], `status ${status}`);
  }
  assert.equal(h.mediaLabel({ status: MEDIA.PROCESSING, downloadStatus: [dl(0, 0)] }), 'Downloading');
  assert.equal(h.mediaLabel({ status: MEDIA.BLOCKED, downloadStatus: [dl(1000, 500)] }), 'Blocked');
});

test('"in the library" needs available and nothing downloading', () => {
  assert.equal(h.mediaArrived({ status: MEDIA.AVAILABLE }), true);
  assert.equal(h.mediaArrived({ status: MEDIA.AVAILABLE, downloadStatus: [] }), true);
  assert.equal(h.mediaArrived({ status: MEDIA.AVAILABLE, downloadStatus: [dl(1000, 990)] }), false);
  assert.equal(h.mediaArrived({ status: MEDIA.PARTIAL }), false);
  assert.equal(h.mediaArrived({ status: MEDIA.BLOCKED }), false, 'blocked sorts above available, but is not it');
  assert.equal(h.mediaArrived(undefined), false);
});

test('a request: waiting, declined, and failed come from the request itself', () => {
  assert.deepEqual(plain(h.requestState({ status: REQUEST.PENDING, media: { status: MEDIA.PENDING } })), ['Pending approval', 'wait']);
  assert.deepEqual(plain(h.requestState({ status: REQUEST.DECLINED, media: { status: MEDIA.AVAILABLE } })), ['Declined', 'bad']);
  assert.deepEqual(plain(h.requestState({ status: REQUEST.FAILED, media: { status: 1 } })), ['Failed', 'bad']);
});

test('a request: approved follows the title, and is never available while it downloads', () => {
  const movie = (status, media) => ({ status, type: 'movie', media });
  assert.deepEqual(plain(h.requestState(movie(REQUEST.APPROVED, { status: MEDIA.PROCESSING }))), ['Processing', 'busy']);
  assert.deepEqual(plain(h.requestState(movie(REQUEST.APPROVED, { status: MEDIA.PROCESSING, downloadStatus: [dl(1000, 990)] }))), ['Downloading 1%', 'busy']);
  assert.deepEqual(plain(h.requestState(movie(REQUEST.APPROVED, { status: MEDIA.PARTIAL }))), ['Partly available', 'good']);
  assert.deepEqual(plain(h.requestState(movie(REQUEST.APPROVED, { status: MEDIA.AVAILABLE }))), ['Available', 'good']);
  // Note 15: marked available (or completed) while the files were still coming in.
  assert.deepEqual(plain(h.requestState(movie(REQUEST.APPROVED, { status: MEDIA.AVAILABLE, downloadStatus: [dl(1000, 990)] }))), ['Downloading 1%', 'busy']);
  assert.deepEqual(plain(h.requestState(movie(REQUEST.COMPLETED, { status: MEDIA.AVAILABLE, downloadStatus: [dl(1000, 990)] }))), ['Downloading 1%', 'busy']);
  // Nothing useful about the title yet.
  assert.deepEqual(plain(h.requestState(movie(REQUEST.APPROVED, { status: 1 }))), ['Approved', 'busy']);
  assert.deepEqual(plain(h.requestState(movie(REQUEST.APPROVED, undefined))), ['Approved', 'busy']);
});

test('a request Jellyseerr calls completed is only "Available" when the title is; otherwise "Processing"', () => {
  const done = media => ({ status: REQUEST.COMPLETED, type: 'movie', media });
  assert.deepEqual(plain(h.requestState(done({ status: MEDIA.AVAILABLE }))), ['Available', 'good']);
  assert.deepEqual(plain(h.requestState(done({ status: MEDIA.PARTIAL }))), ['Partly available', 'good']);
  assert.deepEqual(plain(h.requestState(done({ status: MEDIA.PROCESSING }))), ['Processing', 'busy']);
  assert.deepEqual(plain(h.requestState(done({ status: 1 }))), ['Processing', 'busy']);
  assert.deepEqual(plain(h.requestState(done(undefined))), ['Processing', 'busy']);
});

test('a request for some seasons is judged by those seasons', () => {
  const tv = (asked, media, status = REQUEST.APPROVED) => ({ status, type: 'tv', seasons: asked.map(seasonNumber => ({ seasonNumber })), media });
  const s = (seasonNumber, status) => ({ seasonNumber, status });
  // Season 1 is in the library; season 2 was asked for and hasn't started.
  assert.deepEqual(plain(h.requestState(tv([2], { status: MEDIA.PARTIAL, seasons: [s(1, MEDIA.AVAILABLE)] }))), ['Processing', 'busy']);
  assert.deepEqual(plain(h.requestState(tv([2], { status: MEDIA.PARTIAL, seasons: [s(1, MEDIA.AVAILABLE), s(2, MEDIA.PROCESSING)] }))), ['Processing', 'busy']);
  // Season 2 has some episodes; then all of them.
  assert.deepEqual(plain(h.requestState(tv([2], { status: MEDIA.PARTIAL, seasons: [s(1, MEDIA.AVAILABLE), s(2, MEDIA.PARTIAL)] }))), ['Partly available', 'good']);
  assert.deepEqual(plain(h.requestState(tv([2], { status: MEDIA.PARTIAL, seasons: [s(1, MEDIA.AVAILABLE), s(2, MEDIA.AVAILABLE)] }))), ['Available', 'good']);
  assert.deepEqual(plain(h.requestState(tv([1, 2], { status: MEDIA.PARTIAL, seasons: [s(1, MEDIA.AVAILABLE), s(2, MEDIA.PROCESSING)] }))), ['Partly available', 'good']);
  // Its season downloading shows; another season's download doesn't.
  const media = queue => ({ status: MEDIA.PARTIAL, seasons: [s(1, MEDIA.AVAILABLE), s(2, MEDIA.AVAILABLE)], downloadStatus: queue });
  assert.deepEqual(plain(h.requestState(tv([2], media([dl(1000, 750, 2)])))), ['Downloading 25%', 'busy']);
  assert.deepEqual(plain(h.requestState(tv([2], media([dl(1000, 750, 3)])))), ['Available', 'good']);
  assert.deepEqual(plain(h.requestState(tv([2], media([dl(1000, 750)])))), ['Downloading 25%', 'busy'], "a queue item that doesn't name its season counts");
  // Jellyseerr didn't list the seasons: the show's own status is all there is.
  assert.deepEqual(plain(h.requestState(tv([2], { status: MEDIA.PARTIAL }))), ['Partly available', 'good']);
  assert.deepEqual(plain(h.requestState(tv([2], { status: MEDIA.AVAILABLE, downloadStatus: [dl(1000, 990, 2)] }, REQUEST.COMPLETED))), ['Downloading 1%', 'busy']);
});

test('the bell hears "arrived" only when the requested part is really there', () => {
  assert.equal(h.requestArrived({ type: 'movie', media: { status: MEDIA.AVAILABLE } }), true);
  assert.equal(h.requestArrived({ type: 'movie', media: { status: MEDIA.AVAILABLE, downloadStatus: [dl(1000, 990)] } }), false);
  assert.equal(h.requestArrived({ type: 'movie', media: { status: MEDIA.BLOCKED } }), false);
  assert.equal(h.requestArrived({ type: 'movie' }), false);
  const seasons = [{ seasonNumber: 1, status: MEDIA.AVAILABLE }, { seasonNumber: 2, status: MEDIA.PROCESSING }];
  assert.equal(h.requestArrived({ type: 'tv', seasons: [{ seasonNumber: 2 }], media: { status: MEDIA.PARTIAL, seasons } }), false);
  assert.equal(h.requestArrived({ type: 'tv', seasons: [{ seasonNumber: 1 }], media: { status: MEDIA.PARTIAL, seasons } }), true);
});

test('the request dialog marks each season, with its own download percentage', () => {
  const tv = {
    seasons: [0, 1, 2, 3, 4].map(n => ({ seasonNumber: n, episodeCount: 8 })),
    mediaInfo: {
      status: MEDIA.PARTIAL,
      seasons: [{ seasonNumber: 1, status: MEDIA.AVAILABLE }, { seasonNumber: 2, status: MEDIA.PROCESSING }],
      requests: [{ status: REQUEST.APPROVED, seasons: [{ seasonNumber: 2 }] }, { status: REQUEST.PENDING, seasons: [{ seasonNumber: 3 }] }],
      downloadStatus: [dl(1000, 900, 2)],
    },
  };
  assert.deepEqual(plain(h.seasonChoices(tv)).map(s => [s.n, s.label, s.taken]), [
    [1, 'Available', true], [2, 'Downloading 10%', true], [3, 'Requested', true], [4, '', false],
  ]);
});
