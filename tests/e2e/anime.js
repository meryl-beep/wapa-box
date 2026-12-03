// End-to-end check of SeaDex marks, preferred releases, and "What anime is this?" against the
// offline preview (preview/mock.js stands in for the server's /seadex/entries and /trace/search).
// Usage: node tests/e2e/anime.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const shot = name => path.join(os.tmpdir(), `anime-${name}.png`);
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
    const page = await context.newPage();
    page.on('pageerror', e => problems.push(`${tag}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_FAILED/.test(m.text())) problems.push(`${tag}: ${m.text()}`); });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  };
  const rows = page => page.locator('#ny-list .ny-row');
  const settle = page => page.waitForFunction(() => !document.body.classList.contains('busy') && !/Searching/.test(document.querySelector('#ny-note')?.textContent || ''));
  // A real picture, made by the browser: 2400×1350, so it has to be made smaller.
  const picture = page => page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 2400; c.height = 1350;
    const g = c.getContext('2d');
    for (let i = 0; i < 400; i++) { g.fillStyle = `hsl(${i * 37 % 360} 70% 50%)`; g.fillRect((i * 97) % 2400, (i * 53) % 1350, 120, 90); }
    return c.toDataURL('image/png').split(',')[1];
  }).then(b64 => ({ name: 'screenshot.png', mimeType: 'image/png', buffer: Buffer.from(b64, 'base64') }));

  const p = await newPage(BASE + '#/item/s3');

  await step('anime title pages list SeaDex\'s picks with its note', async () => {
    await p.waitForSelector('#seadex .ny-row');
    const picks = p.locator('#seadex .ny-row');
    assert.equal(await picks.count(), 2, 'the private tracker release is left out');
    assert.equal(await picks.first().getAttribute('data-seadex'), 'best');
    assert.equal(await picks.first().locator('.dl-name').textContent(), 'NightOwl');
    assert.deepEqual(await picks.first().locator('.filter-line span').allTextContents(), ['Dual audio', 'Batch']);
    assert.match(await p.textContent('#seadex .sd-notes'), /NightOwl is the BD encode/);
    assert.equal(await picks.nth(1).locator('a[href="https://nyaa.si/view/1900000"]').count(), 1);
    await p.screenshot({ path: shot('title'), fullPage: true });
  });

  await step('Download on a SeaDex pick sends it to Transmission', async () => {
    await p.locator('#seadex [data-sd-get]').first().click();
    await p.waitForFunction(() => /Added/.test(document.querySelector('#seadex [data-sd-get]')?.textContent || ''));
    const names = await p.evaluate(() => tr('torrent-get', { fields: ['name'] }).then(r => r.torrents.map(t => t.name)));
    assert.ok(names.includes('[NightOwl] Lowlight'), names.join(', '));
  });

  await step('Find on Nyaa from there marks the releases SeaDex lists', async () => {
    await p.click('[data-nyaa-title]');
    await p.waitForSelector('#ny-list .ny-row');
    await settle(p);
    assert.match(p.url(), /al=170001/, 'the AniList id comes along');
    await p.waitForSelector('#ny-list [data-seadex]');
    const best = rows(p).filter({ hasText: 'NightOwl' });
    assert.equal(await best.getAttribute('data-seadex'), 'best', 'matched by info hash');
    assert.equal(await best.locator('.sd-mark').textContent(), 'SeaDex best');
    const alt = rows(p).filter({ hasText: '(1080p) [3F2A9C1B]' });
    assert.equal(await alt.getAttribute('data-seadex'), 'alt', 'matched by its Nyaa page');
    assert.equal(await p.locator('#ny-list [data-seadex]').count(), 2);
    assert.match(await p.textContent('#ny-seadex'), /Best: NightOwl\. Alternative: Lantern\./);
    assert.equal(await rows(p).first().locator('.dl-name').textContent(), '[Lantern] Lowlight - 05 (1080p) [3F2A9C1B].mkv', 'the order is still most seeders');
    assert.equal(await p.evaluate(() => __mock.seadex.calls), 1, 'SeaDex was asked once for the title page and this search');
    await p.screenshot({ path: shot('nyaa'), fullPage: true });
  });

  await step('preferred releases come first, and are kept for the account', async () => {
    await p.click('#ny-prefs summary');
    await p.fill('#ny-prefs [name=groups]', 'Kumo, NightOwl');
    await p.selectOption('#ny-prefs [name=resolution]', '720p');
    await p.click('#ny-prefs [type=submit]');
    assert.match(await rows(p).first().locator('.dl-name').textContent(), /^\[Kumo\]/, 'the first group named comes first');
    assert.match(await rows(p).nth(1).locator('.dl-name').textContent(), /^\[NightOwl\]/);
    assert.match(await rows(p).nth(2).locator('.dl-name').textContent(), /\(720p\)/, 'then the picture size');
    assert.match(await p.textContent('#ny-prefs summary'), /· on/);
    assert.deepEqual(await p.evaluate(() => JSON.parse(localStorage.getItem('nyaaPrefs:u'))), { groups: ['Kumo', 'NightOwl'], resolution: '720p', lang: '' });
    await p.reload();
    await p.waitForSelector('#ny-list .ny-row');
    assert.match(await rows(p).first().locator('.dl-name').textContent(), /^\[Kumo\]/, 'still so after a reload');
    await p.click('#ny-prefs summary');
    await p.click('[data-prefs-clear]');
    assert.match(await rows(p).first().locator('.dl-name').textContent(), /\(1080p\) \[3F2A9C1B\]/, 'cleared: most seeders again');
  });

  await step('accounts that can\'t manage downloads see no SeaDex picks', async () => {
    await p.evaluate(() => { __mock.who.downloads = 'view'; meState = null; trState = null; trView = false; seadexSeen.clear(); location.hash = '#/item/s3'; });
    await p.waitForSelector('.hero-actions');
    await p.waitForTimeout(600);
    assert.equal(await p.locator('#seadex').count(), 0);
    assert.equal(await p.evaluate(() => fetch('/seadex/entries?al=170001', { headers: { Authorization: authHeader(session.token) } }).then(r => r.status)), 403);
    await p.evaluate(() => { __mock.who.downloads = 'manage'; meState = null; trState = null; });
  });

  await step('Search links to What anime is this?', async () => {
    await p.goto(BASE + '#/search');
    await p.click('[data-whatanime]');
    await p.waitForSelector('#wa-file', { state: 'attached' });
    assert.match(p.url(), /#\/whatanime$/);
    assert.equal(await p.getAttribute('[data-nav="search"]', 'aria-current'), 'page');
  });

  await step('a picture is made smaller, sent, and the matches shown', async () => {
    await p.setInputFiles('#wa-file', await picture(p));
    await p.waitForSelector('#wa-list .wa-row');
    const sent = await p.evaluate(() => ({ sizes: __mock.trace.sizes, types: __mock.trace.types }));
    assert.equal(sent.sizes.length, 1);
    assert.ok(sent.sizes[0] > 0 && sent.sizes[0] <= 1024 * 1024, `about 1 MB at most: ${sent.sizes[0]}`);
    assert.deepEqual(sent.types, ['image/jpeg']);
    const dims = await p.evaluate(() => [document.querySelector('#wa-img').naturalWidth, document.querySelector('#wa-img').naturalHeight]);
    assert.deepEqual(dims, [1280, 720], 'the long side is 1280 pixels');
    const r = p.locator('#wa-list .wa-row');
    assert.equal(await r.count(), 2, 'the adult title is hidden');
    assert.equal(await r.first().locator('.dl-name').textContent(), 'Lowlight');
    assert.equal(await r.first().locator('.dl-state').textContent(), '96.2%');
    assert.deepEqual(await r.first().locator('.filter-line span').allTextContents(), ['Episode 5', 'At 12:14–12:17']);
    assert.equal(await r.nth(1).locator('.dl-name').textContent(), 'Paper Lantern Days');
    assert.deepEqual(await r.nth(1).locator('.filter-line span').allTextContents(), ['Episode 3', 'At 1:02:05–1:02:09']);
    assert.match(await p.textContent('#wa-note'), /2 matches, closest first\. 96 of this server's 100 free searches are left this month\./);
  });

  await step('a match in the library opens its page; others offer Nyaa and Request', async () => {
    const r = p.locator('#wa-list .wa-row');
    await r.first().locator('[data-wa-open]').waitFor();
    assert.equal(await r.first().locator('[data-wa-open]').getAttribute('href'), '#/item/s3');
    assert.equal(await r.first().locator('[data-wa-request]').count(), 0);
    await r.nth(1).locator('[data-wa-nyaa]').waitFor();
    assert.equal(await r.nth(1).locator('[data-wa-open]').count(), 0);
    assert.match(await r.nth(1).locator('[data-wa-nyaa]').getAttribute('href'), /^#\/nyaa\?q=Chouchin\+no\+Hibi&alt=Paper\+Lantern\+Days&al=170777$/);
    assert.match(await r.nth(1).locator('[data-wa-request]').getAttribute('href'), /^#\/requests\?view=discover&q=Paper\+Lantern\+Days$/);
    await p.screenshot({ path: shot('whatanime'), fullPage: true });
    await r.first().locator('[data-wa-open]').click();
    await p.waitForSelector('.detail-hero');
    assert.match(p.url(), /#\/item\/s3$/);
  });

  await step('a pasted picture works too, and trace.moe\'s limits are explained', async () => {
    await p.goto(BASE + '#/whatanime');
    await p.waitForSelector('#wa-drop');
    await p.evaluate(() => { __mock.trace.fail = 402; __mock.trace.said = 'Search quota depleted'; });
    const pic = await picture(p);
    await p.evaluate(b64 => {
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'paste.png', { type: 'image/png' }));
      document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true }));
    }, pic.buffer.toString('base64'));
    await p.waitForSelector('#wa-list .empty');
    assert.match(await p.textContent('#wa-list'), /free trace\.moe searches for this server are used up/);
    await p.evaluate(() => { __mock.trace.said = 'Concurrency limit exceeded'; });
    await p.setInputFiles('#wa-file', pic);
    await p.waitForFunction(() => /Someone else is searching/.test(document.querySelector('#wa-list')?.textContent || ''));
    await p.evaluate(() => { __mock.trace.fail = 0; });
    await p.setInputFiles('#wa-file', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    assert.match(await p.textContent('#wa-note'), /isn't a picture/);
    assert.equal(await p.evaluate(() => __mock.trace.calls), 3, 'a file that isn\'t a picture is never sent');
  });

  await step('phone: no sideways scroll on either page', async () => {
    const m = await newPage(BASE + '#/whatanime', { viewport: { width: 375, height: 760 }, tag: 'phone' });
    await m.waitForSelector('#wa-drop');
    await m.setInputFiles('#wa-file', await picture(m));
    await m.waitForSelector('#wa-list .wa-row [data-wa-request]');
    assert.equal(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'What anime is this?');
    await m.screenshot({ path: shot('phone-whatanime'), fullPage: true });
    await m.goto(BASE + '#/nyaa?q=lowlight&al=170001');
    await m.waitForSelector('#ny-list [data-seadex]');
    await m.click('#ny-prefs summary');
    assert.equal(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Nyaa with SeaDex and preferences');
    await m.screenshot({ path: shot('phone-nyaa'), fullPage: true });
    await m.context().close();
  });

  await step('no script errors on any page', async () => { assert.deepEqual(problems, []); });

  await browser.close();
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
