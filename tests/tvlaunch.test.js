// Play on TV (PLAN 2.10c) around tv-launch.py, which tests/tvlaunch_test.py tests itself: nginx's
// /tv/ (home only, any signed-in account, the account from the sign-in check and never from the
// browser), kiosk.sh starting the launcher inside cage before the browser and stopping it after,
// and install.sh's Play on TV section run in a sandbox (RetroArch's settings for the TV, the
// socket's folder, the saves group, and turning it off again).
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { freePort } = require('./port');

const ROOT = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const INSTALL = read('install.sh');
const onPath = cmd => (process.env.PATH || '').split(':').some(d => d && fs.existsSync(path.join(d, cmd)));
const linuxBash = process.platform === 'linux' && fs.existsSync('/bin/bash');

function run(cmd, args, env) {
  return new Promise(resolve => {
    const p = spawn(cmd, args, { env });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    p.on('close', code => resolve({ code, out }));
  });
}

// ---------- The same socket everywhere ----------

test('nginx, the launcher and install.sh agree on the socket, in a folder wapa-tv may make it in', () => {
  assert.match(read('tv-launch.py'), /^SOCKET = os\.environ\.get\('WAPA_TV_SOCKET', '\/run\/wapa-box-tv\/tv\.sock'\)$/m);
  const ngx = read('nginx.conf');
  const uses = ngx.match(/http:\/\/unix:\/run\/wapa-box-tv\/[^:]*:/g);
  assert.deepEqual([...new Set(uses)], ['http://unix:/run/wapa-box-tv/tv.sock:']);
  assert.match(INSTALL, /^d \/run\/wapa-box-tv 2750 wapa-tv \$ngx_group -$/m);
  // Every /tv/ location but the catch-all is marked, so it exists only with Play on TV.
  const tvLocations = ngx.split('\n').filter(l => /location [~=]* *"?\^?\/tv\//.test(l));
  assert.deepEqual(tvLocations.map(l => l.trim()),
    ['#@TV location ~ "^/tv/(play|stop)\\z" {', '#@TV location = /tv/state {', 'location /tv/ {']);
});

// ---------- nginx ----------

const NGINX = ['/usr/sbin/nginx', '/usr/bin/nginx'].find(f => fs.existsSync(f));
const UID = 'a'.repeat(32);

// The site with the #@TV lines (or without), at home or from outside, in a real nginx; the sign-in
// check (access.sh's /check/account) and the launcher are stand-ins on ports of their own.
async function tvSite({ home = true, tv = true } = {}, fn) {
  const checks = [];
  const reached = [];
  const account = http.createServer((req, res) => {
    const token = /^MediaBrowser .*Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
    checks.push(`${req.method} ${req.url} ${token || '-'}`);
    if (req.url !== '/check/account') return res.writeHead(404).end();
    if (token === 'good') return res.writeHead(204, { 'X-Wapa-User-Id': UID, 'X-Wapa-User': 'alex' }).end();
    if (token === 'noid') return res.writeHead(204).end();   // a check that says yes and nothing more
    return res.writeHead(401).end();
  });
  const launcher = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      reached.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url === '/tv/state') return res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end('{"running":false,"last":null}');
      return res.writeHead(204).end();
    });
  });
  for (const s of [account, launcher]) {
    await new Promise(r => s.listen(0, '127.0.0.1', r));
    s.unref();
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-tv-nginx-'));
  fs.chmodSync(dir, 0o755);
  fs.writeFileSync(path.join(dir, 'index.html'), 'wapa-box');
  fs.chmodSync(path.join(dir, 'index.html'), 0o644);
  const listen = await freePort();
  let text = read('nginx.conf').split('\n').filter(l => !/#@(SEERR|SEERRJOBS|TR|GAMES) /.test(l)).join('\n')
    .replaceAll('#@WEB ', '').replace(/@RESOLVER@/g, '127.0.0.1').replace(/@PORT@/g, String(listen)).replace(/@ROOT@/g, dir)
    .replaceAll('http://unix:/run/wapa-box-access.sock:', `http://127.0.0.1:${account.address().port}`)
    .replaceAll('http://unix:/run/wapa-box-tv/tv.sock:', `http://127.0.0.1:${launcher.address().port}`);
  text = tv ? text.replaceAll('#@TV ', '') : text.split('\n').filter(l => !l.includes('#@TV ')).join('\n');
  if (!home) text = text.replace('    127.0.0.0/8 1;\n', '');
  assert.doesNotMatch(text.replace('# @HOME_NETS@', ''), /@[A-Z_]+@/, 'no placeholder left');
  fs.writeFileSync(path.join(dir, 'site.conf'), text);
  const temp = ['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(k => `${k}_temp_path ${path.join(dir, k)};`).join(' ');
  fs.writeFileSync(path.join(dir, 'nginx.conf'), `${process.getuid?.() === 0 ? 'user root root;' : ''}
pid ${dir}/nginx.pid;
error_log ${dir}/error.log;
events { worker_connections 64; }
http { access_log off; ${temp} include ${dir}/site.conf; }
`);
  const conf = path.join(dir, 'nginx.conf');
  const t = spawnSync(NGINX, ['-t', '-q', '-c', conf], { encoding: 'utf8' });
  assert.equal(t.status, 0, t.stderr);
  const ngx = spawn(NGINX, ['-c', conf, '-g', 'daemon off;'], { stdio: 'ignore' });
  const ask = (method, p, { token, headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const h = { ...headers };
    if (token) h.Authorization = `MediaBrowser Client="wapa-box", Token="${token}"`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const req = http.request({ host: '127.0.0.1', port: listen, path: p, method, headers: h }, res => {
      let data = '';
      res.on('data', d => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
  try {
    for (let i = 0; i < 50; i++) {
      if (await ask('GET', '/').then(() => true, () => false)) break;
      await new Promise(r => setTimeout(r, 100));
    }
    await fn({ ask, checks, reached });
  } finally {
    ngx.kill('SIGQUIT');
    await new Promise(r => ngx.once('exit', r));
    account.close();
    launcher.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const nginxSkip = !NGINX && 'nginx is not installed';
const SPOOF = { 'X-Wapa-User-Id': 'c'.repeat(32), 'X-Wapa-User': 'mallory', Cookie: 'wapa=1', 'X-Emby-Token': 'good' };

test('nginx: /tv/ at home, for signed-in accounts, which the browser cannot choose', { skip: nginxSkip }, async () => {
  await tvSite({}, async ({ ask, reached }) => {
    const game = JSON.stringify({ system: 'snes', file: 'Super Metroid (USA).sfc' });
    for (const [method, p] of [['POST', '/tv/play'], ['POST', '/tv/stop'], ['GET', '/tv/state']]) {
      assert.equal((await ask(method, p, { body: method === 'POST' ? game : undefined })).status, 401, `${p}: no sign-in`);
      assert.equal((await ask(method, p, { token: 'bad', headers: SPOOF })).status, 401, `${p}: a sign-in the check refuses`);
    }
    assert.equal(reached.length, 0, 'nothing reached the launcher');
    let r = await ask('POST', '/tv/play', { token: 'good', headers: SPOOF, body: game });
    assert.equal(r.status, 204);
    r = await ask('POST', '/tv/stop', { token: 'good', headers: SPOOF });
    assert.equal(r.status, 204);
    r = await ask('GET', '/tv/state', { token: 'good', headers: SPOOF });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body), { running: false, last: null });
    assert.equal(r.headers['cache-control'], 'no-store', "the launcher's own");
    assert.deepEqual(reached.map(x => `${x.method} ${x.url} ${x.body}`), [`POST /tv/play ${game}`, 'POST /tv/stop ', 'GET /tv/state ']);
    for (const x of reached) {
      assert.equal(x.headers['x-wapa-user-id'], UID, 'the account from the check, not the browser');
      assert.equal(x.headers['x-wapa-user'], 'alex');
      for (const h of ['authorization', 'cookie', 'x-emby-token', 'x-emby-authorization']) assert.equal(x.headers[h], undefined, `${h} stays out`);
    }
    // A check that gives no account: the browser's headers are dropped all the same.
    reached.length = 0;
    assert.equal((await ask('GET', '/tv/state', { token: 'noid', headers: SPOOF })).status, 200);
    assert.equal(reached[0].headers['x-wapa-user-id'], undefined);
    assert.equal(reached[0].headers['x-wapa-user'], undefined);
    // The right method for each, a small body, and nothing else under /tv/.
    reached.length = 0;
    assert.equal((await ask('GET', '/tv/play', { token: 'good' })).status, 403);
    assert.equal((await ask('POST', '/tv/state', { token: 'good', body: '{}' })).status, 403);
    assert.equal((await ask('DELETE', '/tv/stop', { token: 'good' })).status, 403);
    assert.equal((await ask('POST', '/tv/play', { token: 'good', body: 'x'.repeat(5000) })).status, 413);
    for (const p of ['/tv/', '/tv/play/', '/tv/playx', '/tv/state/', '/tv/stop/now', '/tv/other', '/tv/../tv/x']) {
      r = await ask('POST', p, { token: 'good', body: game });
      assert.equal(r.status, 404, p);
    }
    assert.equal(reached.length, 0, 'none of those reached the launcher');
  });
});

test('nginx: /tv/ from outside the home network is not there, signed in or not', { skip: nginxSkip }, async () => {
  await tvSite({ home: false }, async ({ ask, checks, reached }) => {
    for (const [method, p] of [['POST', '/tv/play'], ['POST', '/tv/stop'], ['GET', '/tv/state'], ['GET', '/tv/other']]) {
      assert.equal((await ask(method, p, { token: 'good', body: method === 'POST' ? '{}' : undefined })).status, 404, p);
      assert.equal((await ask(method, p)).status, 404, p);
    }
    assert.equal(reached.length, 0);
    assert.equal(checks.length, 0, 'not even the sign-in is checked');
  });
});

test('nginx: without Play on TV, /tv/ is not there', { skip: nginxSkip }, async () => {
  await tvSite({ tv: false }, async ({ ask, reached }) => {
    for (const [method, p] of [['POST', '/tv/play'], ['POST', '/tv/stop'], ['GET', '/tv/state']]) {
      assert.equal((await ask(method, p, { token: 'good', body: method === 'POST' ? '{}' : undefined })).status, 404, p);
    }
    assert.equal(reached.length, 0);
  });
});

// ---------- kiosk.sh ----------

test('kiosk.sh runs inside cage with the launcher before the browser, and stops it after', () => {
  const kiosk = read('kiosk.sh');
  assert.match(kiosk, /^ {2}cage -s -m last -- "\$0" --in-cage chromium "\$\{flags\[@\]\}" "\$URL"$/m);
  assert.match(kiosk, /^TV_LAUNCH=\$\{WAPA_TV_LAUNCH:-\/usr\/lib\/wapa-box\/tv-launch\}$/m);
});

const kioskSkip = (!linuxBash || !onPath('python3')) && 'needs bash and python3 on Linux';
test('kiosk.sh --in-cage: launcher up, then the browser, then the launcher stopped; the browser\'s status passes on', { skip: kioskSkip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-tv-kiosk-'));
  try {
    const log = path.join(dir, 'log');
    const launcher = path.join(dir, 'tv-launch');
    fs.writeFileSync(launcher, `import os, signal, sys, time
def note(s):
    with open(os.environ['STUB_LOG'], 'a') as f:
        f.write(s + '\\n')
def down(*_):
    note('launcher down')
    sys.exit(0)
signal.signal(signal.SIGTERM, down)
note('launcher up')
while True:
    time.sleep(0.05)
`);
    const browser = path.join(dir, 'chromium');
    fs.writeFileSync(browser, `#!/bin/bash
if [[ \${STUB_WAIT:-} == 1 ]]; then
  for _ in $(seq 100); do grep -q 'launcher up' "$STUB_LOG" 2>/dev/null && break; sleep 0.05; done
fi
echo "chromium $*" >> "$STUB_LOG"
exit 7
`, { mode: 0o755 });
    const env = { ...process.env, STUB_LOG: log, WAPA_TV_LAUNCH: launcher, STUB_WAIT: '1', WAPA_CONF: path.join(dir, 'none.conf') };
    let r = await run('bash', [path.join(ROOT, 'kiosk.sh'), '--in-cage', browser, '--kiosk', 'http://127.0.0.1:8080/?tv'], env);
    assert.equal(r.code, 7, r.out);
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['launcher up', 'chromium --kiosk http://127.0.0.1:8080/?tv', 'launcher down']);
    // Without Play on TV installed: the browser alone.
    fs.rmSync(log);
    r = await run('bash', [path.join(ROOT, 'kiosk.sh'), '--in-cage', browser, 'x'], { ...env, WAPA_TV_LAUNCH: path.join(dir, 'missing'), STUB_WAIT: '' });
    assert.equal(r.code, 7, r.out);
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['chromium x']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- install.sh ----------

test('install.sh: Play on TV with the TV screen and games both on, its packages, nginx lines and uninstall', () => {
  assert.match(INSTALL, /^if \[\[ \$KIOSK == on \]\] && \$with_games; then with_tv=true; fi$/m);
  const pkgs = INSTALL.match(/^TV_PACKAGES=\(([^)]*)\)$/m)[1].split(/\s+/);
  assert.equal(pkgs[0], 'retroarch');
  assert.ok(pkgs.includes('libretro-core-info'), "the cores' descriptions, which RetroArch's menu reads");
  assert.ok(pkgs.every(p => /^(retroarch|libretro-[a-z0-9-]+)$/.test(p)), pkgs.join(' '));
  assert.match(INSTALL, /^if \$with_tv; then PACKAGES\+=\("\$\{TV_PACKAGES\[@\]\}"\); fi$/m);
  assert.match(INSTALL, /^tv_lines=\(-e '\/#@TV \/d'\)\nif \$with_tv; then tv_lines=\(-e "s\|#@TV \|\|"\); fi$/m);
  assert.match(INSTALL, /"\$\{games_lines\[@\]\}" "\$\{tv_lines\[@\]\}"/);
  assert.match(INSTALL, /rm -f -- \/usr\/lib\/wapa-box\/tv-launch \/etc\/tmpfiles\.d\/wapa-box-tv\.conf \/etc\/wapa-box\/retroarch\.cfg\n\s*rm -rf -- \/run\/wapa-box-tv\n/);
  assert.match(INSTALL, /--with-games\s[^\n]*\n(?:[^\n]*\n){0,3}[^\n]*Play on TV/, '--help says so');
});

// install.sh's Play on TV section on its own (with say from the same file), its paths moved into a
// sandbox; systemd-tmpfiles, getent, groupadd, usermod and gpasswd are stubs that log their
// arguments. getent finds wapa-saves when STUB_GROUP is 1.
function tvSection(dir, withTv, env = {}) {
  const piece = re => { const m = re.exec(INSTALL); assert.ok(m, `install.sh has ${re}`); return m[0]; };
  const section = piece(/^# -{10} Play on TV \(RetroArch\) -{10}$[\s\S]*?(?=^# -{10} Jellyfin's Shoko plugin -{10}$)/m);
  const bin = path.join(dir, 'bin');
  const logs = path.join(dir, 'logs');
  for (const d of [bin, logs, path.join(dir, 'tmpfiles.d'), path.join(dir, 'lib')]) fs.mkdirSync(d, { recursive: true });
  const stub = (name, body = 'exit 0') => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${logs}/${name}.log"\n${body}\n`, { mode: 0o755 });
  stub('systemd-tmpfiles');
  stub('getent', '[[ ${STUB_GROUP:-} == 1 ]]');
  stub('groupadd');
  stub('usermod');
  stub('gpasswd');
  const script = path.join(dir, 'section.sh');
  fs.writeFileSync(script, [
    'set -euo pipefail',
    piece(/^say\(\) \{.*\}$/m),
    piece(/^TV_PACKAGES=\([^)]*\)$/m),
    `SRC=${ROOT}`, 'ngx_group=http', `with_tv=${withTv}`,
    section.replaceAll('/usr/lib/wapa-box/', `${dir}/lib/`).replaceAll('/etc/tmpfiles.d/', `${dir}/tmpfiles.d/`)
      .replaceAll('/etc/wapa-box/', `${dir}/etc/wapa-box/`).replaceAll('/run/wapa-box-tv', `${dir}/run/wapa-box-tv`),
  ].join('\n'));
  const logOf = name => { try { return fs.readFileSync(path.join(logs, `${name}.log`), 'utf8'); } catch { return ''; } };
  return run('bash', [script], { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env }).then(r => ({ ...r, logOf }));
}

test('install.sh Play on TV: the launcher, its socket folder, the saves group, and RetroArch\'s settings; then off again', { skip: !linuxBash && 'needs bash on Linux' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-tv-install-'));
  try {
    let r = await tvSection(dir, true);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Setting up Play on TV/);
    assert.match(r.out, /sudo systemctl restart greetd/);
    const launcher = path.join(dir, 'lib', 'tv-launch');
    assert.equal(fs.readFileSync(launcher, 'utf8'), fs.readFileSync(path.join(ROOT, 'tv-launch.py'), 'utf8'));
    assert.equal(fs.statSync(launcher).mode & 0o777, 0o755);
    const tmpfiles = fs.readFileSync(path.join(dir, 'tmpfiles.d', 'wapa-box-tv.conf'), 'utf8');
    assert.equal(tmpfiles.split('\n').filter(l => l && !l.startsWith('#')).join('\n'), `d ${dir}/run/wapa-box-tv 2750 wapa-tv http -`);
    assert.equal(r.logOf('systemd-tmpfiles'), `--create ${dir}/tmpfiles.d/wapa-box-tv.conf\n`);
    assert.equal(r.logOf('groupadd'), '--system wapa-saves\n');
    assert.equal(r.logOf('usermod'), '-aG wapa-saves wapa-tv\n');

    // RetroArch's settings: one key each, all quoted, in RetroArch's own format.
    const cfgFile = path.join(dir, 'etc', 'wapa-box', 'retroarch.cfg');
    assert.equal(fs.statSync(cfgFile).mode & 0o777, 0o644);
    assert.equal(fs.existsSync(`${cfgFile}.new`), false);
    const lines = fs.readFileSync(cfgFile, 'utf8').split('\n').filter(l => l && !l.startsWith('#'));
    const cfg = {};
    for (const l of lines) {
      const m = /^([a-z0-9_]+) = "([^"]*)"$/.exec(l);
      assert.ok(m, `a setting: ${l}`);
      assert.equal(cfg[m[1]], undefined, `${m[1]} once`);
      cfg[m[1]] = m[2];
    }
    const want = {
      config_save_on_exit: 'false', video_fullscreen: 'true', audio_driver: 'pulse', menu_driver: 'rgui',
      menu_show_online_updater: 'false', menu_show_core_updater: 'false', network_on_demand_thumbnails: 'false',
      libretro_directory: '/usr/lib/libretro', libretro_info_path: '/usr/share/libretro/info',
      input_joypad_driver: 'sdl2', input_exit_emulator: 'escape', input_menu_toggle: 'f1', quit_press_twice: 'false',
      input_enable_hotkey: 'nul', input_hotkey_device_merge: 'false', savestate_auto_load: 'false',
    };
    for (const [k, v] of Object.entries(want)) assert.equal(cfg[k], v, k);
    // Select is the hotkey button, so Select+Start quits; Select and the top face button open the menu.
    for (let p = 1; p <= 4; p++) {
      assert.equal(Object.keys(cfg).filter(k => k.startsWith(`input_player${p}_`)).length, 24, `player ${p}`);
      assert.equal(cfg[`input_player${p}_select_btn`], '4');
      assert.equal(cfg[`input_player${p}_start_btn`], '6');
    }
    assert.equal(cfg.input_enable_hotkey_btn, cfg.input_player1_select_btn);
    assert.equal(cfg.input_exit_emulator_btn, cfg.input_player1_start_btn);
    assert.equal(cfg.input_menu_toggle_btn, cfg.input_player1_x_btn, 'X is the top button on the pad RetroArch names them after');
    assert.equal(cfg.input_save_state_btn, cfg.input_player1_r_btn);
    assert.equal(cfg.input_load_state_btn, cfg.input_player1_l_btn);
    const buttons = Object.entries(cfg).filter(([k]) => /^input_player1_\w+_btn$/.test(k)).map(([, v]) => v);
    assert.equal(new Set(buttons).size, buttons.length, 'no button twice');

    // Again, with the saves service's install having made the group: it's left as it is.
    r = await tvSection(dir, true, { STUB_GROUP: '1' });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.logOf('groupadd'), '--system wapa-saves\n', 'made once');
    assert.equal(r.logOf('usermod'), '-aG wapa-saves wapa-tv\n'.repeat(2));

    // Off: the launcher, its folder and settings go; the saves and RetroArch stay.
    fs.mkdirSync(path.join(dir, 'run', 'wapa-box-tv'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'run', 'wapa-box-tv', 'tv.sock'), '');
    r = await tvSection(dir, false);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Turning Play on TV off/);
    assert.match(r.out, /pacman -Rns retroarch libretro-core-info /);
    for (const f of [launcher, path.join(dir, 'tmpfiles.d', 'wapa-box-tv.conf'), cfgFile, path.join(dir, 'run', 'wapa-box-tv')]) {
      assert.equal(fs.existsSync(f), false, f);
    }
    assert.equal(r.logOf('gpasswd'), '-d wapa-tv wapa-saves\n');
    // Off and never on: nothing to say.
    r = await tvSection(dir, false);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.out, '');
    assert.equal(r.logOf('gpasswd'), '-d wapa-tv wapa-saves\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
