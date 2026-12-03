// Unit tests for the Transmission client and wording in web/js/downloads.js. Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ctx = vm.createContext({ console, URLSearchParams, crypto: globalThis.crypto });
for (const file of ['core.js', 'downloads.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'web', 'js', file), 'utf8'), ctx, { filename: file });
}
vm.runInContext('session = { token: "tok", userId: "u", name: "Test" }', ctx);
const h = vm.runInContext('({ tr, bytes, rate, timeLeft, torrentState, torrentMeta, byQueue, DL_FILTERS, clockText, clockMinutes, daysText, quietHoursText })', ctx);

// A torrent as Transmission's torrent-get describes it, with overrides.
const T = o => ({
  id: 1, name: 'Sintel', status: 4, percentDone: 0.5, rateDownload: 2e6, rateUpload: 0, eta: 300,
  sizeWhenDone: 1e9, leftUntilDone: 5e8, peersConnected: 12, error: 0, errorString: '', addedDate: 100,
  metadataPercentComplete: 1, ...o,
});

test('bytes and rates read like a file manager', () => {
  assert.equal(h.bytes(0), '0 B');
  assert.equal(h.bytes(950), '950 B');
  assert.equal(h.bytes(1500), '1.5 KB');
  assert.equal(h.bytes(6.9e8), '690 MB');
  assert.equal(h.bytes(1.37e12), '1.4 TB');
  assert.equal(h.bytes(5e4), '50 KB');
  assert.equal(h.bytes(12.5e6), '13 MB');
  assert.equal(h.rate(0), '');
  assert.equal(h.rate(3.1e6), '3.1 MB/s');
});

test('time left rounds to what a person cares about', () => {
  assert.equal(h.timeLeft(-1), '');
  assert.equal(h.timeLeft(-2), '');
  assert.equal(h.timeLeft(42), 'under a minute left');
  assert.equal(h.timeLeft(12 * 60), '12 min left');
  assert.equal(h.timeLeft(2 * 3600 + 5 * 60), '2 h 5 min left');
  assert.equal(h.timeLeft(5 * 86400), '5 days left');
});

test('torrent states in plain words', () => {
  const s = o => h.torrentState(T(o)).label;
  assert.equal(s({ status: 4 }), 'Downloading');
  assert.equal(s({ status: 4, metadataPercentComplete: 0.2 }), 'Getting info');
  assert.equal(s({ status: 3 }), 'Waiting');
  assert.equal(s({ status: 2 }), 'Checking');
  assert.equal(s({ status: 0 }), 'Paused');
  assert.equal(s({ status: 0, percentDone: 1 }), 'Done');
  assert.equal(s({ status: 6, percentDone: 1 }), 'Done · sharing');
  assert.equal(s({ status: 4, error: 3, errorString: 'No space left on device' }), 'Problem');
  // Tracker warnings (1) and errors (2) don't stop a download, so they don't change its state.
  assert.equal(s({ status: 4, error: 2 }), 'Downloading');
});

test('detail line under the bar', () => {
  assert.equal(h.torrentMeta(T()), '500 MB of 1.0 GB · 2.0 MB/s · 5 min left · 12 peers');
  assert.equal(h.torrentMeta(T({ status: 0, percentDone: 1, leftUntilDone: 0 })), '1.0 GB');
  assert.equal(h.torrentMeta(T({ metadataPercentComplete: 0 })), 'Asking peers for the file list');
  assert.equal(h.torrentMeta(T({ error: 2, errorString: 'Tracker gave HTTP 404' })),
    '500 MB of 1.0 GB · 2.0 MB/s · 5 min left · 12 peers · Tracker gave HTTP 404');
});

test('queue order and filters', () => {
  const list = [T({ id: 1, percentDone: 1, addedDate: 9 }), T({ id: 2, addedDate: 1 }), T({ id: 3, addedDate: 5 }), T({ id: 4, status: 0, addedDate: 3 })];
  assert.deepEqual([...list].sort(h.byQueue).map(t => t.id), [3, 4, 2, 1]);
  const ids = k => list.filter(h.DL_FILTERS[k][1]).map(t => t.id);
  assert.deepEqual(ids('active'), [2, 3]);
  assert.deepEqual(ids('done'), [1]);
  assert.deepEqual(ids('paused'), [4]);
});

// A stand-in for fetch that answers like nginx in front of Transmission.
function fakeFetch(answers) {
  const calls = [];
  ctx.fetch = async (url, opts) => {
    calls.push({ url, opts });
    const a = answers.shift();
    return {
      status: a.status, ok: a.status >= 200 && a.status < 300,
      headers: { get: k => (a.headers || {})[k] ?? null },
      json: async () => a.body,
    };
  };
  return calls;
}

test('tr learns the session id from a 409 and resends with the sign-in', async () => {
  const calls = fakeFetch([
    { status: 409, headers: { 'X-Transmission-Session-Id': 'sid-9' } },
    { status: 200, body: { result: 'success', arguments: { version: '4.1.0' } } },
  ]);
  const r = await h.tr('session-get', { fields: ['version'] });
  assert.equal(r.version, '4.1.0');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, '/tr/');
  assert.equal(calls[1].opts.headers['X-Transmission-Session-Id'], 'sid-9');
  assert.match(calls[1].opts.headers.Authorization, /Token="tok"/);
  assert.deepEqual(JSON.parse(calls[1].opts.body), { method: 'session-get', arguments: { fields: ['version'] } });
});

test('tr explains refusals', async () => {
  fakeFetch([{ status: 403 }]);
  await assert.rejects(h.tr('torrent-get'), e => e.status === 403 && /isn't allowed/.test(e.message));
  fakeFetch([{ status: 401 }]);
  await assert.rejects(h.tr('torrent-get'), e => e.status === 401 && /Sign in again/.test(e.message));
  fakeFetch([{ status: 502 }]);
  await assert.rejects(h.tr('torrent-get'), e => /isn't answering/.test(e.message));
  fakeFetch([{ status: 405 }]);
  await assert.rejects(h.tr('torrent-get'), e => e.status === 405);
  fakeFetch([{ status: 200, body: { result: 'invalid or corrupt torrent file' } }]);
  await assert.rejects(h.tr('torrent-add', { metainfo: 'x' }), /invalid or corrupt/);
});

test('quiet hours: times and days in plain words', () => {
  assert.equal(h.clockText(0), '00:00');
  assert.equal(h.clockText(1140), '19:00');
  assert.equal(h.clockText(23 * 60 + 30), '23:30');
  assert.equal(h.clockMinutes('07:05'), 425);
  assert.equal(h.clockMinutes('7:05'), 425);
  assert.equal(h.clockMinutes('24:00'), null);
  assert.equal(h.clockMinutes(''), null);
  assert.equal(h.daysText(127), 'every day');
  assert.equal(h.daysText(62), 'weekdays');
  assert.equal(h.daysText(65), 'weekends');
  assert.equal(h.daysText(1 | 32), 'Sun, Fri');
  assert.equal(h.quietHoursText({ 'alt-speed-time-enabled': false }), '');
  assert.equal(h.quietHoursText({ 'alt-speed-time-enabled': true, 'alt-speed-time-begin': 1140, 'alt-speed-time-end': 1380, 'alt-speed-time-day': 62 }),
    'quiet hours 19:00–23:00, weekdays');
});
