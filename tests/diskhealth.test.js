// Disk health and free space: diskhealth.sh against stand-ins for df, lsblk and smartctl (the
// report's shape, what counts as low, disks without SMART, warnings and when they're new), the
// app's side (the System page's wording, the admins' notification, told once), and nginx.conf's
// gate for /status/disks.json: admins only, at home only.
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');
const { freePort } = require('./port');

const root = path.join(__dirname, '..');
const SCRIPT = path.join(root, 'diskhealth.sh');
const onPath = t => (process.env.PATH || '').split(':').some(d => fs.existsSync(path.join(d, t)));
const shellOk = process.platform === 'linux' && fs.existsSync('/bin/bash') && ['jq', 'sha256sum', 'timeout'].every(onPath);
const GB = 1e9;

// ---------- Stand-ins ----------

// df as `df -B1 --output=source,fstype,size,used,avail,target` prints it.
const DF = `Filesystem     Type        1B-blocks          Used        Avail Mounted on
/dev/nvme0n1p2 btrfs    500000000000  100000000000 400000000000 /
/dev/nvme0n1p2 btrfs    500000000000  100000000000 400000000000 /home
/dev/nvme0n1p1 vfat       1000000000     900000000    100000000 /boot
/dev/sda1      ext4    8000000000000 7600000000000 400000000000 /srv/media
/dev/sdc1      ext4     100000000000   85000000000  15000000000 /srv/small
/dev/sdd1      ext4      30000000000   26000000000   4000000000 /mnt/my backups
`;

const LSBLK = {
  blockdevices: [
    { name: 'sda', path: '/dev/sda', type: 'disk', size: 8001563222016, model: 'WDC WD80EFZZ-68BTXN0', serial: 'WD-CA1234PQR', rota: true, tran: 'sata',
      children: [{ name: 'sda1', path: '/dev/sda1', type: 'part', size: 8001562173440, fstype: 'ext4', label: 'media', mountpoints: ['/srv/media'] }] },
    { name: 'nvme0n1', path: '/dev/nvme0n1', type: 'disk', size: 500107862016, model: 'Samsung SSD 980 500GB', serial: 'S64DNX0R123457K', rota: false, tran: 'nvme',
      children: [
        { name: 'nvme0n1p1', path: '/dev/nvme0n1p1', type: 'part', size: 1073741824, fstype: 'vfat', label: 'EFI', mountpoints: ['/boot'] },
        { name: 'nvme0n1p2', path: '/dev/nvme0n1p2', type: 'part', size: 499033071616, fstype: 'btrfs', label: null, mountpoints: ['/home', '/'] },
      ] },
    { name: 'sdb', path: '/dev/sdb', type: 'disk', size: 137438953472, model: 'Virtual Disk', serial: null, rota: true, tran: null,
      children: [{ name: 'sdb1', path: '/dev/sdb1', type: 'part', size: 137437904896, fstype: 'ext4', label: 'extra', mountpoints: ['/srv/disks/extra'] }] },
    { name: 'sdc', path: '/dev/sdc', type: 'disk', size: 2000398934016, model: 'ST2000DM008-2FR102', serial: 'ZFL0ABCD', rota: '1', tran: 'sata',
      children: [{ name: 'sdc1', path: '/dev/sdc1', type: 'part', size: 2000397885440, fstype: 'ext4', label: null, mountpoints: ['/srv/small'] }] },
    { name: 'sr0', path: '/dev/sr0', type: 'rom', size: 1073741312, model: 'DVD', serial: null, rota: true, tran: 'sata' },
    { name: 'zram0', path: '/dev/zram0', type: 'disk', size: 4294967296, model: null, serial: null, rota: false, tran: null },
    { name: 'loop0', path: '/dev/loop0', type: 'loop', size: 1000, model: null, serial: null, rota: false, tran: null },
  ],
};

// smartctl -j answers, by disk, with the exit status smartctl would give.
const ata = ({ passed = true, realloc = 0, pending = 0, unc = 0, temp = 36, hours = 27340 } = {}) => ({
  json_format_version: [1, 0],
  smartctl: { version: [7, 4], exit_status: 0 },
  device: { name: '/dev/sda', type: 'sat', protocol: 'ATA' },
  model_name: 'WDC WD80EFZZ-68BTXN0', serial_number: 'WD-CA1234PQR',
  smart_support: { available: true, enabled: true },
  smart_status: { passed },
  ata_smart_attributes: { revision: 16, table: [
    { id: 5, name: 'Reallocated_Sector_Ct', value: 100, worst: 100, thresh: 5, raw: { value: realloc, string: String(realloc) } },
    { id: 9, name: 'Power_On_Hours', raw: { value: hours, string: String(hours) } },
    { id: 194, name: 'Temperature_Celsius', raw: { value: temp, string: String(temp) } },
    { id: 197, name: 'Current_Pending_Sector', raw: { value: pending, string: String(pending) } },
    { id: 198, name: 'Offline_Uncorrectable', raw: { value: unc, string: String(unc) } },
  ] },
  power_on_time: { hours },
  temperature: { current: temp },
});
const nvme = ({ used = 4, media = 0, passed = true } = {}) => ({
  smartctl: { version: [7, 4], exit_status: 0 },
  device: { name: '/dev/nvme0n1', type: 'nvme', protocol: 'NVMe' },
  model_name: 'Samsung SSD 980 500GB', serial_number: 'S64DNX0R123457K',
  smart_support: { available: true, enabled: true },
  smart_status: { passed, nvme: { value: 0 } },
  nvme_smart_health_information_log: { critical_warning: 0, temperature: 41, percentage_used: used, media_errors: media, power_on_hours: 9120 },
  temperature: { current: 41 },
  power_on_time: { hours: 9120 },
});
// A Hyper-V virtual disk: smartctl can open it but there's no SMART (exit status 4).
const virtualDisk = () => ({
  smartctl: { version: [7, 4], exit_status: 4, messages: [{ string: 'SMART support is: Unavailable - device lacks SMART capability.', severity: 'information' }] },
  device: { name: '/dev/sdb', type: 'scsi', protocol: 'SCSI' },
  model_name: 'Msft Virtual Disk',
  smart_support: { available: false },
});
const asleep = () => ({
  smartctl: { version: [7, 4], exit_status: 2, messages: [{ string: 'Device is in STANDBY mode, exit(2)', severity: 'information' }] },
  device: { name: '/dev/sdc', type: 'sat', protocol: 'ATA' },
});
const noOpen = () => ({
  smartctl: { version: [7, 4], exit_status: 2, messages: [{ string: 'Smartctl open device: /dev/sda failed: Permission denied', severity: 'error' }] },
});

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-disks-'));
  const bin = path.join(dir, 'bin');
  const fx = path.join(dir, 'fx');
  fs.mkdirSync(bin);
  fs.mkdirSync(fx);
  const script = (name, body) => { fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`); fs.chmodSync(path.join(bin, name), 0o755); };
  script('df', `printf '%s\\n' "$*" > "${fx}/df.args"; cat "${fx}/df.txt"`);
  script('lsblk', `cat "${fx}/lsblk.json"`);
  // The disk is the last argument; its answer is fx/smart.<name>.json, its exit status fx/smart.<name>.rc.
  script('smartctl', `d=\${@: -1}; d=\${d##*/}; printf '%s\\n' "$*" >> "${fx}/smart.args"
cat "${fx}/smart.$d.json" 2>/dev/null; exit "$(cat "${fx}/smart.$d.rc" 2>/dev/null || echo 0)"`);
  const set = (disks = {}) => {
    for (const [name, [json, rc = 0]] of Object.entries(disks)) {
      fs.writeFileSync(path.join(fx, `smart.${name}.json`), JSON.stringify(json));
      fs.writeFileSync(path.join(fx, `smart.${name}.rc`), String(rc));
    }
  };
  fs.writeFileSync(path.join(fx, 'df.txt'), DF);
  fs.writeFileSync(path.join(fx, 'lsblk.json'), JSON.stringify(LSBLK));
  set({ sda: [ata()], nvme0n1: [nvme()], sdb: [virtualDisk(), 4], sdc: [ata({ hours: 100, temp: 30 })] });
  const conf = path.join(dir, 'wapa-box.conf');
  fs.writeFileSync(conf, 'PORT=8080\n');
  return { dir, bin, fx, conf, set };
}

function runScript(sb, { now = '2026-12-02T10:00:00+01:00', root = '1', extra = {} } = {}) {
  return new Promise(resolve => {
    const env = {
      PATH: process.env.PATH, WAPA_STATE: sb.dir, WAPA_CONF: sb.conf, WAPA_NOW: now, WAPA_ROOT: root,
      WAPA_DF: path.join(sb.bin, 'df'), WAPA_LSBLK: path.join(sb.bin, 'lsblk'), WAPA_SMARTCTL: path.join(sb.bin, 'smartctl'), ...extra,
    };
    const p = spawn('bash', [SCRIPT], { env, cwd: sb.dir });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    p.on('close', code => {
      let report = null;
      try { report = JSON.parse(fs.readFileSync(path.join(sb.dir, 'disks.json'), 'utf8')); } catch {}
      resolve({ code, out, report });
    });
  });
}
const byMount = (r, m) => r.filesystems.find(f => f.mount === m);
const byName = (r, n) => r.disks.find(d => d.name === n);
const ids = r => r.warnings.map(w => w.id.replace(/:[0-9a-f]{12}$/, ':KEY')).sort();

// ---------- diskhealth.sh ----------

test('diskhealth.sh: filesystems, once per device, with size, used, free and percent', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const { code, out, report: r } = await runScript(sb);
  assert.equal(code, 0, out);
  assert.match(out, /Disk report written to .*disks\.json: 5 filesystems, 4 disks/);
  assert.equal(fs.statSync(path.join(sb.dir, 'disks.json')).mode & 0o777, 0o644, 'the report is readable (nginx serves it)');
  assert.deepEqual(Object.keys(r).sort(), ['checked', 'disks', 'errors', 'filesystems', 'root', 'smart', 'thresholds', 'warnings']);
  assert.deepEqual(r.thresholds, { percent: 10, gb: 20 });
  assert.equal(r.smart, true);
  assert.deepEqual(r.filesystems.map(f => f.mount), ['/', '/boot', '/srv/media', '/srv/small', '/mnt/my backups'], '/home shares / and is left out; spaces in a mount survive');
  assert.deepEqual(byMount(r, '/'), { mount: '/', device: '/dev/nvme0n1p2', fstype: 'btrfs', size: 500 * GB, used: 100 * GB, free: 400 * GB, percent: 20, low: false });
  // Pseudo filesystems are left to df.
  const args = fs.readFileSync(path.join(sb.fx, 'df.args'), 'utf8');
  for (const t of ['tmpfs', 'devtmpfs', 'overlay', 'squashfs', 'efivarfs']) assert.match(args, new RegExp(`-x ${t}\\b`));
  assert.match(args, /--output=source,fstype,size,used,avail,target/);
});

test('diskhealth.sh: low space is under 10% free, or under 20 GB on a filesystem big enough for that to matter', { skip: !shellOk }, async () => {
  const sb = sandbox();
  let { report: r } = await runScript(sb);
  assert.equal(byMount(r, '/srv/media').low, true, '5% free of 8 TB');
  assert.equal(byMount(r, '/srv/small').low, true, '15 GB free of 100 GB (15%)');
  assert.equal(byMount(r, '/boot').low, false, '100 MB free of 1 GB is 10%, and 20 GB means nothing on a small disk');
  assert.equal(byMount(r, '/mnt/my backups').low, false, '4 GB of 30 GB (13%): too small for the GB rule');
  assert.equal(byMount(r, '/').low, false);
  const space = r.warnings.filter(w => w.kind === 'space');
  assert.deepEqual(space.map(w => w.id).sort(), ['space:/srv/media', 'space:/srv/small']);
  assert.match(space.find(w => w.target === '/srv/media').text, /^Only 400 GB free on \/srv\/media \(5% of 8000 GB\)$/);
  // Thresholds from /etc/wapa-box.conf.
  fs.writeFileSync(sb.conf, 'PORT=8080\nDISK_WARN_PCT=15\nDISK_WARN_GB=5\n');
  ({ report: r } = await runScript(sb));
  assert.deepEqual(r.thresholds, { percent: 15, gb: 5 });
  assert.equal(byMount(r, '/srv/small').low, false, '15 GB is over 5 GB, and 15% is not under 15%');
  assert.equal(byMount(r, '/mnt/my backups').low, true, '13% is under 15%');
  // Nonsense in the settings falls back to the defaults.
  fs.writeFileSync(sb.conf, 'DISK_WARN_PCT=lots\nDISK_WARN_GB=-3\n');
  ({ report: r } = await runScript(sb));
  assert.deepEqual(r.thresholds, { percent: 10, gb: 20 });
});

test('diskhealth.sh: each disk with what SMART says, serials hidden, and no CD drive, zram or loop', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const { report: r } = await runScript(sb);
  assert.deepEqual(r.disks.map(d => d.name), ['sda', 'nvme0n1', 'sdb', 'sdc']);
  const sda = byName(r, 'sda');
  assert.equal(sda.model, 'WDC WD80EFZZ-68BTXN0');
  assert.equal(sda.serial, '****4PQR');
  assert.match(sda.key, /^[0-9a-f]{12}$/);
  assert.ok(!JSON.stringify(r).includes('WD-CA1234PQR') && !JSON.stringify(r).includes('S64DNX0R123457K'), 'no whole serial anywhere');
  assert.equal(sda.size, 8001563222016);
  assert.equal(sda.rotational, true);
  assert.equal(sda.transport, 'sata');
  assert.deepEqual({ ...sda.smart, at: 'x' }, { available: true, health: 'passed', temperature: 36, powerOnHours: 27340, reallocated: 0,
    pending: 0, uncorrectable: 0, nvmeUsed: null, mediaErrors: null, at: 'x' });
  const nv = byName(r, 'nvme0n1');
  assert.equal(nv.rotational, false);
  assert.equal(nv.smart.health, 'passed');
  assert.equal(nv.smart.nvmeUsed, 4);
  assert.equal(nv.smart.mediaErrors, 0);
  assert.equal(nv.smart.reallocated, null);
  assert.equal(nv.smart.temperature, 41);
  assert.equal(byName(r, 'sdc').rotational, true, 'an older lsblk says "1"');
  // smartctl is only asked, never told to test or change anything, and leaves a sleeping disk asleep.
  for (const line of fs.readFileSync(path.join(sb.fx, 'smart.args'), 'utf8').trim().split('\n')) {
    assert.match(line, /^-j -n standby -H -i -A \/dev\/\w+$/);
  }
});

test('diskhealth.sh: a disk without SMART (a VM\'s virtual disk) says why, and nothing breaks', { skip: !shellOk }, async () => {
  const sb = sandbox();
  let { code, report: r } = await runScript(sb);
  assert.equal(code, 0);
  const v = byName(r, 'sdb');
  assert.equal(v.serial, null);
  assert.equal(v.model, 'Msft Virtual Disk', "smartctl's name wins over lsblk's");
  assert.deepEqual(v.smart, { available: false, asleep: false, reason: "The disk doesn't report SMART (virtual disks don't)" });
  assert.ok(!r.warnings.some(w => w.target?.includes('sdb')), 'no SMART is not a warning');
  // Without root, smartctl can't open the disks.
  sb.set({ sda: [noOpen(), 2], nvme0n1: [noOpen(), 2], sdb: [noOpen(), 2], sdc: [noOpen(), 2] });
  ({ code, report: r } = await runScript(sb, { root: '0' }));
  assert.equal(code, 0);
  assert.equal(r.root, false);
  assert.deepEqual(r.disks.map(d => d.smart.reason), Array(4).fill('Needs root to read'));
  assert.equal(r.filesystems.length, 5, 'free space is still there');
  // Without smartmontools at all.
  ({ code, report: r } = await runScript(sb, { extra: { WAPA_SMARTCTL: path.join(sb.dir, 'no-such-smartctl') } }));
  assert.equal(code, 0);
  assert.equal(r.smart, false);
  assert.deepEqual(r.disks.map(d => d.smart.reason), Array(4).fill("smartmontools isn't installed"));
  // lsblk failing: the filesystems still come, and the error says so.
  fs.writeFileSync(path.join(sb.bin, 'lsblk'), '#!/bin/bash\necho "lsblk: broken" >&2; exit 1\n');
  ({ code, report: r } = await runScript(sb));
  assert.equal(code, 0);
  assert.deepEqual(r.disks, []);
  assert.match(r.errors.join(' '), /lsblk: broken/);
  assert.equal(r.filesystems.length, 5);
});

test('diskhealth.sh: warnings for failing SMART, pending sectors and a worn NVMe drive, each keeping when it was first seen', { skip: !shellOk }, async () => {
  const sb = sandbox();
  sb.set({ sda: [ata({ passed: false, pending: 3 }), 8], nvme0n1: [nvme({ used: 93 })] });
  let { report: r } = await runScript(sb, { now: '2026-12-02T10:00:00+01:00' });
  assert.deepEqual(ids(r), ['pending:KEY', 'smart:KEY', 'space:/srv/media', 'space:/srv/small', 'wear:KEY']);
  assert.ok(r.warnings.every(w => w.since === '2026-12-02T10:00:00+01:00'));
  const smart = r.warnings.find(w => w.kind === 'smart');
  assert.equal(smart.text, 'SMART says WDC WD80EFZZ-68BTXN0 (/dev/sda) is failing. Copy off anything that matters and replace it.');
  assert.match(r.warnings.find(w => w.kind === 'pending').text, /has 3 sectors it couldn't read/);
  assert.match(r.warnings.find(w => w.kind === 'wear').text, /is 93% worn out/);
  // The next run: same problems, same "since", so the app doesn't tell them again.
  ({ report: r } = await runScript(sb, { now: '2026-12-02T10:30:00+01:00' }));
  assert.equal(r.checked, '2026-12-02T10:30:00+01:00');
  assert.ok(r.warnings.every(w => w.since === '2026-12-02T10:00:00+01:00'), JSON.stringify(r.warnings));
  // Fixed, then back: new "since".
  sb.set({ sda: [ata()], nvme0n1: [nvme()] });
  ({ report: r } = await runScript(sb, { now: '2026-12-02T11:00:00+01:00' }));
  assert.deepEqual(ids(r), ['space:/srv/media', 'space:/srv/small']);
  sb.set({ sda: [ata({ pending: 1 })] });
  ({ report: r } = await runScript(sb, { now: '2026-12-02T11:30:00+01:00' }));
  const back = r.warnings.find(w => w.kind === 'pending');
  assert.equal(back.since, '2026-12-02T11:30:00+01:00');
  assert.match(back.text, /has 1 sector it couldn't read/);
  // A failing disk reported only through smartctl's exit status (bit 3) still counts.
  sb.set({ sda: [{ ...ata(), smart_status: undefined }, 8] });
  ({ report: r } = await runScript(sb));
  assert.equal(byName(r, 'sda').smart.health, 'failed');
});

test('diskhealth.sh: bad sectors going up is news once, and stays a warning for a week', { skip: !shellOk }, async () => {
  const sb = sandbox();
  let { report: r } = await runScript(sb, { now: '2026-12-01T10:00:00+01:00' });
  assert.ok(!r.warnings.some(w => w.kind === 'sectors'), 'the first reading is only a baseline');
  assert.equal(byName(r, 'sda').badMax, 0);
  sb.set({ sda: [ata({ realloc: 8 })], nvme0n1: [nvme({ media: 2 })] });
  ({ report: r } = await runScript(sb, { now: '2026-12-02T10:00:00+01:00' }));
  let sectors = r.warnings.filter(w => w.kind === 'sectors');
  assert.equal(sectors.length, 2);
  assert.equal(sectors.find(w => w.target.includes('sda')).text, 'WDC WD80EFZZ-68BTXN0 (/dev/sda): bad sectors went up from 0 to 8.');
  assert.match(sectors.find(w => w.target.includes('nvme')).text, /went up from 0 to 2\./, 'NVMe media errors count too');
  assert.equal(byName(r, 'sda').badMax, 8);
  // Same count later: still there, same "since".
  ({ report: r } = await runScript(sb, { now: '2026-12-05T10:00:00+01:00' }));
  sectors = r.warnings.filter(w => w.kind === 'sectors');
  assert.equal(sectors.length, 2);
  assert.ok(sectors.every(w => w.since === '2026-12-02T10:00:00+01:00'));
  // Up again: new news.
  sb.set({ sda: [ata({ realloc: 9 })] });
  ({ report: r } = await runScript(sb, { now: '2026-12-06T10:00:00+01:00' }));
  const again = r.warnings.find(w => w.kind === 'sectors' && w.target.includes('sda'));
  assert.equal(again.since, '2026-12-06T10:00:00+01:00');
  assert.match(again.text, /from 8 to 9/);
  // A week after the NVMe rise, with no new one, it's gone.
  ({ report: r } = await runScript(sb, { now: '2026-12-09T11:00:00+01:00' }));
  assert.deepEqual(r.warnings.filter(w => w.kind === 'sectors').map(w => w.target), ['WDC WD80EFZZ-68BTXN0 (/dev/sda)']);
});

test('diskhealth.sh: a disk that is asleep keeps its last reading and is not woken', { skip: !shellOk }, async () => {
  const sb = sandbox();
  let { report: r } = await runScript(sb, { now: '2026-12-02T10:00:00+01:00' });
  sb.set({ sdc: [asleep(), 2] });
  ({ report: r } = await runScript(sb, { now: '2026-12-02T10:30:00+01:00' }));
  const sdc = byName(r, 'sdc');
  assert.equal(sdc.smart.available, true);
  assert.equal(sdc.smart.asleep, true);
  assert.equal(sdc.smart.powerOnHours, 100);
  assert.equal(sdc.smart.at, '2026-12-02T10:00:00+01:00', 'when it was read');
  // Asleep from the start: nothing to keep.
  const fresh = sandbox();
  fresh.set({ sdc: [asleep(), 2] });
  ({ report: r } = await runScript(fresh));
  assert.deepEqual(byName(r, 'sdc').smart, { available: false, asleep: true, reason: "The disk is asleep, so it wasn't woken to check" });
});

test('diskhealth.sh: each disk has its partitions and a state, and a drive not in use is news once', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const lsblk = JSON.parse(JSON.stringify(LSBLK));
  lsblk.blockdevices.push(
    { name: 'sde', path: '/dev/sde', type: 'disk', size: 4000787030016, model: 'New Disk', serial: 'NEW00001', rota: false, tran: 'usb' },
    { name: 'sdf', path: '/dev/sdf', type: 'disk', size: 1000204886016, model: 'Old Movies', serial: 'OLD00002', rota: true, tran: 'usb',
      children: [{ name: 'sdf1', path: '/dev/sdf1', type: 'part', size: 1000203837440, fstype: 'ntfs', label: 'Movies', mountpoints: [null] }] },
  );
  fs.writeFileSync(path.join(sb.fx, 'lsblk.json'), JSON.stringify(lsblk));
  const { code, out, report: r } = await runScript(sb);
  assert.equal(code, 0, out);
  const state = Object.fromEntries(r.disks.map(d => [d.name, d.state]));
  assert.deepEqual(state, { sda: 'in-use', nvme0n1: 'system', sdb: 'drive', sdc: 'in-use', sde: 'blank', sdf: 'files' });
  assert.deepEqual(byName(r, 'nvme0n1').partitions.map(p => [p.name, p.fstype, p.mounts]), [['nvme0n1p1', 'vfat', ['/boot']], ['nvme0n1p2', 'btrfs', ['/home', '/']]]);
  assert.deepEqual(byName(r, 'sdf').partitions, [{ name: 'sdf1', path: '/dev/sdf1', size: 1000203837440, fstype: 'ntfs', label: 'Movies', mounts: [] }]);
  assert.deepEqual(byName(r, 'sde').partitions, []);
  const drive = r.warnings.filter(w => w.kind === 'drive');
  assert.deepEqual(drive.map(w => w.target).sort(), ['New Disk (/dev/sde)', 'Old Movies (/dev/sdf)']);
  assert.match(drive.find(w => w.target.startsWith('New')).text, /isn't in use \(it's empty\)\. Set it up in Server tools, Drives\./);
  // Told once: the next run keeps when it was first seen.
  const { report: again } = await runScript(sb, { now: '2026-12-02T10:30:00+01:00' });
  assert.deepEqual(again.warnings.filter(w => w.kind === 'drive').map(w => w.since), drive.map(w => w.since));
});

test('diskhealth.sh: a drive that took over when the media ran low is news, for a week', { skip: !shellOk }, async () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.dir, 'drives.json'), JSON.stringify({
    big: { use: 'media', active: true, standby: false, since: '2026-12-02T09:00:00+01:00', from: '/srv/media' },
    spare: { use: 'media', standby: true },
  }));
  const { code, out, report: r } = await runScript(sb);
  assert.equal(code, 0, out);
  const t = r.warnings.filter(w => w.kind === 'takeover');
  assert.deepEqual(t.map(w => [w.id, w.target, w.since]), [['takeover:big', 'big', '2026-12-02T09:00:00+01:00']]);
  assert.match(t[0].text, /^\/srv\/media ran low on room, so the drive big took over: new shows and movies are saved on it/);
  const { report: later } = await runScript(sb, { now: '2026-12-10T10:00:00+01:00' });
  assert.equal(later.warnings.filter(w => w.kind === 'takeover').length, 0, 'old news after a week');
});

test('no temporary folder: the last report is kept and the run fails', { skip: !shellOk }, async () => {
  const sb = sandbox();
  const { report: before } = await runScript(sb);
  assert.ok(before.disks.length > 0);
  const { code, out } = await runScript(sb, { now: '2026-12-02T11:00:00+01:00', extra: { TMPDIR: path.join(sb.dir, 'missing') } });
  assert.notEqual(code, 0);
  assert.match(out, /temporary folder/);
  const after = JSON.parse(fs.readFileSync(path.join(sb.dir, 'disks.json'), 'utf8'));
  assert.equal(after.checked, before.checked, 'the earlier report stays');
});

test('diskhealth.sh and install.sh: installed with a timer, smartmontools, and the settings kept', () => {
  const sh = fs.readFileSync(SCRIPT, 'utf8');
  const install = fs.readFileSync(path.join(root, 'install.sh'), 'utf8');
  assert.match(install, /^PACKAGES=\(.*\bsmartmontools\b.*\)$/m);
  assert.doesNotMatch(install, /systemctl[^\n]*smartd/, 'smartd stays off');
  assert.match(install, /install -D -m 755 -- "\$SRC\/diskhealth\.sh" \/usr\/lib\/wapa-box\/diskhealth/);
  assert.match(install, /ExecStart=\/usr\/lib\/wapa-box\/diskhealth/);
  // ProtectSystem=strict makes the shared /tmp read-only; without its own, mktemp failed and every
  // report came out empty (found on the test VM).
  const unit = install.replace(/\r\n/g, '\n').match(/wapa-box-diskhealth\.service <<EOF\n([^]*?)\nEOF\n/)?.[1] ?? '';
  assert.match(unit, /^ProtectSystem=strict$/m);
  assert.match(unit, /^PrivateTmp=yes$/m, 'a private /tmp');
  assert.match(install, /OnBootSec=3min\nOnUnitActiveSec=30min/);
  assert.match(install, /services\+=\(wapa-box-diskhealth\.timer[ )]/);
  assert.match(install, /disable --now wapa-box-diskhealth\.timer[\s\S]*\/var\/lib\/wapa-box\/disks\.json/, '--uninstall removes it');
  for (const k of ['DISK_WARN_PCT', 'DISK_WARN_GB']) {
    assert.match(install, new RegExp(`${k}=\\$\\{${k}:-\\$\\(saved ${k}\\)\\}`), `${k} is read back`);
    assert.match(install, new RegExp(`echo "${k}=\\$${k}" >> "\\$CONF"`), `${k} is written again`);
  }
  assert.match(sh, /OUT=\$STATE\/disks\.json/);
  assert.doesNotMatch(sh, /smartctl[^\n]*(-t |--test|-s on|--smart=|-o on|-S on)/, 'never tests or changes a disk');
});

// ---------- The app ----------

function app(page = 'home') {
  const saved = {};
  const told = [];
  const ctx = {
    console, Date, JSON, Set, Promise, Number, setTimeout, clearTimeout, setInterval, clearInterval,
    session: { userId: 'u1', token: 't' },
    document: { body: { dataset: { page } }, hidden: false, addEventListener() {} },
    window: { addEventListener() {} }, localStorage: {},
    store: { get: k => saved[k] ?? null, set: (k, v) => { saved[k] = v; }, del: k => { delete saved[k]; } },
    esc: s => String(s).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`),
    ago: () => '5 minutes ago',
  };
  vm.createContext(ctx);
  for (const f of ['web/js/notify.js', 'web/js/system.js']) vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), ctx, { filename: f });
  vm.runInContext('notify = n => __told.push(n);', Object.assign(ctx, { __told: told }));
  const h = vm.runInContext('({ diskLine, diskProblems, tellDisks })', ctx);
  return { ctx, told, saved, ...h };
}
const plain = x => JSON.parse(JSON.stringify(x));
const smart = (s = {}) => ({ name: 'sda', smart: { available: true, health: 'passed', temperature: 36, powerOnHours: 27340, reallocated: 0, pending: 0,
  uncorrectable: 0, nvmeUsed: null, mediaErrors: null, ...s } });

test('System page: each disk\'s health in words', () => {
  const { diskLine } = app();
  assert.deepEqual(plain(diskLine(smart())), { state: 'done', label: 'Healthy', text: '36 °C · 27,340 hours on · 0 reallocated' });
  assert.deepEqual(plain(diskLine(smart({ health: 'failed', reallocated: 120 }))).label, 'Failing');
  assert.deepEqual(plain(diskLine(smart({ pending: 8 }))), { state: 'failed', label: 'Needs attention', text: '36 °C · 27,340 hours on · 0 reallocated · 8 pending' });
  assert.deepEqual(plain(diskLine({ smart: { available: true, health: 'passed', temperature: 41, powerOnHours: 9120, nvmeUsed: 4, mediaErrors: 1 } })),
    { state: 'done', label: 'Healthy', text: '41 °C · 9,120 hours on · 4% worn · 1 media error' });
  assert.equal(diskLine({ smart: { available: true, health: 'passed', nvmeUsed: 95 } }).label, 'Needs attention');
  assert.match(diskLine(smart({ asleep: true, at: 'x' })).text, /asleep, read 5 minutes ago$/);
  assert.deepEqual(plain(diskLine({ smart: { available: false, asleep: false, reason: 'Needs root to read' } })), { state: 'skipped', label: 'No SMART', text: 'Needs root to read' });
  assert.equal(diskLine({ smart: { available: false, asleep: true, reason: 'x' } }).label, 'Asleep');
  assert.equal(diskLine({}).label, 'No SMART', 'a disk with no reading at all');
});

const warn = (id, kind, since, text = `${id} text`) => ({ id, kind, target: 't', text, since });

test('Notifications: each disk warning is told once, and again only when it comes back', () => {
  const { tellDisks, told } = app();
  const r = { warnings: [warn('space:/srv/media', 'space', 'S1', 'Only 400 GB free on /srv/media (5% of 8000 GB)')] };
  tellDisks(r);
  tellDisks(r);
  assert.equal(told.length, 1);
  assert.equal(told[0].title, 'Disk space low');
  assert.equal(told[0].text, 'Only 400 GB free on /srv/media (5% of 8000 GB)');
  assert.equal(told[0].href, '#/system');
  assert.equal(told[0].kind, 'updates');
  // A new problem alongside the old one: only the new one.
  r.warnings.push(warn('smart:abc', 'smart', 'S2', 'SMART says X is failing.'));
  tellDisks(r);
  assert.equal(told.length, 2);
  assert.equal(told[1].title, 'Disk needs attention');
  // Fixed and back (new "since"): told again.
  tellDisks({ warnings: [warn('space:/srv/media', 'space', 'S3')] });
  assert.equal(told.length, 3);
  // Several at once.
  tellDisks({ warnings: [warn('a', 'wear', 'S4', 'One.'), warn('b', 'pending', 'S4'), warn('c', 'space', 'S4')] });
  assert.equal(told[3].title, '3 disk warnings');
  assert.equal(told[3].text, 'One. And 2 more on the System page.');
  // Nothing, or something that isn't a report.
  for (const x of [null, {}, { warnings: 'no' }, { warnings: [null, { id: 'x' }] }]) tellDisks(x);
  assert.equal(told.length, 4);
});

test('Notifications: on the System page the warnings are on screen, so the bell stays quiet', () => {
  const { tellDisks, told, saved } = app('system');
  tellDisks({ warnings: [warn('space:/', 'space', 'S1')] });
  assert.equal(told.length, 0);
  assert.deepEqual(plain(saved['notify:u1:diskSeen']), ['space:/@S1'], 'and counted as told');
});

// ---------- nginx ----------

const NGINX = ['/usr/sbin/nginx', '/usr/bin/nginx'].find(f => fs.existsSync(f));
const CONF = fs.readFileSync(path.join(root, 'nginx.conf'), 'utf8');

test('nginx.conf serves disks.json with the other admin reports', () => {
  const loc = CONF.split('\n').find(l => /location ~ \^\/status\/\(updates/.test(l));
  assert.ok(loc, 'the admin reports location');
  assert.match(loc, /\|disks\\\.json\)\$/);
  const block = CONF.slice(CONF.indexOf(loc), CONF.indexOf('}', CONF.indexOf('auth_request', CONF.indexOf(loc))) + 400);
  // At home for admins; from outside only for a super admin who signed in again (the gate decides).
  assert.doesNotMatch(block, /return 404;/);
  assert.match(block, /auth_request \/_admin_gate;/);
  assert.match(block, /alias \/var\/lib\/wapa-box\/\$1;/);
});

// The site as install.sh writes it (Jellyseerr and downloads off), with Jellyfin at a stand-in
// and the reports in dir. home=false: this machine doesn't count as home either.
function site({ port, dir, jf, home }) {
  let s = CONF.split('\n').filter(l => !l.includes('#@SEERR ') && !l.includes('#@TR ')).join('\n')
    .replace(/@PORT@/g, String(port)).replace(/@ROOT@/g, dir)
    .replaceAll('http://127.0.0.1:8096/', `http://127.0.0.1:${jf}/`)
    .replaceAll('http://unix:/run/wapa-box-auth/auth.sock:', `http://127.0.0.1:${jf}`)
    .replace('alias /var/lib/wapa-box/$1;', `alias ${dir}/$1;`);
  if (!home) s = s.replace('127.0.0.0/8 1;', '127.0.0.0/8 0;');
  return s;
}
function nginxConf(dir, siteText) {
  fs.writeFileSync(path.join(dir, 'site.conf'), siteText);
  const temp = ['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(k => `${k}_temp_path ${path.join(dir, k)};`).join(' ');
  fs.writeFileSync(path.join(dir, 'nginx.conf'), `${process.getuid?.() === 0 ? 'user root root;' : ''}
pid ${dir}/nginx.pid;
error_log ${dir}/error.log;
events { worker_connections 64; }
http { access_log off; ${temp} include ${dir}/site.conf; }
`);
  return path.join(dir, 'nginx.conf');
}

test('nginx: /status/disks.json for admins at home, from outside only for a super admin signed in again', { skip: !NGINX && 'nginx is not installed' }, async () => {
  // The sign-in service's /auth/admin-gate: at home 204 for an admin; from outside (no X-Real-IP
  // at home) only for "open", a super admin who signed in again. 401 without a sign-in.
  let away = false;
  const jf = http.createServer((req, res) => {
    const token = /Token="(\w+)"/.exec(req.headers.authorization || '')?.[1];
    if (req.url !== '/auth/admin-gate') return res.writeHead(404).end();
    res.writeHead(!token ? 401 : (away ? token === 'open' : ['admin', 'open'].includes(token)) ? 204 : 403).end();
  });
  await new Promise(r => jf.listen(0, '127.0.0.1', r));
  const get = (port, token) => new Promise((resolve, reject) => {
    const headers = token ? { Authorization: `MediaBrowser Client="wapa-box", Token="${token}"` } : {};
    http.get({ host: '127.0.0.1', port, path: '/status/disks.json', headers }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body }));
    }).on('error', reject);
  });
  try {
    for (const home of [true, false]) {
      away = !home;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-disks-ngx-'));
      fs.chmodSync(dir, 0o755);
      fs.writeFileSync(path.join(dir, 'disks.json'), JSON.stringify({ checked: 'now', filesystems: [], disks: [], warnings: [] }));
      fs.chmodSync(path.join(dir, 'disks.json'), 0o644);
      const port = await freePort();
      const conf = nginxConf(dir, site({ port, dir, jf: jf.address().port, home }));
      const t = spawnSync(NGINX, ['-t', '-q', '-c', conf], { encoding: 'utf8' });
      assert.equal(t.status, 0, t.stderr);
      const ngx = spawn(NGINX, ['-c', conf, '-g', 'daemon off;'], { stdio: 'ignore' });
      try {
        for (let i = 0; i < 50; i++) {
          if (await get(port).then(() => true, () => false)) break;
          await new Promise(r => setTimeout(r, 100));
        }
        if (home) {
          const ok = await get(port, 'admin');
          assert.equal(ok.status, 200);
          assert.match(ok.type, /application\/json/);
          assert.equal(JSON.parse(ok.body).checked, 'now');
          assert.equal((await get(port, 'user')).status, 403, 'not an admin');
          assert.equal((await get(port)).status, 401, 'not signed in');
        } else {
          assert.equal((await get(port, 'admin')).status, 403, 'an admin away from home, not signed in again');
          assert.equal((await get(port)).status, 401);
          assert.equal((await get(port, 'open')).status, 200, 'a super admin who signed in again');
        }
      } finally {
        ngx.kill('SIGQUIT');
        await new Promise(r => ngx.on('close', r));
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  } finally {
    jf.close();
  }
});
