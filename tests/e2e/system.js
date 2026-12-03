const { chromium } = require('playwright');
// Usage: node tests/e2e/system.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
// The System page's wapa-box parts: the Update wapa-box button, and the automatic updates setting
// with what they last did, against the preview's stand-in server.
const B = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/'; const out = require('os').tmpdir();
let pass = 0, fail = 0; const check = (n, v, d = '') => { console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); v ? pass++ : fail++; };
(async () => { const b = await chromium.launch(); const e = [];
const p = await b.newPage({ viewport: { width: 1280, height: 1400 } }); p.on('pageerror', x => e.push(x.message));
const snack = () => p.textContent('#snackbar');
await p.goto(B + '#/system'); await p.waitForSelector('#auto-box'); await p.waitForTimeout(800);
// the setting, as the server has it
check('shows the setting: every night', await p.inputValue('#auto-mode') === 'nightly');
check('shows the hour for nightly', await p.isVisible('#auto-hour') && await p.inputValue('#auto-hour') === '4' && /04:00/.test(await p.textContent('#auto-hour')));
check('shows "only once tests pass" on', await p.getAttribute('[data-auto="requireChecks"]', 'aria-pressed') === 'true');
check('says it waits while someone watches', /waits until nobody is/.test(await p.textContent('#auto-note')));
const last = await p.textContent('#auto-last');
check('shows the last result, and the last update', /Last looked .*tests failed for 9c1e2f4/.test(last) && /Last update .*System updates from the app/.test(last), last);
check('a skipped version reads as a problem', await p.getAttribute('#auto-last', 'data-tone') === 'bad');
await p.screenshot({ path: out + '/system-auto.png', fullPage: true });
// changing it saves on the server
await p.selectOption('#auto-mode', 'asap'); await p.waitForTimeout(300);
check('choosing "as soon as found" saves', await p.evaluate(() => __mock.auto.mode) === 'asap' && /As soon as found/.test(await snack()));
check('the hour hides', await p.isHidden('#auto-hour'));
await p.click('[data-auto="requireChecks"]'); await p.waitForTimeout(300);
check('the tests switch saves', await p.evaluate(() => __mock.auto.requireChecks) === false && await p.getAttribute('[data-auto="requireChecks"]', 'aria-pressed') === 'false');
await p.selectOption('#auto-mode', 'nightly'); await p.waitForTimeout(300);
await p.selectOption('#auto-hour', '2'); await p.waitForTimeout(300);
check('the hour saves', await p.evaluate(() => __mock.auto.hour) === 2 && /Every night at 02:00/.test(await snack()));
await p.selectOption('#auto-mode', 'off'); await p.waitForTimeout(300);
check('off saves', await p.evaluate(() => __mock.auto.mode) === 'off');
// without a Jellyfin key the note says so
await p.evaluate(() => { __mock.auto.watchCheck = false; }); await p.goto(B + '#/'); await p.goto(B + '#/system'); await p.waitForSelector('#auto-box'); await p.waitForTimeout(600);
check('without a Jellyfin key it says it can\'t see who is watching', /can't see whether anyone is watching/.test(await p.textContent('#auto-note')) && /setup\.sh jellyfin/.test(await p.textContent('#auto-note')));
// the bell heard about the skipped version, once
const bell = await p.evaluate(() => notifyList().filter(n => n.id.startsWith('auto:')).map(n => n.title));
check('the bell tells about the skipped version once', bell.length === 1 && bell[0] === 'wapa-box update skipped', JSON.stringify(bell));
// Update wapa-box
check('Update wapa-box is there beside Run all updates', await p.isVisible('#sys-wapa') && await p.isEnabled('#sys-wapa'));
await p.click('#sys-wapa'); await p.waitForSelector('dialog[open]');
check('asks first, saying it leaves Arch packages alone', /Update wapa-box now\?/.test(await p.textContent('dialog[open]')) && /Arch packages, Shoko Server, and Jellyseerr stay/.test(await p.textContent('dialog[open]')));
await p.click('dialog[open] [value=yes]'); await p.waitForTimeout(700);
check('runs, with the buttons off', await p.isDisabled('#sys-wapa') && await p.isDisabled('#sys-run'));
await p.waitForFunction(() => /Finished/.test(document.querySelector('#sys-status').textContent), null, { timeout: 15000 });
const status = await p.textContent('#sys-status');
check('finishes, as a wapa-box update', /^wapa-box update: Finished/.test(status), status);
check('steps: wapa-box and the check, no Arch packages', /wapa-box/.test(await p.textContent('#sys-steps')) && !/Arch packages/.test(await p.textContent('#sys-steps')));
check('the output shows', /Fast-forward/.test(await p.textContent('#sys-log')));
check('no restart asked for', await p.isHidden('#sys-restart'));
await p.screenshot({ path: out + '/system-wapa.png', fullPage: true });
// Imports: what the importer did with finished downloads, each download once with its latest result
const imp = await p.textContent('#imp-body');
check('Imports shows when it last ran and its message', /last ran/.test(imp) && /1 imported, 1 not recognised\./.test(await p.textContent('#imp-message')), imp.slice(0, 120));
check('one line per download, the latest result only', (await p.$$('#imp-body [data-import]')).length === 6 && (await p.$$('#imp-body [data-import="imported"]')).length === 2);
check('an import says where it went', /Starfall Courier - 07[\s\S]*to \/srv\/media\/anime\/Starfall Courier/.test(imp));
check('one that was not recognised says why, as a problem', await p.getAttribute('#imp-body [data-import="not recognised"]', 'data-state') === 'failed' && /doesn't know a show by this name/.test(imp));
check('the bell stays quiet about imports while this page shows them', await p.evaluate(() => notifyList().filter(n => n.id.startsWith('imp:')).length) === 0);
// the bell tells a new failure once, from another page
await p.goto(B + '#/'); await p.waitForTimeout(400);
await p.evaluate(async () => {
  __mock.autoImport.items.unshift({ hash: 'Z'.repeat(40), name: 'Mystery.File', outcome: 'failed', target: null, reason: 'disk full', at: new Date().toISOString() });
  await checkImports(); await checkImports();
});
const told = await p.evaluate(() => notifyList().filter(n => n.id.startsWith('imp:')).map(n => `${n.title}|${n.text}`));
check('a new failed import is told once', told.length === 1 && told[0] === 'Import failed|Mystery.File: disk full', JSON.stringify(told));
// no report file: not set up
await p.evaluate(() => { __mock.autoImport.checked = null; }); await p.goto(B + '#/system'); await p.waitForSelector('#imp-body p'); await p.waitForTimeout(300);
check('without a report it says the importer is not set up', /isn't set up on this server/.test(await p.textContent('#imp-body')));
// who signs in without two-factor, beside the lockdown
check('nobody exempt: every account needs two-factor', /Every account needs two-factor from outside\./.test(await p.textContent('#lock-twofa')));
await p.evaluate(() => { __mock.auth.exempt['b'.repeat(32)] = true; __mock.auth.exempt['d'.repeat(32)] = true; });
await p.goto(B + '#/'); await p.goto(B + '#/system'); await p.waitForSelector('#lock-twofa:not([hidden])'); await p.waitForTimeout(300);
check('exempt accounts are named', /Sign in without two-factor: Ines, Guest/.test(await p.textContent('#lock-twofa')), await p.textContent('#lock-twofa'));
// Disks: free space bars, each disk's health, and the warnings
await p.waitForSelector('#disk-body [data-mount]');
const disk = await p.textContent('#disk-body');
check('Disks shows the warnings first', /4 need attention/.test(disk) && (await p.$$('#disk-body [data-disk-warning]')).length === 4, disk.slice(0, 160));
check('a new drive not in use links to the Drives tab', (await p.$$('#disk-body [data-disk-warning="drive"] a[href="#/tools?drives"]')).length === 2);
check('a free space tile per filesystem, the low one marked', (await p.$$('#disk-body [data-mount]')).length === 4 && await p.getAttribute('#disk-body [data-mount="/srv/media"]', 'data-tone') === 'warn');
check('a healthy disk reads as healthy', await p.getAttribute('#disk-body [data-disk="nvme0n1"]', 'data-state') === 'done' && /Healthy[\s\S]*41 °C[\s\S]*4% worn/.test(await p.textContent('#disk-body [data-disk="nvme0n1"]')));
check('pending sectors read as a problem', await p.getAttribute('#disk-body [data-disk="sda"]', 'data-state') === 'failed' && /8 pending/.test(await p.textContent('#disk-body [data-disk="sda"]')));
check('a disk without SMART says why', await p.getAttribute('#disk-body [data-disk="sdb"]', 'data-state') === 'skipped' && /doesn't report SMART/.test(await p.textContent('#disk-body [data-disk="sdb"]')));
check('the serial is hidden but for the last characters', /serial \*\*\*\*2PQR/.test(disk) && !/WD-/.test(disk));
await p.goto(B + '#/'); await p.waitForTimeout(300);
await p.evaluate(async () => {
  __mock.disksReport.warnings.push({ id: 'smart:a1', kind: 'smart', target: 'x', text: 'SMART says Samsung SSD 980 500GB (/dev/nvme0n1) is failing.', since: new Date().toISOString() });
  await checkDisks(); await checkDisks();
});
const diskTold = await p.evaluate(() => notifyList().filter(n => n.id.startsWith('disk:')).map(n => n.title));
check('a new disk warning is told once, the ones seen on the System page are not', diskTold.length === 1 && diskTold[0] === 'Disk needs attention', JSON.stringify(diskTold));
await p.evaluate(() => { __mock.disksReport.checked = null; }); await p.goto(B + '#/system'); await p.waitForSelector('#disk-body p'); await p.waitForTimeout(300);
check('without a report it says to run install.sh', /disk check isn't on this server yet/.test(await p.textContent('#disk-body')));
check('no page errors', !e.length, e.join(' | '));
console.log(`\n${pass} passed, ${fail} failed`); await b.close(); })();
