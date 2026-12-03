// The server tools' NAS parts: Samba shares (samba.sh), settings backups and btrfs snapshots
// (backup.sh), their routes in system-trigger.sh and nginx.conf, install.sh's option, and the
// page's helpers (web/js/nastools.js). Commands that change the system (useradd, smbpasswd, btrfs,
// systemctl, sqlite3) are stand-ins that note what they were asked.
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { smbUserOk, smbPasswordProblem, backupNameOk, snapNameOk, scrubLine } = require('../web/js/nastools.js');
const { freePort } = require('./port');

const root = path.join(__dirname, '..');
const onPath = t => (process.env.PATH || '').split(':').some(d => fs.existsSync(path.join(d, t)));
const shellOk = process.platform === 'linux' && fs.existsSync('/bin/bash') && onPath('jq');
const tarOk = shellOk && onPath('zstd') && onPath('tar');
const NGINX = ['/usr/sbin/nginx', '/usr/bin/nginx'].find(f => fs.existsSync(f));
const ADMIN = 'a'.repeat(32);
const AS_ADMIN = [`X-Wapa-User-Id: ${ADMIN}`, 'X-Wapa-User: boss'];
const PASSWORD = 'correct horse battery';

// ---------- The page's helpers ----------

test('share user names: plain lower-case names only', () => {
  for (const ok of ['tv', 'living-room', 'anna_b', 'mum2', 'a'.repeat(32)]) assert.equal(smbUserOk(ok), true, ok);
  for (const bad of ['', 'a', 'Anna', '1abc', '-rf', '_x', 'a b', 'a;b', '$(id)', 'a/b', '../x', 'x\ny', 'a'.repeat(33), 'émile', null, 3]) {
    assert.equal(smbUserOk(bad), false, String(bad));
  }
});

test('share user passwords: 8 to 128 bytes, no control characters, typed twice alike', () => {
  assert.equal(smbPasswordProblem(PASSWORD, PASSWORD), '');
  assert.match(smbPasswordProblem('short', 'short'), /at least 8/);
  assert.match(smbPasswordProblem('x'.repeat(129)), /at most 128/);
  assert.match(smbPasswordProblem('ü'.repeat(65)), /at most 128/, 'counted in bytes, as the server does');
  assert.match(smbPasswordProblem('line\nbreak!'), /line breaks/);
  assert.match(smbPasswordProblem(PASSWORD, 'other one!'), /match/);
});

test('backup and snapshot names: only the ones wapa-box makes', () => {
  assert.equal(backupNameOk('wapa-box-settings-20261202-033000.tar.zst'), true);
  for (const bad of ['wapa-box-settings-2026.tar.zst', '../etc/shadow', 'wapa-box-settings-20261202-033000.tar.zst/x', 'x.tar.zst']) assert.equal(backupNameOk(bad), false, bad);
  assert.equal(snapNameOk('wapa-20261202-033000'), true);
  for (const bad of ['snapshot', 'wapa-x', '../wapa-20261202-033000', '@home']) assert.equal(snapNameOk(bad), false, bad);
  assert.match(scrubLine({ Status: 'finished', 'Error summary': 'no errors found' }), /^Finished · no errors found$/);
  assert.match(scrubLine({}), /No scrub/);
});

// ---------- A scratch folder with stand-in commands ----------

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-nas-'));
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'log');
  fs.mkdirSync(bin);
  fs.mkdirSync(log);
  // Each stand-in notes its arguments in log/<name>.log, and what came on its input in <name>.in.
  const stub = (name, body, input = false) => fs.writeFileSync(path.join(bin, name),
    `#!/bin/bash\nprintf '%s\\n' "$*" >> "$STUB_LOG/${name}.log"\n${input ? `cat >> "$STUB_LOG/${name}.in"\n` : ''}${body}\n`, { mode: 0o755 });
  const sb = { dir, bin, log, stub, read: n => { try { return fs.readFileSync(path.join(log, n), 'utf8'); } catch { return ''; } } };
  stub('systemctl', '[[ $1 == is-active ]] && exit 3\n[[ $1 == is-enabled ]] && { echo disabled; exit 1; }\nexit 0');
  stub('systemd-run', 'exit 0');
  stub('smbcontrol', 'exit 0');
  stub('smbpasswd', 'exit 0', true);
  stub('pdbedit', `[[ $1 == -L ]] && printf 'living-room:990:\\n'\nexit 0`);
  stub('useradd', `name=\${@: -1}\nprintf '%s:x:991:990:wapa-box share user:/nonexistent:/usr/bin/nologin\\n' "$name" >> "$WAPA_PASSWD"`);
  stub('userdel', `grep -v "^\${@: -1}:" "$WAPA_PASSWD" > "$WAPA_PASSWD.new"; mv "$WAPA_PASSWD.new" "$WAPA_PASSWD"`);
  stub('groupadd', 'exit 0');
  // getent: the media group is there; nothing else is a group.
  stub('getent', '[[ $1 == group && $2 == media ]] && { echo "media:x:990:"; exit 0; }\nexit 2');
  const passwd = path.join(dir, 'passwd');
  fs.writeFileSync(passwd, 'root:x:0:0::/root:/bin/bash\njellyfin:x:970:970:Jellyfin:/var/lib/jellyfin:/usr/bin/nologin\nliving-room:x:990:990:wapa-box share user:/nonexistent:/usr/bin/nologin\n');
  const conf = path.join(dir, 'wapa-box.conf');
  fs.writeFileSync(conf, `WITH_SAMBA=yes\nDOWNLOAD_DIR=${path.join(dir, 'srv', 'downloads')}\n`);
  for (const d of ['srv/media', 'srv/downloads', 'smb', 'state', 'logs']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  sb.env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_LOG: log, WAPA_CONF: conf, WAPA_STATE: path.join(dir, 'state'),
    WAPA_SMB_DIR: path.join(dir, 'smb'), WAPA_JF_ROOT: path.join(dir, 'jf-root'), WAPA_MEDIA: path.join(dir, 'srv', 'media'), WAPA_PASSWD: passwd,
    WAPA_TOOLS_LOG: path.join(dir, 'logs', 'admin-tools.log'), WAPA_ADMIN_LOCK: path.join(dir, 'admin.lock'), WAPA_LOCK: path.join(dir, 'update.lock'),
    WAPA_SAMBA_BIN: path.join(bin, 'wapa-samba'), WAPA_BACKUP_BIN: path.join(bin, 'wapa-backup') };
  // As installed: /usr/lib/wapa-box/samba and backup (a copy of the repository may have lost its x bits).
  fs.writeFileSync(path.join(bin, 'wapa-samba'), `#!/bin/bash\nexec bash ${path.join(root, 'samba.sh')} "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'wapa-backup'), `#!/bin/bash\nexec bash ${path.join(root, 'backup.sh')} "$@"\n`, { mode: 0o755 });
  delete sb.env.WAPA_HOME_NETS;
  sb.toolsLog = () => { try { return fs.readFileSync(sb.env.WAPA_TOOLS_LOG, 'utf8'); } catch { return ''; } };
  return sb;
}
function run(cmd, args, env, input) {
  return new Promise(resolve => {
    const p = spawn(cmd, args, { env, cwd: root });
    let out = '';
    let err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.stdin.end(input ?? '');
    p.on('close', code => resolve({ code, out, err }));
  });
}
const samba = (sb, args, input, env = {}) => run('bash', [path.join(root, 'samba.sh'), ...args], { ...sb.env, ...env }, input);
const backup = (sb, args, env = {}) => run('bash', [path.join(root, 'backup.sh'), ...args], { ...sb.env, ...env });
// One request to system-trigger.sh, as nginx sends it (a body only for a password).
function trigger(sb, line, { headers = AS_ADMIN, body, args = [] } = {}) {
  const head = [`${line} HTTP/1.0`, 'Host: x', ...headers, ...(body !== undefined ? [`Content-Length: ${Buffer.byteLength(body)}`] : []), '', ''].join('\r\n');
  return run('bash', [path.join(root, 'system-trigger.sh'), ...args], sb.env, head + (body ?? '')).then(r => {
    const [h, ...rest] = r.out.split('\r\n\r\n');
    const text = rest.join('\r\n\r\n');
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: Number(h.split(' ')[1]), head: h, text, body: json };
  });
}

// ---------- Samba (samba.sh) ----------

test('smb.conf: only the home network, SMB2 and newer, no guests, fast-network settings', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const r = await samba(sb, ['render-global'], '', { WAPA_HOME_NETS: '192.168.3.0/24 fd00:1::/64 fe80::/10' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^# wapa-box: /, 'the marker comes first');
  assert.match(r.out, /^ {3}hosts allow = 127\.0\.0\.1 ::1 192\.168\.3\.0\/24 fd00:1::\/64 fe80::\/10$/m);
  assert.match(r.out, /^ {3}hosts deny = ALL$/m);
  assert.match(r.out, /^ {3}server min protocol = SMB2_10$/m);
  assert.match(r.out, /^ {3}map to guest = Never$/m);
  assert.match(r.out, /^ {3}restrict anonymous = 2$/m);
  assert.match(r.out, /^ {3}server multi channel support = yes$/m);
  assert.match(r.out, /^ {3}smb2 max read = 8388608$/m);
  assert.match(r.out, /disks are the limit/);
  assert.doesNotMatch(r.out, /guest ok = yes|vfs objects|0\.0\.0\.0\/0|socket options/);
  assert.match(r.out, new RegExp(`include = ${path.join(sb.dir, 'smb')}/wapa-box-shares\\.conf`));
  // With no home network known, this machine only.
  const lone = await samba(sb, ['render-global'], '', { WAPA_HOME_NETS: '' });
  assert.match(lone.out, /^ {3}hosts allow = 127\.0\.0\.1 ::1$/m);
});

test('shares: read-only until made read-write, never for guests, library folders outside /srv/media too', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const concerts = path.join(sb.dir, 'mnt', 'concerts');
  fs.mkdirSync(concerts, { recursive: true });
  fs.mkdirSync(path.join(sb.dir, 'jf-root', 'Concerts'), { recursive: true });
  fs.mkdirSync(path.join(sb.dir, 'jf-root', 'Movies'), { recursive: true });
  fs.writeFileSync(path.join(sb.dir, 'jf-root', 'Concerts', 'options.xml'), `<LibraryOptions><PathInfos><MediaPathInfo><Path>${concerts}</Path></MediaPathInfo></PathInfos></LibraryOptions>`);
  fs.writeFileSync(path.join(sb.dir, 'jf-root', 'Movies', 'options.xml'), `<LibraryOptions><PathInfos><MediaPathInfo><Path>${sb.env.WAPA_MEDIA}/movies</Path></MediaPathInfo></PathInfos></LibraryOptions>`);
  let r = await samba(sb, ['render-shares']);
  assert.equal(r.code, 0, r.err);
  const blocks = r.out.split('\n[').slice(1);
  assert.deepEqual(blocks.map(b => b.split(']')[0]), ['Media', 'Downloads', 'Concerts'], 'Movies is inside Media already');
  for (const b of blocks) {
    assert.match(b, /read only = yes/);
    assert.match(b, /guest ok = no/);
    assert.match(b, /valid users = @media/);
    assert.doesNotMatch(b, /force group/);
  }
  // Read-write, and off, through the trigger as the page does it.
  r = await trigger(sb, 'POST /tools/shares/downloads/rw');
  assert.equal(r.status, 200, r.text);
  r = await trigger(sb, 'POST /tools/shares/lib-concerts-concerts/off');
  assert.equal(r.status, 200, r.text);
  const conf = fs.readFileSync(path.join(sb.dir, 'smb', 'wapa-box-shares.conf'), 'utf8');
  assert.match(conf, /\[Downloads\][^[]*read only = no[^[]*force group = media/);
  assert.match(conf, /\[Media\][^[]*read only = yes/);
  assert.doesNotMatch(conf, /Concerts/);
  assert.match(fs.readFileSync(path.join(sb.dir, 'smb', 'smb.conf'), 'utf8'), /^# wapa-box: /, 'smb.conf written, as none was there');
  r = await trigger(sb, 'GET /tools/shares');
  assert.deepEqual(r.body.shares.map(s => [s.id, s.on, s.rw, s.exists]), [['media', true, false, true], ['downloads', true, true, true], ['lib-concerts-concerts', false, false, true]]);
  assert.deepEqual(r.body.users, [{ name: 'living-room', password: true }]);
  assert.equal(r.body.installed, true);
  assert.equal(r.body.handmade, false);
  for (const bad of ['POST /tools/shares/etc/rw', 'POST /tools/shares/lib-nothere/rw', 'POST /tools/shares/media/x']) {
    assert.notEqual((await trigger(sb, bad)).status, 200, bad);
  }
  assert.match(sb.toolsLog(), /\tboss\ta+\tshare-rw\tdownloads\tok/);
  // A smb.conf of someone's own stays as it is.
  fs.writeFileSync(path.join(sb.dir, 'smb', 'smb.conf'), '[global]\n# mine\n');
  r = await samba(sb, ['apply']);
  assert.match(r.out, /is your own/);
  assert.equal(fs.readFileSync(path.join(sb.dir, 'smb', 'smb.conf'), 'utf8'), '[global]\n# mine\n');
  assert.equal((await trigger(sb, 'GET /tools/shares')).body.handmade, true);
});

test('share users: strict names, never an existing user, the password only ever on standard input', { skip: !shellOk }, async () => {
  const sb = sandbox();
  for (const bad of ['Root', 'a', '-x', 'a;b', '%24(id)', 'x'.repeat(33)]) {
    assert.equal((await trigger(sb, `POST /tools/smb/user/${bad}`, { body: PASSWORD })).status, 400, bad);
  }
  for (const taken of ['root', 'jellyfin']) {
    const r = await trigger(sb, `POST /tools/smb/user/${taken}`, { body: PASSWORD });
    assert.equal(r.status, 409, taken);
    assert.match(r.body.error, /already a user/);
  }
  assert.equal((await trigger(sb, 'POST /tools/smb/user/tv', { body: 'short' })).status, 400, 'too short');
  assert.equal((await trigger(sb, 'POST /tools/smb/user/tv', { body: 'two\nlines!!' })).status, 400, 'a line break');
  assert.equal((await trigger(sb, 'POST /tools/smb/user/tv')).status, 400, 'no body');
  assert.equal(sb.read('useradd.log'), '', 'nobody added yet');
  let r = await trigger(sb, 'POST /tools/smb/user/tv', { body: PASSWORD });
  assert.equal(r.status, 201, r.text);
  assert.match(sb.read('useradd.log'), /^--system --no-create-home --home-dir \/nonexistent --shell \/usr\/bin\/nologin --gid media --comment wapa-box share user -- tv$/m);
  assert.equal(sb.read('smbpasswd.log'), '-s -a -- tv\n');
  assert.equal(sb.read('smbpasswd.in'), `${PASSWORD}\n${PASSWORD}\n`, 'twice, on its input');
  r = await trigger(sb, 'POST /tools/smb/passwd/tv', { body: 'another one 2' });
  assert.equal(r.status, 200, r.text);
  assert.equal((await trigger(sb, 'POST /tools/smb/passwd/jellyfin', { body: PASSWORD })).status, 409, 'not a share user');
  assert.equal((await trigger(sb, 'POST /tools/smb/remove/root')).status, 409, 'never anyone else');
  assert.doesNotMatch(sb.read('userdel.log'), /root/);
  r = await trigger(sb, 'POST /tools/smb/remove/tv');
  assert.equal(r.status, 200, r.text);
  assert.match(sb.read('smbpasswd.log'), /^-x -- tv$/m);
  assert.match(sb.read('userdel.log'), /^-- tv$/m);
  // Nowhere on a command line, nowhere in a log.
  for (const f of fs.readdirSync(sb.log).filter(f => f.endsWith('.log'))) {
    assert.doesNotMatch(sb.read(f), /horse|another one/, `${f}: no password in any command's arguments`);
  }
  assert.doesNotMatch(sb.toolsLog(), /horse|another one/);
  assert.match(sb.toolsLog(), /\tsmb-add\ttv\tok/);
  assert.match(sb.toolsLog(), /\tsmb-add\troot\tfailed: There is already a user/);
});

test('the password path: read from the body, handed on by input only (the code itself)', () => {
  const trig = fs.readFileSync(path.join(root, 'system-trigger.sh'), 'utf8');
  const smb = fs.readFileSync(path.join(root, 'samba.sh'), 'utf8');
  // Every use of the password in the trigger: read into pw, checked, and given as a here-string.
  const uses = trig.split('\n').filter(l => /\$pw\b|"\$pw"/.test(l));
  assert.ok(uses.length >= 2);
  for (const l of uses) assert.match(l, /<<<"\$pw"|\$\{#pw\}|\$pw != \*/, l.trim());
  // In samba.sh: only printf (a shell builtin, so no process sees it as an argument) into smbpasswd -s.
  const smbUses = smb.split('\n').filter(l => /\$pw\b|"\$pw"/.test(l) && !/^\s*#/.test(l));
  for (const l of smbUses) assert.match(l, /printf '%s\\n%s\\n' "\$pw" "\$pw" \| smbpasswd -s|pw=\$REPLY|\$\{#pw\}|\$pw == \*|IFS= read -r pw|REPLY=\$pw/, l.trim());
  assert.doesNotMatch(smb, /tools_log[^\n]*\$pw/);
});

// ---------- Settings backups (backup.sh) ----------

function backupFixture(sb) {
  const rootfs = path.join(sb.dir, 'rootfs');
  const put = (p, text = 'x') => { fs.mkdirSync(path.dirname(path.join(rootfs, p)), { recursive: true }); fs.writeFileSync(path.join(rootfs, p), text); };
  put('/etc/wapa-box.conf', 'PORT=8080\n');
  put('/etc/wapa-box-jellyfin.key', 'secret-key\n');
  put('/etc/wapa-box/firewall.nft', 'table inet wapa_box\n');
  put('/var/lib/wapa-box-auth/users.json', '{"secret": "totp"}');
  put('/var/lib/jellyfin/data/jellyfin.db', 'SQLITE jellyfin');
  put('/var/lib/jellyfin/data/jellyfin.db-wal', 'wal');
  put('/var/lib/jellyfin/data/library.db', 'SQLITE library');
  put('/var/lib/jellyfin/config/system.xml', '<x/>');
  put('/var/lib/jellyfin/metadata/huge.jpg', 'never');
  put('/var/lib/jellyfin/log/log.txt', 'never');
  put('/etc/jellyfin/logging.json', '{}');
  put('/var/lib/seerr/settings.json', '{}');
  put('/var/lib/seerr/db/db.sqlite3', 'SQLITE seerr');
  put('/var/lib/seerr/logs/x.log', 'never');
  put('/var/lib/sonarr/config.xml', '<ApiKey>k</ApiKey>');
  put('/var/lib/sonarr/sonarr.db', 'SQLITE sonarr');
  put('/var/lib/sonarr/logs.db', 'never');
  put('/var/lib/shoko/settings-server.json', '{}');
  put('/var/lib/shoko/SQLite/JMMServer.db3', 'SQLITE shoko');
  // sqlite3: copies the database (as .backup would) and notes it.
  sb.stub('sqlite3', `src=\${@: -2:1}; src=\${src#file:}; src=\${src%%\\?*}; dst=\${@: -1}; dst=\${dst#.backup \\'}; dst=\${dst%\\'}\ncp "$src" "$dst"`);
  sb.env.WAPA_ROOTFS = rootfs;
  sb.env.WAPA_BACKUP_DIR = path.join(sb.dir, 'backups');
  return rootfs;
}

test('a settings backup: the settings and databases, no media or logs, root only, the newest N kept', { skip: !tarOk }, async () => {
  const sb = sandbox();
  backupFixture(sb);
  fs.appendFileSync(sb.env.WAPA_CONF, 'BACKUP_KEEP=2\n');
  let r = await backup(sb, ['run'], { WAPA_NOW: '20261201-033000' });
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /^Backed up \d+ items to wapa-box-settings-20261201-033000\.tar\.zst/);
  const file = path.join(sb.env.WAPA_BACKUP_DIR, 'wapa-box-settings-20261201-033000.tar.zst');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the archive is its owner\'s alone');
  assert.equal(fs.statSync(sb.env.WAPA_BACKUP_DIR).mode & 0o777, 0o700);
  const list = spawnSync('tar', ['--zstd', '-tf', file], { encoding: 'utf8' }).stdout.split('\n').map(l => l.replace(/^\.\//, '')).filter(Boolean);
  for (const want of ['etc/wapa-box.conf', 'etc/wapa-box-jellyfin.key', 'etc/wapa-box/firewall.nft', 'var/lib/wapa-box-auth/users.json',
    'var/lib/jellyfin/data/jellyfin.db', 'var/lib/jellyfin/data/library.db', 'var/lib/jellyfin/config/system.xml', 'etc/jellyfin/logging.json',
    'var/lib/seerr/settings.json', 'var/lib/seerr/db/db.sqlite3', 'var/lib/sonarr/config.xml', 'var/lib/sonarr/sonarr.db',
    'var/lib/shoko/settings-server.json', 'var/lib/shoko/SQLite/JMMServer.db3', 'BACKUP-INFO.txt']) {
    assert.ok(list.includes(want), `${want} is in it`);
  }
  for (const never of ['metadata', 'log.txt', '-wal', 'logs.db', 'x.log']) assert.ok(!list.some(l => l.includes(never)), `no ${never}`);
  // Each database went through sqlite3's .backup, read-only.
  const sq = sb.read('sqlite3.log');
  for (const db of ['jellyfin.db', 'library.db', 'db.sqlite3', 'sonarr.db', 'JMMServer.db3']) assert.match(sq, new RegExp(`file:\\S+${db.replace('.', '\\.')}\\?mode=ro \\.backup '`), db);
  assert.match(sq, /-cmd \.timeout 20000/);
  // Two more: only the newest two stay.
  assert.equal((await backup(sb, ['run'], { WAPA_NOW: '20261202-033000' })).code, 0);
  r = await backup(sb, ['run'], { WAPA_NOW: '20261203-033000' });
  assert.match(r.out, /removed 1 older/);
  r = await backup(sb, ['list']);
  const got = JSON.parse(r.out);
  assert.deepEqual(got.backups.map(b => b.name), ['wapa-box-settings-20261203-033000.tar.zst', 'wapa-box-settings-20261202-033000.tar.zst']);
  assert.equal(got.keep, 2);
  assert.equal(got.timer, false);
  assert.ok(got.backups.every(b => b.size > 0 && /^\d{4}-/.test(b.date)));
  // No working folders left behind; a stray file in the folder is never touched.
  fs.writeFileSync(path.join(sb.env.WAPA_BACKUP_DIR, 'notes.txt'), 'mine');
  assert.deepEqual(fs.readdirSync(sb.env.WAPA_BACKUP_DIR).sort(), ['notes.txt', 'wapa-box-settings-20261202-033000.tar.zst', 'wapa-box-settings-20261203-033000.tar.zst']);
  // Delete and path: our names only.
  for (const bad of ['notes.txt', '../rootfs/etc/wapa-box.conf', 'wapa-box-settings-20261201-033000.tar.zst']) {
    assert.equal((await backup(sb, ['delete', bad])).code, 1, bad);
    assert.equal((await backup(sb, ['path', bad])).code, 1, bad);
  }
  assert.equal((await backup(sb, ['delete', 'wapa-box-settings-20261202-033000.tar.zst'])).code, 0);
  // The timer's run (not from the page) logs itself.
  assert.match(sb.toolsLog(), /\ttimer\t-\tbackup\t-\tok: Backed up/);
});

test('restoring a backup on a new box: accounts and data back, the new machine\'s own settings kept', { skip: !tarOk }, async () => {
  const sb = sandbox();
  const old = backupFixture(sb);
  const putIn = (top, p, text = 'x') => { fs.mkdirSync(path.dirname(path.join(top, p)), { recursive: true }); fs.writeFileSync(path.join(top, p), text); };
  putIn(old, '/var/lib/wapa-box/permissions.json', '{"users":{"u1":"download"}}');
  putIn(old, '/var/lib/wapa-box/saves/u1/gba/game.srm', 'SAVE');
  putIn(old, '/var/lib/wapa-box/airing/autograb.json', '{"shows":[1]}');
  putIn(old, '/var/lib/wapa-box/gpu.json', '{"old":"machine"}');
  putIn(old, '/var/lib/wapa-box/airing/week-1796619600.json', 'cache');
  assert.equal((await backup(sb, ['run'], { WAPA_NOW: '20261203-055753' })).code, 0);
  const name = 'wapa-box-settings-20261203-055753.tar.zst';

  // The new box: just installed, its own settings, Jellyseerr and Shoko but no Sonarr.
  const fresh = path.join(sb.dir, 'fresh');
  putIn(fresh, '/etc/wapa-box.conf', 'PORT=80\nKIOSK=on\n');
  putIn(fresh, '/etc/wapa-box/firewall.nft', 'table inet new_box\n');
  putIn(fresh, '/etc/wapa-box-jellyfin.key', 'new-key\n');
  fs.chmodSync(path.join(fresh, 'etc/wapa-box-jellyfin.key'), 0o640);
  putIn(fresh, '/var/lib/jellyfin/data/jellyfin.db', 'SQLITE new box');
  putIn(fresh, '/var/lib/jellyfin/data/jellyfin.db-wal', 'stale wal');
  putIn(fresh, '/var/lib/seerr/settings.json', '{"new":true}');
  putIn(fresh, '/var/lib/shoko/settings-server.json', '{}');
  putIn(fresh, '/var/lib/wapa-box/gpu.json', '{"new":"machine"}');
  putIn(fresh, '/var/lib/wapa-box/firstboot/answers', 'ADMIN=sam');
  const dir = path.join(sb.dir, 'fresh-backups');
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.copyFileSync(path.join(sb.env.WAPA_BACKUP_DIR, name), path.join(dir, name));
  // Jellyfin and Jellyseerr run; the restore stops them for it and starts them again.
  sb.stub('systemctl', '[[ $1 == is-active ]] && [[ $3 == jellyfin || $3 == seerr ]] && exit 0\n[[ $1 == is-active ]] && exit 3\nexit 0');
  const env = { WAPA_ROOTFS: fresh, WAPA_BACKUP_DIR: dir, WAPA_CONF: path.join(fresh, 'etc/wapa-box.conf') };
  const r = await backup(sb, ['restore', name], env);
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /^Restored from wapa-box-settings-20261203-055753\.tar\.zst: Jellyfin \(accounts, watch history, libraries\), Requests \(Jellyseerr\), Shoko, Sign-in and two-factor, wapa-box's own data/);
  assert.match(r.out, /Skipped: Sonarr \(not installed here\)/);
  const read = p => fs.readFileSync(path.join(fresh, p), 'utf8');
  assert.equal(read('var/lib/jellyfin/data/jellyfin.db'), 'SQLITE jellyfin');
  assert.ok(!fs.existsSync(path.join(fresh, 'var/lib/jellyfin/data/jellyfin.db-wal')), 'the new box\'s -wal beside a restored database goes');
  assert.equal(read('var/lib/jellyfin/data/library.db'), 'SQLITE library');
  assert.equal(read('etc/jellyfin/logging.json'), '{}');
  assert.equal(read('var/lib/seerr/db/db.sqlite3'), 'SQLITE seerr');
  assert.equal(read('var/lib/shoko/SQLite/JMMServer.db3'), 'SQLITE shoko');
  assert.ok(!fs.existsSync(path.join(fresh, 'var/lib/sonarr')), 'nothing made for a program that isn\'t here');
  assert.equal(read('var/lib/wapa-box-auth/users.json'), '{"secret": "totp"}');
  assert.equal(read('etc/wapa-box-jellyfin.key'), 'secret-key\n', 'the key that goes with the restored Jellyfin');
  assert.equal(fs.statSync(path.join(fresh, 'etc/wapa-box-jellyfin.key')).mode & 0o777, 0o640, 'with the mode of the one it replaced');
  assert.equal(read('var/lib/wapa-box/permissions.json'), '{"users":{"u1":"download"}}');
  assert.equal(read('var/lib/wapa-box/saves/u1/gba/game.srm'), 'SAVE');
  assert.equal(read('var/lib/wapa-box/airing/autograb.json'), '{"shows":[1]}');
  // This machine's own: its settings, firewall, hardware state and first boot are untouched.
  assert.equal(read('etc/wapa-box.conf'), 'PORT=80\nKIOSK=on\n');
  assert.equal(read('etc/wapa-box/firewall.nft'), 'table inet new_box\n');
  assert.equal(read('var/lib/wapa-box/gpu.json'), '{"new":"machine"}');
  assert.equal(read('var/lib/wapa-box/firstboot/answers'), 'ADMIN=sam');
  assert.ok(!fs.existsSync(path.join(fresh, 'var/lib/wapa-box/airing/week-1796619600.json')), 'no old caches');
  // Stopped for it, started again: only what was running.
  const sc = sb.read('systemctl.log');
  assert.match(sc, /stop jellyfin[\s\S]*stop seerr[\s\S]*start jellyfin[\s\S]*start seerr/);
  assert.doesNotMatch(sc, /(stop|start) (sonarr|shoko-server)/);
  assert.deepEqual(fs.readdirSync(dir), [name], 'no working folder left behind');

  // Not ours, or not a wapa-box backup: refused, nothing touched.
  assert.equal((await backup(sb, ['restore', '../x.tar.zst'], env)).code, 1);
  const evil = path.join(sb.dir, 'evil');
  putIn(evil, '/BACKUP-INFO.txt', 'x');
  fs.symlinkSync('/etc/shadow', path.join(evil, 'link'));
  spawnSync('tar', ['--zstd', '-cf', path.join(dir, 'wapa-box-settings-20261203-060000.tar.zst'), '-C', evil, '.']);
  const bad = await backup(sb, ['restore', 'wapa-box-settings-20261203-060000.tar.zst'], env);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /links in it/);
});

test('backups through the trigger: a background job, a delete, and a download on its own socket', { skip: !tarOk }, async () => {
  const sb = sandbox();
  backupFixture(sb);
  let r = await trigger(sb, 'POST /tools/backup/now');
  assert.equal(r.status, 202, r.text);
  assert.match(fs.readFileSync(path.join(sb.log, 'systemd-run.log'), 'utf8'), new RegExp(`--unit=wapa-box-admin-job .* job ${r.body.id} backup - ${ADMIN} boss$`, 'm'));
  const j = await run('bash', [path.join(root, 'system-trigger.sh'), 'job', r.body.id, 'backup', '-', ADMIN, 'boss'], { ...sb.env, WAPA_NOW: '20261202-101010' });
  assert.equal(j.code, 0, j.out + j.err);
  const job = JSON.parse(fs.readFileSync(path.join(sb.dir, 'state', 'admin-job.json'), 'utf8'));
  assert.equal(job.state, 'done');
  assert.match(job.detail, /^Backed up \d+ items to wapa-box-settings-20261202-101010\.tar\.zst/);
  assert.match(sb.toolsLog(), /\tboss\ta+\tbackup\t-\tok: Backed up/);
  r = await trigger(sb, 'GET /tools/backup');
  assert.deepEqual(r.body.backups.map(b => b.name), ['wapa-box-settings-20261202-101010.tar.zst']);
  // The download: not on the usual socket, only as "system-trigger download".
  const name = 'wapa-box-settings-20261202-101010.tar.zst';
  assert.equal((await trigger(sb, `GET /tools/backup/download/${name}`)).status, 404);
  r = await trigger(sb, `GET /tools/backup/download/${name}`, { args: ['download'] });
  assert.equal(r.status, 200);
  assert.match(r.head, /Content-Type: application\/zstd/);
  assert.match(r.head, new RegExp(`Content-Disposition: attachment; filename="${name.replaceAll('.', '\\.')}"`));
  assert.equal(Number(/Content-Length: (\d+)/.exec(r.head)[1]), fs.statSync(path.join(sb.env.WAPA_BACKUP_DIR, name)).size);
  assert.equal((await trigger(sb, `GET /tools/backup/download/${name}`, { args: ['download'], headers: [] })).status, 403, 'only for a named admin');
  assert.equal((await trigger(sb, 'GET /tools/backup/download/x.tar.zst', { args: ['download'] })).status, 400);
  assert.equal((await trigger(sb, 'GET /tools/job', { args: ['download'] })).status, 404, 'the download socket does nothing else');
  assert.equal((await trigger(sb, 'POST /update', { args: ['download'] })).status, 404);
  // The timer, and a delete.
  assert.equal((await trigger(sb, 'POST /tools/backup/timer/on')).status, 200);
  assert.match(sb.read('systemctl.log'), /^enable --now wapa-box-backup\.timer$/m);
  assert.equal((await trigger(sb, 'POST /tools/backup/delete/notes.txt')).status, 400);
  assert.equal((await trigger(sb, `POST /tools/backup/delete/${name}`)).status, 200);
  assert.equal(fs.existsSync(path.join(sb.env.WAPA_BACKUP_DIR, name)), false);
  assert.match(sb.toolsLog(), new RegExp(`\\tbackup-download\\t${name.replaceAll('.', '\\.')}\\tok`));
});

// ---------- btrfs (fixtures: the test VM is ext4) ----------

function btrfsStubs(sb, root = 'btrfs / /dev/nvme0n1p2[/@]', media = 'btrfs /srv/media /dev/sdb1') {
  sb.stub('findmnt', `case \${@: -1} in /) echo "${root}" ;; *) echo "${media}" ;; esac`);
  sb.stub('btrfs', `case "$1 $2" in
  "subvolume list") if [[ $3 == -s ]]; then
      echo "ID 300 gen 40 cgen 40 top level 5 otime 2026-11-30 03:30:00 path @/.wapa-snapshots/wapa-20261130-033000"
      echo "ID 290 gen 30 cgen 30 top level 5 otime 2026-11-01 10:00:00 path @/.snapshots/1/snapshot"
    else
      echo "ID 256 gen 50 top level 5 path @"
      echo "ID 257 gen 50 top level 5 path @home"
      echo "ID 290 gen 30 top level 5 path @/.snapshots/1/snapshot"
      echo "ID 300 gen 40 top level 5 path @/.wapa-snapshots/wapa-20261130-033000"
    fi ;;
  "scrub status") printf 'UUID:             1234\\nScrub started:    Sun Nov 29 03:00:00 2026\\nStatus:           finished\\nDuration:         0:01:02\\nError summary:    no errors found\\n' ;;
esac
exit 0`);
  sb.env.WAPA_FINDMNT = path.join(sb.bin, 'findmnt');
  sb.env.WAPA_BTRFS = path.join(sb.bin, 'btrfs');
  sb.env.WAPA_ROOTFS = path.join(sb.dir, 'rootfs');
  sb.env.WAPA_MEDIA = '/srv/media';
  fs.mkdirSync(path.join(sb.dir, 'rootfs', 'srv', 'media'), { recursive: true });
}

test('btrfs: not btrfs says so plainly', { skip: !shellOk }, async () => {
  const sb = sandbox();
  btrfsStubs(sb, 'ext4 / /dev/sda2', 'ext4 / /dev/sda2');
  const r = JSON.parse((await backup(sb, ['btrfs'])).out);
  assert.deepEqual(r, { btrfs: false, filesystems: [{ id: 'root', type: 'ext4', mount: '/', btrfs: false }] }, 'the media folder on / is not listed twice');
  const t = await trigger(sb, 'POST /tools/btrfs/root/snapshot');
  assert.equal(t.status, 409);
  assert.match(t.body.error, /isn't btrfs/);
  assert.equal(sb.read('btrfs.log'), '', 'btrfs never asked to do anything');
});

test('btrfs: subvolumes, snapshots (ours marked), scrub status, a read-only snapshot, deleting only ours', { skip: !shellOk }, async () => {
  const sb = sandbox();
  btrfsStubs(sb);
  let r = await trigger(sb, 'GET /tools/btrfs');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.btrfs, true);
  const [rootFs, mediaFs] = r.body.filesystems;
  assert.equal(rootFs.mount, '/');
  assert.equal(mediaFs.id, 'media');
  assert.deepEqual(rootFs.subvolumes.map(s => s.path), ['@', '@home'], 'snapshots are not counted as subvolumes');
  assert.deepEqual(rootFs.snapshots.map(s => [s.name, s.ours, s.created]), [['wapa-20261130-033000', true, '2026-11-30 03:30:00'], ['snapshot', false, '2026-11-01 10:00:00']]);
  assert.equal(rootFs.scrub.Status, 'finished');
  assert.equal(rootFs.scrub['Error summary'], 'no errors found');
  r = await trigger(sb, 'POST /tools/btrfs/root/snapshot');
  assert.equal(r.status, 200, r.text);
  assert.match(sb.read('btrfs.log'), /^subvolume snapshot -r -- \/ \/\.wapa-snapshots\/wapa-\d{8}-\d{6}$/m);
  // Deleting: wapa-box's own names only, and only when it's there.
  fs.mkdirSync(path.join(sb.dir, 'rootfs', '.wapa-snapshots', 'wapa-20261130-033000'), { recursive: true });
  assert.equal((await trigger(sb, 'POST /tools/btrfs/root/delete/snapshot')).status, 400);
  assert.equal((await trigger(sb, 'POST /tools/btrfs/root/delete/wapa-20991231-000000')).status, 409, 'not there');
  r = await trigger(sb, 'POST /tools/btrfs/root/delete/wapa-20261130-033000');
  assert.equal(r.status, 200, r.text);
  assert.match(sb.read('btrfs.log'), /^subvolume delete -- \/\.wapa-snapshots\/wapa-20261130-033000$/m);
  assert.equal((sb.read('btrfs.log').match(/subvolume delete/g) || []).length, 1);
  r = await trigger(sb, 'POST /tools/btrfs/media/scrub');
  assert.equal(r.status, 200, r.text);
  assert.match(sb.read('btrfs.log'), /^scrub start -- \/srv\/media$/m);
  assert.equal((await trigger(sb, 'POST /tools/btrfs/home/scrub')).status, 404);
  assert.match(sb.toolsLog(), /\tbtrfs-snapshot\troot\tok: Took the read-only snapshot/);
  // While another action runs, none of these start.
  const holder = spawn('flock', [sb.env.WAPA_ADMIN_LOCK, 'sleep', '2']);
  const released = new Promise(ok => holder.once('exit', ok));
  await new Promise(ok => setTimeout(ok, 300));
  try { assert.equal((await trigger(sb, 'POST /tools/btrfs/root/snapshot')).status, 409); } finally { await released; }
});

// ---------- install.sh ----------

test('install.sh: --with-samba, saved as WITH_SAMBA, off by default; sqlite3 for the backups; the units', () => {
  const src = fs.readFileSync(path.join(root, 'install.sh'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /--with-samba\) samba_opt=yes ;;/);
  assert.match(src, /--without-samba\) samba_opt=no ;;/);
  assert.match(src, /^option WITH_SAMBA "Samba shares" samba "\$samba_opt" samba_there$/m);
  const conf = src.match(/^cat > "\$CONF" <<EOF\n([\s\S]*?)^EOF$/m)[1];
  assert.match(conf, /^WITH_SAMBA=\$WITH_SAMBA$/m);
  assert.match(src, /^PACKAGES=\(.* sqlite zstd\)$/m);
  assert.match(src, /^if \$with_samba; then PACKAGES\+=\(samba\); fi$/m);
  assert.match(src, /WAPA_HOME_NETS="\$home_nets" \/usr\/lib\/wapa-box\/samba apply/);
  assert.match(src, /ExecStart=\/usr\/lib\/wapa-box\/system-trigger download/);
  assert.match(src, /ListenStream=\/run\/wapa-box-download\.sock/);
  // The daily backup's timer is written but not switched on: the page does that.
  assert.match(src, /wapa-box-backup\.timer <<EOF/);
  assert.doesNotMatch(src, /enable[^\n]*wapa-box-backup\.timer/);
  assert.doesNotMatch(src.match(/^services\+=.*$/gm).join('\n'), /backup|smb/);
  // Firewall: 445 joins the ports let in from home only.
  assert.match(src, /if \[\[ \$\{WITH_SAMBA:-no\} == yes \]\]; then home_tcp\+=\("445"\); fi/);
});

// ---------- nginx ----------

test('nginx: the NAS tools only at home, for admins with two-factor, in fixed shapes; the password body goes through', { skip: !NGINX && 'nginx is not installed' }, async () => {
  const seen = [];
  const stub = http.createServer((req, res) => {
    const token = /^MediaBrowser .*Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
    if (req.url === '/auth/admin-tools') {
      if (!token) return res.writeHead(401).end();
      if (token !== 'boss2fa') return res.writeHead(403).end();
      return res.writeHead(204, { 'X-Wapa-User-Id': ADMIN, 'X-Wapa-User': 'boss' }).end();
    }
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      seen.push(`${req.method} ${req.url} ${req.headers['x-wapa-user']} ${body}`.trim());
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    });
  });
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  const port = stub.address().port;
  async function site(home, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-nginx-'));
    fs.chmodSync(dir, 0o755);
    const listen = await freePort();
    let text = fs.readFileSync(path.join(root, 'nginx.conf'), 'utf8').replace(/\r\n/g, '\n').split('\n').filter(l => !/#@(SEERR|SEERRJOBS|TR) /.test(l)).join('\n')
      .replace(/@PORT@/g, String(listen)).replace(/@ROOT@/g, dir)
      .replaceAll('http://unix:/run/wapa-box-trigger.sock:', `http://127.0.0.1:${port}`)
      .replaceAll('http://unix:/run/wapa-box-download.sock:', `http://127.0.0.1:${port}/dl`)
      .replaceAll('http://unix:/run/wapa-box-auth/auth.sock:', `http://127.0.0.1:${port}`);
    if (!home) text = text.replace('    127.0.0.0/8 1;\n', '');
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
    const ask = (method, p, token, body) => new Promise((resolve, reject) => {
      const headers = token ? { Authorization: `MediaBrowser Client="wapa-box", Token="${token}"` } : {};
      const req = http.request({ host: '127.0.0.1', port: listen, path: p, method, headers }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.end(body);
    });
    try {
      for (let i = 0; i < 50; i++) {
        if (await ask('GET', '/').then(() => true, () => false)) break;
        await new Promise(r => setTimeout(r, 100));
      }
      await fn(ask);
    } finally {
      ngx.kill('SIGQUIT');
      await new Promise(r => ngx.once('exit', r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const bak = 'wapa-box-settings-20261202-033000.tar.zst';
  try {
    await site(true, async ask => {
      for (const [method, p] of [['GET', '/status/tools/shares'], ['POST', '/status/tools/smb/user/tv'], ['POST', '/status/tools/backup/now'],
        ['GET', `/status/tools/backup/download/${bak}`], ['POST', '/status/tools/btrfs/root/snapshot']]) {
        assert.equal(await ask(method, p), 401, `${p}: no sign-in`);
        assert.equal(await ask(method, p, 'boss'), 403, `${p}: an admin without two-factor`);
      }
      assert.equal(seen.length, 0, 'nothing reached the sockets');
      const ok = [['GET', '/status/tools/shares'], ['POST', '/status/tools/shares/lib-concerts/rw'], ['POST', '/status/tools/smb/remove/tv'],
        ['GET', '/status/tools/backup'], ['POST', '/status/tools/backup/timer/on'], ['POST', `/status/tools/backup/delete/${bak}`],
        ['GET', '/status/tools/btrfs'], ['POST', '/status/tools/btrfs/media/delete/wapa-20261130-033000']];
      for (const [method, p] of ok) assert.equal(await ask(method, p, 'boss2fa', 'ignored body'), 200, p);
      assert.equal(await ask('POST', '/status/tools/smb/user/tv', 'boss2fa', PASSWORD), 200);
      assert.equal(await ask('GET', `/status/tools/backup/download/${bak}`, 'boss2fa'), 200);
      assert.equal(await ask('POST', '/status/tools/smb/passwd/tv', 'boss2fa', 'x'.repeat(2000)), 413, 'a password is small');
      assert.deepEqual(seen, [
        'GET /tools/shares boss', 'POST /tools/shares/lib-concerts/rw boss', 'POST /tools/smb/remove/tv boss',
        'GET /tools/backup boss', 'POST /tools/backup/timer/on boss', `POST /tools/backup/delete/${bak} boss`,
        'GET /tools/btrfs boss', 'POST /tools/btrfs/media/delete/wapa-20261130-033000 boss',
        `POST /tools/smb/user/tv boss ${PASSWORD}`, `GET /dl/tools/backup/download/${bak} boss`]);
      const before = seen.length;
      for (const p of ['/status/tools/shares/etc/rw', '/status/tools/smb/user/Root', '/status/tools/smb/user/a', '/status/tools/backup/delete/x.tar.zst',
        '/status/tools/backup/download/..%2fetc%2fshadow', '/status/tools/btrfs/home/scrub', '/status/tools/btrfs/root/delete/snapshot', '/status/tools/backup/later']) {
        await ask('POST', p, 'boss2fa');
      }
      assert.equal(seen.length, before, 'other shapes never reach a socket');
    });
    await site(false, async ask => {
      assert.equal(await ask('GET', '/status/tools/shares', 'boss2fa'), 404, 'away from home');
      assert.equal(await ask('POST', '/status/tools/smb/user/tv', 'boss2fa', PASSWORD), 404);
      assert.equal(await ask('GET', `/status/tools/backup/download/${bak}`, 'boss2fa'), 404);
    });
  } finally {
    stub.close();
  }
});
