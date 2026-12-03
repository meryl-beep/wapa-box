// End-to-end check of TV mode against the offline preview: ?tv turns it on and it stays on, arrow
// keys reach the top bar, the menu, the page, and a title's Play button, OK opens and Back
// (Backspace) returns, dialogs keep focus, backInPage() (the Android app's Back) closes what's open,
// the pointer hides, links to other sites stay put, and Settings turns it off (web/js/remote.js,
// theme.js). Text boxes and dropdowns: tv-typing.js.
// Usage: node tests/e2e/tv-mode.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const shot = name => path.join(os.tmpdir(), `tv-mode-${name}.png`);
const results = [];
let failed = 0;

async function step(name, fn) {
  try { await fn(); results.push(`ok    ${name}`); console.log(`ok    ${name}`); }
  catch (err) { failed++; console.log(`FAIL  ${name}\n      ${String(err.stack || err).split('\n').slice(0, 6).join('\n      ')}`); }
}

(async () => {
  const browser = await chromium.launch();
  const problems = [];
  const newPage = async (url, { viewport = { width: 1920, height: 1080 }, tag = 'page' } = {}) => {
    const context = await browser.newContext({ viewport });
    await context.route(u => !u.host.startsWith('127.0.0.1'), r => r.abort());
    const page = await context.newPage();
    page.on('pageerror', e => problems.push(`${tag}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_FAILED/.test(m.text())) problems.push(`${tag}: ${m.text()}`); });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  };
  // Press a key up to n times until the focused element matches the test.
  const pressUntil = async (page, key, test, n = 25) => {
    for (let k = 0; k < n; k++) {
      await page.keyboard.press(key);
      if (await page.evaluate(test)) return true;
    }
    return false;
  };
  const loaded = (page, hash, selector) => page.waitForFunction(([h, s]) =>
    location.hash === h && document.querySelector(s) && !document.body.classList.contains('busy'), [hash, selector]);
  const focused = page => page.evaluate(() => {
    const el = document.activeElement;
    return { tag: el.tagName.toLowerCase(), nav: el.dataset.nav || '', inView: !!el.closest('#view'), inHeader: !!el.closest('header'), href: el.getAttribute('href') || '' };
  });

  const p = await newPage(BASE + '?tv#/');

  await step('?tv turns TV mode on, and it stays on without it', async () => {
    await loaded(p, '#/', '#view .card');
    assert.equal(await p.getAttribute('html', 'data-tv'), 'on');
    assert.equal(await p.evaluate(() => localStorage.getItem('tvMode')), 'on');
    await p.goto(BASE + '#/', { waitUntil: 'domcontentloaded' });
    assert.equal(await p.getAttribute('html', 'data-tv'), 'on', 'remembered in this browser');
    await loaded(p, '#/', '#view .card');
    assert.ok(await p.locator('#view .row-wrap > .row-arrow').count() > 0, 'the rows have their mouse arrows');
    assert.equal(await p.$$eval('#view .row-arrow', as => as.every(a => getComputedStyle(a).display === 'none')), true,
      'but not on the TV, where the remote moves along a row');
  });

  await step('the first arrow picks something; arrows reach the top bar and the whole menu', async () => {
    await p.evaluate(() => document.activeElement?.blur());
    await p.keyboard.press('ArrowDown');
    assert.notEqual((await focused(p)).tag, 'body', 'an arrow from nothing lands on the page');
    assert.equal(await pressUntil(p, 'ArrowUp', () => !!document.activeElement.closest('header')), true, 'Up reaches the top bar');
    // Down from the top bar lands in the menu or the page; Left from the page reaches the menu.
    const inNav = () => !!document.activeElement.dataset.nav;
    assert.equal(await pressUntil(p, 'ArrowDown', inNav, 3) || await pressUntil(p, 'ArrowLeft', inNav, 12), true, 'arrows reach the menu');
    await p.focus('[data-nav="home"]');
    const seen = new Set([(await focused(p)).nav]);
    for (let k = 0; k < 12; k++) {
      await p.keyboard.press('ArrowDown');
      const f = await focused(p);
      if (!f.nav) break;
      seen.add(f.nav);
    }
    for (const want of ['movies', 'shows', 'search', 'settings']) assert.ok(seen.has(want), `the menu's ${want} item (saw ${[...seen].join(', ')})`);
  });

  await step('a strong outline shows what the remote has picked', async () => {
    await p.focus('[data-nav="home"]');
    await p.keyboard.press('ArrowDown');
    const ring = await p.evaluate(() => getComputedStyle(document.activeElement).outlineWidth);
    assert.equal(ring, '3px');
  });

  await step("Left and Right stay in a row at its ends, and don't drop to another row", async () => {
    // The row with the most cards; its first and last are marked so the page can check where focus went.
    const marked = await p.evaluate(() => {
      const row = [...document.querySelectorAll('#view .carousel')].sort((a, b) => b.querySelectorAll('a[href]').length - a.querySelectorAll('a[href]').length)[0];
      const cards = row ? [...row.querySelectorAll('a[href]')] : [];
      if (cards.length < 2) return false;
      row.dataset.testRow = '1';
      cards[0].dataset.testCard = 'first';
      cards.at(-1).dataset.testCard = 'last';
      return true;
    });
    assert.equal(marked, true, 'a row with two cards or more');
    await p.focus('[data-test-card="last"]');
    await p.keyboard.press('ArrowRight');
    assert.equal(await p.evaluate(() => document.activeElement.dataset.testCard), 'last', 'Right on the last card stays');
    await p.focus('[data-test-card="first"]');
    await p.keyboard.press('ArrowLeft');
    assert.equal(await p.evaluate(() => {
      const a = document.activeElement;
      return a.closest('[data-test-row]') ? 'row' : a.closest('.carousel') ? 'another row' : 'out';
    }) !== 'another row', true, 'Left on the first card never lands in another row');
  });

  await step('Right from the menu goes into the page, and OK opens a title', async () => {
    // From the lowest menu item, so Right meets the page's rows rather than the top bar.
    await p.focus('[data-nav="settings"]');
    assert.equal(await pressUntil(p, 'ArrowRight', () => !!document.activeElement.closest('#view'), 6), true, 'Right reaches the page');
    const poster = () => !!document.activeElement.closest('#view') && /^#\/item\//.test(document.activeElement.getAttribute('href') || '');
    assert.equal(await p.evaluate(poster) || await pressUntil(p, 'ArrowDown', poster, 15) || await pressUntil(p, 'ArrowUp', poster, 15), true, 'and a poster');
    const href = (await focused(p)).href;
    await p.keyboard.press('Enter');
    await loaded(p, href, '.hero-actions');
    await p.screenshot({ path: shot('title') });
  });

  await step("arrows reach a title's Play button", async () => {
    const play = () => !!document.activeElement.closest('.hero-actions') && /^#\/play\//.test(document.activeElement.getAttribute('href') || '');
    // From the page's Back button, at its top left: Play is below it, first in the row.
    await p.focus('#view [data-back]');
    const reached = await pressUntil(p, 'ArrowDown', play, 4) || await pressUntil(p, 'ArrowLeft', play, 4) || await pressUntil(p, 'ArrowUp', play, 10);
    assert.equal(reached, true);
  });

  await step('Back (Backspace) returns to the previous page', async () => {
    await p.keyboard.press('Backspace');
    await loaded(p, '#/', '#view .card');
  });

  await step('OK on a menu item opens its page', async () => {
    await p.focus('[data-nav="downloads"]');
    await p.keyboard.press('Enter');
    await loaded(p, '#/downloads', '#dl-list .dl-row');
  });

  await step('while a dialog is open, arrows stay in it and Back does not leave the page', async () => {
    await p.click('[data-add]');
    await p.waitForSelector('dialog[open] textarea[name=links]');
    for (let k = 0; k < 6; k++) {
      await p.keyboard.press(k % 2 ? 'ArrowUp' : 'ArrowDown');
      assert.equal(await p.evaluate(() => !!document.activeElement.closest('dialog[open]')), true, `arrow ${k + 1} stayed in the dialog`);
    }
    await p.focus('dialog[open] [value=close]');
    await p.keyboard.press('Backspace');
    assert.equal(await p.evaluate(() => location.hash), '#/downloads');
    await p.click('dialog[open] [value=close]');
    await p.waitForFunction(() => !document.querySelector('dialog[open]'));
  });

  await step("backInPage(), which the Android app's Back asks first, closes one thing at a time and says so", async () => {
    assert.equal(await p.evaluate(() => backInPage()), false, 'nothing open');
    assert.equal(await p.evaluate(() => location.hash), '#/downloads', 'and the page stays');
    await p.click('[data-add]');
    await p.waitForSelector('dialog[open] textarea[name=links]');
    await p.focus('dialog[open] textarea[name=links]');
    assert.equal(await p.evaluate(() => backInPage()), true, 'typing');
    assert.equal(await p.getAttribute('dialog[open] textarea[name=links]', 'data-remote'), 'parked', 'stops typing');
    assert.equal(await p.evaluate(() => backInPage()), true, 'a dialog');
    assert.equal(await p.evaluate(() => !!document.querySelector('dialog[open]')), false, 'closes it');
    await p.click('#bell');
    await p.waitForSelector('#bell-panel:not([hidden])');
    assert.equal(await p.evaluate(() => backInPage()), true, 'the bell');
    await p.waitForSelector('#bell-panel', { state: 'hidden' });
    assert.equal(await p.evaluate(() => location.hash), '#/downloads');
  });

  await step('the mouse pointer hides when the mouse rests, and comes back when it moves', async () => {
    await p.mouse.move(400, 400);
    await p.mouse.move(420, 420);
    assert.equal(await p.getAttribute('html', 'data-pointer'), null);
    await p.waitForFunction(() => document.documentElement.dataset.pointer === 'hidden', null, { timeout: 5000 });
    await p.mouse.move(440, 440);
    assert.equal(await p.getAttribute('html', 'data-pointer'), null);
  });

  await step('a link to another site stays put and says where it goes', async () => {
    await p.evaluate(() => { location.hash = '#/requests'; });
    await loaded(p, '#/requests', '#requests');
    let popups = 0;
    p.context().on('page', () => popups++);
    await p.click('#view a[target=_blank]');
    await p.waitForFunction(() => /not on the TV: 127\.0\.0\.1:5055/.test(document.querySelector('#snackbar').textContent));
    await p.waitForTimeout(300);
    assert.equal(popups, 0, 'no new tab');
    assert.equal(await p.evaluate(() => location.hash), '#/requests');
  });

  await step('Settings turns TV mode off; then arrows follow the arrow-key setting and Backspace is just a key', async () => {
    await p.evaluate(() => { location.hash = '#/settings'; });
    await loaded(p, '#/settings', '#view [data-tv-mode]');
    assert.equal(await p.getAttribute('[data-tv-mode]', 'aria-pressed'), 'true');
    await p.click('[data-tv-mode]');
    assert.equal(await p.getAttribute('html', 'data-tv'), 'off');
    assert.equal(await p.getAttribute('[data-tv-mode]', 'aria-pressed'), 'false');
    assert.equal(await p.evaluate(() => localStorage.getItem('tvMode')), null);
    await p.click('[data-pref="remoteNav"]');
    assert.equal(await p.evaluate(() => prefs().remoteNav), false);
    await p.focus('[data-nav="home"]');
    await p.keyboard.press('ArrowDown');
    assert.equal((await focused(p)).nav, 'home', 'arrows do nothing with both off');
    await p.keyboard.press('Backspace');
    await p.waitForTimeout(300);
    assert.equal(await p.evaluate(() => location.hash), '#/settings', 'Backspace does not go back');
  });

  await step('TV mode moves focus even with arrow-key navigation off', async () => {
    await p.click('[data-tv-mode]');
    assert.equal(await p.getAttribute('html', 'data-tv'), 'on');
    await p.focus('[data-nav="home"]');
    await p.keyboard.press('ArrowDown');
    assert.notEqual((await focused(p)).nav, 'home');
  });
  await p.context().close();

  await step('no script errors on any page', async () => { assert.deepEqual(problems, []); });

  await browser.close();
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
