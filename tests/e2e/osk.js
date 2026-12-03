// End-to-end check of the on-screen keyboard (web/js/osk.js) on the TV screen, driven only by a
// pretend controller, against the offline preview. A real keyboard sends it away.
// Usage: node tests/e2e/osk.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
let failed = 0;
let passed = 0;

async function step(name, fn) {
  try { await fn(); passed++; console.log(`ok    ${name}`); }
  catch (err) { failed++; console.log(`FAIL  ${name}\n      ${String(err.stack || err).split('\n').slice(0, 6).join('\n      ')}`); }
}

(async () => {
  const browser = await chromium.launch();
  const problems = [];
  const newPage = async (url, tag) => {
    const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
    await context.route(u => !u.host.startsWith('127.0.0.1'), r => r.abort());
    const page = await context.newPage();
    page.on('pageerror', e => problems.push(`${tag}: ${e.message}`));
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  };
  // A pretend gamepad, as in games.js.
  const padUp = page => page.evaluate(() => {
    const b = () => ({ pressed: false, touched: false, value: 0 });
    window.__pad = { id: 'Test pad', index: 0, connected: true, mapping: 'standard', timestamp: 0, axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, b) };
    navigator.getGamepads = () => [window.__pad, null, null, null];
    window.dispatchEvent(new Event('gamepadconnected'));
  });
  const press = (page, button, ms = 90) => page.evaluate(async ([i, ms]) => {
    const wait = t => new Promise(r => setTimeout(r, t));
    await wait(60);
    Object.assign(window.__pad.buttons[i], { pressed: true, value: 1 });
    await wait(ms);
    Object.assign(window.__pad.buttons[i], { pressed: false, value: 0 });
    await wait(120);
  }, [button, ms]);
  const A = 0, B = 1, X = 2, Y = 3, START = 9, DOWN = 13, LEFT = 14, RIGHT = 15;
  const box = '#search input[name="q"]';
  const state = page => page.evaluate(() => ({
    open: !!document.querySelector('.osk'),
    at: document.querySelector('.osk-at')?.dataset.osk ?? null,
    value: document.querySelector('#search input[name="q"]').value,
    focused: document.activeElement?.name || '',
    parked: document.activeElement?.dataset.remote === 'parked',
  }));

  const tv = await newPage(BASE + '?tv#/search', 'tv');
  await tv.waitForSelector(box);
  await tv.waitForFunction(() => document.activeElement?.matches('#search [name=q]'));
  await padUp(tv);

  await step('Y starts typing in search and the on-screen keyboard comes up, on q', async () => {
    await tv.evaluate(() => document.querySelector('[data-nav]')?.focus());
    await press(tv, Y);
    const s = await state(tv);
    assert.equal(s.focused, 'q');
    assert.equal(s.open, true);
    assert.equal(s.at, 'q');
  });

  await step('A types the key, the D-pad moves, X is a space, Y deletes; the box keeps the focus', async () => {
    await press(tv, A);
    await press(tv, RIGHT);
    await press(tv, A);
    await press(tv, X);
    await press(tv, DOWN);
    await press(tv, A);
    let s = await state(tv);
    assert.equal(s.value, 'qw s');
    assert.equal(s.at, 's');
    await press(tv, Y);
    await press(tv, LEFT);
    await press(tv, LEFT);
    s = await state(tv);
    assert.equal(s.value, 'qw ');
    assert.equal(s.at, '\'', 'Left from the row\'s first key wraps to its last');
    assert.equal(s.focused, 'q');
    await tv.waitForFunction(() => location.hash === '#/search/qw', null, { timeout: 5000 });
  });

  await step('Shift types one capital; ?123 has the symbols', async () => {
    await press(tv, DOWN);   // the bottom row of letters, from the right: Delete
    await press(tv, RIGHT);  // wraps to Shift
    let s = await state(tv);
    assert.equal(s.at, 'shift');
    await press(tv, A);
    await press(tv, RIGHT);
    await press(tv, A);
    await press(tv, A);
    s = await state(tv);
    assert.equal(s.value, 'qw Zz');
    await press(tv, DOWN);   // from z, about the same place across: ?123
    s = await state(tv);
    assert.equal(s.at, 'sym');
    await press(tv, A);
    assert.equal(await tv.evaluate(() => [...document.querySelectorAll('.osk-row')][1].textContent.replace(/\s+/g, '')), '!@#$%^&*()');
  });

  await step('B closes it and keeps what was typed, parked on the box; Start is Done', async () => {
    await press(tv, B);
    let s = await state(tv);
    assert.equal(s.open, false);
    assert.equal(s.value, 'qw Zz');
    assert.equal(s.parked, true);
    await press(tv, A);   // typing again
    assert.equal((await state(tv)).open, true);
    await press(tv, START);
    s = await state(tv);
    assert.equal(s.open, false);
  });

  await step('a tap types with the touchscreen', async () => {
    await tv.evaluate(() => startTyping(document.querySelector('#search input[name="q"]')));
    await tv.click('.osk [data-osk="space"]');
    await tv.click('.osk [data-osk="abc"], .osk [data-osk="sym"]');
    const s = await state(tv);
    assert.equal(s.focused, 'q', 'a tap on a key leaves the focus in the box');
    assert.match(s.value, / $/);
  });

  await step('a real keyboard sends it away for good', async () => {
    await tv.keyboard.press('a');
    assert.equal((await state(tv)).open, false);
    await tv.evaluate(() => startTyping(document.querySelector('#search input[name="q"]')));
    assert.equal((await state(tv)).open, false);
  });

  await step('away from the TV screen, no on-screen keyboard', async () => {
    const p = await newPage(BASE + '#/search', 'web');
    await p.waitForSelector(box);
    await p.evaluate(() => startTyping(document.querySelector('#search input[name="q"]')));
    assert.equal(await p.evaluate(() => !!document.querySelector('.osk')), false);
    await p.context().close();
  });

  await step('no page errors', async () => { assert.deepEqual(problems, []); });

  await browser.close();
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
