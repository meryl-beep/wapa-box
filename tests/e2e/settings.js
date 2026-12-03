// End-to-end check of the Settings page against the offline preview: the effect and accessibility
// switches set data-* attributes on <html> (including "Effects over artwork", data-artfx, which is
// off by default) and survive a reload, presets and the theme code, playback preferences, and the
// sections filled in from the server (web/js/settings.js, web/js/theme.js).
// Usage: node tests/e2e/settings.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const shot = name => path.join(os.tmpdir(), `settings-${name}.png`);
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
  const html = (page, attr) => page.getAttribute('html', `data-${attr}`);
  const pressed = (page, sel) => page.getAttribute(sel, 'aria-pressed');
  const cssVar = (page, name) => page.evaluate(n => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
  const snack = page => page.textContent('#snackbar');
  const ready = page => page.waitForSelector('#view [data-fx="artfx"]');

  const p = await newPage(BASE + '#/settings');

  await step('effects start at their defaults: flicker and duotone on; scanlines, glow and artwork effects off', async () => {
    await ready(p);
    for (const fx of ['flicker', 'tint']) {
      assert.equal(await html(p, fx), 'on', `data-${fx}`);
      assert.equal(await pressed(p, `[data-fx="${fx}"]`), 'true', `${fx} switch`);
    }
    for (const fx of ['scanlines', 'glow', 'artfx', 'lofi']) {
      assert.equal(await html(p, fx), 'off', `data-${fx}`);
      assert.equal(await pressed(p, `[data-fx="${fx}"]`), 'false', `${fx} switch`);
    }
    assert.match(await p.textContent('[data-fx="artfx"]'), /Effects over artwork/);
    assert.equal(await cssVar(p, '--art-scan'), 'none', 'artwork stays clean by default');
    assert.equal(await p.getAttribute('[data-nav="settings"]', 'aria-current'), 'page');
  });

  await step('"Effects over artwork" switches data-artfx; its scanlines come with the screen\'s', async () => {
    await p.click('[data-fx="artfx"]');
    assert.equal(await html(p, 'artfx'), 'on');
    assert.equal(await pressed(p, '[data-fx="artfx"]'), 'true');
    assert.equal(await cssVar(p, '--art-scan'), 'none', 'no artwork scanlines while the screen has none');
    await p.click('[data-fx="scanlines"]');
    assert.equal(await html(p, 'scanlines'), 'on');
    assert.notEqual(await cssVar(p, '--art-scan'), 'none');
    assert.equal(await p.evaluate(() => JSON.parse(localStorage.getItem('theme')).fx.artfx), true, 'saved in this browser');
    assert.equal(JSON.parse(await p.inputValue('#theme-code')).fx.artfx, true, 'and in the theme code');
  });

  await step('scanlines off hides the CRT lines and the vignette', async () => {
    assert.notEqual(await p.evaluate(() => getComputedStyle(document.body, '::before').display), 'none');
    await p.click('[data-fx="scanlines"]');
    assert.equal(await html(p, 'scanlines'), 'off');
    assert.equal(await p.evaluate(() => getComputedStyle(document.body, '::before').display), 'none');
    assert.equal(await p.evaluate(() => getComputedStyle(document.body, '::after').display), 'none');
    await p.click('[data-fx="lofi"]');
    assert.equal(await html(p, 'lofi'), 'on');
  });

  await step('effects survive a reload, applied before the page draws', async () => {
    await p.reload({ waitUntil: 'domcontentloaded' });
    assert.equal(await html(p, 'artfx'), 'on');
    assert.equal(await html(p, 'scanlines'), 'off');
    assert.equal(await html(p, 'lofi'), 'on');
    await ready(p);
    assert.equal(await pressed(p, '[data-fx="artfx"]'), 'true');
    assert.equal(await pressed(p, '[data-fx="scanlines"]'), 'false');
    // Artwork scanlines are the screen's fine scanlines, so they go with them.
    assert.equal(await cssVar(p, '--art-scan'), 'none');
    await p.click('[data-fx="scanlines"]');
    assert.equal(await html(p, 'scanlines'), 'on');
    assert.notEqual(await cssVar(p, '--art-scan'), 'none');
  });

  await step('accessibility switches set their attributes; calm screen clears the artwork effects', async () => {
    const a11y = { bigText: 'big-text', plainFont: 'plain-font', dyslexic: 'dyslexic', contrast: 'contrast', focusRing: 'focus-ring', underline: 'underline', noGerman: 'no-german' };
    for (const [key, attr] of Object.entries(a11y)) {
      assert.equal(await html(p, attr), 'off', `data-${attr} starts off`);
      await p.click(`[data-a11y="${key}"]`);
      assert.equal(await html(p, attr), 'on', `data-${attr}`);
      assert.equal(await pressed(p, `[data-a11y="${key}"]`), 'true');
      await p.click(`[data-a11y="${key}"]`);
      assert.equal(await html(p, attr), 'off');
    }
    await p.click('[data-a11y="calm"]');
    assert.equal(await html(p, 'calm'), 'on');
    assert.equal(await cssVar(p, '--art-scan'), 'none', 'calm wins over Effects over artwork');
    assert.equal(await html(p, 'artfx'), 'on', 'the effect switch itself is left alone');
    await p.click('[data-a11y="calm"]');
    assert.equal(await html(p, 'calm'), 'off');
    assert.notEqual(await cssVar(p, '--art-scan'), 'none');
    assert.equal(await p.evaluate(() => JSON.parse(localStorage.getItem('a11y')).calm), false, 'saved apart from the theme');
  });

  await step('a preset sets the colors and marks itself', async () => {
    await p.click('[data-preset="amber"]');
    assert.equal(await pressed(p, '[data-preset="amber"]'), 'true');
    assert.equal(await pressed(p, '[data-preset="signal"]'), 'false');
    assert.equal(await p.evaluate(() => document.documentElement.style.getPropertyValue('--c-accent')), '#ffb000');
    assert.equal(await p.textContent('[data-hex="accent"]'), '#ffb000');
    assert.equal(await p.inputValue('[data-color="accent"]'), '#ffb000');
    assert.match(await p.textContent('#color-check'), /\S/);
    assert.equal(JSON.parse(await p.inputValue('#theme-code')).accent, '#ffb000');
    await p.screenshot({ path: shot('amber'), fullPage: true });
  });

  await step('theme code: a bad code is refused; a good one loads colors and effects', async () => {
    await p.fill('#theme-code', 'not a theme');
    await p.click('#theme-load');
    assert.match(await snack(p), /That theme code is not valid\./);
    await p.fill('#theme-code', JSON.stringify({ accent: '#33ff66', fx: { scanlines: true, glow: false } }));
    await p.click('#theme-load');
    assert.match(await snack(p), /Theme loaded\./);
    assert.equal(await p.evaluate(() => document.documentElement.style.getPropertyValue('--c-accent')), '#33ff66');
    assert.equal(await html(p, 'scanlines'), 'on');
    assert.equal(await html(p, 'glow'), 'off');
    assert.equal(await html(p, 'artfx'), 'off', 'effects the code leaves out go back to their defaults');
    assert.equal(await html(p, 'lofi'), 'off');
  });

  await step('Reset to default clears colors and effects', async () => {
    await p.click('#theme-reset');
    assert.match(await snack(p), /Theme reset to default\./);
    assert.equal(await p.evaluate(() => document.documentElement.style.getPropertyValue('--c-accent')), '');
    assert.equal(await html(p, 'glow'), 'off');
    assert.equal(await html(p, 'scanlines'), 'off');
    assert.equal(await html(p, 'artfx'), 'off');
    assert.equal(await pressed(p, '[data-preset="signal"]'), 'true', 'the default colors are the Signal preset');
  });

  await step('playback and browsing preferences save as they change', async () => {
    assert.equal(await pressed(p, '[data-pref="autoSkip"]'), 'false');
    await p.click('[data-pref="autoSkip"]');
    assert.equal(await pressed(p, '[data-pref="autoSkip"]'), 'true');
    assert.equal(await p.evaluate(() => prefs().autoSkip), true);
    assert.equal(await pressed(p, '[data-pref="autoplayNext"]'), 'true', 'autoplay starts on');
    await p.selectOption('[data-pref-select="quality"]', '720p');
    assert.equal(await p.evaluate(() => prefs().quality), '720p');
    await p.selectOption('[data-pref-select="subLang"]', 'ger');
    assert.equal(await p.evaluate(() => prefs().subLang), 'ger');
    await p.selectOption('[data-pref-select="homeGenres"]', '3');
    await p.selectOption('[data-pref-select="playerAccent"]', 'gold');
    assert.equal(await p.evaluate(() => prefs().playerAccent), 'gold', 'the player accent is saved');
    assert.equal(await p.evaluate(() => prefs().homeGenres), 3, 'saved as a number');
    await p.reload({ waitUntil: 'domcontentloaded' });
    await ready(p);
    assert.equal(await p.inputValue('[data-pref-select="quality"]'), '720p');
    assert.equal(await pressed(p, '[data-pref="autoSkip"]'), 'true');
  });

  await step('the sections from the server fill in: requests, downloads, notifications, about, admin links', async () => {
    await p.waitForFunction(() => /Linked as/.test(document.querySelector('#seerr-settings').textContent));
    assert.match(await p.textContent('#seerr-settings'), /Test User/);
    await p.waitForFunction(() => /Transmission/.test(document.querySelector('#tr-settings').textContent));
    assert.match(await p.textContent('#tr-settings'), /4\.1\.0/);
    assert.match(await p.textContent('#tr-settings'), /\/srv\/media\/Downloads/);
    assert.equal(await p.locator('#notify-settings [data-notify]').count(), 7);
    await p.waitForFunction(() => /sierpinski · Jellyfin 10\.10\.7/.test(document.querySelector('#view').textContent));
    await p.waitForSelector('#settings-admin:not([hidden])');
    assert.equal(await p.getAttribute('#settings-system', 'href'), '#/system');
    assert.equal(await p.getAttribute('#settings-accounts', 'href'), '#/accounts');
    await p.waitForFunction(() => /Updates/.test(document.querySelector('#update-status').textContent));
  });
  await p.context().close();

  await step('phone: Settings without sideways scroll', async () => {
    const m = await newPage(BASE + '#/settings', { viewport: { width: 380, height: 760 }, tag: 'phone' });
    await ready(m);
    assert.equal(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await m.context().close();
  });

  await step('no script errors on any page', async () => { assert.deepEqual(problems, []); });

  await browser.close();
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
