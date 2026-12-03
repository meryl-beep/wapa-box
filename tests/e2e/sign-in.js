// End-to-end check of sign-in security against the offline preview (preview/mock.js).
// Usage: node tests/e2e/sign-in.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

const BASE = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/';
const JSQR = require.resolve('jsqr/dist/jsQR.js');   // reads the QR codes back, to prove they scan
const results = [];
let failed = 0;

async function step(name, fn) {
  try { await fn(); results.push(`ok    ${name}`); console.log(`ok    ${name}`); }
  catch (err) { failed++; console.log(`FAIL  ${name}\n      ${String(err.stack || err).split('\n').slice(0, 6).join('\n      ')}`); }
}

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  // Nothing off this machine (web fonts), so the run doesn't depend on the network.
  await context.route(u => !u.host.startsWith('127.0.0.1'), r => r.abort());
  const problems = [];
  const watch = (page, tag) => {
    page.on('pageerror', e => problems.push(`${tag}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_FAILED/.test(m.text())) problems.push(`${tag}: ${m.text()}`); });
  };

  const open = async (url, tag) => {
    const page = await context.newPage();
    watch(page, tag);
    // Count the requests the app makes, by path.
    await page.addInitScript(() => {
      window.__calls = [];
      const wrap = () => { const f = window.fetch; window.fetch = (u, o = {}) => { window.__calls.push(`${(o.method || 'GET').toUpperCase()} ${String(u).split('?')[0]}`); return f(u, o); }; };
      document.addEventListener('DOMContentLoaded', wrap);   // once mock.js has put its own fetch in place
    });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  };
  const calls = (page, re) => page.evaluate(src => window.__calls.filter(c => new RegExp(src).test(c)).length, re.source);
  const signedIn = page => page.waitForSelector('#topbar:not([hidden])');
  const signOut = async page => { await page.click('#logout'); await page.waitForSelector('#login'); };
  const fillLogin = async (page, pw = 'secret') => { await page.fill('[name=user]', 'test'); await page.fill('[name=pw]', pw); await page.click('#login [type=submit]'); };
  const errText = page => page.locator('#err').textContent();
  const waitErr = (page, re) => page.waitForFunction(src => new RegExp(src).test(document.querySelector('#err')?.textContent || ''), re.source);
  const noSideScroll = async (page, what) => {
    const w = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
    assert.ok(w[0] <= w[1], `${what}: page is ${w[0]}px wide in a ${w[1]}px window`);
  };
  // Reads a QR code off the page the way a camera would: rasterise the SVG, then decode.
  const decodeQr = async (page, selector) => {
    if (!await page.evaluate(() => !!window.jsQR)) await page.addScriptTag({ path: JSQR });
    return page.evaluate(async sel => {
      const svg = document.querySelector(sel);
      const img = new Image();
      const xml = new XMLSerializer().serializeToString(svg).replace('<svg ', '<svg width="400" height="400" ');
      img.src = 'data:image/svg+xml,' + encodeURIComponent(xml);
      await img.decode();
      const c = document.createElement('canvas');
      c.width = c.height = 400;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0, 400, 400);
      const d = g.getImageData(0, 0, 400, 400);
      return window.jsQR(d.data, 400, 400)?.data || null;
    }, selector);
  };

  // ---------- Sign-in ----------
  const a = await open(BASE + '?login', 'A');
  await a.waitForSelector('#login');

  await step('sign-in without two-factor goes through /auth/login', async () => {
    await fillLogin(a);
    await signedIn(a);
    assert.equal(await calls(a, /POST \/auth\/login/), 1);
    assert.equal(await calls(a, /AuthenticateByName/), 0, 'Jellyfin is not asked directly');
    await signOut(a);
  });

  await step('wrong password: plain message', async () => {
    await fillLogin(a, 'wrong');
    await waitErr(a, /Wrong username or password/);
    assert.equal(await a.locator('#topbar').isHidden(), true);
    await a.evaluate(() => { __mock.auth.fails = 0; });
  });

  await step('two-factor: asks for a code without retyping the password, rejects a wrong one, accepts 123456', async () => {
    await a.evaluate(() => { __mock.auth.enable(); });
    await fillLogin(a);
    await a.waitForSelector('#login-step[data-step=code]');
    assert.equal(await a.locator('[name=pw]').count(), 0, 'the password field is gone');
    assert.equal(await a.locator('#topbar').isHidden(), true, 'not signed in yet');
    assert.equal(await a.evaluate(() => document.activeElement.name), 'code', 'the code field has focus');
    await a.fill('[name=code]', '000000');
    await a.click('#login [type=submit]');
    await waitErr(a, /didn't match/);
    await a.fill('[name=code]', '123 456');
    await a.click('#login [type=submit]');
    await signedIn(a);
    const sent = await a.evaluate(() => __mock.auth.revoked);
    assert.equal(sent, 2, 'the two sign-ins without a valid code were undone');
    assert.equal(await calls(a, /AuthenticateByName/), 0);
    await signOut(a);
  });

  await step('recovery code signs in once', async () => {
    const codes = await a.evaluate(() => __mock.auth.enable());
    await fillLogin(a);
    await a.waitForSelector('#login-step[data-step=code]');
    await a.click('#login-recovery');
    await a.waitForFunction(() => /Recovery code/.test(document.querySelector('#login-step h1').textContent));
    await a.fill('[name=code]', codes[3].toUpperCase());
    await a.click('#login [type=submit]');
    await signedIn(a);
    assert.equal(await a.evaluate(() => __mock.auth.twofa.u.recovery.length), 9);
    await signOut(a);
    await fillLogin(a);
    await a.waitForSelector('#login-step[data-step=code]');
    await a.click('#login-recovery');
    await a.fill('[name=code]', codes[3]);
    await a.click('#login [type=submit]');
    await waitErr(a, /didn't match/);
    await a.click('#login-back');
    await a.waitForSelector('#login-step[data-step=password]');
    assert.equal(await a.inputValue('[name=pw]'), '', 'the password is not put back into the page');
    await a.evaluate(() => { __mock.auth.fails = 0; });
  });

  await step('slow_down: plain message with the wait, on the password and on the code step', async () => {
    await a.evaluate(() => { __mock.auth.wait = 300; });
    await fillLogin(a);
    await waitErr(a, /Too many tries\. Wait 5 minutes/);
    await a.evaluate(() => { __mock.auth.wait = 0; });
    await fillLogin(a);
    await a.waitForSelector('#login-step[data-step=code]');
    await a.evaluate(() => { __mock.auth.wait = 45; });
    await a.fill('[name=code]', '123456');
    await a.click('#login [type=submit]');
    await waitErr(a, /Wait 45 seconds/);
    assert.equal(await a.locator('#login-step').getAttribute('data-step'), 'code', 'stays on the code step');
    // Five wrong codes in a row start the wait by themselves.
    await a.evaluate(() => { __mock.auth.wait = 0; });
    for (let k = 0; k < 5; k++) {
      await a.fill('[name=code]', '111111');
      await a.click('#login [type=submit]');
      await waitErr(a, /didn't match/);
      await a.evaluate(() => { document.querySelector('#err').textContent = ''; });
    }
    await a.fill('[name=code]', '123456');
    await a.click('#login [type=submit]');
    await waitErr(a, /Too many tries/);
    await a.evaluate(() => { __mock.auth.fails = 0; delete __mock.auth.twofa.u; });
    await a.click('#login-back');
  });

  await step('an older install (no /auth/): falls back to Jellyfin\'s own sign-in', async () => {
    await a.evaluate(() => { __mock.auth.missing = true; window.__calls.length = 0; });
    await fillLogin(a);
    await signedIn(a);
    assert.equal(await calls(a, /POST \/jf\/Users\/AuthenticateByName/), 1);
    await a.evaluate(() => { location.hash = '#/settings'; });   // no reload: the mock keeps its state
    await a.waitForFunction(() => /isn't set up on this server/.test(document.querySelector('#security-settings')?.textContent || ''));
    // What that nginx really answers (405 for a POST, the app's page for a GET), and a plain 404.
    assert.deepEqual(await a.evaluate(async () => [(await fetch('/auth/login', { method: 'POST' })).status, (await fetch('/auth/2fa')).headers.get('Content-Type')]), [405, 'text/html']);
    assert.equal(await a.evaluate(async () => (await authRequest('/auth/2fa/setup', 'POST')).status), 404);
    await a.evaluate(() => { __mock.auth.missing = 404; });
    assert.equal(await a.evaluate(async () => (await authRequest('/auth/2fa')).status), 404);
    await a.close();
  });

  // ---------- QR sign-in ----------
  const phone = await open(BASE, 'phone');       // signed in, like a phone
  await signedIn(phone);
  const tv = await open(BASE + '?login', 'tv');   // the new device
  await tv.waitForSelector('#login');
  let code = '';

  await step('QR sign-in starts with arrow keys and Enter, shows a QR code that scans and the code', async () => {
    await tv.keyboard.press('ArrowDown');
    for (let k = 0; k < 6 && await tv.evaluate(() => document.activeElement.id) !== 'login-qr'; k++) await tv.keyboard.press('ArrowDown');
    assert.equal(await tv.evaluate(() => document.activeElement.id), 'login-qr', 'arrow keys reach the QR button');
    await tv.keyboard.press('Enter');
    await tv.waitForSelector('#qr-box svg.qr');
    code = (await tv.locator('#qr-code').textContent()).replace(/\s/g, '');
    assert.match(code, /^\d{6}$/);
    const read = await decodeQr(tv, '#qr-box svg.qr');
    assert.equal(read, `${BASE}#/link?code=${code}`);
    const fills = await tv.evaluate(() => [...document.querySelectorAll('#qr-box svg.qr [fill]')].map(n => n.getAttribute('fill')));
    console.log(`      QR reads: ${read}   colors (ground, modules): ${fills.join(', ')}`);
    assert.equal(await tv.evaluate(() => document.activeElement.id), 'login-back', 'a button has focus, so the remote can leave');
  });

  await step('polls every 2 seconds while waiting', async () => {
    const before = await calls(tv, /GET \/jf\/QuickConnect\/Connect/);
    await tv.waitForTimeout(6300);
    const n = await calls(tv, /GET \/jf\/QuickConnect\/Connect/) - before;
    console.log(`      ${n} polls in 6.3 s`);
    assert.ok(n >= 2 && n <= 4, `expected about 3 polls, saw ${n}`);
    assert.equal(await tv.locator('#topbar').isHidden(), true);
  });

  await step('link page on the signed-in device: shows the code, Approve signs the new device in', async () => {
    await phone.goto(`${BASE}#/link?code=${code}`);
    await phone.waitForSelector('#link-approve');
    assert.match(await phone.locator('h1').textContent(), /Sign in a new device\?/);
    assert.equal((await phone.locator('.quick-code').textContent()).replace(/\s/g, ''), code);
    assert.match(await phone.locator('.link-box').textContent(), /signed in as Test User/);
    await phone.click('#link-approve');
    await phone.waitForFunction(() => /Approved/.test(document.querySelector('.link-box')?.textContent || ''));
    assert.equal(await calls(phone, /POST \/jf\/QuickConnect\/Authorize/), 1);
    await signedIn(tv);
    assert.equal(await tv.evaluate(() => JSON.parse(localStorage.getItem('session')).name), 'Test User');
    assert.equal(await calls(tv, /POST \/jf\/Users\/AuthenticateWithQuickConnect/), 1);
    assert.equal(await calls(tv, /\/auth\/login|AuthenticateByName/), 0, 'no password involved');
    const before = await calls(tv, /QuickConnect\/Connect/);
    await tv.waitForTimeout(4500);
    assert.equal(await calls(tv, /QuickConnect\/Connect/), before, 'polling stopped after sign-in');
  });

  await step('leaving the QR step stops the polling; Cancel and codes nobody waits with', async () => {
    await signOut(tv);
    await tv.click('#login-qr');
    await tv.waitForSelector('#qr-box svg.qr');
    const second = (await tv.locator('#qr-code').textContent()).replace(/\s/g, '');
    await tv.click('#login-back');
    await tv.waitForSelector('[name=user]');
    const before = await calls(tv, /QuickConnect\/Connect/);
    await tv.waitForTimeout(4500);
    assert.equal(await calls(tv, /QuickConnect\/Connect/), before, 'no polls after going back to the password');
    // The signed-in device: manual entry of a code nobody waits with, then of the abandoned one.
    await phone.goto(`${BASE}#/link`);
    await phone.waitForSelector('#link-manual');
    assert.equal(await phone.locator('#link-approve').count(), 0, 'nothing to approve until a code is typed');
    await phone.fill('#link-manual [name=code]', '12 34');
    await phone.click('#link-manual [type=submit]');
    assert.match(await phone.locator('#manual-err').textContent(), /six digits/);
    await phone.fill('#link-manual [name=code]', '000 001');
    await phone.click('#link-manual [type=submit]');
    await phone.waitForSelector('#link-approve');
    await phone.click('#link-approve');
    await phone.waitForFunction(() => /No device is waiting/.test(document.querySelector('#link-err')?.textContent || ''));
    await phone.click('#link-cancel');
    await phone.waitForFunction(() => !location.hash.includes('code=000001'));
    assert.match(second, /^\d{6}$/);
  });

  await step('Quick Connect switched off, and a code that runs out', async () => {
    await tv.evaluate(() => { __mock.qc.enabled = false; });
    await tv.click('#login-qr');
    await waitErr(tv, /QR login is switched off/);
    assert.equal(await tv.locator('#qr-box').isHidden(), true);
    await phone.evaluate(() => { __mock.qc.enabled = false; });
    await phone.goto(`${BASE}#/link?code=123456`);
    await phone.click('#link-approve');
    await phone.waitForFunction(() => /switched off/.test(document.querySelector('#link-err')?.textContent || ''));
    assert.equal(await phone.locator('#topbar').isVisible(), true, 'still signed in');
    await phone.evaluate(() => { __mock.qc.enabled = true; });
    await tv.evaluate(() => { __mock.qc.enabled = true; });
    await tv.click('#login-back');
    await tv.click('#login-qr');
    await tv.waitForSelector('#qr-box svg.qr');
    await tv.evaluate(() => { __mock.qc.expire(); });
    await waitErr(tv, /ran out/);
    await tv.click('#qr-again');
    await tv.waitForSelector('#qr-box:not([hidden]) svg.qr');
    await tv.click('#login-back');
  });

  await step('opening a link signed out: sign in first, then the approval page', async () => {
    await tv.goto(`${BASE}?login#/link?code=424242`);
    await tv.reload({ waitUntil: 'domcontentloaded' });
    await tv.waitForSelector('#login');
    assert.equal(await tv.locator('#link-approve').count(), 0);
    await fillLogin(tv);
    await tv.waitForSelector('#link-approve');
    assert.equal((await tv.locator('.quick-code').textContent()).replace(/\s/g, ''), '424242');
    await tv.close();
  });

  // ---------- Settings ----------
  let recovery = [];
  await step('Settings: turn two-factor on (QR, key, wrong code, code, recovery codes shown once, copy)', async () => {
    await phone.goto(`${BASE}#/settings`);
    await phone.waitForSelector('#sec-toggle');
    assert.equal(await phone.locator('#sec-state').textContent(), 'off');
    assert.equal(await phone.locator('#sec-link').getAttribute('href'), '#/link');
    await phone.click('#sec-toggle');
    await phone.waitForSelector('dialog[open] svg.qr');
    const uri = await decodeQr(phone, 'dialog[open] svg.qr');
    assert.match(uri, /^otpauth:\/\/totp\/wapa-box:Test%20User\?secret=[A-Z2-7]+&issuer=wapa-box$/);
    const key = (await phone.locator('#sec-secret').textContent()).replace(/\s/g, '');
    assert.equal(key, new URL(uri).searchParams.get('secret'), 'the key as text matches the QR code');
    console.log(`      settings QR reads: ${uri}`);
    await phone.fill('dialog[open] [name=code]', '999999');
    await phone.click('dialog[open] [value=on]');
    await phone.waitForFunction(() => /didn't match/.test(document.querySelector('#sec-err')?.textContent || ''));
    assert.equal(await phone.evaluate(() => !!__mock.auth.twofa.u), false, 'not on yet');
    await phone.fill('dialog[open] [name=code]', '123456');
    await phone.click('dialog[open] [value=on]');
    await phone.waitForSelector('#sec-recovery li');
    recovery = await phone.locator('#sec-recovery li').allTextContents();
    assert.equal(recovery.length, 10);
    await phone.click('#sec-copy-codes');
    assert.equal(await phone.evaluate(() => navigator.clipboard.readText()), recovery.join('\n'));
    await phone.keyboard.press('Escape');
    assert.equal(await phone.locator('dialog[open] #sec-recovery').count(), 1, 'Escape does not lose the codes');
    await phone.click('dialog[open] [type=submit]');
    await phone.waitForFunction(() => document.querySelector('#sec-state')?.textContent === 'on');
    assert.equal(await phone.locator('#sec-left').textContent(), '10 left');
    await phone.waitForFunction(() => !document.querySelector('dialog[open]'));
    await phone.waitForTimeout(100);
    assert.equal(await phone.locator('#sec-recovery').count(), 0, 'the codes are gone from the page');
    assert.equal(await phone.evaluate(c => document.body.innerHTML.includes(c), recovery[0]), false, 'nowhere in the page');
    console.log(`      recovery codes shown: ${recovery.length}, e.g. ${recovery[0]}`);
  });

  await step('Settings: turn two-factor off needs a code; a recovery code works', async () => {
    await phone.click('#sec-toggle');
    await phone.waitForSelector('dialog[open] [name=code]');
    await phone.fill('dialog[open] [name=code]', '000000');
    await phone.click('dialog[open] [value=off]');
    await phone.waitForFunction(() => /didn't match/.test(document.querySelector('#sec-err')?.textContent || ''));
    assert.equal(await phone.evaluate(() => !!__mock.auth.twofa.u), true, 'still on');
    await phone.fill('dialog[open] [name=code]', recovery[9]);
    await phone.click('dialog[open] [value=off]');
    await phone.waitForFunction(() => document.querySelector('#sec-state')?.textContent === 'off');
    assert.equal(await phone.evaluate(() => !!__mock.auth.twofa.u), false);
    assert.equal(await phone.locator('dialog[open]').count(), 0);
  });

  // ---------- Accounts ----------
  await step('Accounts: shows who has two-factor on; an admin resets it', async () => {
    await phone.evaluate(() => { __mock.auth.enable('u'); });    // the admin's own is on too
    await phone.goto(`${BASE}#/accounts`);
    await phone.waitForSelector('.acc-row');
    const rows = await phone.evaluate(() => [...document.querySelectorAll('.acc-row')].map(r =>
      `${r.querySelector('.title-medium').childNodes[0].textContent.trim()}:${/Two-factor/.test(r.querySelector('.title-medium').textContent)}:${!!r.querySelector('[data-acc=twofa]')}`));
    console.log(`      rows (name:tag:reset button): ${rows.join('  ')}`);
    assert.deepEqual(rows.filter(r => r.endsWith(':true:true')), ['Ines:true:true']);
    // Their own row has the tag but no reset: the service refuses it, theirs takes a code.
    assert.ok(rows.includes('Test User:true:false'), rows.join(' '));
    assert.equal(await phone.evaluate(async () => (await authRequest('/auth/2fa/reset/u', 'POST')).status), 403);
    assert.equal(await phone.evaluate(async () => (await authRequest(`/auth/2fa/reset/${'c'.repeat(32)}`, 'POST')).status), 204);   // nothing to reset is fine
    assert.equal(await phone.evaluate(async () => (await authRequest('/auth/2fa/setup', 'POST')).data.error), 'code_required');
    assert.equal(await phone.evaluate(async () => (await authRequest('/auth/2fa/setup', 'POST', { Code: '123456' })).status), 200);
    await phone.click('.acc-row:has-text("Ines") [data-acc=twofa]');
    await phone.waitForSelector('dialog[open] [value=reset]');
    assert.match(await phone.locator('dialog[open] h2').textContent(), /Reset two-factor for Ines\?/);
    await phone.click('dialog[open] [value=reset]');
    await phone.waitForFunction(() => !document.querySelector('[data-acc=twofa]'));
    await phone.evaluate(() => { delete __mock.auth.twofa.u; delete __mock.auth.pending.u; });
    assert.equal(await calls(phone, /POST \/auth\/2fa\/reset\/b{32}$/), 1);
    assert.deepEqual(await phone.evaluate(() => Object.keys(__mock.auth.twofa)), []);
    assert.match(await phone.locator('#snackbar').textContent(), /Two-factor is off for Ines/);
  });
  await phone.close();

  // ---------- Phone width ----------
  await step('phone width (390px): no sideways scroll on any of the new screens', async () => {
    const small = await browser.newContext({ viewport: { width: 390, height: 780 } });
    await small.route(u => !u.host.startsWith('127.0.0.1'), r => r.abort());
    const p = await small.newPage();
    watch(p, 'small');
    await p.goto(BASE + '?login', { waitUntil: 'domcontentloaded' });
    await p.waitForSelector('#login');
    await noSideScroll(p, 'sign-in');
    await p.evaluate(() => { __mock.auth.enable(); });
    await fillLogin(p);
    await p.waitForSelector('#login-step[data-step=code]');
    await noSideScroll(p, 'code step');
    await p.click('#login-recovery');
    await noSideScroll(p, 'recovery step');
    await p.click('#login-back');
    await p.click('#login-qr');
    await p.waitForSelector('#qr-box svg.qr');
    await noSideScroll(p, 'QR step');
    const box = await p.locator('#qr-box svg.qr').boundingBox();
    assert.ok(box.width >= 200 && Math.abs(box.width - box.height) < 1, `QR is ${box.width}x${box.height}`);
    await p.screenshot({ path: path.join(require('node:os').tmpdir(), 'auth-qr-phone.png') });
    await p.click('#login-back');
    await p.evaluate(() => { delete __mock.auth.twofa.u; });
    await fillLogin(p);
    await signedIn(p);
    await p.goto(BASE + '#/link?code=123456');
    await p.waitForSelector('#link-approve');
    await noSideScroll(p, 'link page');
    await p.screenshot({ path: path.join(require('node:os').tmpdir(), 'auth-link-phone.png') });
    await p.goto(BASE + '#/settings');
    await p.waitForSelector('#sec-toggle');
    await p.locator('#security-settings').scrollIntoViewIfNeeded();
    await noSideScroll(p, 'settings');
    await p.click('#sec-toggle');
    await p.waitForSelector('dialog[open] svg.qr');
    await noSideScroll(p, 'two-factor dialog');
    const dlg = await p.locator('dialog[open]').boundingBox();
    assert.ok(dlg.x >= 0 && dlg.x + dlg.width <= 390, 'dialog fits');
    assert.equal(await p.evaluate(() => { const d = document.querySelector('dialog[open]'); return d.scrollWidth <= d.clientWidth; }), true, 'dialog does not scroll sideways');
    await p.screenshot({ path: path.join(require('node:os').tmpdir(), 'auth-setup-phone.png') });
    await p.fill('dialog[open] [name=code]', '123456');
    await p.click('dialog[open] [value=on]');
    await p.waitForSelector('#sec-recovery li');
    assert.equal(await p.evaluate(() => { const d = document.querySelector('dialog[open]'); return d.scrollWidth <= d.clientWidth; }), true, 'recovery codes fit');
    await p.screenshot({ path: path.join(require('node:os').tmpdir(), 'auth-recovery-phone.png') });
    await p.click('dialog[open] [type=submit]');
    await p.goto(BASE + '#/accounts');
    await p.waitForSelector('.acc-row [data-acc=twofa]');
    await noSideScroll(p, 'accounts');
    await small.close();
  });

  await step('no script errors on any page', async () => { assert.deepEqual(problems, []); });

  await browser.close();
  console.log(`\n${results.length} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
