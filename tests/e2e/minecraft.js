const { chromium } = require('playwright');
// Usage: node tests/e2e/minecraft.js [http://127.0.0.1:PORT]   (the repo served as static files; see run.sh)
// The server tools page's Minecraft tab (minecraft.js) against the preview's stand-in server.
// First off, as after a plain install: no tab, no trace of Minecraft, and nothing asked but
// whether it's there. Then set up: the server's state, stop and start, the console (the command
// in the body), the whitelist and operators, settings (only what changed, as JSON), friends
// outside (asks first, and says the router is the owner's), world backups and a Paper update as
// actions, and the phone width.
const B = (process.argv[2] || 'http://127.0.0.1:8791') + '/preview/'; const out = require('os').tmpdir();
let pass = 0, fail = 0; const check = (n, v, d = '') => { console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); v ? pass++ : fail++; };
(async () => { const b = await chromium.launch(); const e = [];
const p = await b.newPage({ viewport: { width: 1280, height: 1200 } }); p.on('pageerror', x => e.push(x.message));

const snack = () => p.textContent('#snackbar');
const mc = () => p.evaluate(() => JSON.parse(JSON.stringify(__mock.tools.mc)));
const tabs = () => p.$$eval('#tools-tabs [data-tools-show]', x => x.map(c => c.textContent.trim()).join(','));
await p.goto(B + '#/'); await p.waitForTimeout(500);
await p.evaluate(() => { __mock.auth.enable('u'); __mock.tools.tick = 300; const f = window.fetch; window.__urls = []; window.fetch = (u, o) => { window.__urls.push(String(u)); return f(u, o); }; });

// ---------- Off: installed without --with-minecraft ----------
await p.evaluate(() => { location.hash = '#/tools'; }); await p.waitForSelector('#tools-tabs [data-tools-show]'); await p.waitForTimeout(300);
check('off: the tabs are Packages, Files, Shares, Backups, Drives, Bluetooth, Network, VPN', await tabs() === 'Packages,Files,Shares,Backups,Drives,Bluetooth,Network,VPN', await tabs());
check('off: no Minecraft section on the page', await p.locator('#mc-body, [data-tools-tab="minecraft"]').count() === 0);
check('off: the word Minecraft is nowhere on the page', !/Minecraft/i.test(await p.evaluate(() => document.body.innerText)));
check('off: the page only asked whether it is there', await p.evaluate(() => __urls.filter(u => u.includes('/status/tools/mc')).every(u => u.endsWith('/status/tools/mc'))));
await p.evaluate(() => { location.hash = '#/'; }); await p.waitForTimeout(300);
await p.evaluate(() => { location.hash = '#/tools?minecraft'; }); await p.waitForSelector('#tools-tabs [data-tools-show]'); await p.waitForTimeout(300);
check('off: #/tools?minecraft shows another tab, not an empty page',
  await p.locator('[data-tools-tab]:not([hidden])').count() === 1 && await p.locator('#mc-body').count() === 0);

// ---------- On ----------
await p.evaluate(() => { __mock.tools.mc.installed = true; location.hash = '#/'; }); await p.waitForTimeout(300);
await p.evaluate(() => { location.hash = '#/tools?minecraft'; }); await p.waitForSelector('#mc-state');
check('on: a Minecraft tab last, after VPN', await tabs() === 'Packages,Files,Shares,Backups,Drives,Bluetooth,Network,VPN,Minecraft', await tabs());
check('#/tools?minecraft opens it', await p.isVisible('[data-tools-tab="minecraft"]') && await p.isHidden('[data-tools-tab="packages"]'));
let facts = await p.textContent('#mc-facts');
check('running, with Paper\'s version and build', /Running/.test(await p.textContent('#mc-state')) && /Paper 26\.3 · build 41/.test(facts), facts);
check('players and speed', /2 of 20: Alex, Steve/.test(facts) && /20\.0 · 20\.0 · 20\.0 ticks a second/.test(facts), facts);
check('says where friends join, home only', /192\.168\.1\.20.*port 25565/.test(facts) && /home network only/.test(facts), facts);
check('Start is off while it runs', await p.isDisabled('[data-mc-svc="start"]') && await p.isEnabled('[data-mc-svc="stop"]'));
// console
await p.waitForFunction(() => /anyone seen my horse/.test(document.querySelector('#mc-log')?.textContent || ''));
check('the console shows the server\'s log', true);
await p.click('#mc-cmd button[type=submit]'); await p.waitForTimeout(300);
check('an empty command is refused on the page', /Type a command/.test(await snack()) && (await mc()).commands.length === 0);
await p.fill('#mc-cmd input[name=cmd]', '/list'); await p.click('#mc-cmd button[type=submit]'); await p.waitForSelector('#mc-answer');
check('a command goes to the server, and its answer shows', /There are 2 of a max of 20/.test(await p.textContent('#mc-answer')) && (await mc()).commands.at(-1) === 'list');
check('the command went in the body, not the address', await p.evaluate(() => !__urls.some(u => u.includes('/status/tools/mc') && /mc\/cmd\/|list/.test(u))));
await p.waitForFunction(() => /\[Rcon\] list/.test(document.querySelector('#mc-log')?.textContent || ''));
check('the log shows it', true);
check('the server tools log has it', /mc-console/.test(await p.textContent('#tools-log')));
// players
await p.click('[data-mc-tab="players"]'); await p.waitForSelector('#mc-whitelist .mc-player');
check('players: online, the whitelist, operators', await p.locator('#mc-online .mc-player').count() === 2
  && await p.locator('#mc-whitelist .mc-player').count() === 2 && /level 4/.test(await p.textContent('#mc-ops')));
await p.fill('#mc-wl-add input[name=name]', 'bad name!'); await p.click('#mc-wl-add button[type=submit]'); await p.waitForTimeout(300);
check('a bad player name isn\'t sent', (await mc()).whitelist.length === 2 && await p.evaluate(() => !__urls.some(u => /whitelist-add/.test(u))));
await p.fill('#mc-wl-add input[name=name]', 'Kai_07'); await p.click('#mc-wl-add button[type=submit]');
await p.waitForSelector('#mc-whitelist [data-player="Kai_07"]');
check('adds a player to the whitelist', /Added Kai_07/.test(await snack()) && (await mc()).whitelist.includes('Kai_07'));
await p.click('#mc-whitelist [data-player="Kai_07"] [data-mc-player="whitelist-remove"]');
await p.waitForFunction(() => !document.querySelector('#mc-whitelist [data-player="Kai_07"]'));
check('and removes them', !(await mc()).whitelist.includes('Kai_07'));
await p.fill('#mc-wl-add input[name=name]', 'NoSuchPlayer'); await p.click('#mc-wl-add button[type=submit]'); await p.waitForTimeout(500);
check('the server\'s refusal shows', /does not exist/.test(await snack()));
await p.click('#mc-online [data-player="Steve"] [data-mc-player="op"]'); await p.waitForSelector('dialog[open]');
check('making an operator asks first', /Make Steve an operator\?/.test(await p.textContent('dialog[open]')));
await p.click('dialog[open] [value=yes]'); await p.waitForSelector('#mc-ops [data-player="Steve"]');
check('Steve is an operator', (await mc()).ops.some(o => o.name === 'Steve'));
await p.click('#mc-ops [data-player="Steve"] [data-mc-player="deop"]'); await p.waitForFunction(() => !document.querySelector('#mc-ops [data-player="Steve"]'));
check('and not any more', !(await mc()).ops.some(o => o.name === 'Steve'));
await p.click('#mc-online [data-player="Steve"] [data-mc-player="kick"]'); await p.waitForFunction(() => !document.querySelector('#mc-online [data-player="Steve"]'));
check('kicks a player', /Kicked Steve/.test(await snack()));
await p.screenshot({ path: out + '/minecraft-players.png', fullPage: true });
// settings
await p.click('[data-mc-tab="settings"]'); await p.waitForSelector('#mc-props');
check('settings show the server\'s', await p.inputValue('#mc-props [name=motd]') === 'A wapa-box Minecraft server'
  && await p.inputValue('#mc-props [name=difficulty]') === 'easy' && await p.getAttribute('[data-mc-flag="pvp"]', 'aria-pressed') === 'true');
await p.click('#mc-props button[type=submit]'); await p.waitForTimeout(300);
check('nothing changed: nothing sent', /Nothing changed/.test(await snack()) && (await mc()).bodies.length === 0);
await p.fill('#mc-props [name=motd]', 'Welcome home'); await p.selectOption('#mc-props [name=difficulty]', 'hard'); await p.click('[data-mc-flag="pvp"]');
await p.click('#mc-props button[type=submit]'); await p.waitForTimeout(600);
const sent = (await mc()).bodies.at(-1);
check('sends only what changed, as JSON', JSON.stringify(sent?.body) === JSON.stringify({ motd: 'Welcome home', difficulty: 'hard', pvp: false })
  && /application\/json/.test(sent?.type), JSON.stringify(sent));
check('saved', (await mc()).props.motd === 'Welcome home' && (await mc()).pvp === false && /Saved/.test(await snack()));
await p.fill('#mc-props [name=viewDistance]', '64'); await p.click('#mc-props button[type=submit]'); await p.waitForTimeout(300);
check('a view distance out of range isn\'t sent', (await mc()).bodies.length === 1);
await p.fill('#mc-props [name=viewDistance]', '10');
// friends outside
await p.click('#mc-outside'); await p.waitForSelector('dialog[open]');
const ask = await p.textContent('dialog[open]');
check('friends outside asks first, and leaves the router to the owner', /forward TCP port 25565 on your router/.test(ask) && /never changes the router/.test(ask), ask);
await p.click('dialog[open] [value=no]'); await p.waitForTimeout(300);
check('Cancel leaves it off', (await mc()).outside === false);
await p.click('#mc-outside'); await p.waitForSelector('dialog[open]'); await p.click('dialog[open] [value=yes]'); await p.waitForTimeout(500);
check('on: open to everyone', (await mc()).outside === true && await p.getAttribute('#mc-outside', 'aria-pressed') === 'true'
  && /open to everyone/.test(await p.textContent('#mc-facts')));
await p.click('#mc-outside'); await p.waitForTimeout(500);
check('off again without asking', (await mc()).outside === false && /home network only/.test(await p.textContent('#mc-facts')));
await p.screenshot({ path: out + '/minecraft-settings.png', fullPage: true });
// backups and an update
await p.click('[data-mc-tab="backups"]'); await p.waitForSelector('#mc-backups .mc-backup');
check('lists the world backups, and where they are', await p.locator('#mc-backups .mc-backup').count() === 1 && /\/srv\/backups\/minecraft/.test(await p.textContent('#mc-body')));
await p.click('#mc-backup-now'); await p.waitForSelector('dialog[open]');
check('Back up now asks first', /Back up the world now\?/.test(await p.textContent('dialog[open]')));
await p.click('dialog[open] [value=yes]');
await p.waitForFunction(() => document.querySelectorAll('#mc-backups .mc-backup').length === 2, null, { timeout: 10000 });
check('it runs as an action and the list grows', /Backed up the world/.test(await p.textContent('#mc-job')) && /mc-backup/.test(await p.textContent('#tools-log')));
const name = await p.getAttribute('#mc-backups .mc-backup', 'data-mc-backup');
await p.click(`[data-mc-backup="${name}"] [data-mc-backup-delete]`); await p.waitForSelector('dialog[open]'); await p.click('dialog[open] [value=yes]'); await p.waitForTimeout(500);
check('deletes a world backup', await p.locator('#mc-backups .mc-backup').count() === 1 && !(await mc()).backups.some(x => x.name === name));
await p.click('#mc-update-check'); await p.waitForSelector('#mc-update');
check('a newer Paper build is found', /build 44 is out \(this is 41\)/.test(await p.textContent('#mc-update-line')));
await p.click('#mc-update'); await p.waitForSelector('dialog[open]');
check('the update asks first and says a backup comes first', /backup is made first/.test(await p.textContent('dialog[open]')));
await p.click('dialog[open] [value=yes]');
await p.waitForFunction(() => /build 44/.test(document.querySelector('#mc-facts')?.textContent || ''), null, { timeout: 10000 });
check('updated to build 44', (await mc()).build === 44);
// stop, start
await p.click('[data-mc-svc="stop"]'); await p.waitForSelector('dialog[open]');
check('stopping with players on asks first', /1 player is playing/.test(await p.textContent('dialog[open]')));
await p.click('dialog[open] [value=yes]');
await p.waitForFunction(() => /^Stopped/.test(document.querySelector('#mc-state')?.textContent || ''), null, { timeout: 5000 });
check('stops', (await mc()).state === 'inactive' && await p.isEnabled('[data-mc-svc="start"]'));
await p.click('[data-mc-tab="console"]'); await p.waitForTimeout(300);
check('stopped: the console says to start it', await p.isDisabled('#mc-cmd input[name=cmd]') && /Start the server/.test(await p.textContent('#mc-panel')));
await p.click('[data-mc-svc="start"]');
await p.waitForFunction(() => /^Running/.test(document.querySelector('#mc-state')?.textContent || ''), null, { timeout: 5000 });
check('starts', (await mc()).state === 'active');
const LOGGED = ['mc-whitelist-add', 'mc-op', 'mc-kick', 'mc-settings', 'mc-outside', 'mc-backup-delete', 'mc-stop', 'mc-start'];
// The log is drawn again after each action: wait for it rather than read it mid-draw.
await p.waitForFunction(a => a.every(x => (document.querySelector('#tools-log')?.textContent || '').includes(x)), LOGGED, { timeout: 8000 }).catch(() => {});
const log = await p.textContent('#tools-log');
check('every action is in the server tools log', LOGGED.every(a => log.includes(a)), log.slice(0, 400));
await p.screenshot({ path: out + '/minecraft.png', fullPage: true });
// No EULA: the server doesn't start, and the page says how to agree
await p.evaluate(() => { Object.assign(__mock.tools.mc, { eula: false, state: 'inactive' }); location.hash = '#/'; }); await p.waitForTimeout(300);
await p.evaluate(() => { location.hash = '#/tools?minecraft'; }); await p.waitForSelector('#mc-state');
check('without the EULA: says so, and Start is off', /EULA isn't accepted/.test(await p.textContent('#mc-top')) && /--accept-minecraft-eula/.test(await p.textContent('#mc-top'))
  && await p.isDisabled('[data-mc-svc="start"]'));
check('no page errors', !e.length, e.join(' | '));
// phone width
await p.evaluate(() => { Object.assign(__mock.tools.mc, { eula: true, state: 'active' }); });
const m = await b.newPage({ viewport: { width: 375, height: 760 } }); m.on('pageerror', x => e.push(x.message));
await m.goto(B + '#/'); await m.waitForTimeout(400);
await m.evaluate(() => { __mock.auth.enable('u'); __mock.tools.mc.installed = true; location.hash = '#/tools?minecraft'; }); await m.waitForSelector('#mc-state');
for (const t of ['console', 'players', 'settings', 'backups']) {
  await m.click(`[data-mc-tab="${t}"]`); await m.waitForTimeout(600);
  check(`phone: ${t} without sideways scroll`, await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
}
await m.screenshot({ path: out + '/minecraft-phone.png', fullPage: true });
check('no page errors on the phone', !e.length, e.join(' | '));
console.log(`\n${pass} passed, ${fail} failed`); process.exitCode = fail ? 1 : 0; await b.close(); })();
