// The TV screen with more than one screen (kiosk.sh): wapa-box on the screen plugged in last, each
// screen sized for itself, a portrait built-in panel turned, and the sound following a TV. wlr-randr
// and pactl are stand-ins that note what they were asked.
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const onPath = t => (process.env.PATH || '').split(':').some(d => d && fs.existsSync(path.join(d, t)));
const skip = !(process.platform === 'linux' && fs.existsSync('/bin/bash') && onPath('jq')) && 'needs bash and jq on Linux';
const read = f => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');

const output = (name, w, h, extra = {}) => ({
  name, enabled: true, transform: 'normal', scale: 1,
  modes: [{ width: w, height: h, refresh: 60, preferred: true, current: true }], ...extra,
});

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wapa-kiosk-'));
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'log');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'wlr-randr'), `#!/bin/bash
if [[ \${1:-} == --json ]]; then cat "$FX/screens.json"; exit; fi
echo "wlr-randr $*" >> "$STUB_LOG"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'pactl'), `#!/bin/bash
if [[ "$*" == "list short sinks" ]]; then cat "$FX/sinks" 2>/dev/null; exit; fi
echo "pactl $*" >> "$STUB_LOG"
`, { mode: 0o755 });
  const conf = path.join(dir, 'wapa-box.conf');
  fs.writeFileSync(conf, 'PORT=8080\n');
  const sb = {
    dir, conf,
    screens: list => fs.writeFileSync(path.join(dir, 'screens.json'), JSON.stringify(list)),
    sinks: names => fs.writeFileSync(path.join(dir, 'sinks'), names.map((n, i) => `${i + 40}\t${n}\tPipeWire\ts32le 2ch 48000Hz\tSUSPENDED\n`).join('')),
    log: () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } },
    clear: () => fs.rmSync(log, { force: true }),
    once: () => new Promise(resolve => {
      const p = spawn('bash', [path.join(root, 'kiosk.sh'), '--screens-once'], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FX: dir, STUB_LOG: log, WAPA_CONF: conf, WAPA_KIOSK_SOUND: path.join(dir, 'sound') },
      });
      let out = '';
      p.stdout.on('data', d => { out += d; });
      p.stderr.on('data', d => { out += d; });
      p.on('close', code => resolve({ code, out }));
    }),
  };
  sb.sinks(['alsa_output.pci-0000_04_00.6.analog-stereo', 'alsa_output.pci-0000_04_00.1.hdmi-stereo']);
  return sb;
}

test('the Legion Go alone: its portrait panel turned to lie across and sized by its long side', { skip }, async () => {
  const sb = sandbox();
  sb.screens([output('eDP-1', 1600, 2560)]);
  const r = await sb.once();
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(sb.log(), [
    'wlr-randr --output eDP-1 --transform 90 --scale 2',
    'pactl set-default-sink alsa_output.pci-0000_04_00.6.analog-stereo',
  ]);
  // Already right: nothing asked again, the sound left as it is.
  sb.clear();
  sb.screens([output('eDP-1', 1600, 2560, { transform: '90', scale: 2 })]);
  await sb.once();
  assert.deepEqual(sb.log(), []);
});

test('a TV plugged in: sized for it, and the sound moves to HDMI; unplugged, back to the speakers', { skip }, async () => {
  const sb = sandbox();
  sb.screens([output('eDP-1', 1600, 2560, { transform: '90', scale: 2 })]);
  await sb.once();
  sb.clear();
  sb.screens([output('eDP-1', 1600, 2560, { transform: '90', scale: 2, enabled: false }), output('HDMI-A-1', 3840, 2160)]);
  await sb.once();
  assert.deepEqual(sb.log(), [
    'wlr-randr --output HDMI-A-1 --transform normal --scale 3',
    'pactl set-default-sink alsa_output.pci-0000_04_00.1.hdmi-stereo',
  ]);
  sb.clear();
  sb.screens([output('eDP-1', 1600, 2560, { transform: '90', scale: 2 })]);
  await sb.once();
  assert.deepEqual(sb.log(), ['pactl set-default-sink alsa_output.pci-0000_04_00.6.analog-stereo']);
});

test("a TV whose sound isn't there yet: tried again on the next look", { skip }, async () => {
  const sb = sandbox();
  sb.sinks(['alsa_output.pci-0000_04_00.6.analog-stereo']);
  sb.screens([output('HDMI-A-1', 1920, 1080, { scale: 1.5 })]);
  await sb.once();
  assert.deepEqual(sb.log(), []);
  sb.sinks(['alsa_output.pci-0000_04_00.6.analog-stereo', 'alsa_output.pci-0000_04_00.1.hdmi-stereo']);
  await sb.once();
  assert.deepEqual(sb.log(), ['pactl set-default-sink alsa_output.pci-0000_04_00.1.hdmi-stereo']);
});

test('KIOSK_SCALE and KIOSK_ROTATE in wapa-box.conf win', { skip }, async () => {
  const sb = sandbox();
  fs.appendFileSync(sb.conf, 'KIOSK_SCALE=1.25\nKIOSK_ROTATE=270\n');
  sb.screens([output('eDP-1', 1600, 2560), output('DP-2', 1920, 1080)]);
  await sb.once();
  assert.deepEqual(sb.log().filter(l => l.startsWith('wlr-randr')), [
    'wlr-randr --output eDP-1 --transform 270 --scale 1.25',
    'wlr-randr --output DP-2 --transform normal --scale 1.25',
  ]);
});

test('kiosk.sh: cage puts wapa-box on the screen plugged in last; the watcher runs beside the browser', () => {
  const k = read('kiosk.sh');
  assert.match(k, /^ {2}cage -s -m last -- "\$0" --in-cage chromium /m);
  assert.match(k, /\( while :; do screens_once; sleep 2; done \) &\n {2}watcher=\$!/);
  assert.match(k, /^ {2}kill "\$watcher" 2>\/dev\/null$/m);
  // Without wlr-randr: the old single size for the browser.
  assert.match(k, /size_flag=\(--force-device-scale-factor="\$scale"\)/);
  assert.match(read('install.sh'), /PACKAGES\+=\(greetd cage chromium [^)]*\bwlr-randr libpulse\b/);
});
