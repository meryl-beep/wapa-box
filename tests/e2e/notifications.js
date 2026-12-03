// End-to-end check of notifications against the offline preview: the first look after sign-in
// (updates, Jellyfin's lockdown, a skipped automatic update, downloads the importer couldn't place),the bell's count and list, pop-ups,
// finished downloads and arrived requests told once each (also after a reload), and the Settings
// switches: mute, a kind off, pop-ups off, and quiet while watching (web/js/notify.js).
// Usage: node tests/e2e/notifications.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const shot = name => path.join(os.tmpdir(), `notifications-${name}.png`);
const results = [];
let failed = 0;

async function step(name, fn) {
  try { await fn(); results.push(`ok    ${name}`); console.log(`ok    ${name}`); }
  catch (err) { failed++; console.log(`FAIL  ${name}\n      ${String(err.stack || err).split('\n').slice(0, 6).join('\n      ')}`); }
}

(async () => {
  const browser = await chromium.launch();
  const problems = [];
  const newPage = async (url, { viewport = { width: 1280, height: 900 }, tag = 'page' } = {}) => {
    const context = await browser.newContext({ viewport });
    await context.route(u => !u.host.startsWith('127.0.0.1'), r => r.abort());
    // The Disks box has its own suite (system.js); its warnings would only crowd this one.
    await context.addInitScript(() => { try { localStorage.setItem('mock:noDisks', '1'); } catch {} });
    const page = await context.newPage();
    page.on('pageerror', e => problems.push(`${tag}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_FAILED/.test(m.text())) problems.push(`${tag}: ${m.text()}`); });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  };
  const list = page => page.evaluate(() => notifyList());
  const ids = async (page, prefix) => (await list(page)).filter(n => n.id.startsWith(prefix)).map(n => n.id);
  const count = page => page.evaluate(() => { const c = document.querySelector('#bell .bell-count'); return c.hidden ? null : c.textContent; });
  const toasts = (page, text) => page.locator('#toasts .toast', { hasText: text }).count();
  // The first look runs 2.5 s after the app starts; downloads and requests only remember what is
  // there that time, so wait until they have.
  const firstLook = page => page.waitForFunction(() => Array.isArray(store.get(notifyKey('downloadsDone')))
    && Array.isArray(store.get(notifyKey('requestsDone'))) && store.get(notifyKey('updatesSeen'))
    && notifyList().some(n => n.id.startsWith('auto:')), null, { timeout: 10000 });
  const go = async (page, hash, selector) => {
    await page.evaluate(h => { location.hash = h; }, hash);
    await page.waitForSelector(selector);
  };

  const p = await newPage(BASE + '#/');

  await step('the first look tells about updates, the lockdown, a skipped update, and imports', async () => {
    await firstLook(p);
    const titles = (await list(p)).map(n => n.title).sort();
    assert.deepEqual(titles, ["2 downloads weren't imported", 'Jellyfin lockdown needs attention', 'Updates available', 'wapa-box update skipped']);
    const n = await list(p);
    assert.match(n.find(x => x.title === 'Updates available').text, /^wapa-box: 2 new changes, and 4 more\. Run them from the System page\.$/);
    assert.match(n.find(x => x.title === 'Jellyfin lockdown needs attention').text, /^Remote access: On: Jellyfin takes connections/);
    assert.match(n.find(x => x.title === "2 downloads weren't imported").text, /^holiday-2024-phone-backup, Cold\.Signal\.2012\.720p\.BluRay\. The System page says why\.$/);
    assert.ok(n.every(x => x.href === '#/system'), 'each opens the System page');
    assert.equal(await count(p), '4');
    assert.equal(await p.getAttribute('#bell', 'aria-label'), 'Notifications, 4 new');
    assert.equal(await p.locator('#toasts .toast').count(), 3, 'at most three pop-ups at once');
    assert.equal(await toasts(p, 'Updates available'), 1, 'and pops up in the corner');
    await p.screenshot({ path: shot('first-look') });
  });

  await step('opening the bell lists them, newest first, and counts them as read', async () => {
    await p.click('#bell');
    await p.waitForSelector('#bell-panel:not([hidden]) .bell-list');
    assert.equal(await p.getAttribute('#bell', 'aria-expanded'), 'true');
    assert.equal(await p.locator('#bell-panel .bell-list li').count(), 4);
    assert.equal(await p.locator('#bell-panel .bell-list a[href="#/system"]').count(), 4);
    assert.equal(await count(p), null, 'the count goes');
    assert.equal(await p.getAttribute('#bell', 'aria-label'), 'Notifications');
    assert.equal(await p.locator('#toasts .toast').count(), 0, 'the pop-ups go: the list has them');
    assert.ok((await list(p)).every(n => n.read));
    await p.keyboard.press('Escape');
    assert.equal(await p.isHidden('#bell-panel'), true);
  });

  await step('a finished download is told once, with a pop-up that links to it', async () => {
    await p.evaluate(async () => { __mock.finishDownload(1); await checkDownloads(); });
    const n = (await list(p)).find(x => x.id === 'dl:mockhash1');
    assert.ok(n, 'in the list');
    assert.equal(n.title, 'Download finished');
    assert.equal(n.text, 'Big Buck Bunny (2008) 1080p');
    assert.equal(n.href, '#/downloads?show=done');
    assert.equal(await count(p), '1');
    assert.equal(await p.locator('#toasts a.toast[href="#/downloads?show=done"]', { hasText: 'Big Buck Bunny' }).count(), 1);
    await p.evaluate(async () => { await checkDownloads(); await checkDownloads(); });
    assert.deepEqual(await ids(p, 'dl:'), ['dl:mockhash1'], 'not again');
    assert.equal(await count(p), '1');
    assert.equal(await toasts(p, 'Big Buck Bunny'), 1, 'no second pop-up');
  });

  await step('a request that arrives is told once, and its pop-up opens the search for it', async () => {
    await p.evaluate(async () => { __mock.completeRequest(2); await checkRequests(); });
    const n = (await list(p)).find(x => x.id === 'req:2');
    assert.ok(n, 'in the list');
    assert.equal(n.title, 'Request arrived');
    assert.equal(n.text, 'Penumbra Station is in the library');
    await p.evaluate(async () => { await checkRequests(); });
    assert.deepEqual(await ids(p, 'req:'), ['req:2'], 'not again');
    assert.equal(await count(p), '2');
    await p.click('#toasts a.toast[href="#/search/Penumbra%20Station"]');
    await p.waitForFunction(() => location.hash === '#/search/Penumbra%20Station');
  });

  await step('after a reload nothing is told again', async () => {
    const before = (await list(p)).map(n => n.id);
    // The stand-in dates the lockdown problem from when it loaded; a real server's file keeps the
    // time it was first seen, so put that back before the first look after the reload.
    const since = before.find(id => id.startsWith('lock:remote:')).slice('lock:remote:'.length);
    await p.reload({ waitUntil: 'domcontentloaded' });
    await p.evaluate(s => { __mock.updates.lockdown.checks.find(c => c.id === 'remote').since = s; }, since);
    await p.waitForSelector('#bell:not([hidden])');
    await p.waitForTimeout(4000);   // past the first look
    assert.deepEqual((await list(p)).map(n => n.id), before);
    assert.equal(await p.locator('#toasts .toast').count(), 0, 'no pop-ups');
    assert.equal(await count(p), '2', 'the unread ones are still unread');
  });

  await step('the bell list shows the newest first, and Clear empties it', async () => {
    await p.click('#bell');
    await p.waitForSelector('#bell-panel:not([hidden]) .bell-list');
    assert.match(await p.locator('#bell-panel .bell-list li').first().textContent(), /Request arrived/);
    assert.equal(await p.locator('#bell-panel .bell-list li').count(), 6);
    await p.click('#bell-panel [data-bell-clear]');
    await p.waitForSelector('#bell-panel .bell-empty');
    assert.match(await p.textContent('#bell-panel .bell-empty'), /Nothing yet/);
    assert.equal((await list(p)).length, 0);
    await p.keyboard.press('Escape');
  });

  await step('Mute everything: the list fills quietly, with no pop-up and no count', async () => {
    await go(p, '#/settings', '#notify-settings [data-notify="muted"]');
    await p.click('[data-notify="muted"]');
    assert.equal(await p.getAttribute('[data-notify="muted"]', 'aria-pressed'), 'true');
    await p.evaluate(async () => { __mock.finishDownload(2); await checkDownloads(); });
    assert.deepEqual(await ids(p, 'dl:mockhash2'), ['dl:mockhash2']);
    assert.equal(await toasts(p, 'Debian'), 0);
    assert.equal(await count(p), null);
    await p.click('[data-notify="muted"]');
    assert.equal(await count(p), '1', 'unmuted, the count is back');
  });

  await step('a kind switched off is not told at all', async () => {
    await p.click('[data-notify="downloads"]');
    assert.equal(await p.getAttribute('[data-notify="downloads"]', 'aria-pressed'), 'false');
    await p.evaluate(async () => { __mock.finishDownload(4); await checkDownloads(); });
    assert.deepEqual(await ids(p, 'dl:mockhash4'), []);
    await p.click('[data-notify="downloads"]');
  });

  await step('Pop-ups off: the bell counts, nothing pops up', async () => {
    await p.click('[data-notify="popups"]');
    assert.equal(await p.getAttribute('[data-notify="popups"]', 'aria-pressed'), 'false');
    await p.evaluate(async () => { __mock.finishDownload(5); await checkDownloads(); });
    assert.deepEqual(await ids(p, 'dl:mockhash5'), ['dl:mockhash5']);
    assert.equal(await toasts(p, 'Tears of Steel'), 0);
    assert.ok(+(await count(p)) >= 2);
    await p.click('[data-notify="popups"]');
  });

  await step('quiet while watching: news waits in the bell, then one note says so', async () => {
    await go(p, '#/play/m1', '#v');
    // The preview has no real video; make the player look like it is playing.
    await p.evaluate(() => {
      Object.defineProperty(document.querySelector('#v'), 'paused', { configurable: true, get: () => false });
      notify({ kind: 'downloads', id: 'test:held', title: 'Held while watching', text: 'A test notification' });
    });
    assert.equal((await ids(p, 'test:held')).length, 1, 'it is in the list');
    assert.equal(await toasts(p, 'Held while watching'), 0, 'but does not pop up over the video');
    await p.evaluate(() => { location.hash = '#/'; });
    await p.waitForFunction(() => [...document.querySelectorAll('#toasts .toast')].some(t => /1 new notification/.test(t.textContent)));
    assert.match(await p.textContent('#toasts'), /came in while you were watching/);
  });
  await p.context().close();

  await step('no script errors on any page', async () => { assert.deepEqual(problems, []); });

  await browser.close();
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
