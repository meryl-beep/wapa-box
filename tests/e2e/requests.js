// End-to-end check of the Requests page against the offline preview (preview/mock.js stands in for
// Jellyseerr): the list with each request's state, filters, approving and retrying, Discover and its
// search, requesting a show's seasons, a show page's "Request more seasons", and linking Jellyseerr
// (web/js/requests.js).
// Usage: node tests/e2e/requests.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const shot = name => path.join(os.tmpdir(), `requests-${name}.png`);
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
  const snack = page => page.textContent('#snackbar');
  const settled = page => page.waitForFunction(() => !document.body.classList.contains('busy'));
  // Goes to an address in the app and waits for the page to finish loading.
  const go = async (page, hash, selector) => {
    await page.evaluate(h => { location.hash = h; }, hash);
    await page.waitForFunction(h => location.hash === h, hash);
    if (selector) await page.waitForSelector(selector);
    await settled(page);
  };
  const row = (page, title) => page.locator('#requests .request-row', { hasText: title });
  const rowCount = (page, n) => page.waitForFunction(k => document.querySelectorAll('#requests .request-row').length === k, n);

  const p = await newPage(BASE + '#/requests');

  await step('Requests is in the menu and lists every request with its state', async () => {
    await p.waitForSelector('#requests .request-row');
    await settled(p);
    assert.equal(await p.isVisible('[data-nav="requests"]'), true);
    assert.equal(await p.getAttribute('[data-nav="requests"]', 'aria-current'), 'page');
    assert.match(await p.textContent('#view .kicker'), /Requisitions · 4 on file/);
    assert.equal(await p.locator('#requests .request-row').count(), 4);

    const iron = row(p, 'Iron Lullaby');
    assert.equal(await iron.locator('.status-tag').textContent(), 'Pending approval');
    assert.match(await iron.locator('.meta').textContent(), /^Movie · by Ines · /);
    assert.equal(await iron.locator('[data-act="approve"]').count(), 1, 'an admin can approve');
    assert.equal(await iron.locator('[data-act="decline"]').count(), 1, 'or decline');

    const penumbra = row(p, 'Penumbra Station');
    // Season 2 was asked for and has only just started in Sonarr's queue: "Partly available" is
    // only said once nothing of what was asked for is still downloading.
    assert.equal(await penumbra.locator('.status-tag').textContent(), 'Downloading 1%');
    assert.match(await penumbra.locator('.meta').textContent(), /^Show · Season 2 · by Test User · /);

    const cold = row(p, 'Cold Signal');
    assert.equal(await cold.locator('.status-tag').textContent(), 'Failed');
    assert.equal(await cold.locator('[data-act="retry"]').count(), 1);

    const night = row(p, 'The Long Night');
    assert.equal(await night.locator('.status-tag').textContent(), 'Available');
    assert.equal(await night.locator('a').getAttribute('href'), '#/search/The%20Long%20Night', 'available titles link to the library');
    assert.match(await p.locator('#view a[target=_blank]').textContent(), /Open Jellyseerr/);
    await p.screenshot({ path: shot('list'), fullPage: true });
  });

  // Clicks a filter chip and waits for the page drawn for it (the old list stays until the new
  // one is fetched, so the address alone doesn't say the list has changed).
  const pick = async (page, filter, n) => {
    const chip = `#view a.chip[href="#/requests?filter=${filter}"]`;
    await page.click(chip);
    await page.waitForSelector(`${chip}[aria-current="true"]`);
    await settled(page);
    await rowCount(page, n);
  };

  await step('filter chips narrow the list', async () => {
    await pick(p, 'pending', 1);
    assert.match(await p.textContent('#requests'), /Iron Lullaby/);
    await pick(p, 'failed', 1);
    assert.match(await p.textContent('#requests'), /Cold Signal/);
    await pick(p, 'available', 2);
    assert.match(await p.textContent('#requests'), /The Long Night/);
    assert.match(await p.textContent('#requests'), /Penumbra Station/);
  });

  await step('approving a pending request starts it', async () => {
    await go(p, '#/requests?filter=pending', '#requests .request-row');
    await p.click('#requests [data-act="approve"][data-id="1"]');
    await p.waitForFunction(() => /Nothing with this status/.test(document.querySelector('#view').textContent));
    assert.match(await snack(p), /Approved\. Searching now\./);
    await go(p, '#/requests', '#requests .request-row');
    assert.equal(await row(p, 'Iron Lullaby').locator('.status-tag').textContent(), 'Processing');
    assert.equal(await row(p, 'Iron Lullaby').locator('[data-act]:not([data-act="delete"])').count(), 0, 'nothing left to approve');
  });

  await step('retrying a failed request sends it again', async () => {
    await row(p, 'Cold Signal').locator('[data-act="retry"]').click();
    await p.waitForFunction(() => [...document.querySelectorAll('#requests .request-row')]
      .some(r => /Cold Signal/.test(r.textContent) && r.querySelector('.status-tag').textContent === 'Processing'));
    assert.match(await snack(p), /Sent again\./);
  });

  await step('Discover shows rows from Jellyseerr to request from', async () => {
    await p.click('#view a[role=tab][href="#/requests?view=discover"]');
    await p.waitForSelector('#req-rows .request-card');
    await settled(p);
    assert.equal(await p.getAttribute('#view a[role=tab][href="#/requests?view=discover"]', 'aria-current'), 'true');
    const heads = await p.$$eval('#req-rows h2', hs => hs.map(h => h.querySelector('span').textContent));
    assert.deepEqual(heads, ['Trending', 'Anime', 'Coming soon · Movies', 'Coming soon · Shows']);
    assert.equal(await p.locator('#req-rows [data-request="tv:9011"]').count() >= 1, true, 'Starfall Courier, trending and anime');
    assert.equal(await p.locator('#req-rows [data-request="movie:9014"]').count(), 1, 'Tidewater, coming soon');
    const lantern = p.locator('#req-rows [data-request="tv:9013"] .status-tag');
    assert.equal(await lantern.isVisible(), true);
    assert.equal(await lantern.textContent(), 'Available', 'titles already there are marked');
    await p.screenshot({ path: shot('discover'), fullPage: true });
  });

  await step('rows have mouse arrows: on hover, hidden at the end the row is at, › moves it along', async () => {
    assert.equal(await p.locator('#req-rows .row-wrap > .carousel').count(), 4, "each of Discover's rows is wrapped");
    assert.equal(await p.locator('#req-rows .row-wrap > .row-arrow').count(), 8);
    // Home's Favorites row is longer than the window; Discover's sample rows all fit.
    const h = await newPage(BASE + '#/', { tag: 'rows' });
    await h.waitForSelector('#view .row-wrap .card');
    await settled(h);
    const fav = h.locator('#view section', { has: h.locator('h2', { hasText: 'Favorites' }) }).locator('.row-wrap');
    await fav.scrollIntoViewIfNeeded();
    await fav.locator('.carousel').hover();
    const state = () => fav.evaluate(w => ({
      left: w.querySelector('.carousel').scrollLeft,
      prev: getComputedStyle(w.querySelector('.row-prev')).pointerEvents,
      next: getComputedStyle(w.querySelector('.row-next')).pointerEvents,
    }));
    const before = await state();
    assert.equal(before.prev, 'none', 'no ‹ at the start');
    assert.equal(before.next, 'auto', '› shows');
    await fav.locator('.row-next').click();
    await h.waitForFunction(() => {
      const w = [...document.querySelectorAll('#view section')].find(s => /Favorites/.test(s.querySelector('h2')?.textContent || ''));
      return w.querySelector('.carousel').scrollLeft > 100 && !w.querySelector('.row-wrap').hasAttribute('data-at-start');
    });
    assert.equal((await state()).prev, 'auto', '‹ shows once the row has moved');
    await h.context().close();
  });

  await step('Discover search: results replace the rows, and the address keeps the search', async () => {
    await p.fill('#req-search [name=q]', 'lighthouse');
    await p.waitForSelector('#req-results .request-card');
    assert.equal(await p.isHidden('#req-rows'), true);
    assert.equal(await p.evaluate(() => location.hash), '#/requests?view=discover&q=lighthouse');
    assert.match(await p.textContent('#req-results h2'), /Results for “lighthouse” · 1/);
    assert.deepEqual(await p.$$eval('#req-results [data-request]', bs => bs.map(b => b.dataset.request)), ['tv:9005']);
  });

  await step('requesting a show: pick seasons, at least one', async () => {
    await p.click('#req-results [data-request="tv:9005"]');
    await p.waitForSelector('dialog.request-dialog[open] .seasons');
    assert.equal(await p.textContent('dialog[open] h2'), 'Lighthouse Protocol');
    const boxes = p.locator('dialog[open] .seasons input');
    assert.equal(await boxes.count(), 2);
    for (let k = 0; k < 2; k++) {
      assert.equal(await boxes.nth(k).isChecked(), true, 'every season starts picked');
      await boxes.nth(k).uncheck();
    }
    await p.click('dialog[open] [value=request]');
    assert.equal(await p.textContent('dialog[open] .error-text'), 'Pick at least one season.');
    await p.check('dialog[open] .seasons input[value="1"]');
    await p.click('dialog[open] [value=request]');
    await p.waitForFunction(() => !document.querySelector('dialog.request-dialog[open]'));
    assert.match(await snack(p), /Lighthouse Protocol: approved, searching now\./);
    assert.equal(await p.textContent('#req-results [data-request="tv:9005"] .status-tag'), 'Processing');
  });

  await step('the new request is on My requests, with its season', async () => {
    await p.click('#view a[role=tab][href="#/requests"]');
    await p.waitForFunction(() => location.hash === '#/requests');
    await rowCount(p, 5);
    assert.match(await p.textContent('#view .kicker'), /5 on file/);
    const light = row(p, 'Lighthouse Protocol');
    assert.match(await light.locator('.meta').textContent(), /^Show · Season 1 · by Test User · /);
    assert.equal(await light.locator('.status-tag').textContent(), 'Processing');
  });

  await step('typing on My requests switches to Discover with the search', async () => {
    await p.fill('#req-search [name=q]', 'drowned');
    await p.waitForFunction(() => location.hash === '#/requests?view=discover&q=drowned');
    await p.waitForSelector('#req-results .request-card');
    assert.match(await p.textContent('#req-results'), /The Drowned Archive/);
  });

  await step("a show's page offers to request its missing seasons", async () => {
    await go(p, '#/item/s1', '[data-seerr-title]');
    assert.match(await p.textContent('[data-seerr-title]'), /Request 1 more season\s*$/);
    await p.click('[data-seerr-title]');
    await p.waitForSelector('dialog.request-dialog[open] .seasons');
    const seasons = await p.$$eval('dialog[open] .season', ls => ls.map(l => ({
      n: l.querySelector('input').value, disabled: l.querySelector('input').disabled, label: l.querySelector('.support').textContent,
    })));
    assert.deepEqual(seasons, [
      { n: '1', disabled: true, label: 'Available' },
      { n: '2', disabled: true, label: 'Available' },
      { n: '3', disabled: false, label: '8 episodes' },
    ]);
    await p.click('dialog[open] [value=close]');
  });

  await step('unlinked: the page asks to link, turns down a wrong password, then links', async () => {
    await p.evaluate(() => seerrSignOut());
    await p.waitForTimeout(600);   // the sign-out reaches Jellyseerr
    await p.evaluate(() => { seerrState = null; });
    await go(p, '#/requests', '.link-form');
    assert.equal(await p.inputValue('.link-form [name=user]'), 'Test User');
    await p.fill('.link-form [name=pw]', 'wrong');
    await p.click('.link-form [type=submit]');
    await p.waitForFunction(() => /turned that down/.test(document.querySelector('.link-form .error-text').textContent));
    await p.fill('.link-form [name=pw]', 'the right one');
    await p.click('.link-form [type=submit]');
    await p.waitForSelector('#requests .request-row');
    assert.equal(await p.locator('.link-form').count(), 0);
  });
  await p.context().close();

  await step('phone: the list without sideways scroll', async () => {
    const m = await newPage(BASE + '#/requests', { viewport: { width: 380, height: 760 }, tag: 'phone' });
    await m.waitForSelector('#requests .request-row');
    assert.equal(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await m.context().close();
  });

  await step('no script errors on any page', async () => { assert.deepEqual(problems, []); });

  await browser.close();
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
