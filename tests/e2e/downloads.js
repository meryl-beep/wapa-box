// End-to-end check of the Downloads page against the offline preview (preview/mock.js stands in for
// Transmission): the list and its states, filters, pause and resume, asking for peers, moving to the
// front, quiet mode, adding magnet links and .torrent files, removing, the Limits dialog with quiet
// hours, and the home page strip (web/js/downloads.js).
// Usage: node tests/e2e/downloads.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const shot = name => path.join(os.tmpdir(), `downloads-${name}.png`);
const results = [];
let failed = 0;

async function step(name, fn) {
  try { await fn(); results.push(`ok    ${name}`); console.log(`ok    ${name}`); }
  catch (err) { failed++; console.log(`FAIL  ${name}\n      ${String(err.stack || err).split('\n').slice(0, 6).join('\n      ')}`); }
}

// A minimal .torrent file: only the "name" field matters to the stand-in.
const torrentFile = name => Buffer.from(`d4:infod6:lengthi1048576e4:name${name.length}:${name}12:piece lengthi16384eee`, 'latin1');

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
  const snack = page => page.textContent('#snackbar');
  const totals = page => page.textContent('#dl-totals');
  const rowOf = (page, id) => page.locator(`#dl-list .dl-row[data-id="${id}"]`);
  const stateOf = (page, id) => page.getAttribute(`#dl-list .dl-row[data-id="${id}"]`, 'data-state');
  const waitState = (page, id, state) => page.waitForFunction(([i, s]) =>
    document.querySelector(`#dl-list .dl-row[data-id="${i}"]`)?.dataset.state === s, [String(id), state]);
  const names = page => page.$$eval('#dl-list .dl-row .dl-name', els => els.map(e => e.textContent));
  const dialogClosed = page => page.waitForFunction(() => !document.querySelector('dialog.request-dialog[open]'));

  const p = await newPage(BASE + '#/downloads');

  await step('Downloads is in the menu and lists every torrent, unfinished first', async () => {
    await p.waitForSelector('#dl-list .dl-row');
    await p.waitForFunction(() => /free/.test(document.querySelector('#dl-totals').textContent));
    assert.equal(await p.isVisible('[data-nav="downloads"]'), true);
    assert.equal(await p.getAttribute('[data-nav="downloads"]', 'aria-current'), 'page');
    assert.match(await p.textContent('#view .kicker'), /Reception · Transmission 4\.1\.0/);
    assert.deepEqual(await names(p), ['Big Buck Bunny (2008) 1080p', 'Debian 13 netinst amd64', 'Sintel (2010) 4K',
      'Tears of Steel (2012) 1080p', 'Night of the Living Dead (1968)']);
    const t = await totals(p);
    assert.match(t, /^5 downloads · ↓ /);
    assert.match(t, /1\.4 TB free/);
    assert.equal(await stateOf(p, 1), 'down');
    assert.equal(await rowOf(p, 1).locator('.dl-state').textContent(), 'Downloading');
    assert.match(await rowOf(p, 1).locator('.dl-meta').textContent(), /of 690 MB · .*\/s · .* left · 23 peers/);
    assert.equal(await stateOf(p, 3), 'seed');
    assert.equal(await rowOf(p, 3).locator('.dl-state').textContent(), 'Done · sharing');
    assert.equal(await rowOf(p, 3).locator('.dl-pct').textContent(), '100%');
    assert.equal(await stateOf(p, 4), 'paused');
    assert.equal(await stateOf(p, 5), 'queued');
    assert.equal(await rowOf(p, 5).locator('.dl-state').textContent(), 'Waiting');
    await p.screenshot({ path: shot('list'), fullPage: true });
  });

  // Clicks a filter chip and waits for the page drawn for it: the old list stays until the new
  // page has asked Transmission, so the address and the row count alone can still be the old one's.
  const pick = async (page, href, n) => {
    const chip = `#view a.chip[href="${href}"]`;
    await page.click(chip);
    await page.waitForFunction(([c, k]) => document.querySelector(c)?.getAttribute('aria-current') === 'true'
      && document.querySelectorAll('#dl-list .dl-row').length === k, [chip, n]);
  };

  await step('filters: Downloading, Done, and Paused', async () => {
    await pick(p, '#/downloads?show=active', 3);
    assert.deepEqual((await names(p)).sort(), ['Big Buck Bunny (2008) 1080p', 'Debian 13 netinst amd64', 'Tears of Steel (2012) 1080p']);
    await pick(p, '#/downloads?show=done', 1);
    assert.deepEqual(await names(p), ['Night of the Living Dead (1968)']);
    await pick(p, '#/downloads?show=paused', 1);
    assert.deepEqual(await names(p), ['Sintel (2010) 4K']);
    await pick(p, '#/downloads', 5);
  });

  await step('pause and resume one download', async () => {
    const toggle = rowOf(p, 1).locator('[data-act="toggle"]');
    assert.equal(await toggle.getAttribute('aria-label'), 'Pause Big Buck Bunny (2008) 1080p');
    await toggle.click();
    await waitState(p, 1, 'paused');
    assert.equal(await toggle.getAttribute('aria-label'), 'Resume Big Buck Bunny (2008) 1080p');
    await toggle.click();
    await waitState(p, 1, 'down');
  });

  await step('ask for more peers, and move a waiting download to the front', async () => {
    assert.equal(await rowOf(p, 4).locator('[data-act="peers"]').isHidden(), true, 'not for a paused download');
    await rowOf(p, 2).locator('[data-act="peers"]').click();
    await p.waitForFunction(() => /Asked the trackers for more peers for Debian 13 netinst amd64\./.test(document.querySelector('#snackbar').textContent));
    const top = rowOf(p, 5).locator('[data-act="top"]');
    assert.equal(await top.isVisible(), true, 'only waiting downloads can jump the queue');
    assert.equal(await rowOf(p, 1).locator('[data-act="top"]').isHidden(), true);
    await top.click();
    await waitState(p, 5, 'down');
    assert.match(await snack(p), /Tears of Steel \(2012\) 1080p downloads next\./);
  });

  await step('quiet mode slows downloads and says so', async () => {
    await p.click('[data-quiet]');
    await p.waitForFunction(() => document.querySelector('[data-quiet]').getAttribute('aria-pressed') === 'true');
    assert.match(await snack(p), /Quiet mode on: downloads limited to 2000 KB\/s\./);
    await p.waitForFunction(() => /quiet mode \(2000 KB\/s\)/.test(document.querySelector('#dl-totals').textContent));
    await p.click('[data-quiet]');
    await p.waitForFunction(() => document.querySelector('[data-quiet]').getAttribute('aria-pressed') === 'false');
    assert.match(await snack(p), /Quiet mode off\./);
  });

  await step('Add: it explains what it needs, then adds a magnet link', async () => {
    await p.click('[data-add]');
    await p.waitForSelector('dialog.request-dialog[open] textarea[name=links]');
    assert.equal(await p.textContent('dialog[open] h2'), 'Add a download');
    await p.click('dialog[open] [value=add]');
    assert.equal(await p.textContent('dialog[open] .error-text'), 'Paste a magnet link or pick a .torrent file.');
    await p.fill('dialog[open] textarea[name=links]', 'hello');
    await p.click('dialog[open] [value=add]');
    assert.match(await p.textContent('dialog[open] .error-text'), /doesn't look like a magnet link or a web address: hello/);
    await p.fill('dialog[open] textarea[name=links]', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Cosmos+Laundromat+(2015)');
    await p.click('dialog[open] [value=add]');
    await dialogClosed(p);
    assert.match(await snack(p), /Added Cosmos Laundromat \(2015\)\./);
    const added = p.locator('#dl-list .dl-row', { hasText: 'Cosmos Laundromat (2015)' });
    await added.waitFor();
    assert.equal(await added.getAttribute('data-state'), 'meta', 'a magnet link first fetches the file list');
    assert.equal(await added.locator('.dl-meta').textContent(), 'Asking peers for the file list');
    await p.waitForFunction(() => [...document.querySelectorAll('#dl-list .dl-row')]
      .some(r => /Cosmos Laundromat/.test(r.textContent) && r.dataset.state === 'down'), null, { timeout: 10000 });
    assert.match(await totals(p), /^6 downloads/);
  });

  await step('Add: the same link again is already in the list', async () => {
    await p.click('[data-add]');
    await p.waitForSelector('dialog.request-dialog[open] textarea[name=links]');
    await p.fill('dialog[open] textarea[name=links]', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Cosmos+Laundromat+(2015)');
    await p.click('dialog[open] [value=add]');
    await dialogClosed(p);
    assert.match(await snack(p), /Cosmos Laundromat \(2015\) is already in the list\./);
    assert.equal(await p.locator('#dl-list .dl-row', { hasText: 'Cosmos Laundromat (2015)' }).count(), 1);
  });

  await step('Add: a .torrent file', async () => {
    await p.click('[data-add]');
    await p.waitForSelector('dialog.request-dialog[open] input[name=files]');
    await p.setInputFiles('dialog[open] input[name=files]', { name: 'elephants-dream.torrent', mimeType: 'application/x-bittorrent', buffer: torrentFile('Elephants Dream') });
    await p.click('dialog[open] [value=add]');
    await dialogClosed(p);
    assert.match(await snack(p), /Added Elephants Dream\./);
    await p.locator('#dl-list .dl-row', { hasText: 'Elephants Dream' }).waitFor();
  });

  await step('Remove asks first, then the download is gone', async () => {
    const row = p.locator('#dl-list .dl-row', { hasText: 'Elephants Dream' });
    await row.locator('[data-act="remove"]').click();
    await p.waitForSelector('dialog.request-dialog[open] .dl-remove-name');
    assert.equal(await p.textContent('dialog[open] h2'), 'Remove this download?');
    assert.equal(await p.textContent('dialog[open] .dl-remove-name'), 'Elephants Dream');
    // Two buttons say what happens to the files; for a part-done download the first one gives
    // its space back, and for a finished one it keeps the files.
    assert.deepEqual(await p.$$eval('dialog[open] .actions button[type=submit]', bs => bs.map(b => [b.value, b.textContent.trim(), b.classList.contains('btn-filled')])),
      [['delete', 'Remove and delete files', true], ['keep', 'Remove, keep files', false]]);
    await p.click('dialog[open] [value=keep]');
    await dialogClosed(p);
    await p.waitForFunction(() => ![...document.querySelectorAll('#dl-list .dl-row')].some(r => /Elephants Dream/.test(r.textContent)));
  });

  await step('Limits: checks what is typed, saves a download limit and quiet hours', async () => {
    await p.click('[data-limits]');
    await p.waitForSelector('dialog.request-dialog[open].dl-limits, dialog.request-dialog[open] .dl-limits');
    assert.equal(await p.textContent('dialog[open] h2'), 'Speed and peers');
    assert.equal(await p.isChecked('dialog[open] [name=upOn]'), true, 'as Transmission has it');
    assert.equal(await p.inputValue('dialog[open] [name=up]'), '500');
    await p.fill('dialog[open] [name=ratio]', '0');
    await p.click('dialog[open] [value=save]');
    assert.match(await p.textContent('dialog[open] .error-text'), /Share until needs a number above 0/);
    await p.fill('dialog[open] [name=ratio]', '2');
    await p.check('dialog[open] [name=downOn]');
    await p.fill('dialog[open] [name=down]', '3000');
    await p.check('dialog[open] [name=schedOn]');
    await p.fill('dialog[open] [name=schedBegin]', '22:00');
    await p.fill('dialog[open] [name=schedEnd]', '06:00');
    await p.click('dialog[open] [value=save]');
    await dialogClosed(p);
    assert.match(await snack(p), /Limits saved\./);
    await p.waitForFunction(() => /limit 3000 KB\/s/.test(document.querySelector('#dl-totals').textContent));
    assert.match(await totals(p), /quiet hours 22:00–06:00, every day/);
  });

  await step('Limits: Remove all limits clears them, quiet hours included', async () => {
    await p.click('[data-limits]');
    await p.waitForSelector('dialog.request-dialog[open] [name=downOn]');
    assert.equal(await p.isChecked('dialog[open] [name=downOn]'), true, 'the saved limit is shown');
    assert.equal(await p.inputValue('dialog[open] [name=down]'), '3000');
    await p.click('dialog[open] [value=unlimit]');
    await dialogClosed(p);
    assert.match(await snack(p), /All speed limits removed, quiet mode included\./);
    await p.waitForFunction(() => !/limit \d+ KB\/s|quiet hours/.test(document.querySelector('#dl-totals').textContent));
  });

  await step('Pause all and Resume all', async () => {
    await p.click('[data-all="stop"]');
    await p.waitForFunction(() => [...document.querySelectorAll('#dl-list .dl-row')].every(r => ['paused', 'done'].includes(r.dataset.state)));
    assert.equal(await stateOf(p, 3), 'done', 'a finished download reads as Done when stopped');
    await p.click('[data-all="start"]');
    await p.waitForFunction(() => [...document.querySelectorAll('#dl-list .dl-row')].every(r => !['paused', 'done'].includes(r.dataset.state)));
    assert.equal(await stateOf(p, 3), 'seed');
  });

  await step('the home page shows what is downloading', async () => {
    await p.click('[data-nav="home"]');
    await p.waitForSelector('#view a.dl-strip[href="#/downloads"]');
    assert.match(await p.textContent('#view a.dl-strip'), /\d+ downloading · \d+%/);
  });
  await p.context().close();

  await step('phone: the list without sideways scroll', async () => {
    const m = await newPage(BASE + '#/downloads', { viewport: { width: 380, height: 760 }, tag: 'phone' });
    await m.waitForSelector('#dl-list .dl-row');
    assert.equal(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await m.screenshot({ path: shot('phone'), fullPage: true });
    await m.context().close();
  });

  await step('no script errors on any page', async () => { assert.deepEqual(problems, []); });

  await browser.close();
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
