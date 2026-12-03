// Unit tests for web/js/seerrjobs.js: Jellyseerr's job schedules in plain words, which schedules
// it will take (node-schedule refuses dates that never come), and how a paused job is told apart
// and resumed. Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const store = new Map();
const localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
const ctx = vm.createContext({ console, URLSearchParams, crypto: globalThis.crypto, localStorage });
for (const file of ['core.js', 'requests.js', 'seerrjobs.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'web', 'js', file), 'utf8'), ctx, { filename: file });
}
const h = vm.runInContext('({ PAUSE_CRON, SEERR_DEFAULT_SCHEDULES, SCHEDULE_PRESETS, cronProblem, cronWords, isPaused, resumeSchedule, rememberBefore, pausedBefore })', ctx);

test('schedules in plain words', () => {
  const cases = {
    '0 * * * * *': 'Every minute',
    '0 */5 * * * *': 'Every 5 minutes',
    '0 */1 * * * *': 'Every minute',
    '*/30 * * * * *': 'Every 30 seconds',
    '0 0 * * * *': 'Every hour',
    '0 15 * * * *': 'Every hour at 15 past',
    '0 0 */6 * * *': 'Every 6 hours',
    '0 30 */2 * * *': 'Every 2 hours, at 30 past',
    '0 0 3 * * *': 'Every day at 03:00',
    '0 30 4 * * *': 'Every day at 04:30',
    '0 0 3 * * 0': 'Every Sunday at 03:00',
    '0 0 3 * * 7': 'Every Sunday at 03:00',
    '0 0 3 * * 5': 'Every Friday at 03:00',
    '0 30 1 */7 * *': 'Every 7 days at 01:30',
    '0 0 2 15 * *': 'Every month on day 15 at 02:00',
    '0 0 4 29 2 *': 'Paused',
    '  0  0 4 29 2 * ': 'Paused',
    '0 0 3 * * 1-5': 'Custom: 0 0 3 * * 1-5',
    '0 0 3 1 6 *': 'Custom: 0 0 3 1 6 *',
    'nonsense': 'Custom: nonsense',
  };
  for (const [cron, words] of Object.entries(cases)) assert.equal(h.cronWords(cron), words, cron);
  // Every default and preset has words of its own, not the raw schedule.
  for (const cron of [...Object.values(h.SEERR_DEFAULT_SCHEDULES), ...h.SCHEDULE_PRESETS.map(([c]) => c)]) {
    assert.doesNotMatch(h.cronWords(cron), /^Custom/, cron);
  }
});

test('which schedules Jellyseerr takes', () => {
  for (const ok of ['0 */5 * * * *', '0 0 3 * * *', '0 30 1 */7 * *', '0 0 4 29 2 *', '0 0 3 * * 1-5', '0,30 0 3 1,15 1-6/2 0', '0 0 3 30 1,2 *', '*/10 * * * * *']) {
    assert.equal(h.cronProblem(ok), '', ok);
  }
  const bad = {
    '0 0 3 * *': /six parts/,
    '0 0 3 * * * *': /six parts/,
    '': /six parts/,
    '60 0 3 * * *': /seconds part/,
    '0 60 3 * * *': /minutes part/,
    '0 0 24 * * *': /hours part/,
    '0 0 3 0 * *': /day of the month part/,
    '0 0 3 32 * *': /day of the month part/,
    '0 0 3 * 13 *': /month part/,
    '0 0 3 * * 8': /day of the week part/,
    '0 0 3 * * MON': /day of the week part/,
    '0 0 3 5-1 * *': /day of the month part/,
    '0 */0 3 * * *': /minutes part/,
    '0 0 3 * * ?': /day of the week part/,
    '2030-01-01 0 0 1 1 *': /seconds part/,
    // Dates that never come: node-schedule refuses them (Jellyseerr answers 400).
    '0 0 0 31 2 *': /never comes/,
    '0 0 0 30 2 *': /never comes/,
    '0 0 0 31 4,6 *': /never comes/,
  };
  for (const [cron, why] of Object.entries(bad)) assert.match(h.cronProblem(cron), why, cron);
  // Anything taken fits what nginx passes on: six fields of digits, * / , and -.
  for (const cron of Object.values(h.SEERR_DEFAULT_SCHEDULES)) {
    assert.match(cron.split(' ').join('_'), /^[0-9*/,-]{1,40}(_[0-9*/,-]{1,40}){5}$/, cron);
  }
});

test('pause is recognised, and resume goes back to what it was before, else the default', () => {
  assert.equal(h.PAUSE_CRON, '0 0 4 29 2 *');
  assert.equal(h.isPaused('0 0 4 29 2 *'), true);
  assert.equal(h.isPaused('0 0 4 29 2 1'), false);
  assert.equal(h.isPaused(undefined), false);
  // Nothing kept: Jellyseerr's default, or 3 am for a job it doesn't know.
  assert.equal(h.resumeSchedule('sonarr-scan'), '0 30 4 * * *');
  assert.equal(h.resumeSchedule('jellyfin-recently-added-scan'), '0 */5 * * * *');
  assert.equal(h.resumeSchedule('some-new-job'), '0 0 3 * * *');
  // Kept at pause time.
  h.rememberBefore('sonarr-scan', '0 0 */2 * * *');
  assert.equal(h.resumeSchedule('sonarr-scan'), '0 0 */2 * * *');
  // A kept pause schedule or a broken one is never resumed to.
  h.rememberBefore('radarr-scan', h.PAUSE_CRON);
  assert.equal(h.resumeSchedule('radarr-scan'), '0 0 4 * * *');
  h.rememberBefore('radarr-scan', '0 0 0 31 2 *');
  assert.equal(h.resumeSchedule('radarr-scan'), '0 0 4 * * *');
  h.rememberBefore('sonarr-scan', null);
  assert.equal(JSON.stringify(h.pausedBefore()).includes('sonarr-scan'), false);
  assert.equal(h.resumeSchedule('sonarr-scan'), '0 30 4 * * *');
  // Without storage (a private window), the defaults still work.
  store.set('wapa.seerrJobs.before', '{not json');
  assert.equal(h.resumeSchedule('sonarr-scan'), '0 30 4 * * *');
});

test('the defaults are what Jellyseerr ships, and each is taken', () => {
  assert.equal(Object.keys(h.SEERR_DEFAULT_SCHEDULES).length, 13);
  for (const [id, cron] of Object.entries(h.SEERR_DEFAULT_SCHEDULES)) assert.equal(h.cronProblem(cron), '', id);
});
