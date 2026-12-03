// The server tools' Drives tab: drives.sh (setting a drive up, using one as it is, moving downloads
// and media onto it, stopping), its routes in system-trigger.sh and nginx.conf, install.sh, and the
// page's helpers (web/js/drivetools.js). Commands that touch disks (lsblk, wipefs, sfdisk, mkfs,
// mount, rsync, systemctl, curl) are stand-ins that note what they were asked.
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { driveNameOk, driveSuggestName, driveDiskInfo, driveUseText, driveEraseWords } = require('../web/js/drivetools.js');
const { freePort } = require('./port');

const root = path.join(__dirname, '..');
const onPath = t => (process.env.PATH || '').split(':').some(d => fs.existsSync(path.join(d, t)));
const shellOk = process.platform === 'linux' && fs.existsSync('/bin/bash') && ['jq', 'sha256sum', 'flock', 'numfmt'].every(onPath);
const NGINX = ['/usr/sbin/nginx', '/usr/bin/nginx'].find(f => fs.existsSync(f));
const ADMIN = 'a'.repeat(32);
const AS_ADMIN = [`X-Wapa-User-Id: ${ADMIN}`, 'X-Wapa-User: boss'];
const keyOf = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);
const NEW_KEY = keyOf('NEW00001');
const OLD_KEY = keyOf('OLD00002');

// ---------- The page's helpers ----------

test('drive names: a folder name, lower case, nothing that climbs out', () => {
  for (const ok of ['media2', 'big-ssd', 'a', '4tb', 'x'.repeat(24)]) assert.equal(driveNameOk(ok), true, ok);
  for (const bad of ['', '-x', 'Big', 'a b', '../x', 'a/b', 'x'.repeat(25), 'a;b', '$(id)', null, 3]) assert.equal(driveNameOk(bad), false, String(bad));
});

test('a suggested name: from the label, else the model, never one that is taken', () => {
  assert.equal(driveSuggestName('Movies', 'WD Elements'), 'movies');
  assert.equal(driveSuggestName('', 'Samsung SSD 990 PRO 2TB'), 'samsung-ssd-990-pro');
  assert.equal(driveSuggestName(null, 'Virtual Disk'), 'drive');
  assert.equal(driveSuggestName(null, 'Virtual Disk', ['drive', 'drive-2']), 'drive-3');
  assert.equal(driveSuggestName('ÜBER/../x', null), 'ber-x');
  assert.equal(driveEraseWords('sdb'), 'erase sdb');
});

test('what each kind of disk offers: only blank and unmounted ones can be set up', () => {
  assert.deepEqual(driveDiskInfo({ state: 'system' }).setup, false);
  assert.deepEqual(driveDiskInfo({ state: 'in-use', partitions: [{ mounts: ['/srv/x'] }] }).setup, false);
  assert.equal(driveDiskInfo({ state: 'blank', partitions: [] }).setup, true);
  const files = driveDiskInfo({ state: 'files', partitions: [{ name: 'sdf1', fstype: 'ntfs', mounts: [] }, { name: 'sdf2', fstype: 'swap', mounts: [] }] });
  assert.equal(files.setup, true);
  assert.deepEqual(files.adopt.map(p => p.name), ['sdf1'], 'only filesystems wapa-box can use as they are');
  assert.equal(driveUseText({ use: 'move' }), 'Downloads and media');
  assert.match(driveUseText({ use: 'media', fstype: 'exfat' }), /Windows/);
  assert.match(driveUseText({ use: 'media', fstype: 'ext4', standby: true }), /waiting, takes over when the media runs low/);
  assert.match(driveUseText({ use: 'media', fstype: 'ext4', active: true, standby: false }), /in use, new shows and movies are saved here/);
});

// ---------- A scratch server with stand-in commands ----------

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-drives-'));
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'log');
  const fx = path.join(dir, 'fx');
  for (const d of [bin, log, fx, path.join(fx, 'lsblk'), path.join(dir, 'state'), path.join(dir, 'disks'), path.join(dir, 'systemd'),
    path.join(dir, 'srv', 'media', 'movies'), path.join(dir, 'srv', 'downloads')]) fs.mkdirSync(d, { recursive: true });
  const stub = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\nprintf '%s\\n' "$*" >> "$STUB_LOG/${name}.log"\n${body}\n`, { mode: 0o755 });
  // lsblk: the answer for a device and its columns is fx/lsblk/<device>.<COLUMNS>.
  // Once sfdisk has run, a disk's .after answer (its new partition) wins.
  stub('lsblk', `dev=\${@: -1}; dev=\${dev#/dev/}; cols=$(grep -oE -- '-[dr]?no [A-Z,]+' <<<"$*" | awk '{print $2}')
f="$FX/lsblk/$dev.$cols"; [[ -s $STUB_LOG/sfdisk.log && -f $f.after ]] && f=$f.after
cat "$f" 2>/dev/null; exit 0`);
  for (const n of ['wipefs', 'partx', 'udevadm', 'setfacl', 'getfacl', 'chgrp', 'groupadd', 'findmnt', 'umount_ok']) stub(n, 'exit 0');
  stub('sfdisk', 'cat > "$STUB_LOG/sfdisk.in"; exit 0');
  stub('mkfs.ext4', 'exit 0');
  stub('mkfs.btrfs', 'exit 0');
  stub('blkid', 'echo 1111-2222-3333');
  stub('getent', '[[ $1 == group && $2 == media ]] && { echo "media:x:990:"; exit 0; }\nexit 2');
  stub('systemd-escape', 'p=${@: -1}; p=${p#/}; echo "${p//\\//-}.mount"');
  // Mounts: a list of mounted folders in fx/mounted.
  // What a drive holds already is in fx/onmount/<its folder's name>, and shows up when it's mounted.
  stub('mount', 'printf \'%s\\n\' "${@: -1}" >> "$FX/mounted"; m=${@: -1}; [[ -d $FX/onmount/${m##*/} ]] && cp -r "$FX/onmount/${m##*/}/." "$m/"\nexit "$(cat "$FX/mount.rc" 2>/dev/null || echo 0)"');
  stub('umount', 'grep -vx -- "${@: -1}" "$FX/mounted" > "$FX/mounted.new"; mv "$FX/mounted.new" "$FX/mounted"; exit 0');
  stub('mountpoint', 'grep -qx -- "${@: -1}" "$FX/mounted" 2>/dev/null');
  // df: fx/free, or fx/free.<folder's name> for that folder (the media, or a drive).
  stub('df', `f=$FX/free; [[ -f $FX/free.$(basename -- "\${@: -1}") ]] && f=$FX/free.$(basename -- "\${@: -1}")
if [[ $* == *size,avail* ]]; then printf 'Size Avail\\n%s %s\\n' 2000000000000 "$(cat "$f")"; else printf 'Avail\\n%s\\n' "$(cat "$f")"; fi`);
  stub('du', 'for p in "${@:3}"; do printf "%s\\t%s\\n" "$(cat "$FX/du" 2>/dev/null || echo 1000)" "$p"; done');
  stub('rsync', 'exit "$(cat "$FX/rsync.rc" 2>/dev/null || echo 0)"');
  stub('pacman', 'exit 0');
  // systemctl: Jellyfin and Transmission are there and running; the disk check starts fine.
  stub('systemctl', 'case "$1 $2" in "cat jellyfin.service"|"cat transmission.service") exit 0 ;; "cat "*) exit 1 ;; "is-active --quiet") [[ $3 == jellyfin.service || $3 == transmission.service ]]; exit ;; esac\nexit 0');
  // curl: Jellyfin's libraries, Sonarr's root folders and series, the Shoko plugin's settings
  // (fx/shokofin.json; none: the plugin isn't there), Shoko's folders and Jellyseerr's servers;
  // everything else answers {}. A missing answer fails, as curl -f does.
  stub('curl', `url=\${@: -1}; get=false; [[ $* == *"-X GET "* ]] && get=true
ans() { cat "$FX/$1" 2>/dev/null || exit 22; }
case $url in
  */Library/VirtualFolders) echo '[{"Name":"Movies","CollectionType":"movies"},{"Name":"Shows","CollectionType":"tvshows"},{"Name":"Anime","CollectionType":"tvshows"},{"Name":"Music","CollectionType":"music"}]' ;;
  */api/v3/rootfolder) $get && cat "$FX/roots.json" 2>/dev/null || echo '{}' ;;
  */api/v3/series) ans series.json ;;
  */Plugins/*/Configuration) if $get; then ans shokofin.json; else echo; fi ;;
  http://shoko/api/v3/ManagedFolder) if $get; then ans shoko-folders.json; else echo '{}'; fi ;;
  */api/v1/settings/sonarr|*/api/v1/settings/radarr) $get && ans "seerr-\${url##*/}.json" || echo '{}' ;;
  *) echo '{}' ;; esac`);
  const fstab = path.join(dir, 'fstab');
  fs.writeFileSync(fstab, 'UUID=aaaa-root\t/\text4\trw,relatime\t0 1\nUUID=BBBB\t/boot\tvfat\trw\t0 2\n');
  fs.writeFileSync(path.join(fx, 'free'), '1900000000000');
  fs.writeFileSync(path.join(fx, 'mounted'), '/\n/boot\n');
  const jfKey = path.join(dir, 'jf.key');
  fs.writeFileSync(jfKey, 'f'.repeat(32));
  const conf = path.join(dir, 'wapa-box.conf');
  fs.writeFileSync(conf, `DOWNLOAD_DIR=${path.join(dir, 'srv', 'downloads')}\n`);
  const sb = {
    dir, bin, log, fx, fstab,
    read: n => { try { return fs.readFileSync(path.join(log, n), 'utf8'); } catch { return ''; } },
    fstabNow: () => fs.readFileSync(fstab, 'utf8'),
    settings: () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'state', 'drives.json'), 'utf8')); } catch { return {}; } },
    toolsLog: () => { try { return fs.readFileSync(path.join(dir, 'admin-tools.log'), 'utf8'); } catch { return ''; } },
    // A disk: its lsblk answers. parts: [{ name, fstype, label, uuid, mount }].
    disk(name, { serial, size = '2T', model = 'Disk', parts = [], type = 'disk' }) {
      const w = (f, s) => fs.writeFileSync(path.join(fx, 'lsblk', f), s);
      w(`${name}.SERIAL`, `${serial}\n`);
      w(`${name}.TYPE`, `${type}\n`);
      w(`${name}.SIZE,MODEL`, `${size} ${model}\n`);
      w(`${name}.MOUNTPOINTS`, `\n${parts.map(p => p.mount || '').join('\n')}\n`);
      w(`${name}.PATH`, [`/dev/${name}`, ...parts.map(p => `/dev/${p.name}`)].join('\n') + '\n');
      w(`${name}.PATH,TYPE`, [`/dev/${name} disk`, ...parts.map(p => `/dev/${p.name} part`)].join('\n') + '\n');
      w(`${name}.PATH,TYPE.after`, `/dev/${name} disk\n/dev/${name}1 part\n`);
      w(`${name}.PATH,UUID,PARTUUID,LABEL`, [`/dev/${name}`, ...parts.map(p => `/dev/${p.name} ${p.uuid || ''} ${p.partuuid || 'pu-' + p.name} ${p.label || ''}`)].join('\n') + '\n');
      for (const p of parts) {
        w(`${p.name}.PKNAME`, `${name}\n`);
        w(`${p.name}.FSTYPE`, `${p.fstype || ''}\n`);
      }
    },
  };
  sb.env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_LOG: log, FX: fx, WAPA_CONF: conf, WAPA_STATE: path.join(dir, 'state'),
    WAPA_FSTAB: fstab, WAPA_DISKS: path.join(dir, 'disks'), WAPA_MEDIA: path.join(dir, 'srv', 'media'), WAPA_SYSTEMD_ETC: path.join(dir, 'systemd'),
    WAPA_JF: 'http://jf', WAPA_JF_KEY: jfKey, WAPA_ARR_DIR: path.join(dir, 'arr'), WAPA_SCSI: path.join(dir, 'scsi'),
    WAPA_TOOLS_LOG: path.join(dir, 'admin-tools.log'), WAPA_ADMIN_LOCK: path.join(dir, 'admin.lock'), WAPA_LOCK: path.join(dir, 'update.lock'),
    WAPA_STAMP: '20261202-120000', WAPA_DRIVES_BIN: path.join(bin, 'wapa-drives') };
  // As installed: /usr/lib/wapa-box/drives.
  fs.writeFileSync(path.join(bin, 'wapa-drives'), `#!/bin/bash\nexec bash ${path.join(root, 'drives.sh')} "$@"\n`, { mode: 0o755 });
  // Two disks: a new empty one, and one with films on NTFS.
  sb.disk('sdb', { serial: 'NEW00001', model: 'New Disk' });
  sb.disk('sdc', { serial: 'OLD00002', model: 'WD Elements', parts: [{ name: 'sdc1', fstype: 'ntfs', label: 'Movies', uuid: 'CAFE1234' }] });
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
    p.on('close', code => resolve({ code, out, err, all: out + err }));
  });
}
const drives = (sb, args, env = {}) => run('bash', [path.join(root, 'drives.sh'), ...args], { ...sb.env, ...env });
function trigger(sb, line, { headers = AS_ADMIN, args = [] } = {}) {
  const head = [`${line} HTTP/1.0`, 'Host: x', ...headers, '', ''].join('\r\n');
  return run('bash', [path.join(root, 'system-trigger.sh'), ...args], sb.env, head).then(r => {
    const [h, ...rest] = r.out.split('\r\n\r\n');
    const text = rest.join('\r\n\r\n');
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: Number(h.split(' ')[1]), text, body: json };
  });
}

// ---------- drives.sh: what's refused ----------

test('setup refuses a wrong key, a mounted disk, a disk in fstab, a partition, and bad or taken names', { skip: !shellOk }, async () => {
  const sb = setup0();
  function setup0() { return sandbox(); }
  let r = await drives(sb, ['setup', 'sdb', OLD_KEY, 'big', 'ext4', 'media']);
  assert.notEqual(r.code, 0);
  assert.match(r.all, /isn't the disk the page showed/);
  r = await drives(sb, ['setup', 'sdb', NEW_KEY, 'Big', 'ext4', 'media']);
  assert.match(r.all, /lower-case letters/);
  r = await drives(sb, ['setup', 'sdb1', NEW_KEY, 'big', 'ext4', 'media']);
  assert.match(r.all, /isn't a disk/);
  r = await drives(sb, ['setup', 'sdb', NEW_KEY, 'big', 'zfs', 'media']);
  assert.match(r.all, /ext4 or btrfs/);
  // Mounted somewhere: left alone.
  sb.disk('sdd', { serial: 'BUSY', parts: [{ name: 'sdd1', fstype: 'ext4', mount: '/mnt/stuff' }] });
  r = await drives(sb, ['setup', 'sdd', keyOf('BUSY'), 'big', 'ext4', 'media']);
  assert.match(r.all, /in use \(mounted at \/mnt\/stuff\)/);
  // In fstab by its partition's UUID (unplugged at the moment, but someone's).
  sb.disk('sde', { serial: 'FSTAB', parts: [{ name: 'sde1', fstype: 'ext4', uuid: 'dead-beef' }] });
  fs.appendFileSync(sb.fstab, 'UUID=dead-beef\t/mnt/backup\text4\tdefaults,nofail\t0 2\n');
  r = await drives(sb, ['setup', 'sde', keyOf('FSTAB'), 'big', 'ext4', 'media']);
  assert.match(r.all, /in \/etc\/fstab already/);
  assert.equal(sb.read('wipefs.log'), '', 'nothing was erased');
  assert.equal(sb.read('mkfs.ext4.log'), '');
  // A taken name.
  fs.writeFileSync(path.join(sb.dir, 'state', 'drives.json'), '{"big":{"use":"media"}}');
  r = await drives(sb, ['setup', 'sdb', NEW_KEY, 'big', 'ext4', 'media']);
  assert.match(r.all, /a drive called big already/);
});

// ---------- drives.sh: setting up, using as it is ----------

test('setup: erases, one GPT partition, ext4, mounted by UUID with nofail; for media it waits, out of the libraries', { skip: !shellOk }, async () => {
  const sb = sandbox();
  fs.mkdirSync(path.join(sb.dir, 'arr', 'sonarr'), { recursive: true });
  fs.writeFileSync(path.join(sb.dir, 'arr', 'sonarr', 'config.xml'), '<Config><Port>8989</Port><ApiKey>sonarrkey</ApiKey></Config>');
  const r = await drives(sb, ['setup', 'sdb', NEW_KEY, 'big', 'ext4', 'media']);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /big is ready\n$/);
  assert.match(sb.read('wipefs.log'), /^-a -q -- \/dev\/sdb$/m);
  assert.match(sb.read('sfdisk.log'), /--wipe always -- \/dev\/sdb/);
  assert.equal(sb.read('sfdisk.in'), 'label: gpt\n,,L\n');
  assert.match(sb.read('mkfs.ext4.log'), /^-q -F -m 1 -L big -- \/dev\/sdb1$/m, 'on the new partition, not the disk');
  const disks = sb.env.WAPA_DISKS;
  assert.match(sb.fstabNow(), new RegExp(`^# wapa-box drive: big\\nUUID=1111-2222-3333\\t${disks}/big\\text4\\tdefaults,noatime,nofail,x-systemd.device-timeout=10s\\t0\\t2$`, 'm'));
  assert.ok(fs.existsSync(`${sb.fstab}.wapa-box.bak`), 'fstab was backed up first');
  assert.match(fs.readFileSync(path.join(sb.fx, 'mounted'), 'utf8'), new RegExp(`^${disks}/big$`, 'm'));
  // Folders for movies, shows and anime, but empty ones stay out of the libraries (an empty folder
  // stops the Shoko plugin), and nothing is saved to the drive yet: it waits.
  for (const f of ['movies', 'shows', 'anime']) assert.ok(fs.existsSync(path.join(disks, 'big', f)), f);
  const curl = sb.read('curl.log');
  assert.doesNotMatch(curl, /PathInfo/);
  assert.doesNotMatch(curl, /rootfolder/);
  assert.match(r.out, /waits until [^\n]*media runs low on room \(under 50 GB or 5% free\)/);
  const s = sb.settings().big;
  assert.equal(s.use, 'media');
  assert.equal(s.uuid, '1111-2222-3333');
  assert.equal(s.key, NEW_KEY);
  assert.equal(s.standby, true);
  assert.equal(s.libraries, undefined);
  // Jellyfin (and Transmission) wait for the drive at boot.
  const dropin = fs.readFileSync(path.join(sb.dir, 'systemd', 'system', 'jellyfin.service.d', 'wapa-box-drives.conf'), 'utf8');
  assert.match(dropin, /^Wants=.*-big\.mount$/m);
  assert.match(sb.read('systemctl.log'), /^start wapa-box-diskhealth\.service$/m, 'the disk report is made again');
});

test('setup as btrfs: installs btrfs-progs when it is missing, and mounts with compression', { skip: !shellOk }, async () => {
  const sb = sandbox();
  fs.rmSync(path.join(sb.bin, 'mkfs.btrfs'));
  const hide = process.env.PATH.split(':').filter(d => !fs.existsSync(path.join(d, 'mkfs.btrfs'))).join(':');
  const r = await drives(sb, ['setup', 'sdb', NEW_KEY, 'snap', 'btrfs', 'media'], { PATH: `${sb.bin}:${hide}` });
  // mkfs.btrfs is still missing after the stand-in pacman, so it stops there; it asked for the package.
  assert.match(sb.read('pacman.log'), /^-S --needed --noconfirm --noprogressbar -- btrfs-progs$/m);
  assert.notEqual(r.code, 0);
  const sb2 = sandbox();
  const r2 = await drives(sb2, ['setup', 'sdb', NEW_KEY, 'snap', 'btrfs', 'media']);
  assert.equal(r2.code, 0, r2.all);
  assert.match(sb2.fstabNow(), /\tbtrfs\tdefaults,noatime,nofail,x-systemd\.device-timeout=10s,compress=zstd:1\t0\t0$/m);
});

test('adopt: an NTFS drive is used as it is, for media only, with permissions from its mount options', { skip: !shellOk }, async () => {
  const sb = sandbox();
  let r = await drives(sb, ['adopt', 'sdc1', OLD_KEY, 'films', 'move']);
  assert.notEqual(r.code, 0);
  assert.match(r.all, /keep no Linux permissions, so they can hold media but not downloads/);
  r = await drives(sb, ['adopt', 'sdc1', NEW_KEY, 'films', 'media']);
  assert.match(r.all, /isn't the disk the page showed/, "the key is the disk's, checked through the partition");
  // The drive has films on it already (and no shows).
  fs.mkdirSync(path.join(sb.fx, 'onmount', 'films', 'movies', 'Heat (1995)'), { recursive: true });
  fs.writeFileSync(path.join(sb.fx, 'onmount', 'films', 'movies', 'Heat (1995)', 'Heat (1995).mkv'), 'x');
  r = await drives(sb, ['adopt', 'sdc1', OLD_KEY, 'films', 'media']);
  assert.equal(r.code, 0, r.all);
  assert.doesNotMatch(sb.read('curl.log'), /"Name":"Shows","PathInfo"/, 'its empty shows folder waits');
  assert.equal(sb.read('wipefs.log') + sb.read('mkfs.ext4.log') + sb.read('sfdisk.log'), '', 'nothing erased');
  assert.match(sb.fstabNow(), /^UUID=1111-2222-3333\t[^\t]*\/films\tntfs3\tdefaults,noatime,nofail,x-systemd\.device-timeout=10s,uid=\d+,gid=990,umask=002\t0\t0$/m);
  assert.equal(sb.read('chgrp.log'), '', "an NTFS drive's folders aren't changed: its mount options decide");
  assert.match(sb.read('curl.log'), /"Name":"Movies","PathInfo":\{"Path":"[^"]*\/films\/movies"\}/, 'its films reach the library at once');
  assert.equal(sb.settings().films.erased, false);
  assert.equal(sb.settings().films.partition, 'sdc1');
});

// ---------- drives.sh: moving downloads and media ----------

test('move: one rsync for both (hardlinks kept), the old ones renamed, bind mounts at the same paths, services back on', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const media = sb.env.WAPA_MEDIA;
  const dl = path.join(sb.dir, 'srv', 'downloads');
  let r = await drives(sb, ['setup', 'sdb', NEW_KEY, 'big', 'ext4', 'move']);
  assert.equal(r.code, 0, r.all);
  const top = path.join(sb.env.WAPA_DISKS, 'big');
  assert.equal(sb.read('rsync.log'), `-aHAX --info=progress2 --no-inc-recursive -- ${dl} ${media} ${top}/\n`);
  const sys = sb.read('systemctl.log');
  assert.ok(sys.indexOf('stop jellyfin.service transmission.service') < sys.indexOf('start jellyfin.service transmission.service'), sys);
  assert.ok(fs.existsSync(`${media}.wapa-old-20261202-120000/movies`), 'the old media folder is kept, renamed');
  assert.ok(fs.existsSync(`${dl}.wapa-old-20261202-120000`));
  assert.ok(fs.existsSync(media) && !fs.readdirSync(media).length, 'an empty folder takes its place, for the bind mount');
  const tab = sb.fstabNow();
  assert.match(tab, new RegExp(`^${top}/downloads\\t${dl}\\tnone\\tbind,nofail,x-systemd.requires-mounts-for=${top}\\t0\\t0$`, 'm'));
  assert.match(tab, new RegExp(`^${top}/media\\t${media}\\tnone\\tbind,nofail,x-systemd.requires-mounts-for=${top}\\t0\\t0$`, 'm'));
  const s = sb.settings().big;
  assert.equal(s.use, 'move');
  assert.deepEqual(s.moved, [dl, media]);
  assert.deepEqual(s.old, [`${dl}.wapa-old-20261202-120000`, `${media}.wapa-old-20261202-120000`]);
  // Stopping a drive that holds downloads and media is refused; freeing the old copies deletes them.
  r = await drives(sb, ['remove', 'big']);
  assert.notEqual(r.code, 0);
  assert.match(r.all, /Downloads and media live on big now/);
  r = await drives(sb, ['free-old', 'big']);
  assert.equal(r.code, 0, r.all);
  assert.ok(!fs.existsSync(`${media}.wapa-old-20261202-120000`) && !fs.existsSync(`${dl}.wapa-old-20261202-120000`));
  assert.ok(fs.existsSync(media), 'the live folder stays');
  assert.deepEqual(sb.settings().big.old, []);
});

test('move: refused without room for both and some to spare; a failed copy changes nothing', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const media = sb.env.WAPA_MEDIA;
  fs.writeFileSync(path.join(sb.fx, 'du'), '1000000000000');   // 1 TB each, 2 TB in all
  let r = await drives(sb, ['setup', 'sdb', NEW_KEY, 'big', 'ext4', 'move']);
  assert.notEqual(r.code, 0);
  assert.match(r.all, /downloads and media need/);
  assert.equal(sb.read('rsync.log'), '');
  assert.equal(sb.settings().big.use, undefined, 'set up, but not in use');
  const sb2 = sandbox();
  fs.writeFileSync(path.join(sb2.fx, 'rsync.rc'), '23');
  r = await drives(sb2, ['setup', 'sdb', NEW_KEY, 'big', 'ext4', 'move']);
  assert.notEqual(r.code, 0);
  assert.match(r.all, /The copy stopped, so nothing was moved/);
  assert.ok(fs.existsSync(path.join(sb2.env.WAPA_MEDIA, 'movies')), 'the originals are where they were');
  assert.doesNotMatch(sb2.fstabNow(), /bind/);
  assert.match(sb2.fstabNow(), /^UUID=1111-2222-3333\t/m, "the drive's own line stays");
  assert.match(sb2.read('systemctl.log'), /^start jellyfin\.service transmission\.service$/m, 'the services start again');
  void media;
});

// ---------- drives.sh: stopping, and the listing ----------

test('remove: out of the libraries and root folders, unmounted, its fstab lines gone and nothing else', { skip: !shellOk }, async () => {
  const sb = sandbox();
  fs.mkdirSync(path.join(sb.dir, 'arr', 'radarr'), { recursive: true });
  fs.writeFileSync(path.join(sb.dir, 'arr', 'radarr', 'config.xml'), '<Config><Port>7878</Port><ApiKey>radarrkey</ApiKey></Config>');
  assert.equal((await drives(sb, ['setup', 'sdb', NEW_KEY, 'big', 'ext4', 'media'])).code, 0);
  const top = path.join(sb.env.WAPA_DISKS, 'big');
  fs.writeFileSync(path.join(sb.fx, 'roots.json'), JSON.stringify([{ id: 4, path: '/srv/media/movies' }, { id: 7, path: `${top}/movies` }]));
  // As if its movies folder had joined the library and Radarr's root folders (it had films).
  const st = path.join(sb.dir, 'state', 'drives.json');
  const all = JSON.parse(fs.readFileSync(st, 'utf8'));
  Object.assign(all.big, { libraries: [{ library: 'Movies', path: `${top}/movies` }], arr: [{ app: 'radarr', path: `${top}/movies` }] });
  fs.writeFileSync(st, JSON.stringify(all));
  fs.appendFileSync(sb.fstab, 'UUID=other\t/mnt/mine\text4\tdefaults\t0 2\n');
  const r = await drives(sb, ['remove', 'big']);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /Stopped using big\. Its files are still on it/);
  const curl = sb.read('curl.log');
  assert.match(curl, /-X DELETE [^\n]*\/Library\/VirtualFolders\/Paths\?name=Movies&path=[^&\n]*big%2Fmovies&refreshLibrary=true/);
  assert.match(curl, /-X DELETE [^\n]*http:\/\/127\.0\.0\.1:7878\/api\/v3\/rootfolder\/7$/m);
  assert.doesNotMatch(curl, /rootfolder\/4/);
  assert.doesNotMatch(sb.fstabNow(), /big/);
  assert.match(sb.fstabNow(), /^UUID=other\t\/mnt\/mine/m, "someone else's line stays");
  assert.match(sb.fstabNow(), /^UUID=aaaa-root\t\/\t/m);
  assert.doesNotMatch(fs.readFileSync(path.join(sb.fx, 'mounted'), 'utf8'), /big/);
  assert.deepEqual(sb.settings(), {});
});

// ---------- drives.sh check: a waiting drive takes over when the media runs low ----------

// A media drive called big, set up and waiting, with Sonarr, Radarr and Jellyseerr here.
async function waitingDrive(sb) {
  for (const [app, port] of [['sonarr', 8989], ['radarr', 7878]]) {
    fs.mkdirSync(path.join(sb.dir, 'arr', app), { recursive: true });
    fs.writeFileSync(path.join(sb.dir, 'arr', app, 'config.xml'), `<Config><Port>${port}</Port><ApiKey>${app}key</ApiKey></Config>`);
  }
  const seerr = path.join(sb.dir, 'seerr.json');
  fs.writeFileSync(seerr, JSON.stringify({ main: { apiKey: 'seerrkey' } }));
  sb.env.WAPA_SEERR_SETTINGS = seerr;
  assert.equal((await drives(sb, ['setup', 'sdb', NEW_KEY, 'big', 'ext4', 'media'])).code, 0);
  fs.writeFileSync(path.join(sb.log, 'curl.log'), '');
  return path.join(sb.env.WAPA_DISKS, 'big');
}

test('check: with room to spare, a waiting drive keeps waiting and nothing is saved to it', { skip: !shellOk }, async () => {
  const sb = sandbox();
  await waitingDrive(sb);
  const r = await drives(sb, ['check']);
  assert.equal(r.code, 0, r.all);
  assert.equal(sb.read('curl.log').match(/rootfolder|series|settings\/sonarr|PathInfo/g), null);
  assert.equal(sb.settings().big.standby, true);
});

test('check: when the media runs low, the drive takes over: root folders, Jellyseerr, airing shows moved, a notice', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const top = await waitingDrive(sb);
  const media = sb.env.WAPA_MEDIA;
  fs.writeFileSync(path.join(sb.fx, 'free.media'), '40000000000');   // 40 GB of 2 TB: under 50 GB
  fs.writeFileSync(path.join(sb.fx, 'series.json'), JSON.stringify([
    { id: 1, status: 'continuing', seriesType: 'anime', path: `${media}/anime/Frieren` },
    { id: 2, status: 'continuing', seriesType: 'standard', path: `${media}/shows/Severance` },
    { id: 3, status: 'ended', seriesType: 'anime', path: `${media}/anime/Cowboy Bebop` },
    { id: 4, status: 'upcoming', seriesType: 'anime', path: `${media}/anime/Dandadan` },
  ]));
  fs.writeFileSync(path.join(sb.fx, 'seerr-sonarr.json'), JSON.stringify([{ id: 0, is4k: false, name: 'Sonarr', activeDirectory: `${media}/shows`, activeAnimeDirectory: `${media}/anime` }]));
  fs.writeFileSync(path.join(sb.fx, 'seerr-radarr.json'), JSON.stringify([{ id: 0, is4k: false, name: 'Radarr', activeDirectory: `${media}/movies` }]));
  const r = await drives(sb, ['check']);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /has under 50 GB or 5% free, so big takes over/);
  const curl = sb.read('curl.log');
  for (const [key, folder, port] of [['sonarrkey', 'shows', 8989], ['sonarrkey', 'anime', 8989], ['radarrkey', 'movies', 7878]]) {
    assert.match(curl, new RegExp(`X-Api-Key: ${key}[^\\n]*"path":"[^"]*/big/${folder}"[^\\n]*:${port}/api/v3/rootfolder`), folder);
  }
  // Jellyseerr's requests are saved on the drive now.
  assert.match(curl, new RegExp(`-X PUT [^\\n]*X-Api-Key: seerrkey[^\\n]*"activeDirectory":"${top}/shows","activeAnimeDirectory":"${top}/anime"[^\\n]*/api/v1/settings/sonarr/0$`, 'm'));
  assert.match(curl, new RegExp(`-X PUT [^\\n]*"activeDirectory":"${top}/movies"[^\\n]*/api/v1/settings/radarr/0$`, 'm'));
  // Airing anime (and the upcoming one) and the airing show move, each to its folder; ended ones stay.
  assert.match(curl, new RegExp(`-X PUT [^\\n]*\\{"seriesIds":\\[1,4\\],"rootFolderPath":"${top}/anime","moveFiles":true\\}[^\\n]*/api/v3/series/editor`));
  assert.match(curl, new RegExp(`-X PUT [^\\n]*\\{"seriesIds":\\[2\\],"rootFolderPath":"${top}/shows","moveFiles":true\\}`));
  assert.doesNotMatch(curl, /"seriesIds":\[[^\]]*3/);
  // Its folders are still empty, so they still wait out of the libraries.
  assert.doesNotMatch(curl, /PathInfo/);
  const s = sb.settings().big;
  assert.equal(s.active, true);
  assert.equal(s.standby, false);
  assert.equal(s.from, media);
  assert.match(sb.read('systemctl.log'), /^start wapa-box-diskhealth\.service$/m, 'the disk report (and the bell) hears of it');
  assert.match(sb.toolsLog(), /\ttakeover\tbig\tfrom /);
  // Later checks: new shows go to the drive, so it's what has to run low next; and it can't simply be removed.
  fs.writeFileSync(path.join(sb.log, 'curl.log'), '');
  assert.equal((await drives(sb, ['check'])).code, 0);
  assert.doesNotMatch(sb.read('curl.log'), /series\/editor/, 'the media is still low, but the drive has taken over already');
  const rm = await drives(sb, ['remove', 'big']);
  assert.notEqual(rm.code, 0);
  assert.match(rm.all, /New shows and movies are saved on big now/);
});

test('check: a folder joins its library once it has files; an anime one once Shoko has found them', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const top = await waitingDrive(sb);
  fs.writeFileSync(path.join(sb.fx, 'shokofin.json'), JSON.stringify({ Url: 'http://shoko', ApiKey: 'shokokey', LibraryFolders: [] }));
  fs.writeFileSync(path.join(sb.fx, 'shoko-folders.json'), JSON.stringify([{ ID: 1, Path: '/srv/media/anime', Size: 182 }]));
  for (const f of ['shows/Severance/Season 01/Severance - S01E01.mkv', 'anime/Frieren/Season 01/Frieren - S01E01.mkv']) {
    fs.mkdirSync(path.join(top, path.dirname(f)), { recursive: true });
    fs.writeFileSync(path.join(top, f), 'x');
  }
  let r = await drives(sb, ['check']);
  assert.equal(r.code, 0, r.all);
  let curl = sb.read('curl.log');
  assert.match(curl, /"Name":"Shows","PathInfo":\{"Path":"[^"]*\/big\/shows"\}/);
  assert.doesNotMatch(curl, /"Name":"Anime","PathInfo"/, 'Shoko knows nothing in it yet');
  assert.doesNotMatch(curl, /"Name":"Movies","PathInfo"/, 'still empty');
  assert.match(curl, new RegExp(`-X POST -H apikey: shokokey[^\\n]*"Path":"${top}/anime"[^\\n]*http://shoko/api/v3/ManagedFolder`));
  assert.match(r.out, /Shoko watches [^\n]*\/big\/anime now/);
  // Shoko found the files: the anime folder joins, and the shows one isn't added twice.
  fs.writeFileSync(path.join(sb.fx, 'shoko-folders.json'), JSON.stringify([{ ID: 1, Path: '/srv/media/anime', Size: 182 }, { ID: 2, Path: `${top}/anime`, Size: 1 }]));
  fs.writeFileSync(path.join(sb.log, 'curl.log'), '');
  r = await drives(sb, ['check']);
  assert.equal(r.code, 0, r.all);
  curl = sb.read('curl.log');
  assert.match(curl, /"Name":"Anime","PathInfo":\{"Path":"[^"]*\/big\/anime"\}/);
  assert.doesNotMatch(curl, /"Name":"Shows","PathInfo"/);
  assert.deepEqual(sb.settings().big.libraries.map(l => l.library).sort(), ['Anime', 'Shows']);
});

test('check: a drive set up before drives waited goes back to waiting; its empty folders leave Jellyfin, Shoko\'s plugin and Sonarr', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const top = await waitingDrive(sb);
  fs.mkdirSync(path.join(top, 'movies', 'Heat (1995)'), { recursive: true });
  fs.writeFileSync(path.join(top, 'movies', 'Heat (1995)', 'Heat (1995).mkv'), 'x');
  const st = path.join(sb.dir, 'state', 'drives.json');
  const all = JSON.parse(fs.readFileSync(st, 'utf8'));
  delete all.big.standby;
  all.big.libraries = ['Movies', 'Shows', 'Anime'].map(l => ({ library: l, path: `${top}/${l.toLowerCase()}` }));
  all.big.arr = [{ app: 'sonarr', path: `${top}/anime` }, { app: 'radarr', path: `${top}/movies` }];
  fs.writeFileSync(st, JSON.stringify(all));
  fs.writeFileSync(path.join(sb.fx, 'roots.json'), JSON.stringify([{ id: 5, path: `${top}/anime` }, { id: 6, path: `${top}/movies` }]));
  fs.writeFileSync(path.join(sb.fx, 'shokofin.json'), JSON.stringify({ Url: 'http://shoko', ApiKey: 'shokokey',
    LibraryFolders: [{ Path: `${top}/anime`, ManagedFolderId: 2 }, { Path: '/srv/media/anime', ManagedFolderId: 1 }],
    Libraries: [{ Id: 'x', MediaFolders: [{ Path: `${top}/anime` }, { Path: '/srv/media/anime' }] }] }));
  const r = await drives(sb, ['check']);
  assert.equal(r.code, 0, r.all);
  const curl = sb.read('curl.log');
  assert.match(curl, /-X DELETE [^\n]*Paths\?name=Anime&path=[^&\n]*big%2Fanime/);
  assert.match(curl, /-X DELETE [^\n]*Paths\?name=Shows&path=[^&\n]*big%2Fshows/);
  assert.doesNotMatch(curl, /-X DELETE [^\n]*Paths\?name=Movies/, 'the films stay');
  // The Shoko plugin's own list loses the empty anime folder, and keeps the main one.
  const posted = curl.split('\n').find(l => /-X POST [^\n]*\/Plugins\/[^/]+\/Configuration$/.test(l));
  assert.ok(posted, curl);
  assert.doesNotMatch(posted, /big\/anime/);
  assert.match(posted, /"LibraryFolders":\[\{"Path":"\/srv\/media\/anime","ManagedFolderId":1\}\]/);
  assert.match(posted, /"MediaFolders":\[\{"Path":"\/srv\/media\/anime"\}\]/);
  assert.match(curl, /-X DELETE [^\n]*:8989\/api\/v3\/rootfolder\/5$/m);
  assert.doesNotMatch(curl, /rootfolder\/6/);
  const s = sb.settings().big;
  assert.equal(s.standby, true);
  assert.deepEqual(s.libraries.map(l => l.library), ['Movies']);
  assert.deepEqual(s.arr.map(a => a.app), ['radarr']);
});

test('list: the disks from the report, and each drive with its space', { skip: !shellOk }, async () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.dir, 'state', 'disks.json'), JSON.stringify({ checked: '2026-12-02T10:00:00+00:00',
    disks: [{ key: NEW_KEY, name: 'sdb', path: '/dev/sdb', model: 'New Disk', serial: '****0001', size: 2e12, state: 'blank', partitions: [], smart: {} }] }));
  assert.equal((await drives(sb, ['setup', 'sdb', NEW_KEY, 'big', 'ext4', 'media'])).code, 0);
  const r = await drives(sb, ['list']);
  assert.equal(r.code, 0, r.all);
  const l = JSON.parse(r.out);
  assert.equal(l.folder, sb.env.WAPA_DISKS);
  assert.deepEqual(l.disks.map(d => [d.name, d.state, d.key]), [['sdb', 'blank', NEW_KEY]]);
  assert.equal(l.disks[0].serial, undefined, 'no serials on the Drives tab');
  assert.equal(l.drives[0].name, 'big');
  assert.equal(l.drives[0].mounted, true);
  assert.equal(l.drives[0].free, 1900000000000);
});

// ---------- system-trigger.sh ----------

test('trigger: drives routes only in fixed shapes; long actions start as jobs with their parts joined', { skip: !shellOk }, async () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.bin, 'systemd-run'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "$STUB_LOG/systemd-run.log"\n`, { mode: 0o755 });
  assert.equal((await trigger(sb, 'GET /tools/drives', { headers: [] })).status, 403, 'only for admins nginx names');
  let r = await trigger(sb, 'GET /tools/drives');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body.drives, []);
  r = await trigger(sb, `POST /tools/drives/setup/sdb/${NEW_KEY}/big/ext4/media`);
  assert.equal(r.status, 202, r.text);
  assert.match(sb.read('systemd-run.log'), new RegExp(`-- \\S*system-trigger.sh job \\S+ drive-setup sdb:${NEW_KEY}:big:ext4:media ${ADMIN} boss$`, 'm'));
  for (const bad of [`setup/sdb/${NEW_KEY}/Big/ext4/media`, `setup/sda1/${NEW_KEY}/big/ext4/media`, `setup/sdb/xyz/big/ext4/media`,
    `setup/sdb/${NEW_KEY}/big/zfs/media`, `adopt/sdc1/${OLD_KEY}/big/elsewhere`, 'remove/..', `setup/sdb/${NEW_KEY}/a:b/ext4/media`]) {
    const b = await trigger(sb, `POST /tools/drives/${bad}`);
    assert.ok([400, 404].includes(b.status), `${bad}: ${b.status}`);
  }
  assert.equal(sb.read('systemd-run.log').split('\n').filter(Boolean).length, 1, 'only the good one started');
});

test('trigger job: runs drives.sh with the parts as arguments, logs it, and its last line is the result', { skip: !shellOk }, async () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.bin, 'wapa-drives'), `#!/bin/bash\nprintf '%s|' "$@" > "$STUB_LOG/drives.args"; echo "WAPA_LOCKED=$WAPA_LOCKED"; echo "/srv/disks/$4 is ready"\n`, { mode: 0o755 });
  const id = `${Math.floor(Date.now() / 1000)}-1`;
  fs.writeFileSync(path.join(sb.dir, 'state', 'admin-job.json'), JSON.stringify({ id, state: 'queued', started: new Date().toISOString() }));
  const r = await run('bash', [path.join(root, 'system-trigger.sh'), 'job', id, 'drive-setup', `sdb:${NEW_KEY}:big:ext4:move`, ADMIN, 'boss'], sb.env);
  assert.equal(r.code, 0, r.all);
  assert.equal(sb.read('drives.args'), `setup|sdb|${NEW_KEY}|big|ext4|move|`);
  const job = JSON.parse(fs.readFileSync(path.join(sb.dir, 'state', 'admin-job.json'), 'utf8'));
  assert.equal(job.state, 'done');
  assert.equal(job.detail, '/srv/disks/big is ready');
  assert.match(fs.readFileSync(path.join(sb.dir, 'state', 'admin-job.log'), 'utf8'), /WAPA_LOCKED=1/);
  assert.match(sb.toolsLog(), /\tboss\t[0-9a-f]{32}\tdrive-setup\tsdb:[0-9a-f]{12}:big:ext4:move\tok: \/srv\/disks\/big is ready$/m);
  // A target that doesn't fit is refused before anything runs.
  const bad = await run('bash', [path.join(root, 'system-trigger.sh'), 'job', id, 'drive-setup', 'sdb;reboot', ADMIN, 'boss'], sb.env);
  assert.notEqual(bad.code, 0);
});

// ---------- install.sh, files.py ----------

test('install.sh installs drives.sh and --uninstall removes it; Files shows each drive whole', () => {
  const src = fs.readFileSync(path.join(root, 'install.sh'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /^install -D -m 755 -- "\$SRC\/drives\.sh" \/usr\/lib\/wapa-box\/drives$/m);
  assert.match(src, /^ {2}rm -f -- [^\n]*\/usr\/lib\/wapa-box\/drives( |$)/m);
  assert.doesNotMatch(src.match(/^PACKAGES=\(.*\)$/m)[0], /rsync|btrfs/, 'installed when first needed, so updates need no new packages');
  // The check runs every 30 minutes, as root (no sandbox: it changes settings), and goes on uninstall.
  assert.match(src, /^ExecStart=\/usr\/lib\/wapa-box\/drives check$/m);
  assert.match(src, /^OnUnitActiveSec=30min$/m);
  assert.match(src, /^services\+=\([^)]*wapa-box-drivecheck\.timer[^)]*\)$/m);
  assert.match(src, /^ {2}systemctl disable --now wapa-box-drivecheck\.timer/m);
  assert.match(src, /^ {2}rm -f -- \/etc\/systemd\/system\/wapa-box-drivecheck\.service \/etc\/systemd\/system\/wapa-box-drivecheck\.timer$/m);
  const files = fs.readFileSync(path.join(root, 'files.py'), 'utf8');
  assert.match(files, /'Drive · ' \+ name/);
});

// ---------- nginx ----------

test('nginx: the Drives routes only at home, for admins with two-factor, in fixed shapes', { skip: !NGINX && 'nginx is not installed' }, async () => {
  const seen = [];
  const stub = http.createServer((req, res) => {
    const token = /^MediaBrowser .*Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
    if (req.url === '/auth/admin-tools') {
      if (!token) return res.writeHead(401).end();
      if (token !== 'boss2fa') return res.writeHead(403).end();
      return res.writeHead(204, { 'X-Wapa-User-Id': ADMIN, 'X-Wapa-User': 'boss' }).end();
    }
    req.resume();
    req.on('end', () => { seen.push(`${req.method} ${req.url}`); res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}'); });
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
    const ask = (method, p, token) => new Promise((resolve, reject) => {
      const headers = token ? { Authorization: `MediaBrowser Client="wapa-box", Token="${token}"` } : {};
      const req = http.request({ host: '127.0.0.1', port: listen, path: p, method, headers }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.end();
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
  const good = ['/status/tools/drives', '/status/tools/drives/scan', `/status/tools/drives/setup/sdb/${NEW_KEY}/big/ext4/move`,
    `/status/tools/drives/setup/nvme1n1/${NEW_KEY}/b-2/btrfs/media`, `/status/tools/drives/adopt/sdc1/${OLD_KEY}/films/media`,
    `/status/tools/drives/adopt/nvme1n1p2/${OLD_KEY}/films/media`, '/status/tools/drives/remove/big', '/status/tools/drives/free-old/big'];
  try {
    await site(true, async ask => {
      for (const p of good.slice(0, 3)) {
        assert.equal(await ask('POST', p), 401, `${p}: no sign-in`);
        assert.equal(await ask('POST', p, 'boss'), 403, `${p}: an admin without two-factor`);
      }
      assert.equal(seen.length, 0);
      for (const p of good) assert.equal(await ask('POST', p, 'boss2fa'), 200, p);
      assert.deepEqual(seen, good.map(p => `POST ${p.replace('/status', '')}`));
      const before = seen.length;
      for (const p of [`/status/tools/drives/setup/sda/${NEW_KEY}/Big/ext4/media`, `/status/tools/drives/setup/sdb/${NEW_KEY}/big/zfs/media`,
        `/status/tools/drives/setup/loop0/${NEW_KEY}/big/ext4/media`, '/status/tools/drives/remove/..', '/status/tools/drives/remove/a%2fb',
        `/status/tools/drives/adopt/sdc1/${OLD_KEY}/films/elsewhere`, '/status/tools/drives/format']) {
        await ask('POST', p, 'boss2fa');
      }
      assert.equal(seen.length, before, 'other shapes never reach the socket');
    });
    await site(false, async ask => {
      assert.equal(await ask('GET', '/status/tools/drives', 'boss2fa'), 404, 'away from home');
      assert.equal(await ask('POST', `/status/tools/drives/setup/sdb/${NEW_KEY}/big/ext4/media`, 'boss2fa'), 404);
    });
  } finally {
    stub.close();
  }
});
