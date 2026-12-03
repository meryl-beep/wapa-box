// End-to-end check of the Games page against the offline preview (preview/mock.js stands in for
// nginx's /games/list/ and /games/file/ with a few made-up games, for saves.py's /games/saves/,
// and for tv-launch.py's /tv/). No emulator or core loads here: the player frame is
// preview/games-stub.html, which shows what EmulatorJS would be given, and keeps a pretend save
// with web/games/saves.js. Also Play on TV, what's on the TV with Stop, Recently played, and
// moving around with a gamepad (a pretend one: navigator.getGamepads, overridden in the page).
// Usage: node tests/e2e/games.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const shot = name => path.join(os.tmpdir(), `games-${name}.png`);
const results = [];
let failed = 0;

async function step(name, fn) {
  try { await fn(); results.push(`ok    ${name}`); console.log(`ok    ${name}`); }
  catch (err) { failed++; console.log(`FAIL  ${name}\n      ${String(err.stack || err).split('\n').slice(0, 6).join('\n      ')}`); }
}

(async () => {
  const browser = await chromium.launch();
  const problems = [];
  const newPage = async (url, { viewport = { width: 1280, height: 900 }, tag = 'page', init } = {}) => {
    const context = await browser.newContext({ viewport });
    await context.route(u => !u.host.startsWith('127.0.0.1'), r => r.abort());
    const page = await context.newPage();
    if (init) await page.addInitScript(init);
    page.on('pageerror', e => problems.push(`${tag}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_FAILED/.test(m.text())) problems.push(`${tag}: ${m.text()}`); });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  };
  // A change to the preview's stand-ins from the very start, before the app asks them anything:
  // code runs with v as __mock, as mock.js sets it up (for newPage's init).
  const mockInit = code => `Object.defineProperty(window, '__mock', {
    configurable: true, get() { return this.__m; }, set(v) { ${code}; this.__m = v; },
  });`;
  // The page is shown: not loading, and it has what the step waits for (a selector, or some text),
  // so the page before it (still on screen for a moment) doesn't count.
  const settled = (page, want) => page.waitForFunction(w => !document.body.classList.contains('busy') && document.querySelector('#view .enter')
    && (!w || (w.startsWith('~') ? document.querySelector('#view').textContent.includes(w.slice(1)) : document.querySelector(w))), want);

  const p = await newPage(BASE + '#/');

  await step('Games shows in the menu when the server lists its games folder', async () => {
    await p.waitForSelector('[data-nav="games"]:not([hidden])');
    await p.click('[data-nav="games"]');
    await settled(p, '.card-system');
    assert.match(p.url(), /#\/games$/);
    assert.equal(await p.getAttribute('[data-nav="games"]', 'aria-current'), 'page');
    // gba has an empty folder: it's listed; folders wapa-box doesn't know aren't in the mock.
    assert.deepEqual(await p.locator('.card-system .title').allTextContents(), ['NES', 'Super Nintendo', 'Game Boy Advance', 'PlayStation']);
    await p.screenshot({ path: shot('systems'), fullPage: true });
  });

  await step('a system lists its games, with box art where there is a picture and a cartridge where not', async () => {
    await p.click('.card-system[href="#/games/nes"]');
    await settled(p, '.game-grid .card-game');
    assert.deepEqual(await p.locator('.card-game .title').allTextContents(), ['Lantern Quest (USA)', 'Static Runner'],
      'pictures, notes and hidden files are not games; underscores read as spaces');
    await p.waitForSelector('.card-game .game-art.has-art');
    assert.equal(await p.locator('.card-game .game-art.has-art').count(), 1);
    assert.match(await p.locator('.card-game .game-art.has-art').evaluate(el => el.style.backgroundImage), /^url\("blob:/, 'fetched with the sign-in, shown from memory');
    const calls = await p.evaluate(() => __mock.games.calls);
    assert.ok(calls.includes('/games/file/nes/Lantern_Quest_(USA).png'));
    await p.screenshot({ path: shot('nes'), fullPage: true });
  });

  await step('a game plays in a frame, which is told the system, the file, and nothing else', async () => {
    await p.click('.card-game:has-text("Static Runner")');
    await p.waitForSelector('#game-frame');
    assert.match(p.url(), /#\/games\/nes\?play=Static\+Runner\.nes$/);
    assert.equal(await p.textContent('.game-play h1'), 'Static Runner');
    const frame = p.frameLocator('#game-frame');
    await frame.locator('#out').waitFor();
    const cfg = await p.frame({ url: /games-stub\.html/ }).evaluate(() => window.config);
    assert.deepEqual(cfg, { core: 'fceumm', gameUrl: '/games/file/nes/Static%20Runner.nes', gameName: 'Static Runner', biosUrl: '',
      sys: 'nes', saveName: 'Static Runner' });
    assert.equal(await p.evaluate(() => document.activeElement?.id), 'game-frame', 'the frame has the keys');
    await p.screenshot({ path: shot('play') });
  });

  await step('the PlayStation gets its BIOS when one sits beside the games, and the BIOS is no game', async () => {
    await p.goto(BASE + '#/games/psx');
    await settled(p, '.game-grid .card-game');
    assert.deepEqual(await p.locator('.card-game .title').allTextContents(), ['Blue Hour', 'Glasshouse (Disc 1)', 'Red Static']);
    await p.click('.card-game:has-text("Red Static")');
    await p.waitForSelector('#game-frame');
    await p.frameLocator('#game-frame').locator('#out').waitFor();
    const cfg = await p.frame({ url: /games-stub\.html/ }).evaluate(() => window.config);
    assert.equal(cfg.core, 'pcsx_rearmed');
    assert.equal(cfg.biosUrl, '/games/file/psx/SCPH5501.BIN');
  });

  await step('leaving the game removes the frame', async () => {
    await p.click('[data-back]');
    await settled(p, '.game-grid .card-game');
    assert.equal(await p.locator('#game-frame').count(), 0);
    assert.equal(p.frames().some(f => /games-stub/.test(f.url())), false);
  });

  // The stand-in frame of the game that's open, once it has asked the server for its save.
  const openGame = async (page, title) => {
    await page.click(`.card-game:has-text("${title}")`);
    await page.waitForSelector('#game-frame');
    await page.frameLocator('#game-frame').locator('#out').waitFor();
    const stub = page.frame({ url: /games-stub\.html/ });
    await stub.evaluate(() => window.started);
    return stub;
  };
  const kept = () => p.evaluate(() => (s => s && Array.from(s))(__mock.games.saves['nes/Static Runner.srm']));

  await step('saves: the game\'s save goes to the server while playing and on the way out, and comes back next time', async () => {
    await p.goto(BASE + '#/games/nes');
    await settled(p, '.game-grid .card-game');
    let stub = await openGame(p, 'Static Runner');
    assert.equal(await stub.evaluate(() => window.loadedSave), null, 'no save yet');
    // A change while playing goes at once...
    await stub.evaluate(() => window.saves.store(Uint8Array.of(1, 2, 3)));
    await p.waitForFunction(() => __mock.games.saves['nes/Static Runner.srm']?.length === 3);
    // ...and so does the last one, as the game is left.
    await stub.evaluate(() => { window.fake = [7, 8, 9, 10]; });
    await p.click('[data-back]');
    await settled(p, '.game-grid .card-game');
    await p.waitForFunction(() => __mock.games.saves['nes/Static Runner.srm']?.length === 4);
    assert.deepEqual(await kept(), [7, 8, 9, 10]);
    const calls = await p.evaluate(() => __mock.games.calls);
    assert.ok(calls.includes('/games/saves/nes/Static Runner.srm'), 'the game\'s name, with .srm');
    // The next time it starts, the game gets it back.
    stub = await openGame(p, 'Static Runner');
    assert.deepEqual(await stub.evaluate(() => window.loadedSave), [7, 8, 9, 10]);
    assert.deepEqual(await stub.evaluate(() => window.notes), [], 'nothing to say');
    await p.click('[data-back]');
    await settled(p, '.game-grid .card-game');
  });

  await step('saves: when the server\'s saves don\'t answer, the game still runs and says its saves stay in this browser', async () => {
    await p.evaluate(() => { __mock.games.savesDown = true; });
    try {
      const stub = await openGame(p, 'Static Runner');
      assert.match((await stub.evaluate(() => window.notes)).join('\n'), /saves stay in this browser/);
      assert.equal(await stub.evaluate(() => window.loadedSave), null);
      assert.match(await stub.textContent('#out'), /EmulatorJS would start with/, 'the game goes on');
      // Nothing is sent this time, not even on the way out.
      await stub.evaluate(() => { window.saves.store(Uint8Array.of(5)); window.fake = [6]; });
      await p.evaluate(() => { __mock.games.savesDown = false; });
      await p.click('[data-back]');
      await settled(p, '.game-grid .card-game');
      assert.deepEqual(await kept(), [7, 8, 9, 10]);
    } finally {
      await p.evaluate(() => { __mock.games.savesDown = false; });
    }
  });

  await step('an unknown system, and a game that is not there', async () => {
    await p.goto(BASE + '#/games/dreamcast');
    await settled(p, '~No such system');
    assert.match(await p.textContent('#view'), /No such system/);
    await p.goto(BASE + '#/games/snes?play=Nothing.sfc');
    await settled(p, '.game-grid .card-game');
    assert.equal(await p.locator('#game-frame').count(), 0, 'back to the list');
    assert.equal(await p.locator('.card-game').count(), 2);
    await p.goto(BASE + '#/games/gba');
    await settled(p, '~No games here yet');
    assert.match(await p.textContent('#view'), /No games here yet/);
  });

  await step('games off: no menu item, and the page says how to turn them on', async () => {
    // Off from the start: as mock.js sets __mock up, before the app asks.
    const off = await newPage(BASE + '#/games', { tag: 'off', init: mockInit('v.games.on = false') });
    await settled(off, '~Games are off');
    assert.match(await off.textContent('#view'), /Games are off/);
    assert.match(await off.textContent('#view'), /--with-games/);
    assert.equal(await off.getAttribute('[data-nav="games"]', 'hidden'), '');
    await off.context().close();
  });

  await step('TV mode: arrows reach the games and OK starts one; then the keys are the game\'s', async () => {
    // Without Play on TV here (nginx's /tv/ answers 404), OK plays in the browser.
    const tv = await newPage(BASE + '?tv#/games/snes', { viewport: { width: 1920, height: 1080 }, tag: 'tv', init: mockInit('v.tv.on = false') });
    await tv.waitForSelector('.card-game');
    // From the page's Back button, Down goes into the games.
    await tv.focus('[data-back]');
    let onGame = false;
    for (let k = 0; k < 12 && !onGame; k++) {
      await tv.keyboard.press('ArrowDown');
      onGame = await tv.evaluate(() => !!document.activeElement?.closest('.card-game'));
    }
    assert.ok(onGame, 'Down reaches a game');
    await tv.keyboard.press('Enter');
    await tv.waitForSelector('#game-frame');
    const stub = () => tv.frame({ url: /games-stub\.html/ });
    await tv.frameLocator('#game-frame').locator('#out').waitFor();
    await tv.waitForFunction(() => document.activeElement?.id === 'game-frame');
    for (const key of ['ArrowDown', 'ArrowLeft', 'ArrowUp', 'Enter']) await tv.keyboard.press(key);
    assert.deepEqual(await stub().evaluate(() => window.keysSeen), ['ArrowDown', 'ArrowLeft', 'ArrowUp', 'Enter'], 'the game gets the arrows');
    assert.equal(await tv.evaluate(() => document.activeElement?.id), 'game-frame', 'the page around it did not move focus');
    await tv.context().close();
  });

  // ---------- Play on TV, what's on the TV, Recently played (PLAN 2.10d) ----------
  // Each on a page of its own, so the stand-ins start fresh: the TV free, a few saves already there.

  const visible = (page, sel) => page.locator(sel).evaluateAll(els => els.filter(e => e.offsetParent !== null).length);
  const tvCalls = page => page.evaluate(() => __mock.tv.calls.slice());
  const playing = (page, file) => page.waitForFunction(f => __mock.tv.running?.file === f, file);
  const dialogText = page => page.locator('dialog[open] .game-ask').textContent();
  // Someone else's game, already on the TV.
  const anaPlays = file => ({ system: 'snes', file, user_id: 'b'.repeat(32), user: 'Ana', started: new Date(Date.now() - 600e3).toISOString().replace(/\.\d+Z$/, 'Z') });

  await step('Play on TV: under every game the TV takes, once /tv/state answers; not for a .iso on the PlayStation', async () => {
    const t = await newPage(BASE + '#/games/psx', { tag: 'tv-on' });
    await settled(t, '.game-grid .card-game');
    await t.waitForSelector('.game-tile[data-file="Red Static.chd"] .game-alt:not([hidden])');
    assert.ok((await tvCalls(t)).includes('GET /tv/state'), 'it asks the TV what runs');
    assert.match(await t.textContent('.game-tile[data-file="Red Static.chd"] .game-alt'), /Play on TV/);
    assert.equal(await t.getAttribute('.game-tile[data-file="Red Static.chd"] .game-alt', 'aria-label'), 'Play Red Static on the TV');
    assert.equal(await visible(t, '.game-tile[data-file="Glasshouse (Disc 1).pbp"] .game-alt'), 1);
    assert.equal(await t.locator('.game-tile[data-file="Blue Hour.iso"] .game-alt').count(), 0, 'the TV can\'t read .iso: no Play on TV');
    assert.match(await t.textContent('#view'), /On the TV, PlayStation games need to be \.chd or \.pbp files/);
    // The card itself still plays in the browser, as before.
    assert.match(await t.getAttribute('.game-tile[data-file="Red Static.chd"] .card-game', 'href'), /\?play=Red\+Static\.chd$/);
    assert.equal(await t.locator('#tv-now .tv-now').count(), 0, 'nothing on the TV: no strip');
    await t.screenshot({ path: shot('tv-buttons'), fullPage: true });
    await t.context().close();
  });

  await step('Play on TV: hidden where /tv/ answers 404 (away from home, or not set up) or 502 (the TV screen is off)', async () => {
    for (const [why, code] of [['404', 'v.tv.on = false'], ['502', 'v.tv.down = true']]) {
      const t = await newPage(BASE + '#/games/nes', { tag: `tv-${why}`, init: mockInit(code) });
      await settled(t, '.game-grid .card-game');
      await t.waitForFunction(() => __mock.tv.calls.includes('GET /tv/state'));
      await t.waitForTimeout(300);
      assert.equal(await t.locator('.game-alt').count(), 2, `${why}: the buttons are in the page`);
      assert.equal(await visible(t, '.game-alt'), 0, `${why}: but hidden`);
      assert.equal(await t.locator('#tv-now .tv-now').count(), 0);
      // The game's own page too.
      await t.click('.card-game:has-text("Static Runner")');
      await t.waitForSelector('#game-frame');
      await t.waitForTimeout(300);
      assert.equal(await visible(t, '#game-tv'), 0, `${why}: no Play on TV instead`);
      await t.context().close();
    }
  });

  await step('Play on TV: a tap sends the game, and the strip says what runs, who started it, and when', async () => {
    const t = await newPage(BASE + '#/games/nes', { tag: 'tv-play' });
    await settled(t, '.game-grid .card-game');
    await t.click('.game-tile[data-file="Static Runner.nes"] .game-alt:not([hidden])');
    await playing(t, 'Static Runner.nes');
    assert.ok((await tvCalls(t)).includes('POST /tv/play {"system":"nes","file":"Static Runner.nes"}'));
    assert.match(t.url(), /#\/games\/nes$/, 'the page stays: no game in the browser');
    assert.equal(await t.locator('#game-frame').count(), 0);
    await t.waitForSelector('#tv-now .tv-now');
    assert.equal(await t.getAttribute('#tv-now', 'aria-live'), 'polite', 'a screen reader hears it start and end');
    const text = await t.textContent('#tv-now');
    assert.match(text, /On the TV/);
    assert.match(text, /Static Runner/);
    assert.match(text, /NES · started by you at \d/);
    await t.screenshot({ path: shot('tv-playing'), fullPage: true });
    await t.context().close();
  });

  await step('Play on TV: while another game runs, it asks before replacing it (409), and Cancel leaves it', async () => {
    const t = await newPage(BASE + '#/games/nes', { tag: 'tv-409', init: mockInit(`v.tv.running = ${JSON.stringify(anaPlays('Paper Moons.smc'))}`) });
    await settled(t, '.game-grid .card-game');
    await t.waitForSelector('#tv-now .tv-now');
    assert.match(await t.textContent('#tv-now'), /Paper Moons/);
    assert.match(await t.textContent('#tv-now'), /Super Nintendo · started by Ana at/);
    // Cancel: nothing changes.
    await t.evaluate(() => { window.confirm = () => { window.__confirmUsed = true; return true; }; });
    await t.click('.game-tile[data-file="Static Runner.nes"] .game-alt');
    await t.waitForSelector('dialog[open] .game-ask');
    assert.match(await dialogText(t), /Ana is playing Paper Moons\.smc on the TV\. Replace it\?/);
    await t.click('dialog[open] button[value="no"]');
    await t.waitForFunction(() => !document.querySelector('dialog[open]'));
    assert.equal(await t.evaluate(() => window.__confirmUsed), undefined, 'the app\'s own dialog, not window.confirm');
    assert.equal(await t.evaluate(() => __mock.tv.running.user), 'Ana');
    assert.equal((await tvCalls(t)).filter(c => c.startsWith('POST /tv/play')).length, 1);
    // Replace: sent again with replace, and the strip follows.
    await t.click('.game-tile[data-file="Static Runner.nes"] .game-alt');
    await t.waitForSelector('dialog[open] .game-ask');
    await t.click('dialog[open] button[value="yes"]');
    await playing(t, 'Static Runner.nes');
    assert.ok((await tvCalls(t)).includes('POST /tv/play {"system":"nes","file":"Static Runner.nes","replace":true}'));
    await t.waitForFunction(() => /Static Runner/.test(document.querySelector('#tv-now')?.textContent));
    assert.match(await t.textContent('#tv-now'), /started by you/);
    await t.context().close();
  });

  await step('Play on TV: other refusals show the launcher\'s own words', async () => {
    const t = await newPage(BASE + '#/games/nes', { tag: 'tv-error' });
    await settled(t, '.game-grid .card-game');
    const why = "The TV's NES emulator isn't installed (libretro-mesen). Running sudo ./install.sh again puts it back.";
    await t.evaluate(w => { __mock.tv.refuse = { status: 503, error: w }; }, why);
    await t.click('.game-tile[data-file="Static Runner.nes"] .game-alt:not([hidden])');
    await t.waitForSelector('dialog[open] .game-ask');
    assert.ok((await dialogText(t)).includes(why));
    await t.click('dialog[open] button[value="yes"]');
    await t.waitForFunction(() => !document.querySelector('dialog[open]'));
    assert.equal(await t.evaluate(() => __mock.tv.running), null);
    await t.context().close();
  });

  await step('the strip: follows the TV every few seconds, Stop asks first, and the strip goes when the game ends', async () => {
    const t = await newPage(BASE + '#/games/nes', { tag: 'tv-stop' });
    await settled(t, '.game-grid .card-game');
    await t.waitForFunction(() => __mock.tv.calls.includes('GET /tv/state'));
    // Someone starts a game from another phone: the next look (5 seconds) shows it.
    await t.evaluate(g => { __mock.tv.running = g; }, anaPlays('Cold Orbit Racing.sfc'));
    await t.waitForSelector('#tv-now .tv-now', { timeout: 8000 });
    assert.match(await t.textContent('#tv-now'), /Cold Orbit Racing/);
    assert.match(await t.textContent('#tv-now'), /Super Nintendo · started by Ana at/);
    // Stop asks first; Cancel keeps it running.
    await t.click('#tv-now .tv-stop');
    await t.waitForSelector('dialog[open] .game-ask');
    assert.match(await dialogText(t), /Stop Cold Orbit Racing on the TV\?/);
    assert.match(await dialogText(t), /Ana started it/);
    await t.click('dialog[open] button[value="no"]');
    await t.waitForFunction(() => !document.querySelector('dialog[open]'));
    assert.equal(await t.evaluate(() => !!__mock.tv.running), true);
    assert.equal((await tvCalls(t)).filter(c => c.startsWith('POST /tv/stop')).length, 0);
    // Stop: the game ends, the strip goes, and a screen reader hears that it ended.
    await t.click('#tv-now .tv-stop');
    await t.waitForSelector('dialog[open] .game-ask');
    await t.click('dialog[open] button[value="yes"]');
    await t.waitForFunction(() => __mock.tv.running === null);
    await t.waitForSelector('#tv-now .tv-now', { state: 'detached' });
    assert.match(await t.textContent('#tv-now'), /The game on the TV has ended/);
    assert.equal(await t.locator('#tv-now .sr').count(), 1, 'said to screen readers only');
    // Leaving the Games pages stops the looks.
    await t.evaluate(() => { location.hash = '#/'; });
    await t.waitForFunction(() => document.body.dataset.page === 'home');
    const n = (await tvCalls(t)).length;
    await t.waitForTimeout(5600);
    assert.equal((await tvCalls(t)).length, n, 'no more /tv/state once the Games pages are left');
    await t.context().close();
  });

  await step('the game\'s page: Play on TV instead leaves the browser game (its save goes first) and plays it on the TV', async () => {
    const t = await newPage(BASE + '#/games/nes', { tag: 'tv-move' });
    await settled(t, '.game-grid .card-game');
    await t.click('.card-game:has-text("Static Runner")');
    await t.waitForSelector('#game-frame');
    await t.frameLocator('#game-frame').locator('#out').waitFor();
    const stub = t.frame({ url: /games-stub\.html/ });
    await stub.evaluate(() => window.started);
    await stub.evaluate(() => { window.fake = [4, 2]; });
    await t.click('#game-tv:not([hidden])');
    await playing(t, 'Static Runner.nes');
    assert.match(t.url(), /#\/games\/nes$/, 'back on the list');
    assert.equal(await t.locator('#game-frame').count(), 0, 'the browser game is gone');
    assert.deepEqual(await t.evaluate(() => Array.from(__mock.games.saves['nes/Static Runner.srm'] || [])), [4, 2], 'its last save went to the server');
    await t.waitForSelector('#tv-now .tv-now');
    await t.context().close();
  });

  await step('TV mode: OK on a game plays it on the TV, with Play in browser as the second choice', async () => {
    const t = await newPage(BASE + '?tv#/games/nes', { viewport: { width: 1920, height: 1080 }, tag: 'tv-mode' });
    await settled(t, '.game-grid .card-game');
    await t.waitForSelector('.tag-tv:not([hidden])');
    const lantern = '.game-tile[data-file="Lantern_Quest_(USA).nes"]';
    assert.equal(await t.textContent(`${lantern} .game-alt`), 'Play in browser');
    assert.match(await t.getAttribute(`${lantern} .game-alt`, 'href'), /\?play=Lantern_Quest_%28USA%29\.nes$/);
    await t.focus(`${lantern} .card-game`);
    await t.keyboard.press('Enter');
    await playing(t, 'Lantern_Quest_(USA).nes');
    assert.equal(await t.locator('#game-frame').count(), 0, 'not in the browser');
    await t.waitForSelector('#tv-now .tv-now');
    await t.screenshot({ path: shot('tv-mode') });
    // Down from the card reaches Play in browser, which plays it here.
    await t.focus(`${lantern} .card-game`);
    await t.keyboard.press('ArrowDown');
    assert.equal(await t.evaluate(() => document.activeElement.textContent), 'Play in browser');
    await t.keyboard.press('Enter');
    await t.waitForSelector('#game-frame');
    assert.match(t.url(), /\?play=Lantern_Quest_%28USA%29\.nes$/);
    await t.context().close();
  });

  await step('Recently played: newest first, one card per game, backups and games no longer there left out', async () => {
    const t = await newPage(BASE + '#/games', { tag: 'recent' });
    await settled(t, '.card-system');
    await t.waitForSelector('#games-recent:not([hidden]) .card-game');
    assert.deepEqual(await t.locator('#games-recent .card-game .title').allTextContents(), ['Paper Moons', 'Lantern Quest (USA)', 'Red Static']);
    const support = await t.locator('#games-recent .card-game .support').allTextContents();
    assert.match(support[0], /^Super Nintendo · (yesterday|1 day ago)$/);
    assert.match(support[1], /^NES · 2 days ago$/);
    // Box art comes a moment after the cards (fetched with the sign-in).
    await t.waitForSelector('#games-recent .card-game .game-art.has-art');
    assert.equal(await t.locator('#games-recent .card-game .game-art.has-art').count(), 1, 'box art from its own system\'s folder');
    // Above the systems, under the heading, with the same choices as the lists.
    assert.equal(await t.evaluate(() => {
      const recent = document.querySelector('#games-recent'), systems = document.querySelector('.game-systems');
      return !!(recent.compareDocumentPosition(systems) & Node.DOCUMENT_POSITION_FOLLOWING);
    }), true);
    await t.waitForSelector('#games-recent .game-alt:not([hidden])');
    assert.equal(await visible(t, '#games-recent .game-alt'), 3);
    await t.screenshot({ path: shot('recent'), fullPage: true });
    // A card opens the game; Play on TV sends it.
    await t.click('#games-recent .game-tile[data-file="Red Static.chd"] .game-alt');
    await playing(t, 'Red Static.chd');
    await t.click('#games-recent .card-game:has-text("Lantern Quest")');
    await t.waitForSelector('#game-frame');
    assert.match(t.url(), /#\/games\/nes\?play=Lantern_Quest_%28USA%29\.nes$/);
    await t.context().close();
  });

  await step('Recently played: hidden with no saves, and when the saves service doesn\'t answer', async () => {
    for (const [why, code] of [['no saves', 'v.games.saves = {}'], ['saves down', 'v.games.savesDown = true']]) {
      const t = await newPage(BASE + '#/games', { tag: `recent-${why}`, init: mockInit(code) });
      await settled(t, '.card-system');
      await t.waitForFunction(() => __mock.games.calls.includes('/games/saves/'));
      await t.waitForTimeout(300);
      assert.equal(await t.getAttribute('#games-recent', 'hidden'), '', why);
      assert.equal(await t.locator('#games-recent .card-game').count(), 0, why);
      await t.context().close();
    }
  });

  // A pretend gamepad: navigator.getGamepads gives it, as the browser does once a button is pressed.
  const padUp = page => page.evaluate(() => {
    const b = () => ({ pressed: false, touched: false, value: 0 });
    window.__pad = { id: 'Test pad', index: 0, connected: true, mapping: 'standard', timestamp: 0, axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, b) };
    navigator.getGamepads = () => [window.__pad, null, null, null];
    window.dispatchEvent(new Event('gamepadconnected'));
    window.__moves = 0;
    document.addEventListener('focusin', () => { window.__moves++; });
  });
  // Presses a button (0 A, 1 B, 12 to 15 the D-pad) for ms, then lets go.
  const press = (page, button, ms = 90) => page.evaluate(async ([i, ms]) => {
    const wait = t => new Promise(r => setTimeout(r, t));
    await wait(60);
    Object.assign(window.__pad.buttons[i], { pressed: true, value: 1 });
    await wait(ms);
    Object.assign(window.__pad.buttons[i], { pressed: false, value: 0 });
    await wait(80);
  }, [button, ms]);
  const A = 0, B = 1, Y = 3, LB = 4, RB = 5, START = 9, DOWN = 13;

  await step('gamepad: Down moves the focus, A opens, B goes back; a held direction repeats', async () => {
    const t = await newPage(BASE + '#/games', { tag: 'pad', init: mockInit('v.tv.on = false') });
    await settled(t, '.card-system');
    await t.waitForSelector('#games-recent:not([hidden]) .card-game');
    await padUp(t);
    await t.focus('#games-recent .card-game');
    await press(t, DOWN);
    assert.equal(await t.evaluate(() => !!document.activeElement.closest('.card-system')), true, 'Down: from Recently played to the systems');
    const href = await t.evaluate(() => document.activeElement.getAttribute('href'));
    await press(t, A);
    await t.waitForFunction(h => location.hash === h, href);
    await settled(t, '.game-grid .card-game');
    await press(t, B);
    await t.waitForFunction(() => location.hash === '#/games');
    await settled(t, '.card-system');
    // A short press moves once; held, it repeats after a moment.
    await t.focus('[data-nav="home"]');
    await t.evaluate(() => { window.__moves = 0; });
    await press(t, DOWN);
    assert.equal(await t.evaluate(() => window.__moves), 1, 'one press, one move');
    await t.focus('[data-nav="home"]');
    await t.evaluate(() => { window.__moves = 0; });
    await press(t, DOWN, 1000);
    assert.ok(await t.evaluate(() => window.__moves) >= 3, `held: it repeats (${await t.evaluate(() => window.__moves)} moves)`);
    await t.context().close();
  });

  await step('gamepad: RB and LB step through tabs, Start goes to the menu, Y to search, the right stick scrolls', async () => {
    const t = await newPage(BASE + '#/library/movies', { tag: 'pad-extra', init: mockInit('v.tv.on = false') });
    await settled(t, '.archive-tabs');
    await padUp(t);
    await press(t, RB);
    await t.waitForFunction(() => location.hash === '#/library/shows');
    await settled(t, '.archive-tabs');
    await press(t, LB);
    await t.waitForFunction(() => location.hash === '#/library/movies');
    await settled(t, '.archive-tabs');
    await press(t, START);
    assert.equal(await t.evaluate(() => document.activeElement.dataset.nav), 'movies', 'Start: the menu, at the page open now');
    await press(t, Y);
    assert.equal(await t.evaluate(() => document.activeElement.name), 'q', 'Y: the search box');
    assert.equal(await t.evaluate(() => document.activeElement.dataset.remote), undefined, 'typing in it, not just on it');
    await press(t, B);
    assert.equal(await t.evaluate(() => document.activeElement.dataset.remote), 'parked', 'B stops typing');
    const y0 = await t.evaluate(() => document.scrollingElement.scrollTop);
    await t.evaluate(async () => { window.__pad.axes[3] = 1; await new Promise(r => setTimeout(r, 500)); window.__pad.axes[3] = 0; });
    assert.ok(await t.evaluate(() => document.scrollingElement.scrollTop) > y0, 'the right stick scrolls down');
    await t.context().close();
  });

  await step('gamepad: left to the game while its frame has the focus, and to RetroArch while a game runs on the TV (TV mode)', async () => {
    const t = await newPage(BASE + '#/games/nes', { tag: 'pad-frame', init: mockInit('v.tv.on = false') });
    await settled(t, '.game-grid .card-game');
    await padUp(t);
    await t.click('.card-game:has-text("Static Runner")');
    await t.waitForSelector('#game-frame');
    await t.frameLocator('#game-frame').locator('#out').waitFor();
    await t.waitForFunction(() => document.activeElement?.id === 'game-frame');
    const url = t.url();
    await press(t, DOWN);
    await press(t, B);
    assert.equal(await t.evaluate(() => document.activeElement?.id), 'game-frame', 'the game keeps the focus');
    assert.equal(t.url(), url, 'B is the game\'s too');
    await t.context().close();

    const tvp = await newPage(BASE + '?tv#/games/nes', { viewport: { width: 1920, height: 1080 }, tag: 'pad-tv',
      init: mockInit(`v.tv.running = ${JSON.stringify(anaPlays('Paper Moons.smc'))}`) });
    await settled(tvp, '.game-grid .card-game');
    await tvp.waitForSelector('#tv-now .tv-now');
    await padUp(tvp);
    await tvp.focus('.card-game');
    await tvp.evaluate(() => { window.__moves = 0; });
    await press(tvp, DOWN);
    await press(tvp, A);
    assert.equal(await tvp.evaluate(() => window.__moves), 0, 'RetroArch has the pad');
    assert.equal((await tvCalls(tvp)).filter(c => c.startsWith('POST')).length, 0);
    // The game ends (the window gets the focus back as RetroArch closes): the pad moves again.
    await tvp.evaluate(() => { __mock.tv.running = null; window.dispatchEvent(new Event('focus')); });
    await tvp.waitForSelector('#tv-now .tv-now', { state: 'detached' });
    await press(tvp, DOWN);
    assert.equal(await tvp.evaluate(() => window.__moves), 1, 'the pad is the page\'s again');
    await tvp.context().close();
  });

  await step('phone: no sideways scroll, with Play on TV and Recently played', async () => {
    const m = await newPage(BASE + '#/games/nes', { viewport: { width: 380, height: 760 }, tag: 'phone' });
    await m.waitForSelector('.card-game');
    await m.waitForSelector('.game-alt:not([hidden])');
    await m.click('.game-tile[data-file="Static Runner.nes"] .game-alt');
    await m.waitForSelector('#tv-now .tv-now');
    assert.equal(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await m.screenshot({ path: shot('phone'), fullPage: true });
    await m.evaluate(() => { location.hash = '#/games'; });
    await m.waitForSelector('#games-recent:not([hidden]) .card-game');
    assert.equal(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await m.screenshot({ path: shot('phone-recent'), fullPage: true });
    await m.context().close();
  });

  await step('no script errors on any page', async () => { assert.deepEqual(problems, []); });

  await browser.close();
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
