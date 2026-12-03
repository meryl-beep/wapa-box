// End-to-end check of Search against the offline preview: library results ranked from the local
// index (typos, acronyms, filters, chips, recent searches), and the "Not in your library" section
// from Jellyseerr, where requesting a title changes its state (web/js/search.js, web/js/requests.js).
// Usage: node tests/e2e/search.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const shot = name => path.join(os.tmpdir(), `search-${name}.png`);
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
    // Nothing off this machine (web fonts, TMDB posters), so the run doesn't depend on the network.
    await context.route(u => !u.host.startsWith('127.0.0.1'), r => r.abort());
    const page = await context.newPage();
    page.on('pageerror', e => problems.push(`${tag}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_FAILED/.test(m.text())) problems.push(`${tag}: ${m.text()}`); });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  };
  const box = '#search [name=q]';
  // Waits until the results for a query have drawn: the headline shows it and nothing is loading.
  const shown = (page, headline) => page.waitForFunction(h =>
    document.querySelector('#results h1')?.textContent === h && !document.body.classList.contains('busy'), headline);
  const snack = page => page.textContent('#snackbar');

  const p = await newPage(BASE + '#/search');

  await step('the Search page opens on its home: genres, filter tips, and the box focused', async () => {
    await p.waitForSelector('#results .tips');
    assert.equal(await p.textContent('#results h1'), 'Search');
    assert.ok(await p.locator('#results [data-q^="genre:"]').count() >= 4, 'genre chips from the library');
    assert.equal(await p.locator('#results .tip').count(), 5, 'five filter tips');
    await p.waitForFunction(() => document.activeElement?.matches('#search [name=q]'));
    assert.equal(await p.getAttribute('[data-nav="search"]', 'aria-current'), 'page');
  });

  await step('typing searches as you go, with the best hit large on top', async () => {
    await p.fill(box, 'signal');
    await shown(p, '“signal”');
    assert.equal(await p.evaluate(() => location.hash), '#/search/signal');
    const top = p.locator('#results .top-match');
    assert.equal(await top.getAttribute('href'), '#/item/m9');
    assert.match(await top.textContent(), /Top match/);
    assert.match(await top.textContent(), /Signal Lost/);
    assert.equal(await top.locator('mark').first().textContent(), 'Signal', 'the matching word is marked');
    assert.match(await p.textContent('#results .kicker'), /^\/\/ Query · \d+ match(es)?$/);
  });

  await step('"Not in your library" lists the Jellyseerr titles that are missing', async () => {
    await p.waitForSelector('#request-slot .request-card');
    assert.match(await p.textContent('#request-slot h2'), /Not in your library · 2/);
    const keys = await p.$$eval('#request-slot [data-request]', bs => bs.map(b => b.dataset.request).sort());
    assert.deepEqual(keys, ['movie:9004', 'movie:9006']);
    const card = p.locator('[data-request="movie:9004"]');
    assert.match(await card.textContent(), /Signal to Noise/);
    assert.match(await card.textContent(), /2018 · Movie/);
    assert.equal(await card.locator('.status-tag').isHidden(), true, 'not requested yet, so no tag');
    await p.screenshot({ path: shot('results'), fullPage: true });
  });

  await step('requesting a title: the dialog asks, then the card says Processing', async () => {
    await p.click('[data-request="movie:9004"]');
    await p.waitForSelector('dialog.request-dialog[open]');
    assert.equal(await p.textContent('dialog[open] h2'), 'Signal to Noise');
    assert.match(await p.textContent('dialog[open] .support'), /2018 · Movie · ★ 6\.9/);
    await p.click('dialog[open] [value=request]');
    await p.waitForFunction(() => !document.querySelector('dialog.request-dialog[open]'));
    const tag = p.locator('[data-request="movie:9004"] .status-tag');
    assert.equal(await tag.isVisible(), true);
    assert.equal(await tag.textContent(), 'Processing');
    assert.match(await snack(p), /Signal to Noise: approved, searching now\./);
    const sent = await p.evaluate(async () => (await seerr('/request?filter=all')).results.filter(r => r.media.tmdbId === 9004).length);
    assert.equal(sent, 1, 'Jellyseerr has the request');
  });

  await step('a title already requested has no Request button', async () => {
    await p.click('[data-request="movie:9004"]');
    await p.waitForSelector('dialog.request-dialog[open]');
    assert.equal(await p.locator('dialog[open] [value=request]').count(), 0);
    assert.match(await p.textContent('dialog[open] .request-text'), /Processing/);
    await p.click('dialog[open] [value=close]');
    await p.waitForFunction(() => !document.querySelector('dialog.request-dialog[open]'));
  });

  await step('type chips: Movies narrows the search, and People leaves out requests', async () => {
    await p.click('#results [data-type="movie"]');
    await p.waitForFunction(() => document.querySelector('#results [data-type="movie"]')?.getAttribute('aria-pressed') === 'true');
    assert.equal(await p.inputValue(box), 'signal type:movie');
    assert.equal(await p.evaluate(() => decodeURIComponent(location.hash)), '#/search/signal type:movie');
    await p.click('#results [data-type="person"]');
    await p.waitForFunction(() => document.querySelector('#results [data-type="person"]')?.getAttribute('aria-pressed') === 'true'
      && !document.body.classList.contains('busy'));
    assert.equal(await p.inputValue(box), 'signal type:person', 'one type at a time');
    assert.match(await p.textContent('#results'), /Nothing in your library matches/);
    assert.equal(await p.locator('#request-slot').count(), 0, 'people are never requested');
    await p.click('#results [data-type=""]');
    await p.waitForFunction(() => document.querySelector('#search [name=q]').value === 'signal');
  });

  await step('spelling mistakes and acronyms still find titles', async () => {
    await p.fill(box, 'signl lost');
    await shown(p, '“signl lost”');
    assert.match(await p.textContent('#results .notice'), /No exact match\. Showing the closest titles\./);
    assert.match(await p.textContent('#results'), /Signal Lost/);
    await p.fill(box, 'tlk');
    await shown(p, '“tlk”');
    assert.match(await p.textContent('#results'), /The Lighthouse Keeper/, 'tlk spells The Lighthouse Keeper');
  });

  await step('filters: a year range, a genre chip, and words it does not understand', async () => {
    await p.fill(box, 'year:1980-1989');
    await shown(p, 'Filtered');
    assert.equal(await p.textContent('#results .filter-line'), '1980–1989');
    const years = await p.$$eval('#results .grid .card .support', els => els.map(e => e.textContent.trim()));
    assert.ok(years.length >= 3, 'some 1980s titles');
    assert.ok(years.every(y => /^198\d$/.test(y)), `only the 1980s: ${years.join(', ')}`);
    assert.equal(await p.locator('#request-slot').count(), 0, 'no requests without words to search for');
    await p.fill(box, 'year:abc lost');
    await shown(p, '“lost”');
    assert.match(await p.textContent('#results .error-text'), /Not understood: year:abc/);
    await p.fill(box, '');
    await p.waitForSelector('#results [data-q="genre:Horror"]');
    await p.click('#results [data-q="genre:Horror"]');
    await shown(p, 'Filtered');
    assert.equal(await p.inputValue(box), 'genre:Horror');
    assert.match(await p.textContent('#results .filter-line'), /horror/);
    assert.match(await p.textContent('#results'), /Beneath the Ice/);
  });

  await step('a title Jellyseerr already has in the library is not offered', async () => {
    await p.fill(box, 'long night');
    await shown(p, '“long night”');
    await p.waitForTimeout(1500);   // Jellyseerr's answer comes after the library results
    assert.equal(await p.locator('[data-request="movie:9007"]').count(), 0);
    assert.match(await p.textContent('#results'), /The Long Night/, 'it is in the library results');
  });

  await step('nothing found says so', async () => {
    await p.fill(box, 'zzqqxx');
    await shown(p, '“zzqqxx”');
    assert.match(await p.textContent('#results'), /Nothing in your library matches/);
  });

  await step('Enter saves a search to Recent; its chip runs it again; Clear empties Recent', async () => {
    await p.fill(box, 'signal');
    await shown(p, '“signal”');
    await p.press(box, 'Enter');
    await p.fill(box, '');
    await p.waitForSelector('#results [data-q="signal"]');
    assert.match(await p.textContent('#results'), /Recent/);
    await p.click('#results [data-q="signal"]');
    await shown(p, '“signal”');
    assert.equal(await p.inputValue(box), 'signal');
    await p.fill(box, '');
    await p.waitForSelector('#results [data-clear-recent]');
    await p.click('#results [data-clear-recent]');
    await p.waitForFunction(() => document.querySelector('#results .tips') && !document.querySelector('#results [data-clear-recent]'));
    assert.equal(await p.locator('#results [data-q="signal"]').count(), 0);
  });

  await step('a result opens its title page', async () => {
    await p.fill(box, 'signal');
    await shown(p, '“signal”');
    await p.click('#results .top-match');
    await p.waitForFunction(() => location.hash === '#/item/m9' && document.querySelector('#view h1')?.textContent === 'Signal Lost');
  });

  await step('"/" focuses the search box from another page', async () => {
    await p.evaluate(() => { document.activeElement?.blur(); });
    await p.keyboard.press('/');
    // On a narrow window the top bar's box is hidden and "/" opens the Search page, which focuses it too.
    await p.waitForFunction(() => document.activeElement?.matches('#search [name=q]'));
    await p.keyboard.press('Escape');
  });

  await step('without Jellyseerr linked, Search offers to link it', async () => {
    await p.evaluate(() => seerrSignOut());
    await p.waitForTimeout(600);   // the sign-out reaches Jellyseerr
    await p.evaluate(() => { seerrState = null; location.hash = '#/search/cold'; });
    await p.waitForSelector('#request-slot .notice a[href="#/requests"]');
    assert.match(await p.textContent('#request-slot'), /Link Jellyseerr/);
    assert.equal(await p.locator('#request-slot .request-card').count(), 0);
  });
  await p.context().close();

  await step('phone: results without sideways scroll', async () => {
    const m = await newPage(BASE + '#/search/signal', { viewport: { width: 380, height: 760 }, tag: 'phone' });
    await m.waitForSelector('#request-slot .request-card');
    assert.equal(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await m.screenshot({ path: shot('phone'), fullPage: true });
    await m.context().close();
  });

  await step('no script errors on any page', async () => { assert.deepEqual(problems, []); });

  await browser.close();
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
