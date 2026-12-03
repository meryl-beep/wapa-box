// End-to-end check of Nyaa search against the offline preview (preview/mock.js stands in for the
// server's /nyaa/rss, with a few made-up releases of Lowlight, the preview's anime).
// Usage: node tests/e2e/nyaa.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const shot = name => path.join(os.tmpdir(), `nyaa-${name}.png`);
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
    // Nothing off this machine (web fonts, nyaa.si itself), so the run doesn't depend on the network.
    await context.route(u => !u.host.startsWith('127.0.0.1'), r => r.abort());
    const page = await context.newPage();
    page.on('pageerror', e => problems.push(`${tag}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_FAILED/.test(m.text())) problems.push(`${tag}: ${m.text()}`); });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  };
  const rows = page => page.locator('#ny-list .ny-row');
  const firstTitle = page => rows(page).first().locator('.dl-name').textContent();
  const nyaaCalls = page => page.evaluate(() => __mock.nyaa.calls);
  const settle = page => page.waitForFunction(() => !document.body.classList.contains('busy') && !/Searching/.test(document.querySelector('#ny-note')?.textContent || ''));

  const p = await newPage(BASE + '#/downloads');

  await step('Downloads has a Search Nyaa button next to Add', async () => {
    await p.waitForSelector('.dl-row');
    const btn = p.locator('.dl-bar-top [data-nyaa]');
    assert.equal(await btn.isVisible(), true);
    assert.match(await btn.textContent(), /Search Nyaa/);
    await btn.click();
    await p.waitForSelector('#ny-search');
    assert.match(p.url(), /#\/nyaa$/);
    assert.equal(await p.getAttribute('[data-nav="downloads"]', 'aria-current'), 'page', 'Downloads stays lit in the menu');
    assert.match(await p.textContent('#ny-list'), /Search for a show/);
    assert.equal(await p.evaluate(() => document.activeElement?.name), 'q', 'the search box has focus');
    assert.equal(await nyaaCalls(p), 0, 'nothing is searched until asked');
  });

  await step('typing alone does not search; Search does', async () => {
    await p.fill('#ny-search [name=q]', 'lowlight');
    await p.waitForTimeout(500);
    assert.equal(await nyaaCalls(p), 0, 'no searching as you type');
    await p.click('#ny-search [type=submit]');
    await settle(p);
    assert.equal(await rows(p).count(), 5, 'English subs: five releases');
    assert.equal(await nyaaCalls(p), 1);
    assert.match(p.url(), /#\/nyaa\?q=lowlight$/, 'the address keeps the search, for Back');
    assert.match(await p.textContent('#ny-note'), /5 results\. .*10 minutes/);
  });

  await step('each result shows group, picture size, episode, size and seeders', async () => {
    const first = rows(p).first();
    assert.equal(await first.locator('.dl-name').textContent(), '[Lantern] Lowlight - 05 (1080p) [3F2A9C1B].mkv', 'most seeders first');
    assert.equal(await first.locator('.dl-state').textContent(), 'Lantern');
    assert.deepEqual(await first.locator('.filter-line span').allTextContents(), ['1080p', 'Episode 5', 'Trusted']);
    assert.match(await first.locator('.dl-meta').textContent(), /^1\.5 GB · 812 seeders · 40 downloading · 5321 downloads · 2 days ago$/);
    assert.equal(await first.locator('a[href="https://nyaa.si/view/1900000"]').count(), 1, 'a link to the release on Nyaa');
    const batch = rows(p).filter({ hasText: 'NightOwl' });
    assert.deepEqual(await batch.locator('.filter-line span').allTextContents(), ['1080p', 'Season 1', 'Episodes 1–12']);
    const remake = rows(p).filter({ hasText: 'Kumo' });
    assert.equal(await remake.getAttribute('data-remake'), '');
    assert.ok((await remake.locator('.filter-line span').allTextContents()).includes('Remake'));
    const plain = rows(p).filter({ hasText: 'Lowlight.S01E03' });
    assert.equal(await plain.locator('.dl-state').count(), 0, 'no group, no group tag');
    assert.deepEqual(await plain.locator('.filter-line span').allTextContents(), ['1080p', 'Season 1', 'Episode 3']);
    await p.screenshot({ path: shot('results'), fullPage: true });
  });

  await step('sorting is done here, without asking again', async () => {
    await p.click('[data-sort="size"]');
    assert.match(await firstTitle(p), /\(720p\)/, 'smallest first');
    assert.equal(await p.getAttribute('[data-sort="size"]', 'aria-pressed'), 'true');
    await p.click('[data-sort="date"]');
    assert.match(await firstTitle(p), /\[Lantern\] Lowlight - 05/, 'newest first');
    assert.match(p.url(), /sort=date/);
    await p.click('[data-sort="seeders"]');
    assert.match(await firstTitle(p), /\(1080p\) \[3F2A9C1B\]/);
    assert.equal(await nyaaCalls(p), 1);
  });

  await step('Trusted only and the kind of release narrow the search', async () => {
    await p.click('[data-trusted]');
    await settle(p);
    assert.equal(await rows(p).count(), 2);
    assert.equal(await p.getAttribute('[data-trusted]', 'aria-pressed'), 'true');
    assert.equal(await p.evaluate(() => __mock.nyaa.asked.at(-1)), 'lowlight|1_2|2', 'f=2 is Nyaa\'s trusted-only filter');
    await p.click('[data-trusted]');
    await p.click('[data-cat="1_4"]');
    await settle(p);
    assert.equal(await rows(p).count(), 1);
    assert.match(await firstTitle(p), /Kaze-Raws/);
    assert.deepEqual(await rows(p).first().locator('.filter-line span').allTextContents(), ['1080p', 'Episode 5']);
    await p.click('[data-cat="1_0"]');
    await settle(p);
    assert.equal(await rows(p).count(), 7, 'all anime');
    const before = await nyaaCalls(p);
    await p.click('[data-cat="1_2"]');
    await settle(p);
    assert.equal(await nyaaCalls(p), before, 'a search made a moment ago is not asked again');
    assert.match(await p.textContent('#ny-note'), /from the last 10 minutes/);
  });

  await step('Download sends the magnet link to Transmission', async () => {
    const btn = rows(p).first().locator('[data-get]');
    await btn.click();
    await p.waitForFunction(() => /Added/.test(document.querySelector('#ny-list [data-get]')?.textContent || ''));
    assert.match(await p.textContent('#snackbar'), /Added \[Lantern\] Lowlight - 05 \(1080p\)/);
    const names = await p.evaluate(() => tr('torrent-get', { fields: ['name'] }).then(r => r.torrents.map(t => t.name)));
    assert.ok(names.includes('[Lantern] Lowlight - 05 (1080p) [3F2A9C1B].mkv'), names.join(', '));
    await btn.click();
    await p.waitForTimeout(300);
    assert.equal(names.length, (await p.evaluate(() => tr('torrent-get', { fields: ['name'] }).then(r => r.torrents.length))), 'a second press adds nothing');
    await p.goto(BASE + '#/downloads');
    await p.waitForSelector('.dl-row');
    assert.match(await p.textContent('#dl-list'), /\[Lantern\] Lowlight - 05/);
  });

  await step('nothing found, and Nyaa not answering, are explained', async () => {
    await p.goto(BASE + '#/nyaa?q=no%20such%20show');
    await p.waitForSelector('#ny-list .empty');
    assert.match(await p.textContent('#ny-list'), /Nothing found/);
    await p.evaluate(() => { __mock.nyaa.down = true; });
    await p.fill('#ny-search [name=q]', 'something else');
    await p.press('#ny-search [name=q]', 'Enter');
    await p.waitForFunction(() => /Couldn't search Nyaa/.test(document.querySelector('#ny-list')?.textContent || ''));
    assert.match(await p.textContent('#ny-list'), /isn't answering right now/);
    assert.match(await p.textContent('#ny-note'), /10 minutes/, 'the note about keeping results stays');
    await p.evaluate(() => { __mock.nyaa.down = false; });
  });

  await step('anime title pages have Find on Nyaa, filled in; other titles do not', async () => {
    await p.goto(BASE + '#/item/s1');
    await p.waitForSelector('.hero-actions');
    await p.waitForTimeout(600);
    assert.equal(await p.locator('[data-nyaa-title]').count(), 0, 'Harbor Lights is not anime');
    await p.goto(BASE + '#/item/s3');
    await p.waitForSelector('[data-nyaa-title]');
    await p.screenshot({ path: shot('title') });
    await p.click('[data-nyaa-title]');
    await p.waitForSelector('#ny-list .ny-row');
    assert.equal(await p.inputValue('#ny-search [name=q]'), 'Lowlight');
    assert.equal(await rows(p).count(), 5);
  });

  await step('watch-only accounts see none of it', async () => {
    await p.evaluate(() => { __mock.who.downloads = 'view'; meState = null; trState = null; trView = false; location.hash = '#/downloads'; });
    await p.waitForSelector('.dl-view .dl-row');
    assert.equal(await p.isVisible('[data-nyaa]'), false, 'no Search Nyaa button');
    await p.goto(BASE + '#/item/s3');
    await p.waitForSelector('.hero-actions');
    await p.waitForTimeout(600);
    assert.equal(await p.locator('[data-nyaa-title]').count(), 0, 'no Find on Nyaa');
    await p.goto(BASE + '#/nyaa?q=Lowlight');
    await p.waitForSelector('.empty');
    assert.match(await p.textContent('#view'), /can't add downloads/);
    assert.equal(await p.locator('#ny-search').count(), 0);
    // And the server says no even when asked directly.
    assert.equal(await p.evaluate(() => fetch('/nyaa/rss?q=x&c=1_2&f=0', { headers: { Authorization: authHeader(session.token) } }).then(r => r.status)), 403);
    await p.evaluate(() => { __mock.who.downloads = 'manage'; meState = null; trState = null; });
  });

  await step('TV mode: the remote lands on the results and moves through them', async () => {
    const tv = await newPage(BASE + '?tv#/item/s3', { viewport: { width: 1920, height: 1080 }, tag: 'tv' });
    await tv.waitForSelector('[data-nyaa-title]');
    await tv.focus('[data-nyaa-title]');
    await tv.keyboard.press('Enter');
    await tv.waitForSelector('#ny-list .ny-row');
    await tv.waitForFunction(() => document.activeElement?.matches('[data-get]'));
    const focused = () => tv.evaluate(() => document.activeElement.closest('.ny-row')?.querySelector('.dl-name').textContent || document.activeElement.textContent.trim());
    assert.match(await focused(), /\[Lantern\] Lowlight - 05 \(1080p\)/, 'the first result has focus');
    await tv.keyboard.press('ArrowDown');
    assert.match(await focused(), /\[Lantern\] Lowlight - 05 \(720p\)/, 'Down goes to the next result');
    await tv.keyboard.press('Enter');
    await tv.waitForFunction(() => /Added/.test(document.activeElement?.textContent || ''));
    assert.equal(await tv.evaluate(() => document.activeElement.matches('[data-get]')), true, 'focus stays on the button');
    await tv.keyboard.press('ArrowUp');
    await tv.keyboard.press('ArrowUp');
    await tv.keyboard.press('ArrowUp');
    assert.equal(await tv.evaluate(() => !!document.activeElement.closest('.toolbar, .hero-actions, #ny-search, .ny-alt') || document.activeElement.matches('[data-back], .chip')), true, 'Up reaches the chips');
    await tv.evaluate(() => document.querySelector('[data-cat="1_4"]').focus());
    await tv.keyboard.press('Enter');
    await tv.waitForFunction(() => document.querySelectorAll('#ny-list .ny-row').length === 1);
    await tv.screenshot({ path: shot('tv') });
    await tv.context().close();
  });

  await step('phone: no sideways scroll', async () => {
    const m = await newPage(BASE + '#/nyaa?q=lowlight', { viewport: { width: 380, height: 760 }, tag: 'phone' });
    await m.waitForSelector('#ny-list .ny-row');
    assert.equal(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await m.screenshot({ path: shot('phone'), fullPage: true });
    await m.context().close();
  });

  await step('no script errors on any page', async () => { assert.deepEqual(problems, []); });

  await browser.close();
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
