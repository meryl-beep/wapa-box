const { chromium } = require('playwright');
// Usage: node tests/e2e/accounts.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
const B = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/'; const out = require('os').tmpdir();
let pass = 0, fail = 0; const check = (n, v, d = '') => { console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); v ? pass++ : fail++; };
(async () => { const b = await chromium.launch(); const e = [];
const p = await b.newPage({ viewport: { width: 1280, height: 1000 } }); p.on('pageerror', x => e.push(x.message));
const snack = () => p.textContent('#snackbar');
await p.goto(B + '#/settings'); await p.waitForSelector('#settings-accounts'); await p.waitForTimeout(600);
check('Settings links to Accounts for admins', await p.isVisible('#settings-accounts'));
await p.click('#settings-accounts'); await p.waitForSelector('.acc-row');
check('lists the accounts', await p.locator('.acc-row').count() === 4 && /Ines/.test(await p.textContent('#acc-list')));
check('admin row: always manages, own rights locked', /admins always can/.test(await p.textContent('.acc-row[data-id="u"]')) && await p.isDisabled('.acc-row[data-id="u"] [data-acc="admin"]') && await p.isDisabled('.acc-row[data-id="u"] [data-acc="remove"]'));
const B32 = 'b'.repeat(32), C32 = 'c'.repeat(32), D32 = 'd'.repeat(32);
check('levels shown: own, default, none', await p.inputValue(`[data-level="${B32}"]`) === 'manage' && await p.inputValue(`[data-level="${C32}"]`) === 'view' && await p.inputValue(`[data-level="${D32}"]`) === 'none' && /the default/.test(await p.textContent(`.acc-row[data-id="${C32}"]`)));
check('library limits shown', /1 of 3 libraries/.test(await p.textContent(`.acc-row[data-id="${C32}"]`)));
await p.screenshot({ path: out + '/accounts.png' });
await p.selectOption(`[data-level="${C32}"]`, 'none'); await p.waitForTimeout(300);
check('changing a level saves on the server', await p.evaluate(c => __mock.perms.users[c], C32) === 'none');
await p.selectOption('[data-level="default"]', 'none'); await p.waitForTimeout(300);
check('default level saves', await p.evaluate(() => __mock.perms.default) === 'none');
// add
await p.click('#acc-add'); await p.fill('dialog[open] [name=name]', 'Mika'); await p.fill('dialog[open] [name=pw]', 'secret1'); await p.fill('dialog[open] [name=pw2]', 'nope'); await p.click('dialog[open] [value=add]'); await p.waitForTimeout(200);
check('mismatched passwords refused', /don't match/.test(await snack()) && await p.evaluate(() => __mock.accounts.length) === 4);
await p.fill('dialog[open] [name=pw2]', 'secret1'); await p.click('dialog[open] [value=add]'); await p.waitForTimeout(700);
check('adds an account', await p.evaluate(() => __mock.accounts.some(a => a.Name === 'Mika')) && /Mika/.test(await p.textContent('#acc-list')));
// password
await p.click(`.acc-row[data-id="${B32}"] [data-acc="password"]`); await p.fill('dialog[open] [name=pw]', 'newpass'); await p.fill('dialog[open] [name=pw2]', 'newpass'); await p.click('dialog[open] [value=set]'); await p.waitForTimeout(600);
check('resets a password', await p.evaluate(b => __mock.passwordsSet.includes(b), B32) && /Password changed for Ines/.test(await snack()));
// libraries
await p.click(`.acc-row[data-id="${B32}"] [data-acc="libraries"]`); await p.uncheck('dialog[open] [name=all]'); await p.uncheck('dialog[open] [name=f][value="lib-movies"]'); await p.click('dialog[open] [value=save]'); await p.waitForTimeout(700);
const pol = await p.evaluate(b => __mock.accounts.find(a => a.Id === b).Policy, B32);
check('limits libraries, keeping the rest of the policy', pol.EnableAllFolders === false && pol.EnabledFolders.join() === 'lib-shows,lib-anime' && pol.IsDisabled === false, JSON.stringify(pol));
// admin, disable, remove
await p.click(`.acc-row[data-id="${B32}"] [data-acc="admin"]`); await p.waitForTimeout(700);
check('makes an admin', await p.evaluate(b => __mock.accounts.find(a => a.Id === b).Policy.IsAdministrator, B32) && /admins always can/.test(await p.textContent(`.acc-row[data-id="${B32}"]`)));
await p.click(`.acc-row[data-id="${D32}"] [data-acc="disable"]`); await p.waitForTimeout(700);
check('switches an account off', await p.evaluate(d => __mock.accounts.find(a => a.Id === d).Policy.IsDisabled, D32) && /Switched off/.test(await p.textContent(`.acc-row[data-id="${D32}"]`)));
await p.click(`.acc-row[data-id="${D32}"] [data-acc="remove"]`); check('remove asks first', /can't be brought back/.test(await p.textContent('dialog[open]')));
await p.click('dialog[open] [value=remove]'); await p.waitForTimeout(700);
check('removes an account', await p.evaluate(d => !__mock.accounts.some(a => a.Id === d), D32));
// watch-only account
await p.evaluate(() => { __mock.who.admin = false; __mock.who.downloads = 'view'; sysAdmin = null; meState = null; location.hash = '#/'; }); await p.waitForTimeout(1500);
check('non-admin: no System button', await p.isHidden('#sys-link'));
await p.goto(B + '#/downloads'); await p.waitForSelector('.dl-row');
check('watch only: sees downloads, no controls', await p.locator('.dl-row').count() >= 4 && await p.isHidden('[data-add]') && await p.isHidden('.dl-acts') && /watch downloads, but not/.test(await p.textContent('#view')));
await p.screenshot({ path: out + '/downloads-view.png', clip: { x: 260, y: 60, width: 1020, height: 420 } });
check('watch only: changing is refused even from code', await p.evaluate(() => tr('torrent-remove', { ids: [1] }).then(() => false, err => /not change/.test(err.message))) && await p.evaluate(() => fetch('/tr/', { method: 'POST', headers: { Authorization: authHeader(session.token) }, body: '{}' }).then(r => r.status)) === 403);
await p.goto(B + '#/accounts'); await p.waitForTimeout(800); check('non-admin: Accounts page refuses', /for admins/.test(await p.textContent('#view')) && await p.locator('.acc-row').count() === 0);
await p.goto(B + '#/settings'); await p.waitForTimeout(800); check('non-admin: no admin links in Settings', await p.isHidden('#settings-admin'));
await p.evaluate(() => { __mock.who.downloads = 'none'; meState = null; trState = null; location.hash = '#/search'; }); await p.waitForTimeout(1500);
check('no downloads: menu item hidden', await p.isHidden('[data-nav="downloads"]'));
await p.goto(B + '#/downloads'); await p.waitForTimeout(800); check('no downloads: page explains', /doesn't include downloads/.test(await p.textContent('#view')));
check('no page errors', !e.length, e.join(' | '));
const m = await b.newPage({ viewport: { width: 380, height: 760 } }); await m.goto(B + '#/accounts'); await m.waitForSelector('.acc-row'); check('phone: no sideways scroll', await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
console.log(`\n${pass} passed, ${fail} failed`); await b.close(); })();
