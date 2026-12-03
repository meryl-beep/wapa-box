// The Minecraft server add-on: minecraft.sh (the release checked against the sums its makers
// publish, the service, friends outside, world backups, updates), its routes in system-trigger.sh
// and nginx.conf, install.sh's option (off unless asked for: then nothing is installed, downloaded,
// or opened), and the page's helpers (web/js/minecraft.js). PaperMC's API, Mojang's manifest, and
// the jars come from a stand-in on 127.0.0.1; the game server is tests/mc_standin.py; systemctl,
// nft, useradd, and systemd-run are stand-ins that note what they were asked.
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { mcNameOk, mcBackupNameOk, mcCmdProblem, mcMotdProblem, mcStateLine, mcPerfLine, mcChanges } = require('../web/js/minecraft.js');
const { freePort } = require('./port');

const root = path.join(__dirname, '..');
const onPath = t => (process.env.PATH || '').split(':').some(d => fs.existsSync(path.join(d, t)));
const shellOk = process.platform === 'linux' && fs.existsSync('/bin/bash') && ['jq', 'curl', 'python3', 'flock'].every(onPath);
const tarOk = shellOk && onPath('zstd') && onPath('tar');
const NGINX = ['/usr/sbin/nginx', '/usr/bin/nginx'].find(f => fs.existsSync(f));
const ADMIN = 'a'.repeat(32);
const AS_ADMIN = [`X-Wapa-User-Id: ${ADMIN}`, 'X-Wapa-User: boss'];
const PW = 'f00dfeed'.repeat(4);
const ME = os.userInfo().username;
const UA = 'wapa-box/1 (self-hosted home server; Minecraft add-on)';
const UNIT = 'wapa-box-minecraft.service';
const sha = (algo, b) => crypto.createHash(algo).update(b).digest('hex');
const INSTALL = fs.readFileSync(path.join(root, 'install.sh'), 'utf8').replace(/\r\n/g, '\n');

// ---------- The page's helpers ----------

test('player and backup names: Minecraft names only, and only the backups minecraft.sh makes', () => {
  for (const ok of ['Alex', 'Steve', 'Kai_07', '_', 'a'.repeat(16)]) assert.equal(mcNameOk(ok), true, ok);
  for (const bad of ['', 'a'.repeat(17), 'bad name', 'a;b', '../x', 'émile', 'x\ny', '$(id)', null, 3]) assert.equal(mcNameOk(bad), false, String(bad));
  assert.equal(mcBackupNameOk('minecraft-world-20261202-101010.tar.zst'), true);
  for (const bad of ['wapa-box-settings-20261202-101010.tar.zst', 'minecraft-world-2026.tar.zst', '../minecraft-world-20261202-101010.tar.zst',
    'minecraft-world-20261202-101010.tar.zst/x', 'minecraft-world-20261202-101010.tar']) assert.equal(mcBackupNameOk(bad), false, bad);
});

test('console commands and the message of the day: one line, and not too long', () => {
  assert.equal(mcCmdProblem('list'), '');
  assert.equal(mcCmdProblem('/say hi'), '');
  assert.match(mcCmdProblem(''), /Type a command/);
  assert.match(mcCmdProblem(' / '), /Type a command/);
  assert.match(mcCmdProblem('x'.repeat(257)), /at most 256/);
  assert.match(mcCmdProblem('say a\nstop'), /one line/);
  assert.match(mcCmdProblem('say a\x07'), /one line/);
  assert.equal(mcMotdProblem('Welcome home ★'), '');
  assert.match(mcMotdProblem('x'.repeat(121)), /at most 120/);
  assert.match(mcMotdProblem('a\nb'), /one line/);
  assert.match(mcMotdProblem('a' + String.fromCharCode(0x2028) + 'b'), /one line/);
});

test('the state line, the speed line, and only the settings that changed', () => {
  assert.match(mcStateLine(null).text, /Asking/);
  assert.equal(mcStateLine({ state: 'active', online: true }).text, 'Running');
  assert.match(mcStateLine({ state: 'active', online: false }).text, /^Starting/);
  assert.match(mcStateLine({ state: 'deactivating' }).text, /^Stopping/);
  assert.deepEqual(mcStateLine({ state: 'failed' }).tone, 'bad');
  assert.match(mcStateLine({ state: 'failed' }).text, /journalctl -u wapa-box-minecraft/);
  assert.match(mcStateLine({ state: 'inactive', eula: false }).text, /EULA/);
  assert.equal(mcStateLine({ state: 'inactive', eula: true }).text, 'Stopped');
  assert.equal(mcPerfLine({ tps: [20, 19.5, 18.2] }), '20.0 · 19.5 · 18.2 ticks a second (20 is full speed)');
  assert.match(mcPerfLine({ tps: null, mspt: 12.34 }), /^12\.3 ms a tick/);
  assert.equal(mcPerfLine({}), '');
  assert.deepEqual(mcChanges({ motd: 'a', difficulty: 'easy', maxPlayers: 20, pvp: true },
    { motd: 'a', difficulty: 'hard', maxPlayers: 20, pvp: false, whitelist: null }), { difficulty: 'hard', pvp: false });
});

// ---------- Stand-ins: PaperMC's API, Mojang's manifest, the jars ----------

function standinApi() {
  const jar = n => Buffer.from(`a pretend server jar: ${n}\n`);
  const api = { seen: [], downloads: 0, port: 0, wrongSum: new Set(), mojangJarWrong: false, mojangJsonWrong: false,
    paper: { '26.3': [{ id: 43, channel: 'STABLE' }, { id: 44, channel: 'STABLE' }, { id: 45, channel: 'ALPHA' }] }, jar };
  const base = () => `http://127.0.0.1:${api.port}`;
  const versionJson = () => JSON.stringify({ id: '26.3', javaVersion: { component: 'java-runtime-epsilon', majorVersion: 25 },
    downloads: { server: { url: `${base()}/jars/vanilla-26.3.jar`, sha1: sha('sha1', api.mojangJarWrong ? Buffer.from('another file') : jar('vanilla-26.3')), size: 40 } } });
  const server = http.createServer((req, res) => {
    api.seen.push({ url: req.url, ua: req.headers['user-agent'] });
    const json = o => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
    let m;
    if ((m = /^\/v3\/projects\/paper\/versions\/([\d.]+)$/.exec(req.url))) {
      return api.paper[m[1]] ? json({ version: { id: m[1], support: { status: 'SUPPORTED' }, java: { version: { minimum: 25 }, flags: { recommended: ['-XX:+UseG1GC'] } } } }) : res.writeHead(404).end();
    }
    if ((m = /^\/v3\/projects\/paper\/versions\/([\d.]+)\/builds$/.exec(req.url))) {
      const v = m[1];
      if (!api.paper[v]) return res.writeHead(404).end();
      return json(api.paper[v].map(b => ({ id: b.id, channel: b.channel, time: '2026-11-30T10:00:00Z',
        downloads: { 'server:default': { name: `paper-${v}-${b.id}.jar`, url: `${base()}/jars/paper-${v}-${b.id}.jar`, size: 40,
          checksums: { sha256: sha('sha256', api.wrongSum.has(b.id) ? Buffer.from('another file') : jar(`paper-${v}-${b.id}`)) } } } })).reverse());
    }
    if (req.url === '/mojang/manifest.json') {
      return json({ latest: { release: '26.3', snapshot: '26.4-pre1' }, versions: [
        { id: '26.4-pre1', type: 'snapshot', url: `${base()}/mojang/26.4-pre1.json`, sha1: 'b'.repeat(40) },
        { id: '26.3', type: 'release', url: `${base()}/mojang/26.3.json`, sha1: sha('sha1', api.mojangJsonWrong ? Buffer.from('x') : Buffer.from(versionJson())) }] });
    }
    if (req.url === '/mojang/26.3.json') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(versionJson());
    if ((m = /^\/jars\/([\w.-]+)\.jar$/.exec(req.url))) {
      api.downloads++;
      return res.writeHead(200, { 'Content-Type': 'application/java-archive' }).end(jar(m[1]));
    }
    res.writeHead(404).end();
  });
  api.start = () => new Promise(r => server.listen(0, '127.0.0.1', () => { api.port = server.address().port; r(); }));
  api.stop = () => new Promise(r => server.close(r));
  return api;
}

// install.sh's firewall, as it writes it (one-line sets), with Minecraft's port from home.
const FIREWALL = `# Written by wapa-box's install.sh; changes here are lost on the next run (FIREWALL=on).
table inet wapa_box
delete table inet wapa_box
table inet wapa_box {
    set home4 { type ipv4_addr; flags interval; elements = { 192.168.3.0/24 } }
    set home6 { type ipv6_addr; flags interval; elements = { fd00::/8 } }
    chain input {
        type filter hook input priority filter; policy drop;
        ct state established,related accept
        iif lo accept
        ip saddr @home4 tcp dport { 22,8080 } accept
        ip6 saddr @home6 tcp dport { 22,8080 } accept
        ip saddr @home4 tcp dport 25565 accept comment "wapa-box minecraft"
        ip6 saddr @home6 tcp dport 25565 accept comment "wapa-box minecraft"
    }
}
`;

// ---------- A scratch folder with stand-in commands ----------

function sandbox(api) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-mc-'));
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'log');
  for (const d of [bin, log, 'units', 'etc', 'state', 'logs', 'srv']) fs.mkdirSync(path.resolve(dir, d), { recursive: true });
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\nprintf '%s\\n' "$*" >> "$STUB_LOG/${name}.log"\n${body}\n`, { mode: 0o755 });
  // systemctl: the service's state is in STUB_STATE; start and stop change it.
  stub('systemctl', `st=$(cat "$STUB_STATE" 2>/dev/null || echo inactive)
[[ $1 == --no-block ]] && shift
case $1 in
  show) if [[ " $* " == *" --value "* ]]; then echo "$st"; else printf 'ActiveState=%s\\nSubState=%s\\nActiveEnterTimestamp=%s\\nMemoryCurrent=%s\\n' "$st" running 'Wed 2026-12-02 10:00:00 UTC' 2147483648; fi ;;
  is-active) [[ \${@: -1} == ${UNIT} && $st == active ]] || exit 3 ;;
  cat) exit 1 ;;
  start|restart) echo active > "$STUB_STATE" ;;
  stop) echo inactive > "$STUB_STATE" ;;
  disable) [[ $2 == --now ]] && echo inactive > "$STUB_STATE" ;;
esac
exit 0`);
  // nft: STUB_NFT_FAIL turns down a check (-c); STUB_NFT_NOTABLE: wapa-box's table isn't loaded.
  stub('nft', '[[ $1 == -c && -n ${STUB_NFT_FAIL:-} ]] && exit 1\n[[ $1 == list && -n ${STUB_NFT_NOTABLE:-} ]] && exit 1\nexit 0');
  stub('useradd', 'exit 0');
  stub('systemd-run', 'exit 0');
  fs.mkdirSync(path.join(dir, 'jvm', 'java-25-openjdk', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'jvm', 'java-25-openjdk', 'bin', 'java'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'wapa-minecraft'), `#!/bin/bash\nexec bash ${path.join(root, 'minecraft.sh')} "$@"\n`, { mode: 0o755 });
  const mcDir = path.join(dir, 'srv', 'minecraft');
  const conf = path.join(dir, 'wapa-box.conf');
  fs.writeFileSync(conf, `WITH_MINECRAFT=yes\nMC_SOFTWARE=paper\nMC_VERSION=26.3\nMC_MEMORY=4G\nMC_DIR=${mcDir}\nMC_BACKUP_DIR=${path.join(dir, 'srv', 'backups', 'minecraft')}\n`);
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(MC_|WAPA_)/.test(k)) delete env[k];
  Object.assign(env, { PATH: `${bin}:${process.env.PATH}`, STUB_LOG: log, STUB_STATE: path.join(dir, 'service-state'), WAPA_CONF: conf,
    WAPA_MC_JAR_DIR: path.join(dir, 'jar'), WAPA_MC_UNIT_DIR: path.join(dir, 'units'), WAPA_MC_NFT: path.join(dir, 'etc', 'minecraft-rcon.nft'),
    WAPA_FW_RULES: path.join(dir, 'etc', 'firewall.nft'), WAPA_MC_RCON: path.join(root, 'minecraft-rcon.py'), WAPA_MC_USER: ME,
    WAPA_JVM: path.join(dir, 'jvm'), WAPA_NFT: path.join(bin, 'nft'), WAPA_MC_TEST_HTTP: '1',
    WAPA_PAPER_API: `http://127.0.0.1:${api?.port || 1}/v3`, WAPA_MOJANG_MANIFEST: `http://127.0.0.1:${api?.port || 1}/mojang/manifest.json`,
    WAPA_TOOLS_LOG: path.join(dir, 'logs', 'admin-tools.log'), WAPA_ADMIN_LOCK: path.join(dir, 'admin.lock'), WAPA_LOCK: path.join(dir, 'update.lock'),
    WAPA_STATE: path.join(dir, 'state'), WAPA_MC_BIN: path.join(bin, 'wapa-minecraft'), WAPA_MC_STOP_WAIT: '5', no_proxy: '127.0.0.1', NO_PROXY: '127.0.0.1' });
  const read = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
  return { dir, bin, log, env, conf, mcDir, stub, read, jarDir: env.WAPA_MC_JAR_DIR, unit: path.join(dir, 'units', UNIT), guard: env.WAPA_MC_NFT,
    fw: env.WAPA_FW_RULES, backups: path.join(dir, 'srv', 'backups', 'minecraft'), calls: n => read(path.join(log, `${n}.log`)),
    toolsLog: () => read(env.WAPA_TOOLS_LOG), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
function run(cmd, args, env, input) {
  return new Promise(resolve => {
    const p = spawn(cmd, args, { env, cwd: root });
    let out = '';
    let err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.stdin.on('error', () => {});
    p.stdin.end(input ?? '');
    p.on('close', code => resolve({ code, out, err }));
  });
}
const mc = (sb, args, env = {}, input) => run('bash', [path.join(root, 'minecraft.sh'), ...args], { ...sb.env, ...env }, input);
// One request to system-trigger.sh, as nginx sends it.
function trigger(sb, line, { headers = AS_ADMIN, body, env = {} } = {}) {
  const head = [`${line} HTTP/1.0`, 'Host: x', ...headers, ...(body !== undefined ? [`Content-Length: ${Buffer.byteLength(body)}`] : []), '', ''].join('\r\n');
  return run('bash', [path.join(root, 'system-trigger.sh')], { ...sb.env, ...env }, head + (body ?? '')).then(r => {
    const [h, ...rest] = r.out.split('\r\n\r\n');
    const text = rest.join('\r\n\r\n');
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: Number(h.split(' ')[1]), head: h, text, body: json, err: r.err };
  });
}
// A stand-in Minecraft server, with server.properties pointing RCON at it, as setup leaves it.
async function gameServer(sb, extraProps = '') {
  const port = await freePort();
  fs.mkdirSync(path.join(sb.mcDir, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(sb.mcDir, 'server.properties'), `#Minecraft server properties\nenable-rcon=true\nrcon.port=${port}\nrcon.password=${PW}\n`
    + `broadcast-rcon-to-ops=false\nserver-port=25565\nmotd=Hello\ndifficulty=easy\ngamemode=survival\nmax-players=20\nview-distance=10\nwhite-list=true\nenforce-whitelist=true\n${extraProps}`, { mode: 0o600 });
  const proc = spawn('python3', ['-I', path.join(root, 'tests', 'mc_standin.py'), '--dir', sb.mcDir, '--port', String(port), '--password', PW], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    let out = '';
    proc.stdout.on('data', d => { out += d; if (out.includes('ready')) resolve(); });
    proc.on('exit', c => reject(new Error(`the stand-in server ended (${c})`)));
  });
  fs.writeFileSync(sb.env.STUB_STATE, 'active\n');
  return { proc, port, sent: () => sb.read(path.join(sb.mcDir, 'rcon-commands.log')).split('\n').filter(Boolean),
    stop: () => new Promise(r => { if (proc.exitCode !== null) return r(); proc.once('exit', r); proc.kill(); }) };
}
const props = sb => Object.fromEntries(sb.read(path.join(sb.mcDir, 'server.properties')).split('\n').filter(l => /^[^#!].*=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

// ---------- minecraft.sh: the release ----------

test('minecraft java: the Java the release needs, from PaperMC or Mojang, or from what is installed', { skip: !shellOk }, async () => {
  const api = standinApi();
  await api.start();
  const sb = sandbox(api);
  try {
    let r = await mc(sb, ['java']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, '25\n');
    r = await mc(sb, ['java'], { MC_SOFTWARE: 'vanilla' });
    assert.equal(r.out, '25\n', r.err);
    r = await mc(sb, ['java'], { MC_VERSION: '26.9' });
    assert.equal(r.code, 1);
    assert.match(r.err, /Couldn't tell which Java Minecraft 26\.9 needs/);
    r = await mc(sb, ['java'], { MC_VERSION: '26.9', MC_SOFTWARE: 'vanilla' });
    assert.match(r.err, /Mojang's version list has no release 26\.9/);
    // The same release installed: read from it, nothing asked.
    fs.mkdirSync(sb.jarDir);
    fs.writeFileSync(path.join(sb.jarDir, 'release.json'), JSON.stringify({ software: 'paper', version: '26.3', build: 44, java: 21 }));
    const asked = api.seen.length;
    r = await mc(sb, ['java']);
    assert.equal(r.out, '21\n');
    assert.equal(api.seen.length, asked);
    // Every request says only what it is: no names, no addresses.
    assert.ok(api.seen.length > 0 && api.seen.every(s => s.ua === UA), JSON.stringify(api.seen.map(s => s.ua)));
    // Bad settings stop it before anything is asked.
    for (const [k, v, msg] of [['MC_SOFTWARE', 'forge', /MC_SOFTWARE must be paper or vanilla/], ['MC_VERSION', '26.3; rm -rf /', /MC_VERSION must be/],
      ['MC_MEMORY', '4T', /MC_MEMORY must be like 4G/], ['MC_MEMORY', '256M', /at least 512M/], ['MC_DIR', '/srv/../etc', /MC_DIR and MC_BACKUP_DIR must be/]]) {
      r = await mc(sb, ['java'], { [k]: v });
      assert.equal(r.code, 1, `${k}=${v}`);
      assert.match(r.err, msg);
    }
  } finally {
    sb.cleanup();
    await api.stop();
  }
});

test('setup without the EULA: Paper\'s newest stable build, checked; the service and its guard written, not started', { skip: !shellOk }, async () => {
  const api = standinApi();
  await api.start();
  const sb = sandbox(api);
  try {
    const r = await mc(sb, ['setup']);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /Downloading Paper 26\.3 build 44 \(paper-26\.3-44\.jar\)/, 'the newest stable build, not the alpha');
    assert.deepEqual(fs.readFileSync(path.join(sb.jarDir, 'server.jar')), api.jar('paper-26.3-44'));
    const rel = JSON.parse(fs.readFileSync(path.join(sb.jarDir, 'release.json'), 'utf8'));
    assert.deepEqual([rel.software, rel.version, rel.build, rel.java, rel.sha256], ['paper', '26.3', 44, 25, sha('sha256', api.jar('paper-26.3-44'))]);
    assert.equal(api.downloads, 1);
    assert.ok(api.seen.every(s => s.ua === UA));
    // The EULA: not accepted, so not written, and the service isn't started.
    assert.equal(fs.existsSync(path.join(sb.mcDir, 'eula.txt')), false);
    assert.match(r.out, /needs Mojang's EULA \(https:\/\/aka\.ms\/MinecraftEULA\)/);
    assert.match(r.out, /sudo \.\/install\.sh --accept-minecraft-eula/);
    assert.match(sb.calls('systemctl'), new RegExp(`^disable --now ${UNIT}$`, 'm'));
    assert.doesNotMatch(sb.calls('systemctl'), /^(enable|start|restart|--no-block)/m);
    assert.equal(sb.calls('useradd'), '', 'the user is there already');
    // The service: as the minecraft user, the world's folder its only writable place.
    const unit = fs.readFileSync(sb.unit, 'utf8');
    for (const line of [`User=${ME}`, `WorkingDirectory=${sb.mcDir}`, `ReadWritePaths=${sb.mcDir}`, 'ProtectSystem=strict', 'NoNewPrivileges=yes',
      'CapabilityBoundingSet=', 'PrivateDevices=yes', 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6', 'MemoryMax=6656M', 'Restart=on-failure',
      `ExecStartPre=+/usr/bin/nft -f ${sb.guard}`, 'ExecStopPost=-+/usr/bin/nft delete table inet wapa_box_mc',
      `ExecStop=/usr/bin/python3 -I ${path.join(root, 'minecraft-rcon.py')} --dir ${sb.mcDir} stop $MAINPID`]) {
      assert.ok(unit.split('\n').includes(line), line);
    }
    assert.match(unit, new RegExp(`^ExecStart=${sb.dir}/jvm/java-25-openjdk/bin/java -Xms4096M -Xmx4096M -XX:\\+UseCompactObjectHeaders .* -jar ${sb.jarDir}/server\\.jar --nogui$`, 'm'));
    // RCON from this machine only.
    assert.match(fs.readFileSync(sb.guard, 'utf8'), /^ {8}iif != lo tcp dport 25575 drop$/m);
    // server.properties: RCON for wapa-box with a random password, the whitelist on, only for its owner.
    const p = props(sb);
    for (const [k, v] of [['enable-rcon', 'true'], ['rcon.port', '25575'], ['server-port', '25565'], ['broadcast-rcon-to-ops', 'false'],
      ['white-list', 'true'], ['enforce-whitelist', 'true'], ['online-mode', 'true'], ['enable-query', 'false']]) assert.equal(p[k], v, k);
    assert.match(p['rcon.password'], /^[0-9a-f]{32}$/);
    assert.equal((fs.statSync(path.join(sb.mcDir, 'server.properties')).mode & 0o777).toString(8), '600');
    assert.equal((fs.statSync(sb.mcDir).mode & 0o777).toString(8), '750');
  } finally {
    sb.cleanup();
    await api.stop();
  }
});

test('setup with the EULA: eula.txt, enabled and started; a rerun keeps the jar, the password, and the owner\'s settings', { skip: !shellOk }, async () => {
  const api = standinApi();
  await api.start();
  const sb = sandbox(api);
  try {
    let r = await mc(sb, ['setup'], { MC_EULA: 'yes' });
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(sb.read(path.join(sb.mcDir, 'eula.txt')), /^eula=true$/m);
    assert.match(sb.calls('systemctl'), new RegExp(`^enable --quiet ${UNIT}$`, 'm'));
    assert.match(sb.calls('systemctl'), new RegExp(`^start ${UNIT}$`, 'm'));
    assert.match(r.out, /Minecraft server on: Paper 26\.3, 4G of memory, the world in /);
    const password = props(sb)['rcon.password'];
    fs.appendFileSync(path.join(sb.mcDir, 'server.properties'), 'motd=Our world\n');
    // Again: nothing downloaded, nothing restarted.
    fs.writeFileSync(path.join(sb.log, 'systemctl.log'), '');
    r = await mc(sb, ['setup'], { MC_EULA: 'yes' });
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /Paper 26\.3 build 44 is already installed/);
    assert.equal(api.downloads, 1);
    assert.doesNotMatch(sb.calls('systemctl'), /^(restart|start) /m);
    assert.equal(props(sb)['rcon.password'], password);
    assert.equal(props(sb).motd, 'Our world');
    // More memory changes the service: it restarts with it.
    r = await mc(sb, ['setup'], { MC_EULA: 'yes', MC_MEMORY: '6G' });
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(sb.calls('systemctl'), new RegExp(`^restart ${UNIT}$`, 'm'));
    assert.match(fs.readFileSync(sb.unit, 'utf8'), /-Xms6144M -Xmx6144M/);
    // A newer build of the same version isn't taken by setup: that's an update (with a backup).
    api.paper['26.3'].push({ id: 46, channel: 'STABLE' });
    r = await mc(sb, ['setup'], { MC_EULA: 'yes' });
    assert.match(r.out, /build 44 is already installed/);
    assert.equal(api.downloads, 1);
  } finally {
    sb.cleanup();
    await api.stop();
  }
});

test('a download whose SHA-256 differs is refused, and nothing changes', { skip: !shellOk }, async () => {
  const api = standinApi();
  await api.start();
  const sb = sandbox(api);
  try {
    api.wrongSum.add(44);
    const r = await mc(sb, ['setup'], { MC_EULA: 'yes' });
    assert.equal(r.code, 1);
    assert.match(r.err, /The downloaded server isn't the file its makers published \(SHA256 differs\), so it wasn't installed\. Nothing changed\./);
    assert.equal(fs.existsSync(path.join(sb.jarDir, 'server.jar')), false);
    assert.equal(fs.existsSync(path.join(sb.jarDir, 'release.json')), false);
    assert.equal(fs.existsSync(sb.unit), false);
    assert.equal(fs.existsSync(path.join(sb.mcDir, 'eula.txt')), false);
    assert.doesNotMatch(sb.calls('systemctl'), /enable|start/);
  } finally {
    sb.cleanup();
    await api.stop();
  }
});

test('Mojang\'s own server: its details and its jar are checked against the SHA-1s Mojang publishes', { skip: !shellOk }, async () => {
  const api = standinApi();
  await api.start();
  let sb = sandbox(api);
  try {
    let r = await mc(sb, ['setup'], { MC_SOFTWARE: 'vanilla' });
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /Downloading Minecraft's own server 26\.3/);
    assert.deepEqual(fs.readFileSync(path.join(sb.jarDir, 'server.jar')), api.jar('vanilla-26.3'));
    const rel = JSON.parse(fs.readFileSync(path.join(sb.jarDir, 'release.json'), 'utf8'));
    assert.deepEqual([rel.software, rel.build, rel.java, rel.sha1], ['vanilla', null, 25, sha('sha1', api.jar('vanilla-26.3'))]);
    assert.match(fs.readFileSync(sb.unit, 'utf8'), /Description=Minecraft server for wapa-box \(Vanilla 26\.3/);
    sb.cleanup();
    sb = sandbox(api);
    api.mojangJarWrong = true;
    r = await mc(sb, ['setup'], { MC_SOFTWARE: 'vanilla' });
    assert.equal(r.code, 1);
    assert.match(r.err, /isn't the file its makers published \(SHA1 differs\)/);
    assert.equal(fs.existsSync(path.join(sb.jarDir, 'server.jar')), false);
    api.mojangJarWrong = false;
    api.mojangJsonWrong = true;
    r = await mc(sb, ['setup'], { MC_SOFTWARE: 'vanilla' });
    assert.equal(r.code, 1);
    assert.match(r.err, /details from Mojang aren't what its version list says \(SHA-1 differs\)/);
    assert.equal(fs.existsSync(sb.unit), false);
  } finally {
    sb.cleanup();
    await api.stop();
  }
});

test('an older Minecraft is refused: its world can\'t go back', { skip: !shellOk }, async () => {
  const api = standinApi();
  api.paper['26.2'] = [{ id: 10, channel: 'STABLE' }];
  await api.start();
  const sb = sandbox(api);
  try {
    assert.equal((await mc(sb, ['setup'])).code, 0);
    const r = await mc(sb, ['setup'], { MC_VERSION: '26.2' });
    assert.equal(r.code, 1);
    assert.match(r.err, /Minecraft 26\.3 is installed, and its world can't go back to 26\.2\. To keep 26\.3: sudo MC_VERSION=26\.3 \.\/install\.sh/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(sb.jarDir, 'release.json'), 'utf8')).version, '26.3');
    assert.equal(api.downloads, 1);
  } finally {
    sb.cleanup();
    await api.stop();
  }
});

test('off: the service, the program, the guard and the port go; the world stays, and it says where', { skip: !shellOk }, async () => {
  const api = standinApi();
  await api.start();
  const sb = sandbox(api);
  try {
    assert.equal((await mc(sb, ['setup'], { MC_EULA: 'yes' })).code, 0);
    fs.writeFileSync(sb.fw, FIREWALL);
    const r = await mc(sb, ['off']);
    assert.equal(r.code, 0, r.out + r.err);
    for (const gone of [sb.unit, sb.guard, sb.jarDir]) assert.equal(fs.existsSync(gone), false, gone);
    assert.ok(fs.existsSync(path.join(sb.mcDir, 'server.properties')), 'the world stays');
    assert.match(sb.calls('systemctl'), new RegExp(`^disable --now ${UNIT}$`, 'm'));
    assert.match(sb.calls('nft'), /^delete table inet wapa_box_mc$/m);
    assert.doesNotMatch(fs.readFileSync(sb.fw, 'utf8'), /25565|wapa-box minecraft/);
    assert.match(fs.readFileSync(sb.fw, 'utf8'), /ip saddr @home4 tcp dport \{ 22,8080 \} accept\n.*\n {4}}\n}\n$/);
    assert.match(r.out, new RegExp(`The world stays in ${sb.mcDir}, and its backups in ${sb.backups}`));
    assert.match(r.out, /port 25565 is closed/);
    assert.match(r.out, /sudo rm -r /);
  } finally {
    sb.cleanup();
    await api.stop();
  }
});

// ---------- Friends outside ----------

test('friends outside: port 25565 swapped between home and everyone in the firewall, checked by nft first, and saved', { skip: !shellOk }, async () => {
  const sb = sandbox();
  try {
    fs.writeFileSync(sb.fw, FIREWALL);
    const mcLines = () => fs.readFileSync(sb.fw, 'utf8').split('\n').filter(l => l.includes('wapa-box minecraft'));
    let r = await mc(sb, ['outside', 'on']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(mcLines(), ['        tcp dport 25565 accept comment "wapa-box minecraft"']);
    assert.match(fs.readFileSync(sb.fw, 'utf8'), /comment "wapa-box minecraft"\n {4}}\n}\n$/, 'at the end of the input chain');
    assert.match(sb.read(sb.conf), /^MC_OUTSIDE=on$/m);
    assert.match(r.out, /Forward TCP port 25565 on your router to this server .* yourself; wapa-box never changes the router/);
    assert.match(sb.calls('nft'), new RegExp(`^-c -f ${sb.fw}\\.\\w+$`, 'm'), 'checked before it is used');
    assert.match(sb.calls('nft'), new RegExp(`^-f ${sb.fw}$`, 'm'), 'loaded, as the firewall is on');
    r = await mc(sb, ['outside', 'off']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(mcLines(), ['        ip saddr @home4 tcp dport 25565 accept comment "wapa-box minecraft"',
      '        ip6 saddr @home6 tcp dport 25565 accept comment "wapa-box minecraft"']);
    assert.match(sb.read(sb.conf), /^MC_OUTSIDE=off$/m);
    assert.doesNotMatch(sb.read(sb.conf), /^MC_OUTSIDE=on$/m);
    assert.match(sb.read(sb.conf), /^MC_VERSION=26\.3$/m, 'the rest of the settings stay');
    // nftables turns the change down: nothing changes.
    const before = fs.readFileSync(sb.fw, 'utf8');
    r = await mc(sb, ['outside', 'on'], { STUB_NFT_FAIL: '1' });
    assert.equal(r.code, 1);
    assert.match(r.err, /nftables rejected the changed firewall rules/);
    assert.equal(fs.readFileSync(sb.fw, 'utf8'), before);
    assert.match(sb.read(sb.conf), /^MC_OUTSIDE=off$/m);
    assert.deepEqual(fs.readdirSync(path.dirname(sb.fw)).filter(f => f.startsWith('firewall.nft.')), [], 'no leftovers');
    // Only an IPv4 home network: one line.
    fs.writeFileSync(sb.fw, FIREWALL.replace(/^ {4}set home6 .*\n/m, '').replace(/^.*@home6.*\n/gm, ''));
    await mc(sb, ['outside', 'off']);
    assert.deepEqual(mcLines(), ['        ip saddr @home4 tcp dport 25565 accept comment "wapa-box minecraft"']);
    // No wapa-box firewall: nothing to open; it says so, and still remembers.
    fs.rmSync(sb.fw);
    r = await mc(sb, ['outside', 'on']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /wapa-box's firewall is off/);
    assert.match(r.out, /forwarded on your router/);
    assert.match(sb.read(sb.conf), /^MC_OUTSIDE=on$/m);
    assert.equal((await mc(sb, ['outside', 'maybe'])).code, 1);
  } finally {
    sb.cleanup();
  }
});

// ---------- The Minecraft tab, through system-trigger.sh ----------

test('without Minecraft installed: the server says so, and does nothing else', { skip: !shellOk }, async () => {
  const sb = sandbox();
  try {
    const env = { WAPA_MC_BIN: path.join(sb.dir, 'not-installed') };
    let r = await trigger(sb, 'GET /tools/mc', { env });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { installed: false });
    for (const [line, why] of [['GET /tools/mc/players'], ['GET /tools/mc/log'], ['POST /tools/mc/start'], ['POST /tools/mc/backup'],
      ['POST /tools/mc/whitelist-add/Alex'], ['POST /tools/mc/outside/on']]) {
      r = await trigger(sb, line, { env });
      assert.equal(r.status, 404, `${line} ${why || ''}`);
      assert.match(r.body.error, /--with-minecraft/);
    }
    assert.equal(sb.calls('systemd-run'), '');
    assert.equal(sb.calls('systemctl'), '');
    assert.equal(sb.toolsLog(), '');
    assert.equal((await trigger(sb, 'GET /tools/mc', { headers: [], env })).status, 403, 'only for a named admin');
  } finally {
    sb.cleanup();
  }
});

test('the Minecraft tab through system-trigger.sh: status, log, players, the console, settings, and player actions', { skip: !shellOk }, async () => {
  const api = standinApi();
  await api.start();
  const sb = sandbox(api);
  fs.appendFileSync(sb.conf, 'MC_EULA=yes\nFIREWALL=on\n');
  fs.mkdirSync(sb.jarDir);
  fs.writeFileSync(path.join(sb.jarDir, 'release.json'), JSON.stringify({ software: 'paper', version: '26.3', build: 44, java: 25 }));
  fs.mkdirSync(sb.mcDir, { recursive: true });
  const game = await gameServer(sb);
  try {
    fs.writeFileSync(path.join(sb.mcDir, 'logs', 'latest.log'), '\x1b[32m[10:00:00 INFO]: Done (15.2s)!\x1b[0m\n[10:01:00 INFO]: §aAlex§r joined the game\n');
    let r = await trigger(sb, 'GET /tools/mc');
    assert.equal(r.status, 200, r.text);
    assert.ok(r.body, r.text + r.err);
    const st = r.body;
    assert.deepEqual([st.installed, st.software, st.version, st.build, st.eula, st.state, st.online, st.count, st.outside, st.port, st.dir, st.firewall],
      [true, 'paper', '26.3', 44, true, 'active', true, 2, false, 25565, sb.mcDir, 'on']);
    assert.deepEqual(st.players, ['Alex', 'Steve']);
    assert.deepEqual(st.memory, { used: 2147483648, max: 4294967296, setting: '4G' });
    assert.equal(st.tps.length, 3);
    assert.equal(st.pvp, true);
    // The log: colours and Minecraft's § codes taken out.
    r = await trigger(sb, 'GET /tools/mc/log');
    assert.deepEqual(r.body.lines.slice(0, 2), ['[10:00:00 INFO]: Done (15.2s)!', '[10:01:00 INFO]: Alex joined the game']);
    // Players: the whitelist and the operators, from the server's own files.
    r = await trigger(sb, 'POST /tools/mc/whitelist-add/Kai_07');
    assert.equal(r.status, 200, r.text);
    assert.match(r.body.detail, /Added Kai_07 to the whitelist/);
    assert.equal((await trigger(sb, 'POST /tools/mc/op/Steve')).status, 200);
    r = await trigger(sb, 'GET /tools/mc/players');
    assert.deepEqual(r.body.whitelist, ['Kai_07']);
    assert.deepEqual(r.body.ops, [{ name: 'Steve', level: 4 }]);
    assert.deepEqual(r.body.online, ['Alex', 'Steve']);
    assert.equal((await trigger(sb, 'POST /tools/mc/kick/Steve')).status, 200);
    r = await trigger(sb, 'POST /tools/mc/whitelist-add/NoSuchPlayer');
    assert.equal(r.status, 200, 'the server\'s answer comes back as it is');
    assert.match(r.body.detail, /does not exist/);
    for (const bad of ['whitelist-add/bad%20name', 'op/a;b', `kick/${'x'.repeat(17)}`, 'deop/..', 'whitelist-remove/']) {
      assert.ok([400, 404].includes((await trigger(sb, `POST /tools/mc/${bad}`)).status), bad);
    }
    // The console: one line, from the body, never a command line of its own.
    r = await trigger(sb, 'POST /tools/mc/cmd', { body: 'say hello there\n' });
    assert.equal(r.status, 200, r.text);
    r = await trigger(sb, 'POST /tools/mc/cmd', { body: '/list' });
    assert.match(r.body.detail, /There are 1 of a max of 20 players online: Alex/);
    for (const body of ['say a\nstop', 'x'.repeat(300), '', '\x07']) {
      assert.equal((await trigger(sb, 'POST /tools/mc/cmd', { body })).status, 400, JSON.stringify(body));
    }
    assert.equal((await trigger(sb, 'POST /tools/mc/cmd')).status, 400, 'no body');
    assert.equal(game.proc.exitCode, null, 'the server is still running');
    // What reached the server, in order (among the status checks' list, tps, and gamerule pvp).
    const sent = game.sent();
    let at = -1;
    for (const c of ['whitelist add Kai_07', 'op Steve', 'kick Steve Kicked by an admin', 'whitelist add NoSuchPlayer', 'say hello there']) {
      const i = sent.indexOf(c, at + 1);
      assert.ok(i > at, `${c} in ${sent.join(' | ')}`);
      at = i;
    }
    assert.ok(!sent.some(c => /stop/.test(c)));
    // Settings: JSON, checked; the live ones applied at once.
    r = await trigger(sb, 'POST /tools/mc/props', { body: JSON.stringify({ motd: 'Welcome home ★', difficulty: 'hard', pvp: false }) });
    assert.equal(r.status, 200, r.text);
    assert.match(r.body.detail, /^Saved; /);
    assert.equal(props(sb).difficulty, 'hard');
    assert.ok(game.sent().includes('difficulty hard'));
    assert.ok(game.sent().some(c => /gamerule pvp false$/.test(c)));
    r = await trigger(sb, 'GET /tools/mc/props');
    assert.deepEqual([r.body.motd, r.body.difficulty, r.body.maxPlayers, r.body.whitelist], ['Welcome home ★', 'hard', 20, true]);
    r = await trigger(sb, 'POST /tools/mc/props', { body: JSON.stringify({ 'rcon.password': 'mine' }) });
    assert.equal(r.status, 409, 'only the settings the page shows');
    assert.equal(props(sb)['rcon.password'], PW);
    for (const body of ['[1]', 'not json', '"x"', `{"motd": "${'x'.repeat(3000)}"}`]) {
      assert.equal((await trigger(sb, 'POST /tools/mc/props', { body })).status, 400, body.slice(0, 20));
    }
    assert.equal((await trigger(sb, 'POST /tools/mc/props', { body: JSON.stringify({ maxPlayers: 0 }) })).status, 409);
    // Every action in the server tools' log, by name.
    const log = sb.toolsLog();
    assert.match(log, new RegExp(`\\tboss\\t${ADMIN}\\tmc-whitelist-add\\tKai_07\\tok: Added Kai_07`));
    assert.match(log, /\tmc-console\tsay hello there\tok/);
    assert.match(log, /\tmc-settings\tdifficulty,motd,pvp\tok: Saved/);
    assert.match(log, /\tmc-settings\trcon\.password\tfailed: /);
    // Start, stop: through systemd, without waiting; a start needs the EULA.
    assert.equal((await trigger(sb, 'POST /tools/mc/stop')).status, 200);
    assert.match(sb.calls('systemctl'), new RegExp(`^--no-block stop ${UNIT}$`, 'm'));
    r = await trigger(sb, 'POST /tools/mc/whitelist-add/Kai_08');
    assert.equal(r.status, 409);
    assert.match(r.body.error, /isn't running\. Start it first/);
    assert.equal((await trigger(sb, 'POST /tools/mc/cmd', { body: 'list' })).status, 409);
    r = await trigger(sb, 'GET /tools/mc');
    assert.deepEqual([r.body.state, r.body.online, r.body.players, r.body.max], ['inactive', false, [], 20]);
    fs.writeFileSync(sb.conf, sb.read(sb.conf).replace('MC_EULA=yes', 'MC_EULA=no'));
    r = await trigger(sb, 'POST /tools/mc/start');
    assert.equal(r.status, 409);
    assert.match(r.body.error, /EULA isn't accepted.*--accept-minecraft-eula/);
    fs.writeFileSync(sb.conf, sb.read(sb.conf).replace('MC_EULA=no', 'MC_EULA=yes'));
    assert.equal((await trigger(sb, 'POST /tools/mc/start')).status, 200);
    assert.match(sb.calls('systemctl'), new RegExp(`^--no-block start ${UNIT}$`, 'm'));
    // Friends outside, from the tab.
    fs.writeFileSync(sb.fw, FIREWALL);
    r = await trigger(sb, 'POST /tools/mc/outside/on');
    assert.equal(r.status, 200, r.text);
    assert.match(fs.readFileSync(sb.fw, 'utf8'), /^ {8}tcp dport 25565 accept comment "wapa-box minecraft"$/m);
    assert.equal((await trigger(sb, 'GET /tools/mc')).body.outside, true);
    assert.equal((await trigger(sb, 'POST /tools/mc/outside/maybe')).status, 404);
    // A newer Paper build.
    r = await trigger(sb, 'GET /tools/mc/update-check');
    assert.deepEqual(r.body, { software: 'paper', version: '26.3', build: 44, newest: 44, newer: false });
    api.paper['26.3'].push({ id: 46, channel: 'STABLE' });
    r = await trigger(sb, 'GET /tools/mc/update-check');
    assert.deepEqual([r.body.newest, r.body.newer], [46, true]);
    assert.ok((await trigger(sb, 'DELETE /tools/mc')).status >= 400);
  } finally {
    await game.stop();
    sb.cleanup();
    await api.stop();
  }
});

test('world backups: a job; saving paused; the folder archived without logs or libraries, root only; the newest N kept', { skip: !tarOk }, async () => {
  const sb = sandbox();
  fs.appendFileSync(sb.conf, 'MC_EULA=yes\nMC_BACKUP_KEEP=2\n');
  for (const [f, text] of [['world/level.dat', 'the world'], ['world/region/r.0.0.mca', 'chunks'], ['whitelist.json', '[]'],
    ['libraries/big.jar', 'made again'], ['versions/26.3/x.jar', 'made again'], ['cache/c', 'x'], ['plugins/.paper-remapped/p.jar', 'x'], ['plugins/Essentials.jar', 'a plugin']]) {
    fs.mkdirSync(path.dirname(path.join(sb.mcDir, f)), { recursive: true });
    fs.writeFileSync(path.join(sb.mcDir, f), text);
  }
  const game = await gameServer(sb);
  try {
    let r = await trigger(sb, 'POST /tools/mc/backup');
    assert.equal(r.status, 202, r.text);
    assert.match(sb.calls('systemd-run'), new RegExp(`--unit=wapa-box-admin-job .* job ${r.body.id} mc-backup - ${ADMIN} boss$`, 'm'));
    const j = await run('bash', [path.join(root, 'system-trigger.sh'), 'job', r.body.id, 'mc-backup', '-', ADMIN, 'boss'], { ...sb.env, WAPA_NOW: '20261202-101010' });
    assert.equal(j.code, 0, j.out + j.err);
    const job = JSON.parse(fs.readFileSync(path.join(sb.dir, 'state', 'admin-job.json'), 'utf8'));
    assert.equal(job.state, 'done', fs.readFileSync(path.join(sb.dir, 'state', 'admin-job.log'), 'utf8'));
    assert.match(job.detail, /^Backed up the world to minecraft-world-20261202-101010\.tar\.zst \(\d/);
    assert.match(sb.toolsLog(), new RegExp(`\\tboss\\t${ADMIN}\\tmc-backup\\t-\\tok: Backed up the world`));
    const name = 'minecraft-world-20261202-101010.tar.zst';
    const file = path.join(sb.backups, name);
    assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
    assert.equal((fs.statSync(sb.backups).mode & 0o777).toString(8), '700');
    const list = spawnSync('tar', ['--zstd', '-tf', file], { encoding: 'utf8' }).stdout.split('\n');
    for (const f of ['./world/level.dat', './world/region/r.0.0.mca', './server.properties', './whitelist.json', './plugins/Essentials.jar']) assert.ok(list.includes(f), f);
    assert.ok(!list.some(f => /^\.\/(libraries|versions|cache|logs)\/|paper-remapped/.test(f)), list.join(' '));
    // Saving paused for it, and back on after.
    const sent = game.sent();
    assert.ok(sent.indexOf('save-off') >= 0 && sent.indexOf('save-off') < sent.indexOf('save-all flush') && sent.indexOf('save-all flush') < sent.indexOf('save-on'), sent.join(', '));
    r = await trigger(sb, 'GET /tools/mc/backups');
    assert.deepEqual(r.body.backups.map(b => b.name), [name]);
    assert.equal(r.body.keep, 2);
    // From install.sh (not the page): logged as install.sh; only the newest 2 kept.
    for (const now of ['20261202-111111', '20261202-121212']) {
      r = await mc(sb, ['backup'], { WAPA_NOW: now });
      assert.equal(r.code, 0, r.err);
    }
    assert.match(r.out, /removed 1 older/);
    assert.deepEqual(fs.readdirSync(sb.backups).sort(), ['minecraft-world-20261202-111111.tar.zst', 'minecraft-world-20261202-121212.tar.zst']);
    assert.match(sb.toolsLog(), /\tinstall\.sh\t-\tmc-backup\t-\tok: Backed up/);
    // The server stopped: a backup without RCON.
    fs.writeFileSync(sb.env.STUB_STATE, 'inactive\n');
    const asked = game.sent().length;
    r = await mc(sb, ['backup'], { WAPA_NOW: '20261202-131313' });
    assert.equal(r.code, 0, r.err);
    assert.equal(game.sent().length, asked);
    // Deleting: only a backup's name.
    for (const bad of ['notes.txt', 'wapa-box-settings-20261202-101010.tar.zst']) assert.equal((await trigger(sb, `POST /tools/mc/backup-delete/${bad}`)).status, 400, bad);
    assert.equal((await trigger(sb, 'POST /tools/mc/backup-delete/minecraft-world-20261201-000000.tar.zst')).status, 409);
    assert.equal((await trigger(sb, 'POST /tools/mc/backup-delete/minecraft-world-20261202-131313.tar.zst')).status, 200);
    assert.equal(fs.existsSync(path.join(sb.backups, 'minecraft-world-20261202-131313.tar.zst')), false);
  } finally {
    await game.stop();
    sb.cleanup();
  }
});

test('update: a newer Paper build only after a world backup; a bad download leaves the old one running', { skip: !tarOk }, async () => {
  const api = standinApi();
  await api.start();
  const sb = sandbox(api);
  try {
    assert.equal((await mc(sb, ['setup'], { MC_EULA: 'yes' })).code, 0);
    fs.mkdirSync(path.join(sb.mcDir, 'world'), { recursive: true });
    fs.writeFileSync(path.join(sb.mcDir, 'world', 'level.dat'), 'the world');
    let r = await mc(sb, ['update']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /build 44 is the newest already/);
    api.paper['26.3'].push({ id: 46, channel: 'STABLE' });
    api.wrongSum.add(46);
    r = await mc(sb, ['update'], { WAPA_NOW: '20261202-101010' });
    assert.equal(r.code, 1);
    assert.match(r.err, /SHA256 differs/);
    assert.match(r.out, /Backing up the world first/);
    assert.ok(fs.existsSync(path.join(sb.backups, 'minecraft-world-20261202-101010.tar.zst')), 'the backup came first');
    assert.deepEqual(fs.readFileSync(path.join(sb.jarDir, 'server.jar')), api.jar('paper-26.3-44'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(sb.jarDir, 'release.json'), 'utf8')).build, 44);
    assert.doesNotMatch(sb.calls('systemctl'), /^restart /m);
    api.wrongSum.delete(46);
    r = await mc(sb, ['update'], { WAPA_NOW: '20261202-111111' });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Updated Paper 26\.3 to build 46, and restarted/);
    assert.deepEqual(fs.readFileSync(path.join(sb.jarDir, 'server.jar')), api.jar('paper-26.3-46'));
    assert.match(sb.calls('systemctl'), new RegExp(`^restart ${UNIT}$`, 'm'));
    assert.ok(fs.existsSync(path.join(sb.backups, 'minecraft-world-20261202-111111.tar.zst')));
    r = await mc(sb, ['update-check']);
    assert.deepEqual(JSON.parse(r.out), { software: 'paper', version: '26.3', build: 46, newest: 46, newer: false });
    // Mojang's own server has one build per version.
    fs.writeFileSync(path.join(sb.jarDir, 'release.json'), JSON.stringify({ software: 'vanilla', version: '26.3', build: null, java: 25 }));
    r = await mc(sb, ['update']);
    assert.equal(r.code, 1);
    assert.match(r.err, /Updates from here are for Paper/);
    assert.deepEqual(JSON.parse((await mc(sb, ['update-check'])).out).newer, false);
  } finally {
    sb.cleanup();
    await api.stop();
  }
});

// ---------- install.sh: off unless asked for ----------

// install.sh's own Minecraft parts, run on their own: the option, the settings, the Java package,
// the Minecraft section, the settings it saves, and the firewall's lines (all else is stood in for).
function between(from, to) {
  const a = INSTALL.indexOf(from);
  const b = INSTALL.indexOf(to, a + from.length);
  assert.ok(a >= 0 && b > a, `install.sh has ${from.slice(0, 40)} … ${to.slice(0, 40)}`);
  return INSTALL.slice(a, b);
}
async function installParts({ given = '', eula = false, saved = '', there = false, installed = false, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-mc-install-'));
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'log');
  for (const d of [bin, log, path.join(dir, 'src'), path.join(dir, 'lib'), path.join(dir, 'units'), path.join(dir, 'jar')]) fs.mkdirSync(d, { recursive: true });
  for (const name of ['curl', 'useradd', 'pacman', 'nft', 'runuser', 'java']) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${log}/${name}.log"\nexit 0\n`, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${log}/systemctl.log"\n[[ $1 == cat ]] && { ${there ? 'exit 0' : 'exit 1'}; }\nexit 0\n`, { mode: 0o755 });
  // minecraft.sh, stood in for: notes what it was asked, and with which settings.
  fs.writeFileSync(path.join(dir, 'src', 'minecraft.sh'), `#!/bin/bash\nprintf '%s MC_VERSION=%s MC_EULA=%s MC_SOFTWARE=%s\\n' "$*" "$MC_VERSION" "$MC_EULA" "$MC_SOFTWARE" >> "${log}/minecraft.log"\n[[ $1 == java ]] && echo 25\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'src', 'minecraft-rcon.py'), '# stand-in\n');
  if (there) fs.writeFileSync(path.join(dir, 'jar', 'release.json'), '{}');
  if (installed) fs.writeFileSync(path.join(dir, 'lib', 'minecraft'), '#!/bin/bash\n', { mode: 0o755 });
  const conf = path.join(dir, 'wapa-box.conf');
  fs.writeFileSync(conf, saved);
  const local = s => s.replaceAll('/usr/lib/wapa-box/', `${dir}/lib/`).replaceAll('/etc/systemd/system/', `${dir}/units/`);
  const script = `set -uo pipefail
CONF='${conf}'
MC_VERSION_PIN=26.3
MC_JAR_DIR='${dir}/jar'
SRC='${dir}/src'
say() { printf 'say: %s\\n' "$*"; }
warn() { printf 'warn: %s\\n' "$*"; }
die() { printf 'die: %s\\n' "$*"; exit 1; }
${between('saved() {', '\n}\n')}
}
opt_said=()
${between('option() {', '\n}\n')}
}
minecraft_opt='${given}'
mc_eula_opt=${eula ? 'true' : 'false'}
${between('# The Minecraft server (minecraft.sh): only with', '# Settings backups (backup.sh)')}
PACKAGES=(jellyfin-server nginx)
with_vpn=false   # the VPN's package line comes between Minecraft's and the TV screen's
${between("# The Minecraft server's Java: Arch's package", '# The TV screen:')}
${local(between('MC_BIN=/usr/lib/wapa-box/minecraft\n', '# ---------- nginx site'))}
printf 'opt: %s\\n' "\${opt_said[@]}"
printf 'PACKAGES: %s\\n' "\${PACKAGES[*]}"
printf 'WITH_MINECRAFT=%s\\n' "$WITH_MINECRAFT"
CONF='${dir}/conf-out'
: > "$CONF"
${between("# The Minecraft server's settings, once it has had any", '# HOME_NETS only when')}
`;
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (/^(MC_|WAPA_)/.test(k)) delete base[k];
  const r = await run('bash', ['-c', script], { ...base, PATH: `${bin}:/usr/bin:/bin`, ...env });
  const read = f => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return ''; } };
  const result = { ...r, dir, calls: n => read(`log/${n}.log`), savedOut: read('conf-out'), files: () => fs.readdirSync(path.join(dir, 'lib')) };
  return { ...result, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('install.sh without --with-minecraft: no Java, no user, no service, no download, nothing saved but "no"', { skip: !shellOk }, async () => {
  for (const [what, opts, why] of [['a plain install', {}, 'not installed'], ['a rerun', { saved: 'PORT=8080\nWITH_MINECRAFT=no\n' }, 'saved'],
    ['a rerun from before Minecraft', { saved: 'PORT=8080\nWITH_GAMES=no\n' }, 'not installed']]) {
    const r = await installParts(opts);
    try {
      assert.equal(r.code, 0, `${what}: ${r.out}${r.err}`);
      assert.match(r.out, new RegExp(`^opt: Minecraft server: no \\(${why}\\)$`, 'm'), what);
      assert.match(r.out, /^WITH_MINECRAFT=no$/m, what);
      assert.match(r.out, /^PACKAGES: jellyfin-server nginx$/m, `${what}: no Java, no nftables`);
      for (const c of ['minecraft', 'curl', 'useradd', 'pacman', 'nft', 'java']) assert.equal(r.calls(c), '', `${what}: ${c}`);
      assert.doesNotMatch(r.calls('systemctl'), /enable|start|daemon-reload/, what);
      assert.deepEqual(r.files(), [], `${what}: nothing installed`);
      assert.equal(r.savedOut, '', `${what}: no Minecraft settings saved`);
      assert.doesNotMatch(r.out, /Minecraft server off|Switching/, what);
    } finally {
      r.cleanup();
    }
  }
});

test('install.sh with --with-minecraft: Java for the release, the setup, the settings saved; a rerun keeps them', { skip: !shellOk }, async () => {
  let r = await installParts({ given: 'yes' });
  try {
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /^opt: Minecraft server: yes \(--with-minecraft\)$/m);
    assert.match(r.out, /^PACKAGES: jellyfin-server nginx jre25-openjdk-headless nftables$/m);
    // The installed minecraft.sh (the stand-in, copied in place) asked for Java, then set it up.
    assert.deepEqual(r.calls('minecraft').trim().split('\n'), ['java MC_VERSION=26.3 MC_EULA= MC_SOFTWARE=paper', 'setup MC_VERSION=26.3 MC_EULA= MC_SOFTWARE=paper']);
    assert.deepEqual(r.files().sort(), ['minecraft', 'minecraft-rcon']);
    assert.equal((fs.statSync(path.join(r.dir, 'lib', 'minecraft-rcon')).mode & 0o777).toString(8), '644');
    assert.deepEqual(r.savedOut.trim().split('\n'), ['MC_SOFTWARE=paper', 'MC_VERSION=26.3', 'MC_MEMORY=4G', `MC_DIR=/srv/minecraft`, 'MC_OUTSIDE=off']);
  } finally {
    r.cleanup();
  }
  // With --accept-minecraft-eula: setup gets it, and it's saved.
  r = await installParts({ given: 'yes', eula: true });
  try {
    assert.match(r.calls('minecraft'), /^setup MC_VERSION=26\.3 MC_EULA=yes MC_SOFTWARE=paper$/m);
    assert.match(r.savedOut, /^MC_EULA=yes$/m);
  } finally {
    r.cleanup();
  }
  // A rerun: as saved, the saved version kept over the pinned one.
  r = await installParts({ saved: 'WITH_MINECRAFT=yes\nMC_VERSION=26.2\nMC_SOFTWARE=vanilla\nMC_EULA=yes\nMC_OUTSIDE=on\n', there: true });
  try {
    assert.match(r.out, /^opt: Minecraft server: yes \(saved\)$/m);
    assert.match(r.calls('minecraft'), /^setup MC_VERSION=26\.2 MC_EULA=yes MC_SOFTWARE=vanilla$/m);
    assert.match(r.savedOut, /^MC_OUTSIDE=on$/m);
  } finally {
    r.cleanup();
  }
  // Bad settings stop it.
  r = await installParts({ given: 'yes', env: { MC_MEMORY: 'lots' } });
  try {
    assert.equal(r.code, 1);
    assert.match(r.out, /die: MC_MEMORY must be like 4G/);
    assert.equal(r.calls('minecraft'), '');
  } finally {
    r.cleanup();
  }
});

test('install.sh --without-minecraft: switched off, the world kept and its settings remembered', { skip: !shellOk }, async () => {
  const r = await installParts({ given: 'no', saved: 'WITH_MINECRAFT=yes\nMC_VERSION=26.3\nMC_DIR=/srv/minecraft\n', there: true, installed: true });
  try {
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /^opt: Minecraft server: no \(--without-minecraft\)$/m);
    assert.match(r.out, /^say: Switching the Minecraft server off$/m);
    assert.deepEqual(r.calls('minecraft').trim().split('\n'), ['off MC_VERSION=26.3 MC_EULA= MC_SOFTWARE=']);
    assert.deepEqual(r.files(), []);
    assert.match(r.out, /^PACKAGES: jellyfin-server nginx$/m);
    assert.match(r.savedOut, /^MC_DIR=\/srv\/minecraft$/m, 'where the world is stays known');
  } finally {
    r.cleanup();
  }
});

test('install.sh\'s firewall: port 25565 only with Minecraft on; from home, or from anywhere with friends outside', { skip: !shellOk }, async () => {
  const part = between('    if [[ ${WITH_MINECRAFT:-no} == yes ]]; then\n      if [[ ${MC_OUTSIDE', '    if [[ $HTTPS == on ]]');
  const lines = async (vars, fw6 = true) => {
    const r = await run('bash', ['-c', `set -u\nfw4=(192.168.3.0/24)\nfw6=(${fw6 ? 'fd00::/8' : ''})\n${vars}\n${part}`], process.env);
    assert.equal(r.code, 0, r.err);
    return r.out.split('\n').map(l => l.trim()).filter(Boolean);
  };
  assert.deepEqual(await lines('WITH_MINECRAFT=no MC_OUTSIDE=on'), []);
  assert.deepEqual(await lines('WITH_MINECRAFT='), []);
  assert.deepEqual(await lines('WITH_MINECRAFT=yes MC_OUTSIDE=off'), ['ip saddr @home4 tcp dport 25565 accept comment "wapa-box minecraft"',
    'ip6 saddr @home6 tcp dport 25565 accept comment "wapa-box minecraft"']);
  assert.deepEqual(await lines('WITH_MINECRAFT=yes MC_OUTSIDE=', false), ['ip saddr @home4 tcp dport 25565 accept comment "wapa-box minecraft"']);
  assert.deepEqual(await lines('WITH_MINECRAFT=yes MC_OUTSIDE=on'), ['tcp dport 25565 accept comment "wapa-box minecraft"']);
});

test('install.sh: the options, passed on to the root run, saved; the uninstall; no country blocks or router changes', () => {
  assert.match(INSTALL, /--with-minecraft\) minecraft_opt=yes ;;/);
  assert.match(INSTALL, /--without-minecraft\) minecraft_opt=no ;;/);
  assert.match(INSTALL, /--accept-minecraft-eula\) mc_eula_opt=true ;;/);
  assert.match(INSTALL, /^option WITH_MINECRAFT "Minecraft server" minecraft "\$minecraft_opt" minecraft_there$/m);
  const conf = INSTALL.match(/^cat > "\$CONF" <<EOF\n([\s\S]*?)^EOF$/m)[1];
  assert.match(conf, /^WITH_MINECRAFT=\$WITH_MINECRAFT$/m);
  assert.match(INSTALL, /if \[\[ \$minecraft_opt == yes \]\]; then pass\+=\(--with-minecraft\); elif \[\[ \$minecraft_opt == no \]\]; then pass\+=\(--without-minecraft\); fi/);
  assert.match(INSTALL, /\$\{MC_MEMORY\+"MC_MEMORY=\$MC_MEMORY"\}/, 'sudo passes the settings on');
  assert.match(INSTALL, /bash "\$SRC\/minecraft\.sh" off \|\| true/, 'the uninstall switches it off too');
  // The service isn't in the list install.sh enables for everyone; minecraft.sh enables it with the EULA.
  assert.doesNotMatch(INSTALL.match(/^services\+=.*$/gm).join('\n'), /minecraft/);
  const mcPart = between('# ---------- Minecraft server ----------', '# ---------- nginx site');
  assert.doesNotMatch(mcPart + fs.readFileSync(path.join(root, 'minecraft.sh'), 'utf8'), /upnp|natpmp|miniupnpc|geoip|country/i);
});

// ---------- nginx ----------

test('nginx: the Minecraft tab only at home, for admins with two-factor, in fixed shapes; the console and settings bodies go through', { skip: !NGINX && 'nginx is not installed' }, async () => {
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
  const bak = 'minecraft-world-20261202-101010.tar.zst';
  try {
    await site(true, async ask => {
      for (const [method, p] of [['GET', '/status/tools/mc'], ['POST', '/status/tools/mc/cmd'], ['POST', '/status/tools/mc/start'], ['POST', '/status/tools/mc/op/Alex']]) {
        assert.equal(await ask(method, p), 401, `${p}: no sign-in`);
        assert.equal(await ask(method, p, 'boss'), 403, `${p}: an admin without two-factor`);
      }
      assert.equal(seen.length, 0, 'nothing reached the socket');
      const ok = [['GET', '/status/tools/mc'], ['GET', '/status/tools/mc/log'], ['GET', '/status/tools/mc/players'], ['GET', '/status/tools/mc/props'],
        ['GET', '/status/tools/mc/backups'], ['GET', '/status/tools/mc/update-check'], ['POST', '/status/tools/mc/start'], ['POST', '/status/tools/mc/restart'],
        ['POST', '/status/tools/mc/backup'], ['POST', '/status/tools/mc/update'], ['POST', '/status/tools/mc/outside/on'], ['POST', `/status/tools/mc/backup-delete/${bak}`],
        ['POST', '/status/tools/mc/whitelist-add/Kai_07'], ['POST', '/status/tools/mc/kick/Steve']];
      for (const [method, p] of ok) assert.equal(await ask(method, p, 'boss2fa', 'ignored body'), 200, p);
      assert.equal(await ask('POST', '/status/tools/mc/cmd', 'boss2fa', 'say hi'), 200);
      assert.equal(await ask('POST', '/status/tools/mc/props', 'boss2fa', '{"difficulty":"hard"}'), 200);
      assert.equal(await ask('POST', '/status/tools/mc/props', 'boss2fa', 'x'.repeat(3000)), 413, 'settings are small');
      assert.deepEqual(seen, [...ok.map(([method, p]) => `${method} ${p.replace('/status', '')} boss`),
        'POST /tools/mc/cmd boss say hi', 'POST /tools/mc/props boss {"difficulty":"hard"}']);
      const before = seen.length;
      for (const p of ['/status/tools/mc/whitelist-add/bad%20name', '/status/tools/mc/op/a;b', `/status/tools/mc/kick/${'x'.repeat(17)}`,
        '/status/tools/mc/backup-delete/..%2fetc%2fshadow', '/status/tools/mc/backup-delete/notes.txt', '/status/tools/mc/outside/maybe',
        '/status/tools/mc/stop/now', '/status/tools/mcx', '/status/tools/mc/']) {
        await ask('POST', p, 'boss2fa');
      }
      assert.equal(seen.length, before, 'other shapes never reach the socket');
    });
    await site(false, async ask => {
      assert.equal(await ask('GET', '/status/tools/mc', 'boss2fa'), 404, 'away from home');
      assert.equal(await ask('POST', '/status/tools/mc/cmd', 'boss2fa', 'say hi'), 404);
      assert.equal(await ask('POST', '/status/tools/mc/start', 'boss2fa'), 404);
    });
  } finally {
    stub.close();
  }
});
