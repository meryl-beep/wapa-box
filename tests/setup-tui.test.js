// The interactive installer (setup-tui.sh) and the preset answers setup.sh's question helpers read.
// setup-tui.sh runs against a stand-in gum that plays back scripted answers and records how it was
// called, and stand-ins for sudo, install.sh, and setup.sh that record theirs. setup.sh's steps run
// for real against stand-ins for Jellyfin, Jellyseerr, and Shoko.
// Run with: node --test tests/setup-tui.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const onPath = t => (process.env.PATH || '').split(':').some(d => fs.existsSync(path.join(d, t)));
const shellOk = process.platform === 'linux' && fs.existsSync('/bin/bash') && ['jq', 'curl', 'git'].every(onPath);
const skip = !shellOk && 'needs Linux with bash, jq, curl, and git';

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-tui-'));
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'log');
  fs.mkdirSync(bin);
  fs.mkdirSync(log);
  const write = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  // Every call's arguments, one line each, fields split by \x1f.
  const record = name => `printf '%s\\x1f' "$@" >> "$STUB_LOG/${name}.argv"; printf '\\n' >> "$STUB_LOG/${name}.argv"`;
  // sudo runs the command as it is (as a normal user, install can't hand a file to root, so its -o
  // and -g are dropped).
  write('sudo', `${record('sudo')}
while [[ \${1:-} == -* ]]; do case $1 in -u) shift 2 ;; -v) exit 0 ;; *) shift ;; esac; done
if [[ $1 == install && $EUID -ne 0 ]]; then
  kept=(); drop=0
  for a in "$@"; do if (( drop )); then drop=0; continue; fi; case $a in -o|-g) drop=1 ;; *) kept+=("$a") ;; esac; done
  set -- "\${kept[@]}"
fi
exec "$@"`);
  write('systemctl', `if [[ $1 == cat ]]; then for u in \${STUB_UNITS:-}; do [[ $u == "$2" ]] && exit 0; done; exit 1; fi\nexit 0`);
  write('pacman', 'exit 0');
  write('ip', "echo '1.1.1.1 via 10.0.0.1 dev eth0 src 10.0.0.5 uid 0'");
  write('ss', 'exit 0');
  write('setfacl', 'exit 0');
  // gum: plays back GUM_SCRIPT, one line per question. "<default>" keeps the offered value; for
  // choose, each "|"-separated word picks the option that starts with it; confirm takes "yes".
  write('gum', `${record('gum')}
cmd=$1; shift
next() {
  local n; n=$(( $(cat "$STUB_LOG/gum.n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STUB_LOG/gum.n"
  (( n <= $(wc -l < "$GUM_SCRIPT") )) || { echo "gum: out of answers at: $*" >&2; exit 1; }
  sed -n "\${n}p" "$GUM_SCRIPT"
}
opts=() value=''
while (( $# )); do
  case $1 in
    --value) value=$2; shift 2 ;;
    --header|--selected|--height|--width|--title|--spinner|--affirmative|--negative|--border|--border-foreground|--padding|--foreground) shift 2 ;;
    --) shift; break ;;
    --*) shift ;;
    *) opts+=("$1"); shift ;;
  esac
done
case $cmd in
  style) printf '%s\\n' "\${opts[@]}" ;;
  spin) exec "$@" ;;
  confirm) r=$(next "\${opts[*]}") || exit 1; [[ $r == yes ]] ;;
  input) r=$(next "\${opts[*]}") || exit 1; [[ $r == '<default>' ]] && r=$value; printf '%s\\n' "$r" ;;
  choose) r=$(next "\${opts[*]}") || exit 1; IFS='|' read -ra words <<<"$r"
    for w in "\${words[@]}"; do for o in "\${opts[@]}"; do [[ $o == "$w"* ]] && { printf '%s\\n' "$o"; break; }; done; done ;;
esac`);
  return { dir, bin, log, write, read: f => { try { return fs.readFileSync(path.join(log, f), 'utf8'); } catch { return ''; } } };
}

function run(cmd, args, env) {
  return new Promise(resolve => {
    const p = spawn(cmd, args, { env, cwd: root });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    p.stdin.end();
    p.on('close', code => resolve({ code, out }));
  });
}

// Stand-ins for install.sh and setup.sh: they record their arguments and settings, and setup.sh's
// copies the answers file it was given (and its mode, and its folder's) for the test to look at.
function fakeScripts(sb, { failStep = '' } = {}) {
  const install = path.join(sb.dir, 'install.sh');
  fs.writeFileSync(install, `#!/bin/bash
printf '%s\\x1f' "$@" > "$STUB_LOG/install.argv"
env | grep -E '^(PORT|SEERR_URL|TR_URL|TR_ACCESS|DOWNLOAD_DIR|FIREWALL|DDNS|WAPA_UNATTENDED|WAPA_WIZARD)=' | sort > "$STUB_LOG/install.env"
echo "installing"`);
  const setup = path.join(sb.dir, 'setup.sh');
  fs.writeFileSync(setup, `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG/setup.steps"
if [[ $1 == status ]]; then echo "── [15/15] STATUS ──"; echo "wapa-box http://10.0.0.5:8080"; exit 0; fi
echo "$WAPA_ANSWERS" > "$STUB_LOG/answers.path"
stat -c '%a' "$WAPA_ANSWERS" > "$STUB_LOG/answers.mode"
stat -c '%a' "$(dirname "$WAPA_ANSWERS")" > "$STUB_LOG/answers.dirmode"
cp "$WAPA_ANSWERS" "$STUB_LOG/answers.copy"
echo "   ! a warning from $1"
if [[ $1 == "${failStep}" ]]; then echo "boom in $1"; exit 1; fi
exit 0`);
  return { install, setup };
}

function tuiEnv(sb, script, extra = {}) {
  const gumScript = path.join(sb.dir, 'gum-script');
  fs.writeFileSync(gumScript, script.map(l => `${l}\n`).join(''));
  const scripts = fakeScripts(sb, extra);
  const env = { ...process.env, PATH: `${sb.bin}:${process.env.PATH}`, HOME: sb.dir, STUB_LOG: sb.log, GUM_SCRIPT: gumScript,
    WAPA_UI: 'gum', WAPA_JF: 'http://127.0.0.1:1', WAPA_MEDIA: path.join(sb.dir, 'media'),
    WAPA_SETUP_SH: scripts.setup, WAPA_INSTALL_SH: scripts.install, WAPA_CONF: path.join(sb.dir, 'wapa-box.conf'),
    XDG_CONFIG_HOME: path.join(sb.dir, 'config'), XDG_CACHE_HOME: path.join(sb.dir, 'cache'), USER: 'sam' };
  delete env.SUDO_USER;
  return env;
}

const ADMIN_PW = 'Admin-Secret-42';
const ANIDB_PW = 'anidb-Secret-7';
// Ticks Requests, Downloads, Shoko, Headless, Lock down, Firewall; a new Jellyfin (it doesn't
// answer); everything else as offered, the Shoko password made.
const fullScript = [
  'Requests|Downloads|Shoko|Headless|Lock down|Firewall',
  'box', 'sam', ADMIN_PW, '<default>',              // server, admin, password, email (none)
  '<default>', '', '<default>',                        // movies, no shows, anime
  '<default>', 'Only Jellyfin admins', '<default>',    // download folder, who, port
  '<default>', '', 'anidb-me', ANIDB_PW,               // Shoko user, password (made), AniDB
  '', '<default>',                                     // no OpenSubtitles, no AniList client
  'yes',
];

test('setup-tui.sh asks everything first, then installs with those answers, passwords kept off command lines', { skip }, async () => {
  const sb = sandbox();
  const env = tuiEnv(sb, fullScript);
  const r = await run('bash', [path.join(root, 'setup-tui.sh')], env);
  assert.equal(r.code, 0, r.out);

  // install.sh: the options ticked, unattended.
  assert.deepEqual(sb.read('install.argv').split('\x1f').filter(Boolean), ['--with-seerr', '--with-transmission', '--with-shoko']);
  const ienv = sb.read('install.env');
  for (const v of ['PORT=8080', 'SEERR_URL=http://127.0.0.1:5055', 'TR_URL=http://127.0.0.1:9091', 'TR_ACCESS=admins',
    `DOWNLOAD_DIR=/srv/downloads`, 'FIREWALL=on', 'WAPA_UNATTENDED=1', 'WAPA_WIZARD=1']) assert.match(ienv, new RegExp(`^${v}$`, 'm'), v);

  // Then setup.sh's steps, one at a time, and the status at the end.
  assert.deepEqual(sb.read('setup.steps').trim().split('\n'), ['jellyfin', 'libraries', 'plugins', 'gpu', 'shoko', 'seerr', 'headless', 'security', 'status']);

  // The answers file: private while it's used, gone afterwards.
  assert.equal(sb.read('answers.mode').trim(), '600');
  assert.equal(sb.read('answers.dirmode').trim(), '700');
  assert.ok(!fs.existsSync(sb.read('answers.path').trim()), 'the answers file is removed at the end');
  const answers = sb.read('answers.copy');
  const line = (q, a) => assert.ok(answers.split('\n').includes(`${q}\t${a}`), `${q} → ${a}`);
  line('Admin password', ADMIN_PW);
  line('Password for sam', ADMIN_PW);
  line('+Folder, as a full path', path.join(sb.dir, 'media', 'movies'));
  line('+Folder, as a full path', path.join(sb.dir, 'media', 'anime'));
  assert.ok(!answers.includes('\t' + path.join(sb.dir, 'media', 'shows')), 'no shows library');
  line('AniDB password', ANIDB_PW);
  line('Close Jellyfin\'s port 8096 to the network?', 'y');
  line('Show finished downloads in Jellyfin?', 'y');
  const shokoPw = /^Shoko password\t(.+)$/m.exec(answers)[1];
  assert.ok(shokoPw.length >= 16, 'a strong Shoko password was made');

  // Passwords never on a command line: not gum's, sudo's, install.sh's, or setup.sh's.
  const argv = ['gum.argv', 'sudo.argv', 'install.argv', 'setup.steps'].map(f => sb.read(f)).join('\n');
  for (const pw of [ADMIN_PW, ANIDB_PW, shokoPw]) assert.ok(!argv.includes(pw), 'a password reached a command line');

  // The summary masks them; the made one is shown once, at the end.
  const summary = sb.read('gum.argv').split('style\x1f').find(l => l.includes('Installing'));
  assert.match(summary, /admin sam, password ••••••••/);
  assert.match(summary, /AniDB anidb-me, password ••••••••/);
  assert.equal(r.out.split(shokoPw).length - 1, 1, 'the made password is shown exactly once');
  assert.match(r.out, /Passwords made for you/);
  assert.match(r.out, /Worth a look:[\s\S]*a warning from shoko/);
  assert.match(r.out, /wapa-box http:\/\/10\.0\.0\.5:8080/);

  // Saved answers for next time: no passwords, private.
  const saved = path.join(sb.dir, 'config', 'wapa-box', 'answers.conf');
  assert.equal((fs.statSync(saved).mode & 0o777).toString(8), '600');
  const text = fs.readFileSync(saved, 'utf8');
  assert.match(text, /^ANIDB_USER=anidb-me$/m);
  assert.match(text, /^PICKS=seerr transmission shoko headless lockdown firewall$/m);
  for (const pw of [ADMIN_PW, ANIDB_PW, shokoPw]) assert.ok(!text.includes(pw));
  // Nor in the step logs.
  const logs = fs.readdirSync(path.join(sb.dir, 'cache', 'wapa-box', 'setup-tui')).map(f => fs.readFileSync(path.join(sb.dir, 'cache', 'wapa-box', 'setup-tui', f), 'utf8')).join('');
  for (const pw of [ADMIN_PW, ANIDB_PW, shokoPw]) assert.ok(!logs.includes(pw));
});

test('setup-tui.sh offers Minecraft unticked, and asks about Mojang\'s EULA only when it is ticked', { skip }, async () => {
  const LABEL = 'Minecraft     a Minecraft server for friends, managed from Server tools';
  // Not ticked: listed (this install.sh takes --with-minecraft), off to start, and nothing passed on.
  let sb = sandbox();
  let env = tuiEnv(sb, fullScript);
  fs.appendFileSync(env.WAPA_INSTALL_SH, '# takes --with-minecraft\n');
  let r = await run('bash', [path.join(root, 'setup-tui.sh')], env);
  assert.equal(r.code, 0, r.out);
  const check = sb.read('gum.argv').split('\n').find(l => l.startsWith('choose\x1f--no-limit')).split('\x1f');
  const selected = check[check.indexOf('--selected') + 1];
  assert.ok(check.includes(LABEL), 'offered in "What to install"');
  assert.ok(check.indexOf(LABEL) > check.findIndex(x => x.startsWith('Games ')), 'next to Games');
  assert.match(selected, /Requests/);
  assert.doesNotMatch(selected, /Minecraft/, 'unticked to start');
  assert.ok(!sb.read('install.argv').includes('minecraft'), sb.read('install.argv'));
  assert.doesNotMatch(sb.read('gum.argv'), /EULA/, 'no EULA question');
  assert.doesNotMatch(sb.read('gum.argv').split('style\x1f').find(l => l.includes('Installing')), /Minecraft/);

  // Ticked: the EULA question (after Shoko's), --with-minecraft, and --accept-minecraft-eula only with a yes.
  for (const [answer, flags, says] of [['Yes', ['--with-minecraft', '--accept-minecraft-eula'], /EULA agreed to, so it starts/],
    ['No', ['--with-minecraft'], /EULA not agreed to: installed, not started/]]) {
    sb = sandbox();
    const script = [...fullScript];
    script[0] += '|Minecraft';
    script.splice(script.indexOf(ANIDB_PW) + 1, 0, answer);
    env = tuiEnv(sb, script);
    fs.appendFileSync(env.WAPA_INSTALL_SH, '# takes --with-minecraft\n');
    r = await run('bash', [path.join(root, 'setup-tui.sh')], env);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(sb.read('install.argv').split('\x1f').filter(Boolean), ['--with-seerr', '--with-transmission', '--with-shoko', ...flags]);
    assert.match(sb.read('gum.argv'), /choose\x1f--header\x1fMinecraft's server only runs if you agree to Mojang's EULA \(https:\/\/aka\.ms\/MinecraftEULA\)/);
    assert.match(sb.read('gum.argv').split('style\x1f').find(l => l.includes('Installing')), says);
  }
  // An install.sh without the option: not offered at all.
  sb = sandbox();
  r = await run('bash', [path.join(root, 'setup-tui.sh')], tuiEnv(sb, fullScript));
  assert.equal(r.code, 0, r.out);
  assert.ok(!sb.read('gum.argv').includes(LABEL));
});

test('setup-tui.sh stops at a failed step with the end of its log and how to run just that step', { skip }, async () => {
  const sb = sandbox();
  const r = await run('bash', [path.join(root, 'setup-tui.sh')], tuiEnv(sb, fullScript, { failStep: 'plugins' }));
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Adding Jellyfin's extras \(subtitles, anime details\) stopped/);
  assert.match(r.out, /boom in plugins/);
  assert.match(r.out, /run just that step again .*: \.\/setup\.sh plugins/);
  assert.match(r.out, /Then the steps after it: \.\/setup\.sh gpu shoko seerr headless security/);
  assert.deepEqual(sb.read('setup.steps').trim().split('\n'), ['jellyfin', 'libraries', 'plugins']);
  assert.ok(!fs.existsSync(sb.read('answers.path').trim()), 'the answers file is removed after a failure too');
});

test('setup-tui.sh goes back from the summary, and reads saved answers as text, only the keys it knows', { skip }, async () => {
  const sb = sandbox();
  const from = path.join(sb.dir, 'mine.conf');
  fs.writeFileSync(from, `PORT=9090\nPICKS=transmission\nDOMAIN=$(touch ${sb.dir}/pwned)\nEVIL=1\nnot a line\nADMIN=ana\n`);
  // Only Downloads ticked (as saved); Back at the summary, then the port changed the second time.
  const once = ['Downloads', 'box', '<default>', 'Pass-word-123', '<default>', '<default>', '<default>', '<default>', 'Everyone', '<default>', '', '<default>'];
  const script = [...once, 'no', ...once.slice(0, 9), '9191', '', '<default>', 'yes'];
  const env = tuiEnv(sb, script);
  const r = await run('bash', [path.join(root, 'setup-tui.sh'), '--answers', from], env);
  assert.equal(r.code, 0, r.out);
  const gum = sb.read('gum.argv').split('\n');
  assert.ok(gum.some(l => l.startsWith('input\x1f') && l.includes('Port for wapa-box') && l.includes('\x1f9090\x1f')), 'the saved port is offered');
  assert.ok(gum.some(l => l.startsWith('input\x1f') && l.includes('Admin name') && l.includes('\x1fana\x1f')), 'the saved admin is offered');
  assert.ok(gum.some(l => l.startsWith('choose\x1f') && l.includes('--selected\x1fDownloads')), 'the saved picks are ticked');
  assert.match(sb.read('install.env'), /^PORT=9191$/m);
  assert.ok(!fs.existsSync(path.join(sb.dir, 'pwned')), 'nothing in the file runs');
  const saved = fs.readFileSync(path.join(sb.dir, 'config', 'wapa-box', 'answers.conf'), 'utf8');
  assert.match(saved, /^DOMAIN=\$\(touch .*pwned\)$/m, 'kept as text');
  assert.doesNotMatch(saved, /EVIL/);
});

test('setup-tui.sh --plain asks the same questions without gum', { skip }, async () => {
  const sb = sandbox();
  const tty = path.join(sb.dir, 'tty');
  // Untick Requests (1) and Headless (7: the VPN, offered with Downloads, is 3), Enter; server, admin, password; folders; port; OpenSubtitles; AniList; install.
  fs.writeFileSync(tty, ['1', '7', '','box', 'sam', 'Pass-word-123', '', '', '', '', '1', '', '', '', 'y', ''].join('\n'));
  const env = { ...tuiEnv(sb, []), WAPA_UI: '', WAPA_TTY: tty };
  const r = await run('bash', [path.join(root, 'setup-tui.sh'), '--plain'], env);
  assert.equal(r.code, 0, r.out);
  assert.equal(sb.read('gum.argv'), '', 'gum is never used');
  assert.deepEqual(sb.read('install.argv').split('\x1f').filter(Boolean), ['--with-transmission']);
  assert.deepEqual(sb.read('setup.steps').trim().split('\n'), ['jellyfin', 'libraries', 'plugins', 'gpu', 'security', 'status']);
  assert.ok(!r.out.includes('Pass-word-123'), 'the password is not echoed');
  assert.match(r.out, /Jellyfin\s+server box, admin sam, password ••••••••/);
});

// ---------- The VPN for downloads: optional, unticked, only with Downloads ----------

const havePython = onPath('python3');
const VPN_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7 % 256)).toString('base64');
const protonConf = (fwd = 'on') => `[Interface]
# NAT-PMP (Port Forwarding) = ${fwd}
PrivateKey = ${VPN_KEY}
Address = 10.2.0.2/32
DNS = 10.2.0.1

[Peer]
# NL#123
PublicKey = ${Buffer.from(Array.from({ length: 32 }, (_, i) => 255 - i)).toString('base64')}
AllowedIPs = 0.0.0.0/0
Endpoint = 203.0.113.7:51820
`;
const vpnPicks = argv => argv.split('\n').find(l => l.startsWith('choose\x1f--no-limit'));

test('setup-tui.sh: the VPN starts unticked, is offered only with Downloads, and needs Downloads', { skip }, async () => {
  // The usual run: offered (Downloads is ticked when the screen opens), but not ticked, so nothing of it runs.
  let sb = sandbox();
  let r = await run('bash', [path.join(root, 'setup-tui.sh')], tuiEnv(sb, fullScript));
  assert.equal(r.code, 0, r.out);
  const picks = vpnPicks(sb.read('gum.argv'));
  assert.ok(picks.includes('\x1fVPN           downloads go through Proton VPN (needs a Proton account)\x1f'), 'offered');
  assert.doesNotMatch(/--selected\x1f([^\x1f]*)/.exec(picks)[1], /VPN/, 'not ticked');
  assert.doesNotMatch(sb.read('setup.steps'), /vpn/);
  assert.doesNotMatch(sb.read('answers.copy'), /VPN|Proton/, 'no VPN answers');
  assert.doesNotMatch(sb.read('install.argv'), /vpn/);
  // Without Downloads when the screen opens: not offered at all.
  sb = sandbox();
  const from = path.join(sb.dir, 'mine.conf');
  fs.writeFileSync(from, 'PICKS=seerr vpn\n');
  const noDl = ['Requests', 'box', '<default>', 'Pass-word-123', '<default>', '<default>', '<default>', '<default>', '<default>', '', '<default>', 'yes'];
  r = await run('bash', [path.join(root, 'setup-tui.sh'), '--answers', from], tuiEnv(sb, noDl));
  assert.equal(r.code, 0, r.out);
  assert.ok(!vpnPicks(sb.read('gum.argv')).includes('VPN'), 'not offered without Downloads');
  assert.match(fs.readFileSync(path.join(sb.dir, 'config', 'wapa-box', 'answers.conf'), 'utf8'), /^PICKS=seerr$/m);
  assert.doesNotMatch(sb.read('setup.steps'), /vpn/);
  // Ticked, but Downloads unticked on the same screen: unticked again, and said why.
  sb = sandbox();
  r = await run('bash', [path.join(root, 'setup-tui.sh')], tuiEnv(sb, ['Requests|VPN', ...noDl.slice(1)]));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /The VPN is only for downloads, so it's unticked/);
  assert.match(fs.readFileSync(path.join(sb.dir, 'config', 'wapa-box', 'answers.conf'), 'utf8'), /^PICKS=seerr$/m);
  assert.deepEqual(sb.read('install.argv').split('\x1f').filter(Boolean), ['--with-seerr']);
  assert.doesNotMatch(sb.read('setup.steps'), /vpn/);
});

test('setup-tui.sh with the VPN ticked: Proton\'s file is checked as it\'s named, then ./setup.sh vpn takes it', { skip: skip || (!havePython && 'needs python3') }, async () => {
  const sb = sandbox();
  const bad = path.join(sb.dir, 'no-forwarding.conf');
  const good = path.join(sb.dir, 'wapa-box.conf');
  fs.writeFileSync(bad, protonConf('off'));
  fs.writeFileSync(good, protonConf());
  const script = [
    'Requests|Downloads|VPN|Shoko|Headless|Lock down|Firewall',
    'box', 'sam', ADMIN_PW, '<default>',
    '<default>', '', '<default>',
    '<default>', 'Only Jellyfin admins',
    path.join(sb.dir, 'missing.conf'), bad, good,       // not there; port forwarding off; good
    '<default>',
    '<default>', '', 'anidb-me', ANIDB_PW,
    '', '<default>',
    'yes',
  ];
  const r = await run('bash', [path.join(root, 'setup-tui.sh')], tuiEnv(sb, script));
  assert.equal(r.code, 0, r.out);
  const said = sb.read('gum.argv');
  assert.match(said, /That should be the full path of a file you can read/);
  assert.match(said, /Port forwarding is off in this config/);
  assert.ok(!said.includes(VPN_KEY) && !r.out.includes(VPN_KEY), 'never the key');
  // install.sh as usual (the VPN needs its config saved first, which is setup.sh vpn's).
  assert.deepEqual(sb.read('install.argv').split('\x1f').filter(Boolean), ['--with-seerr', '--with-transmission', '--with-shoko']);
  assert.deepEqual(sb.read('setup.steps').trim().split('\n'), ['jellyfin', 'libraries', 'plugins', 'gpu', 'shoko', 'seerr', 'vpn', 'headless', 'security', 'status']);
  const answers = sb.read('answers.copy').split('\n');
  for (const l of ['Set up the VPN for downloads now?\ty', `Path to the .conf file from Proton\t${good}`, 'Which WireGuard config?\t2']) assert.ok(answers.includes(l), l);
  assert.match(said, /VPN {10}downloads through Proton VPN, config from /);
  const saved = fs.readFileSync(path.join(sb.dir, 'config', 'wapa-box', 'answers.conf'), 'utf8');
  assert.match(saved, /^PICKS=seerr transmission vpn shoko headless lockdown firewall$/m);
  assert.match(saved, new RegExp(`^VPN_FILE=${good.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'), 'its path, never its contents');
  assert.ok(!saved.includes(VPN_KEY));
});

// setup.sh vpn, from a copy of setup.sh next to vpn.py and a stand-in install.sh that notes how it ran.
function vpnSetup(sb, { conf = 'PORT=8080\nTR_URL=http://127.0.0.1:9091\n', args = ['vpn'], answers = [] } = {}) {
  const src = path.join(sb.dir, 'src');
  fs.mkdirSync(src, { recursive: true });
  fs.copyFileSync(path.join(root, 'setup.sh'), path.join(src, 'setup.sh'));
  fs.copyFileSync(path.join(root, 'vpn.py'), path.join(src, 'vpn.py'));
  fs.writeFileSync(path.join(src, 'install.sh'), `#!/bin/bash\nprintf '%s unattended=%s\\n' "$*" "\${WAPA_UNATTENDED:-}" >> "$STUB_LOG/install.calls"\n`);
  const file = path.join(sb.dir, `answers-${Math.random()}`);
  fs.writeFileSync(file, answers.map(([q, a]) => `${q}\t${a}\n`).join(''), { mode: 0o600 });
  fs.writeFileSync(path.join(sb.dir, 'wapa-box.conf'), conf);
  fs.mkdirSync(path.join(sb.dir, 'state'), { recursive: true });
  const env = { ...process.env, PATH: `${sb.bin}:${process.env.PATH}`, HOME: sb.dir, STUB_LOG: sb.log, WAPA_ANSWERS: file,
    XDG_CACHE_HOME: path.join(sb.dir, '.cache'), WAPA_TTY: path.join(sb.dir, 'no-terminal-here'), WAPA_CONF: path.join(sb.dir, 'wapa-box.conf'),
    WAPA_VPN_DIR: path.join(sb.dir, 'etc-vpn'), WAPA_VPN_CONF: path.join(sb.dir, 'etc-vpn', 'proton.conf'), WAPA_STATE: path.join(sb.dir, 'state') };
  delete env.SETUP_LOG;
  delete env.SUDO_USER;
  return run('bash', [path.join(src, 'setup.sh'), ...args], env);
}

test('setup.sh vpn: only when asked for, No by default; checks the file, saves it root-only, then install.sh --with-vpn', { skip: skip || (!havePython && 'needs python3') }, async () => {
  const src = fs.readFileSync(path.join(root, 'setup.sh'), 'utf8');
  assert.doesNotMatch(src.match(/^STEPS=\(.*\)$/m)[0], /vpn/, 'a plain ./setup.sh never runs it');
  let sb = sandbox();
  const good = path.join(sb.dir, 'wapa-box.conf.download');
  fs.writeFileSync(good, protonConf());
  const saved = path.join(sb.dir, 'etc-vpn', 'proton.conf');
  // Asked, but nothing answered: No.
  let r = await vpnSetup(sb);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Set up the VPN for downloads now\? \(y\/n\): n/);
  assert.match(r.out, /No VPN\. \.\/setup\.sh vpn asks again/);
  assert.equal(sb.read('install.calls'), '');
  // A file without port forwarding: what's wrong, nothing saved, no install.sh.
  const bad = path.join(sb.dir, 'bad.conf');
  fs.writeFileSync(bad, protonConf('off'));
  r = await vpnSetup(sb, { answers: [['Set up the VPN for downloads now?', 'y'], ['Path to the .conf file from Proton', bad]] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Port forwarding is off in this config/);
  assert.ok(!fs.existsSync(saved));
  assert.equal(sb.read('install.calls'), '');
  // A good one: saved for root only, then install.sh --with-vpn, unattended with answers.
  r = await vpnSetup(sb, { answers: [['Set up the VPN for downloads now?', 'y'], ['Path to the .conf file from Proton', good]] });
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(saved, 'utf8'), protonConf());
  assert.match(r.out, /Server {12}NL#123, exit country NL/);
  assert.match(r.out, /delete it when you're done/);
  assert.equal(sb.read('install.calls'), '--with-vpn unattended=1\n');
  for (const where of [r.out, fs.readFileSync(path.join(sb.dir, '.cache', 'wapa-box', 'setup.log'), 'utf8')]) {
    assert.ok(!where.includes(VPN_KEY), 'never the key');
    assert.ok(!where.includes('203.0.113.7'), "never the server's address");
  }
  // On: kept as it is unless asked; turned off only after a Yes.
  const on = 'PORT=8080\nTR_URL=http://127.0.0.1:9091\nWITH_VPN=yes\n';
  fs.writeFileSync(path.join(sb.dir, 'state', 'vpn.json'), JSON.stringify({ connected: true, country: 'NL', port: 45678 }));
  r = await vpnSetup(sb, { conf: on });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /The VPN for downloads is on: connected through NL, port 45678/);
  assert.match(r.out, /Nothing changed/);
  r = await vpnSetup(sb, { conf: on, answers: [['The VPN is on. What now?', '3']] });
  assert.match(r.out, /Turn the VPN off\? Downloads will use your home connection directly\. \(y\/n\): n/);
  assert.equal(sb.read('install.calls'), '--with-vpn unattended=1\n', 'not turned off without a Yes');
  r = await vpnSetup(sb, { conf: on, answers: [['The VPN is on. What now?', '3'], ['Turn the VPN off?', 'y']] });
  assert.equal(r.code, 0, r.out);
  assert.equal(sb.read('install.calls'), '--with-vpn unattended=1\n--without-vpn unattended=1\n');
  assert.ok(fs.existsSync(saved), 'the config stays');
  // ./setup.sh vpn FILE: that file, without asking for one.
  sb = sandbox();
  fs.writeFileSync(good, protonConf());
  r = await vpnSetup(sb, { args: ['vpn', good], answers: [['Set up the VPN for downloads now?', 'y']] });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /Path to the \.conf file/);
  assert.equal(sb.read('install.calls'), '--with-vpn unattended=1\n');
  // No Transmission on this server: nothing to ask.
  sb = sandbox();
  r = await vpnSetup(sb, { conf: 'PORT=8080\nTR_URL=\n' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /The VPN is for a Transmission on this server, and there's none/);
  assert.doesNotMatch(r.out, /Set up the VPN/);
});

// ---------- setup.sh with preset answers ----------

function serve(handle) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const send = (code, data, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(data === undefined ? '' : JSON.stringify(data)); };
      handle(req, new URL(req.url, 'http://x'), body ? JSON.parse(body) : null, send);
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

function setupWith(sb, step, answers, extra) {
  const file = path.join(sb.dir, `answers-${Math.random()}`);
  fs.writeFileSync(file, answers.map(([q, a]) => `${q}\t${a}\n`).join(''), { mode: 0o600 });
  const env = { ...process.env, PATH: `${sb.bin}:${process.env.PATH}`, HOME: sb.dir, STUB_LOG: sb.log, WAPA_ANSWERS: file,
    XDG_CACHE_HOME: path.join(sb.dir, '.cache'), WAPA_TTY: path.join(sb.dir, 'no-terminal-here'),
    WAPA_CONF: path.join(sb.dir, 'wapa-box.conf'), STUB_UNITS: '', ...extra };
  delete env.SETUP_LOG;
  delete env.SUDO_USER;
  if (!fs.existsSync(env.WAPA_CONF)) fs.writeFileSync(env.WAPA_CONF, 'PORT=8080\n');
  return run('bash', [path.join(root, 'setup.sh'), step], env);
}

// A Jellyfin: first-run setup, sign-in, libraries, plugins and their settings.
function jellyfin(st) {
  return serve((req, u, body, send) => {
    const p = decodeURIComponent(u.pathname);
    st.calls.push(`${req.method} ${p}`);
    if (p === '/System/Info/Public') return send(200, { Version: '10.11.0', StartupWizardCompleted: st.done });
    if (p === '/Startup/User' && req.method === 'GET') return send(200, {});
    if (p === '/Startup/User') { st.admin = body; return send(204); }
    if (p === '/Startup/Configuration') return send(204);
    if (p === '/Startup/Complete') { st.done = true; return send(204); }
    if (p === '/Users/AuthenticateByName') {
      if (!st.admin || body.Username !== st.admin.Name || body.Pw !== st.admin.Password) return send(401, {});
      return send(200, { AccessToken: 'jf-token', User: { Policy: { IsAdministrator: true } } });
    }
    if (!/Token="jf-token"/.test(req.headers.authorization || '')) return send(401, {});
    if (p === '/System/Configuration') return send(200, { EnableLegacyAuthorization: true });
    if (p === '/Auth/Keys' && req.method === 'POST') return send(204);
    if (p === '/Auth/Keys') return send(200, { Items: [{ AppName: 'wapa-box-autoupdate', AccessToken: 'k'.repeat(32) }] });
    if (p === '/Library/VirtualFolders' && req.method === 'GET') return send(200, st.libs);
    if (p === '/Library/VirtualFolders') {
      st.libs.push({ Name: u.searchParams.get('name'), CollectionType: u.searchParams.get('collectionType'), Locations: [u.searchParams.get('paths')], ItemId: `lib${st.libs.length}`, LibraryOptions: {} });
      return send(204);
    }
    if (p === '/Plugins') return send(200, st.plugins || []);
    if (p === '/Libraries/AvailableOptions' && st.offered) return send(200, st.offered);
    if (p === '/Library/VirtualFolders/LibraryOptions') {
      const lib = st.libs.find(l => l.ItemId === body.Id);
      if (!lib) return send(404, {});
      lib.LibraryOptions = body.LibraryOptions;
      return send(204);
    }
    if (/^\/Items\/[^/]+\/Refresh$/.test(p)) return send(204);
    const m = /^\/Plugins\/([^/]+)\/Configuration$/.exec(p);
    if (m && req.method === 'GET') return send(200, st.config[m[1]]);
    if (m) { st.config[m[1]] = body; return send(204); }
    send(404, {});
  });
}

test('setup.sh with preset answers asks nothing, takes the answers for its questions, and never shows a password', { skip }, async () => {
  const sb = sandbox();
  const st = { done: false, libs: [], calls: [], config: {} };
  const jf = await jellyfin(st);
  try {
    const conf = path.join(sb.dir, 'wapa-box.conf');
    const env = { WAPA_JF: jf.url, WAPA_JF_KEY: path.join(sb.dir, 'jf.key'), WAPA_MEDIA: path.join(sb.dir, 'media') };
    const answers = [['Jellyfin needs its first-run setup', '1'], ['Server name', 'box'], ['Admin username', 'sam'],
      ['Admin password', 'Very-Secret-1'], ['Same password again', 'Very-Secret-1'], ['Password for sam', 'Very-Secret-1']];
    let r = await setupWith(sb, 'jellyfin', answers, env);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(st.admin, { Name: 'sam', Password: 'Very-Secret-1' });
    assert.match(r.out, /Admin username: sam/);
    assert.match(r.out, /Language for titles and descriptions \(two letters\): en/, 'unanswered questions take the offered answer');
    assert.match(r.out, /Signed in to Jellyfin as sam/);
    assert.ok(!r.out.includes('Very-Secret-1'), 'the password stays out of the output');
    assert.ok(!fs.readFileSync(path.join(sb.dir, '.cache', 'wapa-box', 'setup.log'), 'utf8').includes('Very-Secret-1'), 'and out of the log');

    // The libraries step's loop, answered once per library, in order.
    const media = path.join(sb.dir, 'media');
    r = await setupWith(sb, 'libraries', [['Jellyfin admin username', 'sam'], ['Password for sam', 'Very-Secret-1'], ['Add a library?', 'y'],
      ['+What\'s in it?', '1'], ['+Library name', 'Movies'], ['+Folder, as a full path', `${media}/movies`],
      ['+What\'s in it?', '3'], ['+Library name', 'Anime'], ['+Folder, as a full path', `${media}/anime`],
      ['What\'s in it?', '4']], { ...env, WAPA_CONF: conf });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(st.libs.map(l => [l.Name, l.CollectionType, l.Locations[0]]), [['Movies', 'movies', `${media}/movies`], ['Anime', 'tvshows', `${media}/anime`]]);

    // A password question with no answer stops the step instead of waiting.
    r = await setupWith(sb, 'libraries', [['Jellyfin admin username', 'sam']], env);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /No answer was given for: Password for sam/);
  } finally {
    jf.server.close();
  }
});

test('setup.sh helpers: preset answers by the start of the question, once-only lines in order, unattended sudo', { skip }, async () => {
  const sb = sandbox();
  // Source setup.sh's helpers alone (everything up to "Before anything").
  const src = fs.readFileSync(path.join(root, 'setup.sh'), 'utf8');
  const helpers = src.slice(0, src.indexOf('# ---------- Before anything ----------'));
  fs.writeFileSync(path.join(sb.dir, 'helpers.sh'), helpers);
  const file = path.join(sb.dir, 'answers');
  fs.writeFileSync(file, '+Pick one\tfirst\n+Pick one\tsecond\nPick one\tlast\nAdd paru\ty\nPassword for ana\tp w\n');
  const script = `source "${sb.dir}/helpers.sh"
ask "Pick one, please" x; ask "Pick one, please" x; ask "Pick one, please" x; ask "Pick one, please" x
yes_no "Add paru?" n && echo paru-yes
yes_no "Something nobody answered?" n || echo default-no
secret "Password for ana"
choose "Which?" 2 a b c
pause
sudo pacman -S gum; sudo env WAPA_WIZARD=1 bash -c true`;
  const env = { ...process.env, PATH: `${sb.bin}:${process.env.PATH}`, STUB_LOG: sb.log, WAPA_ANSWERS: file, WAPA_TTY: '/nonexistent' };
  const r = await run('bash', ['-c', script], env);
  assert.equal(r.code, 0, r.out);
  const out = r.out.replace(/\x1b\[[0-9;]*m/g, '').split('\n').filter(l => !/^\?|^ {3}\d/.test(l) && l);
  assert.deepEqual(out, ['first', 'second', 'last', 'last', 'paru-yes', 'default-no', 'p w', '2']);
  const sudo = sb.read('sudo.argv').split('\n').filter(Boolean).map(l => l.split('\x1f').filter(Boolean).join(' ')).filter(l => l !== '-n true');
  assert.deepEqual(sudo, ['pacman --noconfirm -S gum', 'env WAPA_UNATTENDED=1 WAPA_WIZARD=1 bash -c true']);
});

test('setup.sh seerr sets Jellyseerr up through its API: Jellyfin sign-in, libraries, Jellyfin Sign-In, finished', { skip }, async () => {
  const sb = sandbox();
  const st = { done: true, admin: { Name: 'sam', Password: 'Very-Secret-1' }, libs: [], calls: [], config: {} };
  const jf = await jellyfin(st);
  const seerr = { calls: [], initialized: false };
  const js = await serve((req, u, body, send) => {
    const p = decodeURIComponent(u.pathname);
    if (p === '/api/v1/status') return send(200, { version: '3.5.2' });
    if (p === '/api/v1/settings/public') return send(200, { initialized: seerr.initialized });
    seerr.calls.push({ call: `${req.method} ${p}`, body });
    if (p === '/api/v1/auth/jellyfin') return send(200, { id: 1 }, { 'Set-Cookie': 'connect.sid=s1; Path=/' });
    if (!/connect\.sid=s1/.test(req.headers.cookie || '')) return send(403, {});
    if (p === '/api/v1/settings/jellyfin/library/sync') return send(200, [{ id: 'a', name: 'Movies', enabled: false }, { id: 'b c', name: 'Anime', enabled: false }]);
    if (p.startsWith('/api/v1/settings/jellyfin/library/')) return send(200, {});
    if (p === '/api/v1/settings/main') return send(200, body);
    if (p === '/api/v1/settings/initialize') { seerr.initialized = true; return send(200, {}); }
    send(404, {});
  });
  try {
    fs.writeFileSync(path.join(sb.dir, 'wapa-box.conf'), `PORT=8080\nSEERR_URL=${js.url}\n`);
    const r = await setupWith(sb, 'seerr', [['Jellyfin admin username', 'sam'], ['Password for sam', 'Very-Secret-1'],
      ['Your email, for your Jellyseerr account', 'me@example.com']], { WAPA_JF: jf.url });
    assert.equal(r.code, 0, r.out);
    // The test's Jellyseerr is on 127.0.0.1, so it counts as this machine's.
    assert.deepEqual(seerr.calls.map(c => c.call), ['POST /api/v1/auth/jellyfin', 'POST /api/v1/settings/jellyfin/library/sync',
      'PUT /api/v1/settings/jellyfin/library/a', 'PUT /api/v1/settings/jellyfin/library/b c', 'POST /api/v1/settings/main', 'POST /api/v1/settings/initialize']);
    assert.deepEqual(seerr.calls[0].body, { username: 'sam', password: 'Very-Secret-1', email: 'me@example.com', hostname: '127.0.0.1', port: 8096, useSsl: false, urlBase: '', serverType: 2 });
    assert.deepEqual(seerr.calls[4].body, { mediaServerLogin: true });
    assert.match(r.out, /Jellyseerr is set up/);
    assert.doesNotMatch(r.out, /in a browser and set it up/);
    assert.ok(!r.out.includes('Very-Secret-1'));
  } finally {
    jf.server.close();
    js.server.close();
  }
});

test('setup.sh shoko sets Shoko up through its API: its user, AniDB, the anime folder, and Jellyfin\'s Shoko plugin, on for the anime library', { skip }, async () => {
  const sb = sandbox();
  const guid = '5216ccbf-d24a-4eb3-8a7e-7da4230b7052';
  const anime = path.join(sb.dir, 'anime');
  fs.mkdirSync(anime);
  const fetchers = (...names) => names.map(Name => ({ Name, DefaultEnabled: true }));
  const st = { done: true, admin: { Name: 'sam', Password: 'Very-Secret-1' }, calls: [],
    libs: [{ Name: 'Anime', CollectionType: 'tvshows', Locations: [anime], ItemId: '0123456789abcdef0123456789abcdef', LibraryOptions: {} }],
    plugins: [{ Name: 'Shoko', Id: guid.replace(/-/g, ''), Version: '6.1.0.12' }],
    offered: { TypeOptions: [{ Type: 'Series', MetadataFetchers: fetchers('TheMovieDb', 'Shoko'), ImageFetchers: fetchers('TheMovieDb', 'Shoko') }] },
    config: { [guid]: { Url: 'http://127.0.0.1:8111', Username: '', ApiKey: '', Other: 1, Libraries: [], LibraryFolders: [] } } };
  const jf = await jellyfin(st);
  const shoko = { state: 'Waiting', calls: [], folders: [] };
  const sh = await serve((req, u, body, send) => {
    const p = u.pathname;
    shoko.calls.push({ call: `${req.method} ${p}`, body, key: req.headers.apikey });
    if (p === '/api/v3/Init/Status') return send(200, { State: shoko.state, RequiresSetupToken: false });
    if (p === '/api/v3/Init/DefaultUser') { shoko.user = body; return send(200); }
    if (p === '/api/v3/Settings/AniDB/TestLogin') return send(200);
    if (p === '/api/v3/Settings' && req.method === 'GET') return send(200, { AutoGroupSeries: !!shoko.grouped });
    if (p === '/api/v3/Settings' && body?.[0]?.path === '/AutoGroupSeries') { shoko.grouped = body[0].value; return send(200); }
    if (p === '/api/v3/Settings') { shoko.settings = body; return send(200); }
    if (p === '/api/v3/Action/RecreateAllGroups') { shoko.regrouped = true; return send(200); }
    if (p === '/api/v3/Init/CompleteSetup') { shoko.state = 'Started'; return send(200); }
    if (p === '/api/auth') return body.user === shoko.user.Username && body.pass === shoko.user.Password ? send(200, { apikey: 'shoko-key' }) : send(401, {});
    if (req.headers.apikey !== 'shoko-key') return send(401, {});
    if (p === '/api/v3/ManagedFolder' && req.method === 'GET') return send(200, shoko.folders);
    if (p === '/api/v3/ManagedFolder') { shoko.folders.push({ ID: shoko.folders.length + 1, ...body }); return send(200, body); }
    send(404, {});
  });
  try {
    const answers = [['Jellyfin admin username', 'sam'], ['Password for sam', 'Very-Secret-1'], ['Set up Shoko now?', 'y'],
      ['Shoko username', 'sam'], ['Shoko password', 'Shoko-Secret-9'], ['AniDB username', 'anidb-me'], ['AniDB password', 'Adb-Secret-3']];
    const r = await setupWith(sb, 'shoko', answers, { WAPA_JF: jf.url, WAPA_SHOKO: sh.url, STUB_UNITS: 'shoko-server.service' });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(shoko.user, { Username: 'sam', Password: 'Shoko-Secret-9' });
    assert.deepEqual(shoko.settings, [{ op: 'replace', path: '/AniDb/Username', value: 'anidb-me' }, { op: 'replace', path: '/AniDb/Password', value: 'Adb-Secret-3' }]);
    assert.deepEqual(shoko.folders, [{ ID: 1, Name: 'Anime', Path: anime, WatchForNewFiles: true, DropFolderType: 'None' }]);
    assert.deepEqual([shoko.grouped, shoko.regrouped], [true, true], "a show's seasons kept together, and the groups made again");
    // Signed in, then on for the anime library: first in its order, and mapped to Shoko's folder.
    const id = '01234567-89ab-cdef-0123-456789abcdef';
    assert.deepEqual(st.config[guid], { Url: sh.url, Username: 'sam', ApiKey: 'shoko-key', Other: 1,
      Libraries: [{ Id: id, Name: 'Anime', IsFileEventsEnabled: true, IsRefreshEventsEnabled: true, LibraryOperationMode: 'VFS',
        IterativeVfsGeneration_Enabled: false, IterativeVfsGeneration_MaxCount: 0 }],
      LibraryFolders: [{ LibraryId: id, Path: anime, ManagedFolderId: 1, ManagedFolderName: 'Anime', ManagedFolderRelativePath: '', NeedsRefresh: false, IsIgnored: false }] });
    assert.deepEqual(st.libs[0].LibraryOptions.TypeOptions.map(t => [t.Type, t.MetadataFetchers, t.ImageFetchers]), [['Series', ['Shoko', 'TheMovieDb'], ['Shoko', 'TheMovieDb']]]);
    assert.ok(st.calls.includes('POST /Items/0123456789abcdef0123456789abcdef/Refresh'), 'and a scan, so the plugin takes it over');
    assert.match(r.out, /Shoko is set up, with the user sam and the AniDB account anidb-me/);
    assert.match(r.out, /Jellyfin's Shoko plugin is signed in to Shoko/);
    assert.match(r.out, /Turned Jellyfin's Shoko plugin on for Anime/);
    assert.doesNotMatch(r.out, /in a browser and go through Shoko's first-run setup/);
    for (const pw of ['Very-Secret-1', 'Shoko-Secret-9', 'Adb-Secret-3']) assert.ok(!r.out.includes(pw));
  } finally {
    jf.server.close();
    sh.server.close();
  }
});

test('every question setup-tui.sh answers is one setup.sh asks', () => {
  const tui = fs.readFileSync(path.join(root, 'setup-tui.sh'), 'utf8');
  const src = fs.readFileSync(path.join(root, 'setup.sh'), 'utf8');
  const body = tui.slice(tui.indexOf('write_answers() {'), tui.indexOf('# ---------- The run ----------'));
  const qs = [...body.matchAll(/^\s*(?:if .*then )?a "\+?([^"$]+)/gm)].map(m => m[1]);
  assert.ok(qs.length > 30, `found ${qs.length}`);
  for (const q of qs) assert.ok(src.includes(`"${q}`) || src.includes(`"${q.replace(/'/g, "'\\''")}`), `setup.sh asks nothing starting "${q}"`);
});
