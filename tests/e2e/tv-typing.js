// End-to-end check that a TV remote (arrows, OK = Enter, Back = Escape or Backspace) can reach,
// type in and leave text boxes and dropdowns (web/js/remote.js), against the offline preview.
// Usage: node tests/e2e/tv-typing.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const results = [];
let failed = 0;

async function step(name, fn) {
  try { await fn(); results.push(`ok    ${name}`); console.log(`ok    ${name}`); }
  catch (err) { failed++; console.log(`FAIL  ${name}\n      ${String(err.stack || err).split('\n').slice(0, 6).join('\n      ')}`); }
}

(async () => {
  const browser = await chromium.launch();
  const problems = [];
  const newPage = async (url, { tag = 'page' } = {}) => {
    const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
    await context.route(u => !u.host.startsWith('127.0.0.1'), r => r.abort());
    const page = await context.newPage();
    page.on('pageerror', e => problems.push(`${tag}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_FAILED/.test(m.text())) problems.push(`${tag}: ${m.text()}`); });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  };
  // What has focus: its name, id or text, and whether the remote only parked on it.
  const active = page => page.evaluate(() => {
    const el = document.activeElement;
    return { tag: el.tagName.toLowerCase(), name: el.name || '', id: el.id || '', parked: el.dataset.remote === 'parked', inputmode: el.getAttribute('inputmode'), value: el.value ?? null, cursor: el.selectionStart ?? null };
  });
  // Press a key up to n times until the focused element matches.
  const pressUntil = async (page, key, test, n = 25) => {
    for (let k = 0; k < n; k++) {
      await page.keyboard.press(key);
      if (await page.evaluate(test)) return true;
    }
    return false;
  };

  // The Search page focuses its box once the page has loaded (router.js). The box is in the top
  // bar, so it exists before that: wait for that first focus, or it can land in the middle of a
  // test's key presses on a slow machine and move focus out from under it.
  // Waits until the search results page has loaded: the address has the search in it and the
  // router has taken away its busy mark (core.js busy()). Loading redraws the page, which
  // replaces the focused element, so key presses must wait for it.
  const resultsLoaded = page => page.waitForFunction(() =>
    location.hash.startsWith('#/search/') && !document.body.classList.contains('busy'));
  const searchReady = page => page.waitForFunction(() => document.activeElement?.matches('#search [name=q]'));

  // ---------- Search page ----------
  const tv = await newPage(BASE + '?tv#/search', { tag: 'tv' });
  const box = '#search [name=q]';

  await step('search: arrows reach the search box and only park on it', async () => {
    await tv.waitForSelector(box);
    await searchReady(tv);
    await tv.evaluate(() => document.querySelector('[data-nav]')?.focus());
    const reached = await pressUntil(tv, 'ArrowRight', () => document.activeElement.matches('#search [name=q]'));
    assert.equal(reached, true, 'Right along the top bar reaches the box');
    const a = await active(tv);
    assert.equal(a.parked, true, 'parked, not typing');
    assert.equal(a.inputmode, 'none', 'no on-screen keyboard while parked');
  });

  await step('search: OK starts typing; typed text searches as before', async () => {
    await tv.keyboard.press('Enter');
    let a = await active(tv);
    assert.equal(a.name, 'q', 'still on the box');
    assert.equal(a.parked, false, 'typing now');
    assert.equal(a.inputmode, null, 'the keyboard setting is back');
    await tv.keyboard.type('low');
    await tv.waitForFunction(() => /#\/search\/low$/.test(location.hash));
    a = await active(tv);
    assert.equal(a.value, 'low');
  });

  await step('search: Left/Right move the cursor, then leave at the end', async () => {
    await tv.keyboard.press('ArrowLeft');
    let a = await active(tv);
    assert.equal(a.name, 'q', 'Left inside the text stays in the box');
    assert.equal(a.cursor, 2);
    await tv.keyboard.press('ArrowRight');
    a = await active(tv);
    assert.equal(a.name, 'q');
    assert.equal(a.cursor, 3);
    await tv.keyboard.press('ArrowRight');
    a = await active(tv);
    assert.notEqual(a.name, 'q', 'Right at the end leaves the box');
    assert.equal(await tv.inputValue(box), 'low', 'the text stays');
  });

  await step('search: Escape stops typing without clearing; Down leaves', async () => {
    await pressUntil(tv, 'ArrowLeft', () => document.activeElement.matches('#search [name=q]'));
    await tv.keyboard.press('Enter');
    assert.equal((await active(tv)).parked, false);
    await tv.keyboard.press('Escape');
    let a = await active(tv);
    assert.equal(a.name, 'q', 'still on the box');
    assert.equal(a.parked, true, 'parked again');
    assert.equal(a.value, 'low', 'Escape did not clear it');
    await tv.keyboard.press('Enter');
    await resultsLoaded(tv);
    await tv.keyboard.press('ArrowDown');
    a = await active(tv);
    assert.notEqual(a.name, 'q', 'Down while typing leaves the box');
    assert.equal(await tv.inputValue(box), 'low');
  });

  await step('search: a real keyboard types straight into a parked box', async () => {
    await resultsLoaded(tv);
    assert.equal(await pressUntil(tv, 'ArrowUp', () => document.activeElement.matches('#search [name=q]')), true, 'Up comes back to the box');
    assert.equal((await active(tv)).parked, true);
    await tv.keyboard.type('l');
    const a = await active(tv);
    assert.equal(a.parked, false);
    assert.equal(a.value, 'lowl');
  });

  await step('search: arrows never stop on a pop-up in the corner', async () => {
    await resultsLoaded(tv);
    await tv.evaluate(() => toast({ kind: 'system', title: 'Test pop-up', text: 'with a link', href: '#/system' }));
    await tv.waitForSelector('#toasts .toast a, #toasts .toast button');
    for (const key of ['ArrowRight', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'ArrowDown']) {
      await tv.keyboard.press(key);
      assert.equal(await tv.evaluate(() => !!document.activeElement.closest('#toasts')), false, `${key} stayed out of the pop-up`);
    }
  });
  await tv.context().close();

  // ---------- Nyaa ----------
  const ny = await newPage(BASE + '?tv#/downloads', { tag: 'nyaa' });

  await step('nyaa: type, Enter searches, Up comes back to the box, Backspace edits', async () => {
    await ny.waitForSelector('.dl-row');
    await ny.evaluate(() => { location.hash = '#/nyaa'; });
    await ny.waitForSelector('#ny-search');
    await ny.waitForFunction(() => document.activeElement?.name === 'q');
    await ny.keyboard.type('lowlight');
    await ny.keyboard.press('Enter');
    await ny.waitForFunction(() => document.activeElement?.matches('[data-get]'));
    assert.equal(await pressUntil(ny, 'ArrowUp', () => !!document.activeElement.closest('#ny-search'), 10), true, 'Up reaches the Nyaa search form, not the top bar');
    const reached = await ny.evaluate(() => document.activeElement.matches('[name=q]')) || await pressUntil(ny, 'ArrowLeft', () => document.activeElement.matches('#ny-search [name=q]'), 3);
    assert.equal(reached, true, 'and its search box');
    assert.equal((await active(ny)).parked, true);
    await ny.keyboard.press('Enter');
    for (let k = 0; k < 5; k++) await ny.keyboard.press('Backspace');
    assert.equal(await ny.inputValue('#ny-search [name=q]'), 'low', 'Backspace deletes while typing');
    assert.match(ny.url(), /#\/nyaa/, 'and does not go back');
  });

  await step('nyaa: on a parked box, Backspace is the Back key again', async () => {
    await ny.keyboard.press('Escape');
    assert.equal((await active(ny)).parked, true);
    await ny.keyboard.press('Backspace');
    await ny.waitForFunction(() => location.hash === '#/downloads');
  });
  await ny.context().close();

  // ---------- Settings: a dropdown and the theme code box ----------
  const st = await newPage(BASE + '?tv#/settings', { tag: 'settings' });
  const pick = 'select[data-pref-select]';

  await step('settings: Down from the top reaches a dropdown and the theme code box', async () => {
    await st.waitForSelector(pick);
    await st.evaluate(() => document.querySelector('.content a, .content button')?.focus());
    const seen = new Set();
    for (let k = 0; k < 80 && !(seen.has('select') && seen.has('theme-code')); k++) {
      await st.keyboard.press('ArrowDown');
      const a = await active(st);
      seen.add(a.tag === 'select' ? 'select' : a.id);
      if (a.id === 'theme-code') assert.equal(a.parked, true, 'the theme code box is parked');
    }
    assert.equal(seen.has('select'), true, 'a dropdown was reached');
    assert.equal(seen.has('theme-code'), true, 'the theme code box was reached');
  });

  await step('settings: OK opens a dropdown, and arrows move past it without changing it', async () => {
    await st.focus(pick);
    const before = await st.inputValue(pick);
    await st.evaluate(() => { window.__picker = 0; HTMLSelectElement.prototype.showPicker = function () { window.__picker++; }; });
    await st.keyboard.press('Enter');
    assert.equal(await st.evaluate(() => window.__picker), 1, 'OK opens the list');
    assert.equal(await st.inputValue(pick), before, 'opening changes nothing');
    await st.keyboard.press('ArrowDown');
    assert.equal(await st.evaluate(s => document.activeElement === document.querySelector(s), pick), false, 'Down moves on');
    assert.equal(await st.inputValue(pick), before, 'and leaves the value alone');
  });

  await step('settings: where the list cannot open, OK steps to the next choice and applies it', async () => {
    await st.focus(pick);
    const { before, next, key } = await st.evaluate(s => {
      const el = document.querySelector(s);
      return { before: el.value, next: el.options[(el.selectedIndex + 1) % el.options.length].value, key: el.dataset.prefSelect };
    }, pick);
    await st.evaluate(() => { HTMLSelectElement.prototype.showPicker = function () { throw new DOMException('no', 'NotAllowedError'); }; });
    await st.keyboard.press('Enter');
    assert.equal(await st.inputValue(pick), next);
    assert.notEqual(next, before);
    assert.equal(await st.evaluate(k => String(prefs()[k]), key), next, 'the setting was saved');
  });
  await st.context().close();

  // ---------- The player keeps its keys ----------
  const pl = await newPage(BASE + '?tv#/play/m1', { tag: 'player' });

  await step('player: ], [ and \\ still nudge subtitles in TV mode', async () => {
    await pl.waitForSelector('video');
    await pl.waitForTimeout(500);
    await pl.keyboard.press(']');
    await pl.keyboard.press(']');
    assert.equal(await pl.textContent('#delayOut'), '1.0 s');
    await pl.keyboard.press('[');
    assert.equal(await pl.textContent('#delayOut'), '0.5 s');
    await pl.keyboard.press('\\');
    assert.equal(await pl.textContent('#delayOut'), '0.0 s');
  });
  await pl.context().close();

  // ---------- Not TV mode ----------
  const pc = await newPage(BASE + '#/search', { tag: 'pc' });

  await step('without TV mode, arrows reach the box too, and a click types', async () => {
    await pc.waitForSelector(box);
    await searchReady(pc);
    await pc.evaluate(() => document.querySelector('[data-nav]')?.focus());
    assert.equal(await pressUntil(pc, 'ArrowRight', () => document.activeElement.matches('#search [name=q]')), true);
    assert.equal((await active(pc)).parked, true);
    await pc.click(box);
    assert.equal((await active(pc)).parked, false, 'a click is for typing');
    await pc.keyboard.type('x');
    assert.equal(await pc.inputValue(box), 'x');
  });
  await pc.context().close();

  await step('no page errors', async () => {
    assert.deepEqual(problems, []);
  });

  await browser.close();
  console.log(`${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
