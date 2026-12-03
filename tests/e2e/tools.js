const { chromium } = require('playwright');
// Usage: node tests/e2e/tools.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
// The server tools page's Shares and Backups tabs (nastools.js) against the preview's stand-in
// server: shares on and off and writable, share users (the password in the body, never the
// address), settings backups (now, the nightly timer, download, delete), btrfs snapshots, and
// "not btrfs". At phone width too.
const B = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/'; const out = require('os').tmpdir();
let pass = 0, fail = 0; const check = (n, v, d = '') => { console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); v ? pass++ : fail++; };
(async () => { const b = await chromium.launch(); const e = [];
const p = await b.newPage({ viewport: { width: 1280, height: 1200 } }); p.on('pageerror', x => e.push(x.message));

const snack = () => p.textContent('#snackbar');
await p.goto(B + '#/'); await p.waitForTimeout(500);
await p.evaluate(() => { __mock.auth.enable('u'); __mock.tools.tick = 300; const f = window.fetch; window.__urls = []; window.fetch = (u, o) => { window.__urls.push(String(u)); return f(u, o); }; });
await p.evaluate(() => { location.hash = '#/tools'; }); await p.waitForSelector('#tools-tabs [data-tools-show]');
const tabs = await p.$$eval('#tools-tabs [data-tools-show]', x => x.map(c => c.textContent.trim()));
check('tabs: Packages, Files, Shares, Backups, Drives, Bluetooth, Network, VPN', tabs.join(',') === 'Packages,Files,Shares,Backups,Drives,Bluetooth,Network,VPN', tabs.join(','));
check('Packages shows first, the others hidden', await p.isVisible('[data-tools-tab="packages"]') && await p.isHidden('[data-tools-tab="shares"]'));
// ---------- Shares ----------
await p.click('[data-tools-show="shares"]'); await p.waitForSelector('#smb-shares .smb-share');
check('Shares lists Media, Downloads, and a library folder', await p.locator('.smb-share').count() === 3 && /Concerts/.test(await p.textContent('#smb-shares')));
check('read-only to start', await p.getAttribute('[data-share="media"] [data-share-set="rw"]', 'aria-pressed') === 'false' && /read-only/.test(await p.textContent('[data-share="media"]')));
check('a missing folder says so', /folder not there/.test(await p.textContent('[data-share="lib-concerts-concerts"]')));
check('says how to connect, for home only', /\\\\127\.0\.0\.1\\Media/.test(await p.textContent('#smb-body')) && /home only/.test(await p.textContent('#smb-body')));
await p.click('[data-share="downloads"] [data-share-set="rw"]'); await p.waitForSelector('dialog[open]');
check('writable asks first', /Make it writable\?/.test(await p.textContent('dialog[open]')));
await p.click('dialog[open] [value=yes]'); await p.waitForTimeout(500);
check('Downloads becomes writable', await p.evaluate(() => __mock.tools.nas.shares[1].rw) === true && /read-write/.test(await p.textContent('[data-share="downloads"]')));
await p.click('[data-share="media"] [data-share-set="off"]'); await p.waitForTimeout(500);
check('Media can be switched off', await p.evaluate(() => __mock.tools.nas.shares[0].on) === false && await p.isDisabled('[data-share="media"] [data-share-set="rw"]'));
await p.click('[data-share="media"] [data-share-set="on"]'); await p.waitForTimeout(500);
check('and on again', await p.evaluate(() => __mock.tools.nas.shares[0].on) === true);
// a share user
await p.click('#smb-add'); await p.waitForSelector('dialog[open] input[name=name]');
await p.fill('dialog[open] input[name=name]', 'Living Room'); await p.fill('dialog[open] input[name=pw]', 'tv-password-1'); await p.fill('dialog[open] input[name=pw2]', 'tv-password-1');
await p.click('dialog[open] [value=ok]'); await p.waitForTimeout(300);
check('a bad name is refused on the page', await p.isVisible('dialog[open]') && await p.evaluate(() => __mock.tools.nas.users.length) === 1);
await p.fill('dialog[open] input[name=name]', 'kitchen'); await p.fill('dialog[open] input[name=pw2]', 'not-the-same');
await p.click('dialog[open] [value=ok]'); await p.waitForTimeout(300);
check('passwords that differ are refused', /match/.test(await snack()) && await p.evaluate(() => __mock.tools.nas.users.length) === 1);
await p.fill('dialog[open] input[name=pw2]', 'tv-password-1');
await p.click('dialog[open] [value=ok]'); await p.waitForSelector('[data-user="kitchen"]');
check('adds the share user', /Added kitchen/.test(await snack()) && await p.evaluate(() => __mock.tools.nas.passwords.kitchen) === 'tv-password-1');
check('the password never went in an address', await p.evaluate(() => __urls.some(u => u.includes('smb/user/kitchen')) && !__urls.some(u => u.includes('tv-password'))));
await p.click('[data-user="kitchen"] [data-smb-passwd]'); await p.waitForSelector('dialog[open] input[name=pw]');
check('set password asks only for the password', await p.locator('dialog[open] input[name=name]').count() === 0);
await p.fill('dialog[open] input[name=pw]', 'short'); await p.fill('dialog[open] input[name=pw2]', 'short');
await p.click('dialog[open] [value=ok]'); await p.waitForTimeout(300);
check('a short password is refused', /at least 8/.test(await snack()));
await p.fill('dialog[open] input[name=pw]', 'newer-pass-22'); await p.fill('dialog[open] input[name=pw2]', 'newer-pass-22');
await p.click('dialog[open] [value=ok]'); await p.waitForTimeout(500);
check('sets the password', await p.evaluate(() => __mock.tools.nas.passwords.kitchen) === 'newer-pass-22');
await p.click('[data-user="kitchen"] [data-smb-remove]'); await p.waitForSelector('dialog[open]');
await p.click('dialog[open] [value=yes]'); await p.waitForTimeout(500);
check('removes the share user', await p.locator('[data-user="kitchen"]').count() === 0);
await p.screenshot({ path: out + '/tools-shares.png', fullPage: true });
// ---------- Backups ----------
await p.click('[data-tools-show="backups"]'); await p.waitForSelector('.bak-row');
check('lists the backups with size', await p.locator('.bak-row').count() === 1 && /48 MB/.test(await p.textContent('.bak-row')));
check('says the archive holds secrets', /holds secrets/.test(await p.textContent('#bak-body')) && /only root can read it/.test(await p.textContent('#bak-body')));
check('the nightly backup is off to start', await p.getAttribute('#bak-timer', 'aria-pressed') === 'false');
await p.click('#bak-timer'); await p.waitForTimeout(500);
check('turns the nightly backup on', await p.evaluate(() => __mock.tools.nas.timer) === true && await p.getAttribute('#bak-timer', 'aria-pressed') === 'true');
await p.click('#bak-now'); await p.waitForSelector('dialog[open]'); await p.click('dialog[open] [value=yes]');
await p.waitForFunction(() => document.querySelectorAll('.bak-row').length === 2, null, { timeout: 10000 });
check('Back up now runs as an action and the list grows', /Backed up 14 items/.test(await p.textContent('#bak-status')));
const name = await p.getAttribute('.bak-row', 'data-backup');
const [dl] = await Promise.all([p.waitForEvent('download'), p.click(`[data-backup="${name}"] [data-bak-download]`)]);
check('downloads the archive under its own name', dl.suggestedFilename() === name, dl.suggestedFilename());
await p.click(`[data-backup="${name}"] [data-bak-delete]`); await p.waitForSelector('dialog[open]'); await p.click('dialog[open] [value=yes]'); await p.waitForTimeout(500);
check('deletes a backup', await p.locator('.bak-row').count() === 1);
// btrfs
check('btrfs: subvolumes and snapshots', /@home/.test(await p.textContent('#btrfs-body')) && await p.locator('.snap-row').count() === 2);
check('only wapa-box\'s snapshots can be deleted', await p.locator('.snap-row [data-snap-delete]').count() === 1);
check('scrub status shows', /Finished/.test(await p.textContent('.btrfs-scrub')) && /no errors found/.test(await p.textContent('.btrfs-scrub')));
await p.click('[data-snap-take]'); await p.waitForTimeout(500);
check('takes a snapshot', await p.locator('.snap-row').count() === 3 && /read-only snapshot/.test(await snack()));
await p.click('[data-scrub]'); await p.waitForSelector('dialog[open]'); await p.click('dialog[open] [value=yes]'); await p.waitForTimeout(500);
check('starts a scrub', /Running/.test(await p.textContent('.btrfs-scrub')));
const log = await p.textContent('#tools-log');
check('the log has the NAS actions', /smb-add/.test(log) && /backup-timer/.test(log) && /btrfs-snapshot/.test(log) && !/tv-password|newer-pass/.test(log));
await p.screenshot({ path: out + '/tools-backups.png', fullPage: true });
// not btrfs, and Samba off
await p.evaluate(() => { __mock.tools.nas.btrfs = false; __mock.tools.nas.installed = false; location.hash = '#/'; }); await p.waitForTimeout(300);
await p.evaluate(() => { location.hash = '#/tools'; }); await p.waitForSelector('#tools-tabs [data-tools-show]');
check('the tab is remembered', await p.isVisible('[data-tools-tab="backups"]'));
await p.waitForSelector('#btrfs-body p'); await p.waitForTimeout(300);
check('not btrfs says so plainly', /is ext4, not btrfs/.test(await p.textContent('#btrfs-body')) && await p.locator('[data-snap-take]').count() === 0);
await p.click('[data-tools-show="shares"]'); await p.waitForTimeout(500);
check('Samba off: says how to turn it on', /Shares are off/.test(await p.textContent('#smb-body')) && /--with-samba/.test(await p.textContent('#smb-body')));
check('no page errors', !e.length, e.join(' | '));
// phone width
const m = await b.newPage({ viewport: { width: 375, height: 760 } }); m.on('pageerror', x => e.push(x.message));
await m.goto(B + '#/'); await m.waitForTimeout(400);
await m.evaluate(() => { __mock.auth.enable('u'); location.hash = '#/tools'; }); await m.waitForSelector('#tools-tabs [data-tools-show]');
for (const t of ['shares', 'backups']) {
  await m.click(`[data-tools-show="${t}"]`); await m.waitForTimeout(700);
  check(`phone: ${t} without sideways scroll`, await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}
await m.screenshot({ path: out + '/tools-phone.png', fullPage: true });
check('no page errors on the phone', !e.length, e.join(' | '));
console.log(`\n${pass} passed, ${fail} failed`); process.exitCode = fail ? 1 : 0; await b.close(); })();
