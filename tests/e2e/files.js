const { chromium } = require('playwright');
// Usage: node tests/e2e/files.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
// Server tools → Files against the preview's stand-in: browse, breadcrumbs, pages, download,
// rename, new folder, delete to the trash and for good, empty the trash, move (at once on the
// same drive, in the background to another), uploads in pieces, and all of it at a phone's width.
const B = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/'; const out = require('os').tmpdir();
let pass = 0, fail = 0; const check = (n, v, d = '') => { console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); v ? pass++ : fail++; };
(async () => { const b = await chromium.launch(); const e = [];
const p = await b.newPage({ viewport: { width: 375, height: 812 }, acceptDownloads: true }); p.on('pageerror', x => e.push(x.message));
const snack = () => p.textContent('#snackbar');
const names = () => p.$$eval('#files-list .files-row .dl-name', els => els.map(x => x.textContent.trim()));
const crumbs = () => p.$eval('#files-crumbs', n => n.textContent.replace(/\s+/g, ' ').trim());
const fits = () => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const row = name => p.locator('#files-list .files-row', { has: p.locator('.dl-name', { hasText: name }) }).first();
const act = async (name, label) => { await row(name).locator('[data-more]').click(); await row(name).getByRole('button', { name: label, exact: true }).click(); };
const settle = () => p.waitForTimeout(350);
const jobDone = () => p.waitForFunction(() => __mock.tools.job.state === 'done', null, { timeout: 8000 });
// two-factor on: the server tools open
await p.goto(B + '#/'); await p.waitForTimeout(300); await p.evaluate(() => __mock.auth.enable());
await p.goto(B + '#/tools?files'); await p.waitForSelector('#files-list .files-row'); await settle();
check('Files opens from #/tools?files, beside Packages', await p.getAttribute('#tools-tabs [data-tools-show="files"]', 'aria-pressed') === 'true' && await p.isHidden('[data-tools-tab="packages"]'));
check('a chip per folder, the first chosen', (await p.$$('#files-roots .chip')).length === 4 && await p.getAttribute('#files-roots [data-root="a1b2c3d4e5f6"]', 'aria-pressed') === 'true');
check('folders listed', JSON.stringify(await names()) === JSON.stringify(['Broken Meridian (2022)', 'Hidden Corridor (2019)', 'Pale Frequency (2021)']), JSON.stringify(await names()));
check('fits a phone', await fits());
// into a folder; the breadcrumbs lead back
await p.click('#files-list [data-open="2"]'); await settle();
check('breadcrumbs show the path', await crumbs() === 'Movies/Pale Frequency (2021)', await crumbs());
check('files with size and date', /4\.2 GB · /.test(await row('Pale Frequency (2021).mkv').textContent()));
// download: a link from the server, then the browser saves it
const [dl] = await Promise.all([p.waitForEvent('download', { timeout: 5000 }).catch(() => null), act('Pale Frequency (2021).mkv', 'Download')]);
check('Download saves the file', dl && dl.suggestedFilename() === 'Pale Frequency (2021).mkv', dl?.suggestedFilename());
check('the download is in the log', await p.evaluate(() => __mock.tools.log[0].action === 'download' && __mock.tools.log[0].target === 'Movies/Pale Frequency (2021)/Pale Frequency (2021).mkv'));
// rename, with a name the server won't take first
await act('Pale Frequency (2021).en.srt', 'Rename'); await p.waitForSelector('dialog[open] input[name="name"]');
check('rename asks, with the name filled in', await p.inputValue('dialog[open] input[name="name"]') === 'Pale Frequency (2021).en.srt');
check('the dialog fits a phone', await fits());
await p.fill('dialog[open] input[name="name"]', 'bad/name'); await p.click('dialog[open] [value="yes"]'); await settle();
check('a name with / is refused, and asked again', /cannot have \//.test(await snack()) && await p.isVisible('dialog[open] input[name="name"]'));
await p.fill('dialog[open] input[name="name"]', 'Pale Frequency (2021).eng.srt'); await p.click('dialog[open] [value="yes"]'); await settle();
check('renamed', (await names()).includes('Pale Frequency (2021).eng.srt') && /Jellyfin is rescanning Movies/.test(await p.textContent('#files-status')));
// new folder
await p.click('#files-mkdir'); await p.fill('dialog[open] input[name="name"]', 'Extras'); await p.click('dialog[open] [value="yes"]'); await settle();
check('new folder, folders first', (await names())[0] === 'Extras');
// delete: to the trash, after a confirmation
await act('Pale Frequency (2021).eng.srt', 'Delete'); await p.waitForSelector('dialog[open]');
check('delete asks first, saying it goes to the trash', /goes to the trash/.test(await p.textContent('dialog[open]')));
await p.click('dialog[open] [value="yes"]'); await settle();
check('deleted from the folder', !(await names()).includes('Pale Frequency (2021).eng.srt'));
await p.click('#files-crumbs [data-crumb="0"]'); await settle();
check('the trash shows first in the root', (await names())[0] === 'Trash');
await p.click('#files-list [data-open="0"]'); await settle();
check('the trash holds it', JSON.stringify(await names()) === JSON.stringify(['Pale Frequency (2021).eng.srt']) && await crumbs() === 'Movies/Trash');
check('no new folder or upload in the trash; Empty trash is there', await p.isDisabled('#files-mkdir') && await p.isDisabled('#files-upload') && await p.isVisible('#files-empty'));
await act('Pale Frequency (2021).eng.srt', 'Delete for good'); await p.waitForSelector('dialog[open]');
check('deleting for good says it cannot be undone', /cannot be brought back/.test(await p.textContent('dialog[open]')));
await p.click('dialog[open] [value="yes"]'); await jobDone(); await p.waitForTimeout(900);
check('deleted for good, in the background', (await names()).length === 0 && /The trash is empty/.test(await p.textContent('#files-list')), JSON.stringify(await names()));
// empty the trash
await p.click('#files-crumbs [data-crumb="0"]'); await settle();
await act('Hidden Corridor (2019)', 'Delete'); await p.click('dialog[open] [value="yes"]'); await settle();
await p.click('#files-list [data-open="0"]'); await settle();
await p.click('#files-empty'); await p.waitForSelector('dialog[open]');
check('empty trash asks first, with how many', /Deletes the 1 item/.test(await p.textContent('dialog[open]')));
await p.click('dialog[open] [value="yes"]'); await jobDone(); await p.waitForTimeout(900);
check('the trash is emptied', /The trash is empty/.test(await p.textContent('#files-list')));
// the downloads: pages of 200, a long name that wraps
await p.click('#files-roots [data-root="c3d4e5f6a1b2"]'); await settle();
check('a big folder comes in pages', (await p.$$('#files-list .files-row')).length === 200 && /Show more \(33\)/.test(await p.textContent('#files-more')));
check('a long name wraps on a phone', await fits());
await p.click('#files-more'); await settle();
check('Show more brings the rest', (await p.$$('#files-list .files-row')).length === 233 && await p.isHidden('#files-more'));
// move to another drive: picked in the dialog, runs in the background
await act('Starfall.Courier.S01.1080p', 'Move'); await p.waitForSelector('dialog[open] .files-pick-dir, dialog[open] .files-pick p');
await p.click('dialog[open] [data-pick-root="b2c3d4e5f6a1"]'); await p.waitForSelector('dialog[open] [data-pick-dir="Harbor Lights"]');
check('the picker fits a phone', await fits());
await p.click('dialog[open] [value="yes"]'); await p.waitForSelector('dialog[open]');
check('move asks first, naming where', /Into Shows\./.test(await p.textContent('dialog[open]')));
await p.click('dialog[open] [value="yes"]'); await p.waitForTimeout(200);
check('moving to another drive runs in the background', /Moving Starfall\.Courier\.S01\.1080p/.test(await p.textContent('#files-status')));
await jobDone(); await p.waitForTimeout(900);
check('moved', !(await names()).includes('Starfall.Courier.S01.1080p') && await p.evaluate(() => !!__mock.files.tree.b2c3d4e5f6a1.kids['Starfall.Courier.S01.1080p']));
// a move on the same drive is at once
await p.click('#files-roots [data-root="a1b2c3d4e5f6"]'); await settle();
await act('Broken Meridian (2022)', 'Move'); await p.waitForSelector('dialog[open] [data-pick-dir]');
await p.click('dialog[open] [data-pick-root="b2c3d4e5f6a1"]'); await p.waitForSelector('dialog[open] [data-pick-dir="Harbor Lights"]');
await p.click('dialog[open] [data-pick-dir="Harbor Lights"]'); await p.waitForSelector('dialog[open] [data-pick-dir="Season 1"]');
await p.click('dialog[open] [value="yes"]'); await p.waitForSelector('dialog[open]'); await p.click('dialog[open] [value="yes"]'); await settle();
check('a move on the same drive is done at once', /Moved Broken Meridian \(2022\) to Shows\/Harbor Lights/.test(await p.textContent('#files-status'))
  && await p.evaluate(() => !!__mock.files.tree.b2c3d4e5f6a1.kids['Harbor Lights'].kids['Broken Meridian (2022)']));
// upload: 20 MB in pieces of 8 MB
await p.setInputFiles('#files-pick', [{ name: 'clip one.mkv', mimeType: 'video/x-matroska', buffer: Buffer.alloc(20 * 1024 * 1024, 7) }, { name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) }]);
await p.waitForFunction(() => /Uploaded 2 files/.test(document.querySelector('#files-status').textContent), null, { timeout: 15000 }); await settle();
const pieces = await p.evaluate(() => Object.values(__mock.files.uploads).map(u => u.pieces));
check('uploads come in pieces of 8 MB at most', JSON.stringify(pieces) === JSON.stringify([[8388608, 8388608, 4194304], [0]]), JSON.stringify(pieces));
check('the uploads are listed', (await names()).includes('clip one.mkv') && (await names()).includes('empty.txt'));
await p.setInputFiles('#files-pick', [{ name: 'clip one.mkv', mimeType: 'video/x-matroska', buffer: Buffer.alloc(10, 1) }]); await p.waitForTimeout(800);
check('an upload over a file there is refused', /something by that name/.test(await snack()));
check('the server tools log has the changes', await p.evaluate(() => ['upload', 'move', 'empty trash', 'delete', 'new folder', 'rename'].every(a => __mock.tools.log.some(l => l.action === a))));
await p.screenshot({ path: out + '/files-phone.png', fullPage: true });
// the Packages tab is still there
await p.click('#tools-tabs [data-tools-show="packages"]'); await settle();
check('Packages switches back', await p.isVisible('[data-tools-tab="packages"]') && await p.isHidden('#files-box') && /#\/tools$/.test(p.url()));
// without two-factor, or away from home, the page says why
await p.evaluate(() => { delete __mock.auth.twofa.u; }); await p.goto(B + '#/'); await p.goto(B + '#/tools?files'); await p.waitForTimeout(700);
check('without two-factor it says to turn it on', /Turn on two-factor first/.test(await p.textContent('#view')) && !(await p.$('#files-box')));
await p.evaluate(() => { __mock.auth.enable(); __mock.tools.away = true; }); await p.goto(B + '#/'); await p.goto(B + '#/tools?files'); await p.waitForTimeout(700);
check('away from home it says home only', /work from home only/.test(await p.textContent('#view')));
check('no page errors', !e.length, e.join(' | '));
console.log(`\n${pass} passed, ${fail} failed`); await b.close(); process.exit(fail ? 1 : 0); })();
