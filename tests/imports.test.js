// Tests for the app's side of the importer's report (autoimport.sh writes autoimport.json, served
// to admins at /status/autoimport.json): the System page's wording for each result, and the
// admins' notification, told once per download that couldn't be placed.
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

// The scripts loaded the way the browser loads them, around small stand-ins.
function app(page = 'home') {
  const saved = {};
  const told = [];
  const ctx = {
    console, Date, JSON, Set, Promise, setTimeout, clearTimeout, setInterval, clearInterval,
    session: { userId: 'u1', token: 't' },
    document: { body: { dataset: { page } }, hidden: false, addEventListener() {} },
    window: { addEventListener() {} }, localStorage: {},
    store: { get: k => saved[k] ?? null, set: (k, v) => { saved[k] = v; }, del: k => { delete saved[k]; } },
    esc: s => String(s).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`),
  };
  vm.createContext(ctx);
  for (const f of ['web/js/notify.js', 'web/js/system.js']) vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), ctx, { filename: f });
  vm.runInContext('notify = n => __told.push(n);', Object.assign(ctx, { __told: told }));
  const h = vm.runInContext('({ importItems, importLine, importProblems, tellImports })', ctx);
  return { ctx, told, saved, ...h };
}

const hoursAgo = n => new Date(Date.now() - n * 3600e3).toISOString();
const item = (hash, outcome, { target = null, reason = null, hours = 1, name = `Download ${hash}` } = {}) =>
  ({ hash, name, outcome, target, reason, at: hoursAgo(hours) });
const report = items => ({ checked: hoursAgo(0), result: 'ok', message: 'x', items });

test('System page: each download shows once, with its latest result', () => {
  const { importItems } = app();
  const items = importItems(report([
    item('A', 'imported', { target: '/srv/media/anime/A', hours: 1 }),
    item('B', 'not recognised', { hours: 2 }),
    item('A', 'failed', { reason: 'no answer', hours: 3 }),
    item('A', 'failed', { reason: 'no answer', hours: 4 }),
  ]));
  assert.deepEqual(items.map(i => `${i.hash}:${i.outcome}`), ['A:imported', 'B:not recognised']);
  // No report, an empty one, and one that isn't what it should be.
  assert.equal(importItems(null).length, 0);
  assert.equal(importItems({ checked: 'x', result: 'off', message: 'm' }).length, 0);
  assert.equal(importItems({ items: 'nope' }).length, 0);
  assert.equal(importItems({ items: [null, { name: 'no hash' }] }).length, 0);
});

test('System page: a result says where it went, or why not', () => {
  const { importLine } = app();
  const line = i => JSON.parse(JSON.stringify(importLine(i)));
  assert.deepEqual(line(item('A', 'imported', { target: '/srv/media/anime/A' })), { state: 'done', label: 'Imported', text: 'to /srv/media/anime/A' });
  assert.deepEqual(line(item('A', 'added+imported', { target: '/srv/media/movies/A (2021)' })), { state: 'done', label: 'Added and imported', text: 'to /srv/media/movies/A (2021)' });
  assert.deepEqual(line(item('A', 'skipped', { target: '/srv/media/shows/A', reason: 'Sonarr already has these episodes' })),
    { state: 'skipped', label: 'Skipped', text: 'Sonarr already has these episodes (/srv/media/shows/A)' });
  assert.deepEqual(line(item('A', 'not recognised', { reason: "Sonarr doesn't know it" })), { state: 'failed', label: 'Not recognised', text: "Sonarr doesn't know it" });
  assert.deepEqual(line(item('A', 'failed', { reason: "Radarr's import failed" })), { state: 'failed', label: 'Failed', text: "Radarr's import failed" });
  // Missing pieces, and an outcome a newer importer might add.
  assert.equal(line(item('A', 'imported')).text, '');
  assert.equal(line(item('A', 'failed')).text, 'The importer gave no reason.');
  assert.deepEqual(line(item('A', 'postponed', { reason: 'later' })), { state: 'skipped', label: 'postponed', text: 'later' });
});

test('Notifications: only downloads that were not recognised or failed are told, once per download', () => {
  const { tellImports, told } = app();
  tellImports(report([item('A', 'imported', { target: '/x' }), item('B', 'skipped', { reason: 'has it' }), item('C', 'added+imported', { target: '/y' })]));
  assert.equal(told.length, 0, 'nothing wrong, nothing told');

  const b = item('B2', 'not recognised', { reason: "Sonarr doesn't know it", name: 'holiday-backup' });
  tellImports(report([b, item('A', 'imported', { target: '/x' })]));
  assert.equal(told.length, 1);
  assert.equal(told[0].title, 'Download not recognised');
  assert.equal(told[0].text, "holiday-backup: Sonarr doesn't know it");
  assert.equal(told[0].href, '#/system');
  assert.equal(told[0].kind, 'updates');

  tellImports(report([b, item('A', 'imported', { target: '/x' })]));
  assert.equal(told.length, 1, 'the same download, not told again');

  // A later run fails it again (a new entry, the same hash): still not told again.
  tellImports(report([{ ...b, at: hoursAgo(0) }, b]));
  assert.equal(told.length, 1);

  const f = item('F', 'failed', { reason: "Radarr's import failed", name: 'Cold.Signal.2012' });
  tellImports(report([f, b]));
  assert.equal(told.length, 2);
  assert.equal(told[1].title, 'Import failed');
  assert.equal(told[1].text, "Cold.Signal.2012: Radarr's import failed");
});

test('Notifications: several new ones are told together', () => {
  const { tellImports, told } = app();
  tellImports(report([
    item('A', 'failed', { name: 'One' }), item('B', 'not recognised', { name: 'Two' }), item('C', 'failed', { name: 'Three' }), item('D', 'imported'),
  ]));
  assert.equal(told.length, 1);
  assert.equal(told[0].title, "3 downloads weren't imported");
  assert.equal(told[0].text, 'One, Two, and 1 more. The System page says why.');
});

test('Notifications: a download that went in on a later try, and old news, are not told', () => {
  const { tellImports, told, importProblems } = app();
  tellImports(report([item('A', 'imported', { target: '/x', hours: 1 }), item('A', 'failed', { hours: 2 })]));
  assert.equal(told.length, 0, 'failed, then imported: nothing to look at');
  tellImports(report([item('OLD', 'failed', { hours: 24 * 8 })]));
  assert.equal(told.length, 0, 'over a week old');
  assert.equal(importProblems(report([item('NEW', 'failed', { hours: 24 * 6 })]), []).length, 1);
  assert.equal(importProblems(report([item('NEW', 'failed', { hours: 1 })]), ['NEW']).length, 0, 'already told');
  assert.equal(importProblems(null, []).length, 0);
});

test('Notifications: not told while the System page is showing, nor later for the same download', () => {
  const { ctx, tellImports, told } = app('system');
  tellImports(report([item('A', 'failed')]));
  assert.equal(told.length, 0);
  ctx.document.body.dataset.page = 'home';
  tellImports(report([item('A', 'failed')]));
  assert.equal(told.length, 0);
});
