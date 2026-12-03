#!/usr/bin/env python3
# Tests for the USB installer (installer/): installer.py's checks of the page's answers, the
# first-boot answers it writes (one password for everything), its server in pretend mode (only
# from this computer, a whole pretend install), first boot's progress from setup-tui.sh's log;
# arch-install.sh with stand-in disk tools (the USB stick refused, the password never on a command
# line, first boot set up); firstboot.sh (sudo only for the run, Try again, the answers deleted);
# and setup-tui.sh --unattended with stand-in install.sh and setup.sh.
#   python3 -I tests/installer_test.py
import http.server
import importlib.util
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

sys.dont_write_bytecode = True
ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
os.environ['WAPA_FAKE'] = '1'
os.environ['WAPA_FAKE_STEP'] = '0.01'
os.environ['WAPA_INSTALL_LOG'] = os.path.join(tempfile.mkdtemp(), 'install.log')
spec = importlib.util.spec_from_file_location('installer', os.path.join(ROOT, 'installer', 'installer.py'))
I = importlib.util.module_from_spec(spec)
spec.loader.exec_module(I)

LINUX = sys.platform.startswith('linux') and shutil.which('bash') and shutil.which('git')
PW = 'correct horse battery'
TOKEN = 'cfTokenABCdef0123456789_-xyzXYZ0123456789'
CONF = '[Interface]' + chr(10) + 'PrivateKey = k' + chr(10) + '[Peer]' + chr(10) + 'PublicKey = p' + chr(10)
OUTSIDE = {'domain': 'Example.com', 'name': 'wapa.example.com', 'token': TOKEN, 'email': ''}
GOOD = {'disk': '/dev/nvme0n1', 'confirm': 'erase', 'admin': 'sam', 'hostname': 'wapa-box', 'tz': 'Europe/Berlin',
        'password': PW, 'osPassword': '', 'picks': ['seerr', 'transmission']}


class Answers(unittest.TestCase):
    def check(self, **change):
        return I.check_answers({**GOOD, **change}, I.disks(), set(I.zones()))

    def test_good_answers_pass_and_keep_the_choices_in_order(self):
        clean, problem = self.check(picks=['transmission', 'seerr'])
        self.assertEqual(problem, '')
        self.assertEqual(clean['picks'], ['seerr', 'transmission'])

    def test_each_bad_answer_is_refused_with_its_reason(self):
        for change, words in [({'disk': '/dev/sdz'}, 'disk'), ({'confirm': ''}, 'erased'), ({'admin': 'Sam'}, 'lowercase'),
                              ({'admin': 'root'}, 'lowercase'), ({'admin': 'a b'}, 'lowercase'), ({'hostname': 'my box'}, "server's name"),
                              ({'tz': 'Mars/Base'}, 'time zone'), ({'tz': '../etc'}, 'time zone'), ({'password': 'short'}, '12'),
                              ({'password': 'aaaaaaaaaaaaaa'}, 'repeats'), ({'password': 'line\nbreak here!'}, 'line breaks'),
                              ({'osPassword': 'short'}, 'second password'), ({'picks': ['plex']}, 'choices'), ({'picks': 'seerr'}, 'choices'),
                              ({'picks': ['minecraft']}, 'EULA'), ({'picks': ['minecraft'], 'mcEula': 'yes'}, 'EULA')]:
            clean, problem = self.check(**change)
            self.assertIsNone(clean, change)
            self.assertIn(words, problem, change)

    def test_first_boot_answers_use_one_password_for_everything(self):
        clean, _ = self.check(picks=['seerr', 'shoko'])
        text = I.answers_text(clean)
        lines = dict(line.split('=', 1) for line in text.splitlines())
        self.assertEqual(lines['PICKS'], 'seerr shoko headless lockdown firewall kiosk')
        self.assertEqual(lines['ADMIN'], 'sam')
        self.assertEqual(lines['SERVER_NAME'], 'wapa-box')
        self.assertEqual(lines['ADMIN_PW'], PW)
        self.assertEqual(lines['SHOKO_USER'], 'sam')
        self.assertEqual(lines['SHOKO_PW'], PW)
        clean, _ = self.check(picks=[])
        lines = dict(line.split('=', 1) for line in I.answers_text(clean).splitlines())
        self.assertEqual((lines['SHOKO_USER'], lines['SHOKO_PW']), ('', ''), 'no Shoko, no Shoko password')
        self.assertEqual(lines['MC_EULA'], '2')

    def test_games_and_minecraft_only_when_switched_on_and_minecraft_with_its_eula(self):
        clean, problem = self.check(picks=['minecraft', 'games'], mcEula=True)
        self.assertEqual(problem, '')
        self.assertEqual(clean['picks'], ['games', 'minecraft'])
        lines = dict(line.split('=', 1) for line in I.answers_text(clean).splitlines())
        self.assertEqual(lines['PICKS'], 'games minecraft headless lockdown firewall kiosk')
        self.assertEqual(lines['MC_EULA'], '1')
        clean, _ = self.check(picks=['games'], mcEula=True)
        self.assertFalse(clean['mcEula'], 'the EULA counts only with Minecraft')


    def test_the_extras_accounts_vpn_and_away_from_home_reach_first_boot(self):
        clean, problem = self.check(picks=['shoko', 'transmission'], anidbUser='sam_a', anidbPassword='ani pw', subsUser='sam.s',
                                    subsPassword='subs pw', vpnConf=CONF, outside=OUTSIDE)
        self.assertEqual(problem, '')
        lines = dict(line.split('=', 1) for line in I.answers_text(clean).splitlines())
        self.assertEqual(lines['PICKS'], 'transmission shoko vpn https ddns headless lockdown firewall kiosk')
        self.assertEqual((lines['ANIDB_USER'], lines['ANIDB_PW']), ('sam_a', 'ani pw'))
        self.assertEqual((lines['OS_USER'], lines['OS_PW']), ('sam.s', 'subs pw'))
        self.assertEqual((lines['DOMAIN'], lines['HTTPS_NAME'], lines['CF_TOKEN']), ('example.com', 'wapa.example.com', TOKEN))
        self.assertNotIn('VPN_FILE', lines, 'first boot names the file')
        self.assertEqual(clean['vpnConf'], CONF)
        # Without their part, the extras are dropped; and all of them may be left out.
        clean, problem = self.check(picks=['seerr'], anidbUser='sam_a', anidbPassword='x', vpnConf=CONF)
        self.assertEqual(problem, '')
        self.assertEqual((clean['anidbUser'], clean['vpnConf'], clean['outside']), ('', '', None))
        lines = dict(line.split('=', 1) for line in I.answers_text(clean).splitlines())
        self.assertEqual((lines['ANIDB_USER'], lines['OS_USER'], lines['DOMAIN'], lines['CF_TOKEN']), ('', '', '', ''))
        self.assertEqual(lines['PICKS'], 'seerr headless lockdown firewall kiosk')

    def test_bad_extras_are_refused_with_their_reason(self):
        for change, words in [({'picks': ['shoko'], 'anidbUser': 'sam a', 'anidbPassword': 'x'}, 'AniDB username'),
                              ({'picks': ['shoko'], 'anidbUser': 'sam'}, 'AniDB password too'),
                              ({'subsUser': 'sam', 'subsPassword': 'a' + chr(10)}, 'line breaks'),
                              ({'picks': ['transmission'], 'vpnConf': 'hello'}, 'WireGuard'),
                              ({'outside': {**OUTSIDE, 'domain': 'https://x'}}, 'Your domain'),
                              ({'outside': {**OUTSIDE, 'name': 'a.b.example.com'}}, 'one word'),
                              ({'outside': {**OUTSIDE, 'name': 'other.org'}}, 'one word'),
                              ({'outside': {**OUTSIDE, 'token': 'short'}}, 'token'),
                              ({'outside': {**OUTSIDE, 'email': 'nope'}}, 'email')]:
            clean, problem = self.check(**change)
            self.assertIsNone(clean, change)
            self.assertIn(words, problem, change)


class FakeCloudflare(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        ok = self.headers.get('Authorization') == f'Bearer {TOKEN}'
        if self.path == '/user/tokens/verify':
            body = {'success': ok, 'result': {'status': 'active'} if ok else None}
        elif self.path.startswith('/zones?'):
            body = {'success': ok, 'result': [{'id': 'z1', 'name': 'example.com'}] if ok else []}
        elif self.path.startswith('/zones/z1/dns_records'):
            body = {'success': ok, 'result': []}
        else:
            body = {'success': False}
        data = json.dumps(body).encode()
        self.send_response(200 if body['success'] else 403)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(data)


class Cloudflare(unittest.TestCase):
    def test_the_token_is_checked_with_cloudflare_before_going_on(self):
        srv = http.server.HTTPServer(('127.0.0.1', 0), FakeCloudflare)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        old = I.FAKE, I.CF_API
        I.FAKE, I.CF_API = False, f'http://127.0.0.1:{srv.server_address[1]}'
        try:
            self.assertEqual(I.cloudflare_check('example.com', TOKEN), '')
            self.assertIn('wrong or expired', I.cloudflare_check('example.com', 'x' * 40))
            self.assertIn("can't see other.org", I.cloudflare_check('other.org', TOKEN))
            self.assertIn('Your domain', I.cloudflare_check('not a domain', TOKEN))
        finally:
            I.FAKE, I.CF_API = old
            srv.shutdown()


class TokenFile(unittest.TestCase):
    def test_the_token_is_read_from_a_text_file(self):
        self.assertEqual(I.token_in(TOKEN + chr(10)), TOKEN)
        self.assertEqual(I.token_in('My Cloudflare token: ' + TOKEN + chr(10) + 'made 3 December' + chr(10)), TOKEN)
        self.assertEqual(I.token_in('dns_cloudflare_api_token = ' + TOKEN), TOKEN)
        self.assertIsNone(I.token_in('shopping list: milk, eggs'), 'no token')
        self.assertIsNone(I.token_in(TOKEN + chr(10) + TOKEN[::-1]), 'two to choose from: none')

    def test_found_on_a_stick_and_erased_only_after_cloudflare_takes_it(self):
        stick = tempfile.mkdtemp()
        os.makedirs(os.path.join(stick, 'notes'))
        token_file = os.path.join(stick, 'notes', 'cloudflare.txt')
        with open(token_file, 'w') as f:
            f.write(TOKEN + chr(10))
        with open(os.path.join(stick, 'readme.txt'), 'w') as f:
            f.write('nothing here' + chr(10))
        srv = http.server.HTTPServer(('127.0.0.1', 0), FakeCloudflare)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        old = I.FAKE, I.sticks, I.CF_API
        I.FAKE, I.sticks, I.CF_API = False, lambda: [('/dev/sdz1', stick, 'USB stick (Test)')], f'http://127.0.0.1:{srv.server_address[1]}'
        try:
            files = I.token_files()
            self.assertEqual([(f['name'], f['token'], f['where']) for f in files], [('cloudflare.txt', TOKEN, 'USB stick (Test)')])
            self.assertFalse(I.erase_token_file('f9'), 'only a file the page was shown')
            self.assertTrue(os.path.exists(token_file))
            self.assertTrue(I.erase_token_file(files[0]['id']))
            self.assertFalse(os.path.exists(token_file), 'erased')
            self.assertTrue(os.path.exists(os.path.join(stick, 'readme.txt')), 'nothing else touched')
            self.assertFalse(I.erase_token_file(files[0]['id']), 'once')
        finally:
            I.FAKE, I.sticks, I.CF_API = old
            srv.shutdown()


class Server(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = I.ThreadingHTTPServer(('127.0.0.1', 0), I.Handler)
        cls.srv.firstboot = False
        cls.base = f'http://127.0.0.1:{cls.srv.server_address[1]}'
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def req(self, path, body=None, headers=None):
        data = None if body is None else json.dumps(body).encode()
        r = urllib.request.Request(self.base + path, data=data, headers={'Content-Type': 'application/json', **(headers or {})})
        try:
            with urllib.request.urlopen(r, timeout=10) as res:
                return res.status, json.loads(res.read() or b'{}') if 'json' in res.headers.get('Content-Type', '') else res.read()
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b'{}')

    def test_only_from_this_computer(self):
        self.assertEqual(self.req('/api/state', headers={'Host': 'evil.example'})[0], 403)
        self.assertEqual(self.req('/api/install', GOOD, headers={'Origin': 'http://evil.example'})[0], 403)

    def test_the_page_and_its_shared_files_but_nothing_else(self):
        code, body = self.req('/')
        self.assertEqual(code, 200)
        self.assertIn(b'installer.js', body)
        self.assertEqual(self.req('/web/js/osk.js')[0], 200)
        self.assertEqual(self.req('/web/../installer/installer.py')[0], 404)
        self.assertEqual(self.req('/installer/../../wifi.sh')[0], 404)
        self.assertEqual(self.req('/api/firstboot')[0], 200)

    def test_state_wifi_and_a_whole_pretend_install(self):
        code, s = self.req('/api/state')
        self.assertEqual(code, 200)
        self.assertEqual([d['path'] for d in s['disks']], ['/dev/nvme0n1', '/dev/sda'])
        self.assertIn('Europe/Berlin', s['zones'])
        self.assertEqual(self.req('/api/wifi/join', {'ssid': 'Home-5G', 'password': 'short'})[0], 400)
        self.assertEqual(self.req('/api/wifi/join', {'ssid': 'Home-5G', 'password': 'wrongpassword'})[0], 400)
        self.assertEqual(self.req('/api/wifi/join', {'ssid': 'Home-5G', 'password': 'right password'})[0], 200)
        self.assertTrue(self.req('/api/state')[1]['online'])
        self.assertEqual(self.req('/api/reboot', {})[0], 409, 'not before the install is done')
        code, r = self.req('/api/install', {**GOOD, 'confirm': 'no'})
        self.assertEqual((code, 'erased' in r['error']), (400, True))
        self.assertEqual(self.req('/api/install', GOOD)[0], 200)
        self.assertEqual(self.req('/api/install', GOOD)[0], 409, 'once')
        for _ in range(200):
            p = self.req('/api/progress')[1]
            if p['done']:
                break
            time.sleep(0.02)
        self.assertTrue(p['done'])
        self.assertEqual((p['step'], p['total']), (6, 6))
        self.assertEqual(self.req('/api/reboot', {})[0], 200)

    def test_cloudflare_check_and_usb_sticks_in_pretend_mode(self):
        self.assertEqual(self.req('/api/cloudflare', {'domain': 'example.com', 'token': TOKEN})[0], 200)
        code, r = self.req('/api/cloudflare', {'domain': 'example.com', 'token': 'bad' + TOKEN})
        self.assertEqual((code, 'wrong' in r['error']), (400, True))
        code, r = self.req('/api/tokenfiles', {})
        self.assertEqual((code, r['files'][0]['name']), (200, 'cloudflare.txt'))
        code, r = self.req('/api/cloudflare', {'domain': 'example.com', 'token': r['files'][0]['token'], 'file': r['files'][0]['id']})
        self.assertEqual((code, r['erased']), (200, True))
        code, r = self.req('/api/vpnfiles', {})
        self.assertEqual(code, 200)
        self.assertIn('[Peer]', r['files'][0]['text'])


class FirstBootLog(unittest.TestCase):
    def test_parts_from_setup_tuis_log(self):
        d = tempfile.mkdtemp()
        log = os.path.join(d, 'log')
        run = os.path.join(d, 'run')
        os.makedirs(run)
        with open(log, 'w') as f:
            f.write('\x1b[1;31m::\x1b[0m Setting up wapa-box with the answers in /tmp/x/answers\n'
                    '\x1b[1;31m::\x1b[0m Install (install.sh: packages and services; the AUR builds take a while)\n'
                    'lots of pacman output\n'
                    '+ typescript 5.4.5\n'
                    '\x1b[1;31m+\x1b[0m Jellyfin is running\n'
                    '\x1b[1;31m+\x1b[0m Install (install.sh: packages and services; the AUR builds take a while)\n'
                    '\x1b[1;31m..\x1b[0m Jellyfin: first run and sign-in\n'
                    '\x1b[1;31m+\x1b[0m Jellyfin: first run and sign-in\n'
                    '\x1b[1;31m..\x1b[0m Media folders\n'
                    '\n\x1b[1;31mx Media folders stopped.\x1b[0m The end of its log:\n')
        with open(os.path.join(run, 'state'), 'w') as f:
            f.write('failed\n')
        old = I.FB_LOG, I.FB_RUN
        I.FB_LOG, I.FB_RUN = I.Path(log), I.Path(run)
        try:
            s = I.firstboot_state()
        finally:
            I.FB_LOG, I.FB_RUN = old
        self.assertEqual(s['state'], 'failed')
        self.assertEqual([(p['title'][:12], p['status']) for p in s['parts']],
                         [('Install (ins', 'done'), ('Jellyfin: fi', 'done'), ('Media folder', 'failed')])
        self.assertTrue(s['tail'])

    def test_done_tells_the_addresses_and_whether_the_router_has_a_part(self):
        d = tempfile.mkdtemp()
        with open(os.path.join(d, 'state'), 'w') as f:
            f.write('done\n')
        with open(os.path.join(d, 'conf'), 'w') as f:
            f.write('PORT=8080\nHTTPS=on\nHTTPS_NAME=wapa.example.com\nDDNS=on\n')
        old = I.FB_RUN, I.CONF, I.FB_LOG
        I.FB_RUN, I.CONF, I.FB_LOG = I.Path(d), I.Path(os.path.join(d, 'conf')), I.Path(os.path.join(d, 'none'))
        try:
            f = I.firstboot_state()['finish']
        finally:
            I.FB_RUN, I.CONF, I.FB_LOG = old
        self.assertEqual((f['https'], f['name'], f['outside'], f['port'], f['lan']), (True, 'wapa.example.com', True, '8080', '192.168.1.50'))


def stub(bin_dir, name, body):
    path = os.path.join(bin_dir, name)
    with open(path, 'w') as f:
        f.write('#!/bin/bash\n' + body + '\n')
    os.chmod(path, 0o755)


@unittest.skipUnless(LINUX, 'needs bash and git on Linux')
class ArchInstall(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.bin = os.path.join(self.d, 'bin')
        self.root = os.path.join(self.d, 'mnt')
        self.log = os.path.join(self.d, 'calls')
        self.nm = os.path.join(self.d, 'nm')
        os.makedirs(self.bin)
        os.makedirs(self.root)
        os.makedirs(self.nm)
        with open(os.path.join(self.nm, 'wapa-box-486f6d65.nmconnection'), 'w') as f:
            f.write('[wifi-security]\npsk=wifi secret\n')
        log = 'printf "%s\\n" "$(basename "$0") $*" >> "$CALLS"'
        for name in ['wipefs', 'sgdisk', 'partprobe', 'mkfs.fat', 'mkfs.ext4', 'mount', 'umount', 'timedatectl', 'pacman', 'sleep', 'sync']:
            stub(self.bin, name, log)
        stub(self.bin, 'lsblk', log + '\ncase "$*" in "-dno TYPE "*) echo disk ;; "-no PKNAME /dev/sdb1") echo sdb ;; esac')
        stub(self.bin, 'findmnt', log + '\necho /dev/sdb1')
        stub(self.bin, 'pacstrap', log + '\nmkdir -p "$2/etc"')
        stub(self.bin, 'genfstab', log + '\necho "UUID=x / ext4 rw 0 1"')
        # arch-chroot: notes its arguments, and what came on its input (the setup script, chpasswd's line).
        stub(self.bin, 'arch-chroot', log + '\nif [[ ! -t 0 ]]; then cat >> "$CALLS.stdin"; fi')
        # A small wapa-box checkout to copy.
        self.src = os.path.join(self.d, 'src')
        os.makedirs(os.path.join(self.src, 'installer'))
        with open(os.path.join(self.src, 'README.md'), 'w') as f:
            f.write('wapa-box\n')
        for args in (['init', '-q'], ['add', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x']):
            subprocess.run(['git', '-C', self.src, *args], check=True, capture_output=True)
        self.answers = os.path.join(self.d, 'answers')
        with open(self.answers, 'w') as f:
            f.write(f'ADMIN=sam\nADMIN_PW={PW}\n')

    def run_it(self, disk, pw=PW, firstboot=True, update_from=None):
        # Never GitHub from the tests: a place with nothing there, unless a test gives one.
        env = dict(os.environ, PATH=f'{self.bin}:{os.environ["PATH"]}', CALLS=self.log, WAPA_ROOT=self.root, WAPA_DISK=disk,
                   USERNAME='sam', WAPA_HOSTNAME='wapa-box', TZ='Europe/Berlin', WAPA_SRC=self.src, WAPA_NM_DIR=self.nm,
                   WAPA_FIRSTBOOT=self.answers if firstboot else '',
                   WAPA_UPDATE_FROM=update_from or os.path.join(self.d, 'no-such-repo'))
        return subprocess.run(['bash', os.path.join(ROOT, 'installer', 'arch-install.sh')], input=pw + '\n', env=env,
                              capture_output=True, text=True, timeout=60)

    def calls(self):
        with open(self.log) as f:
            return f.read()

    def test_the_usb_stick_and_bad_input_are_refused_before_anything_is_touched(self):
        r = self.run_it('/dev/sdb')
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('USB stick', r.stderr)
        self.assertNotIn('wipefs', self.calls())
        r = self.run_it('/dev/nvme0n1', pw='short')
        self.assertIn('at least 8', r.stderr)
        self.assertNotIn('wipefs', self.calls())

    def test_an_install_erases_the_disk_and_leaves_first_boot_ready(self):
        r = self.run_it('/dev/nvme0n1')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual([line[:8] for line in r.stdout.splitlines() if line.startswith('>> [')],
                         [f'>> [{n}/6]' for n in range(1, 7)])
        calls = self.calls()
        self.assertIn('wipefs -af /dev/nvme0n1', calls)
        self.assertIn('mkfs.fat -F32 -n EFI /dev/nvme0n1p1', calls)
        self.assertIn('mkfs.ext4 -F -L root /dev/nvme0n1p2', calls)
        self.assertIn('mount --mkdir -o fmask=0077,dmask=0077 /dev/nvme0n1p1', calls, 'the EFI partition is root-only')
        self.assertIn('gpgconf --homedir /etc/pacman.d/gnupg --kill all', calls, "pacstrap's gpg-agent stopped before the unmount")
        self.assertRegex(calls, r'pacstrap -K \S+ base linux linux-firmware amd-ucode intel-ucode .*greetd cage chromium')
        self.assertNotIn(PW, calls, 'the password is never on a command line')
        with open(self.log + '.stdin') as f:
            stdin = f.read()
        self.assertIn(f'sam:{PW}\n', stdin, 'it reaches chpasswd on its input')
        self.assertIn('initrd  /amd-ucode.img', stdin)
        self.assertIn('useradd -m -G wheel -s /bin/bash "sam"', stdin)
        # The Wi-Fi, root's only.
        wifi = os.path.join(self.root, 'etc/NetworkManager/system-connections/wapa-box-486f6d65.nmconnection')
        self.assertEqual(stat.S_IMODE(os.stat(wifi).st_mode), 0o600)
        # wapa-box, a clone that updates from GitHub.
        clone = os.path.join(self.root, 'home/sam/wapabox')
        self.assertTrue(os.path.isfile(os.path.join(clone, 'README.md')))
        origin = subprocess.run(['git', '-C', clone, 'remote', 'get-url', 'origin'], capture_output=True, text=True).stdout.strip()
        self.assertEqual(origin, 'https://github.com/meryl-beep/wapa-box.git')
        # First boot: the answers (root's only), its service, and its screen.
        ans = os.path.join(self.root, 'var/lib/wapa-box/firstboot/answers')
        self.assertEqual(stat.S_IMODE(os.stat(ans).st_mode), 0o600)
        with open(ans) as f:
            self.assertIn(f'ADMIN_PW={PW}', f.read())
        with open(os.path.join(self.root, 'etc/systemd/system/wapa-box-firstboot.service')) as f:
            unit = f.read()
        self.assertIn('ExecStart=/bin/bash /home/sam/wapabox/installer/firstboot.sh', unit)
        self.assertIn('ConditionPathExists=/var/lib/wapa-box/firstboot/answers', unit)
        with open(os.path.join(self.root, 'etc/greetd/config.toml')) as f:
            greetd = f.read()
        self.assertIn('user = "sam"', greetd)
        self.assertIn('installer/screen.sh http://127.0.0.1:8090/', greetd)
        self.assertIn('enable wapa-box-firstboot.service greetd.service', calls)

    def test_a_busy_disk_at_the_end_is_still_a_finished_install(self):
        # umount fails while the disk is busy, except lazily (-l), as on the first real try.
        stub(self.bin, 'umount', 'printf "%s\n" "umount $*" >> "$CALLS"; [[ " $* " == *" -l "* ]]')
        r = self.run_it('/dev/nvme0n1')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('>> Done', r.stdout)
        self.assertIn('umount -R -l', self.calls())

    def test_the_newest_wapa_box_is_fetched_when_there_is_one_else_the_sticks(self):
        git = lambda d, *a: subprocess.run(['git', '-C', d, *a], check=True, capture_output=True, text=True).stdout.strip()
        r = self.run_it('/dev/nvme0n1')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('wapa-box as on the stick', r.stdout)
        # GitHub has a newer main: the disk gets that, still pointed at GitHub.
        up = os.path.join(self.d, 'upstream')
        subprocess.run(['git', 'clone', '-q', self.src, up], check=True)
        git(up, 'checkout', '-q', '-B', 'main')
        with open(os.path.join(up, 'NEW'), 'w') as f:
            f.write('newer
')
        git(up, 'add', 'NEW')
        git(up, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'newer')
        shutil.rmtree(self.root)
        os.makedirs(self.root)
        r = self.run_it('/dev/nvme0n1', update_from=up)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn('Updated to the newest wapa-box', r.stdout)
        box = os.path.join(self.root, 'home', 'sam', 'wapabox')
        self.assertEqual(git(box, 'rev-parse', 'HEAD'), git(up, 'rev-parse', 'HEAD'))
        self.assertEqual(git(box, 'remote', 'get-url', 'origin'), 'https://github.com/meryl-beep/wapa-box.git')

    def test_without_first_boot_answers_nothing_is_set_up_to_run(self):
        r = self.run_it('/dev/sda', firstboot=False)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('mkfs.fat -F32 -n EFI /dev/sda1', self.calls())
        self.assertFalse(os.path.exists(os.path.join(self.root, 'etc/systemd/system/wapa-box-firstboot.service')))


@unittest.skipUnless(LINUX, 'needs bash on Linux')
class FirstBoot(unittest.TestCase):
    def test_runs_setup_with_sudo_for_the_run_only_tries_again_and_deletes_the_answers(self):
        d = tempfile.mkdtemp()
        b = os.path.join(d, 'bin')
        fb = os.path.join(d, 'fb')
        run = os.path.join(d, 'run')
        home = os.path.join(d, 'home')
        for x in (b, fb, home):
            os.makedirs(x)
        with open(os.path.join(fb, 'answers'), 'w') as f:
            f.write(f'ADMIN=sam\nADMIN_PW={PW}\n')
        with open(os.path.join(fb, 'vpn.conf'), 'w') as f:
            f.write(CONF)
        calls = os.path.join(d, 'calls')
        sudoers = os.path.join(d, 'sudoers')
        stub(b, 'runuser', 'shift 3; exec "$@"')
        stub(b, 'install', 'eval "dst=\\${$#}"; eval "src=\\${$(($# - 1))}"; cp -- "$src" "$dst"')
        stub(b, 'nmcli', 'echo full')
        stub(b, 'python3', 'sleep 30')
        stub(b, 'systemctl', f'echo "systemctl $*" >> {calls}')
        stub(b, 'sleep', 'exit 0')
        # setup-tui.sh: fails the first time, works the second; notes what it saw.
        tui = os.path.join(d, 'setup-tui.sh')
        with open(tui, 'w') as f:
            f.write(f'''n=$(cat {d}/n 2>/dev/null || echo 0); echo $((n + 1)) > {d}/n
vpn=$(sed -n 's/^VPN_FILE=//p' "$2")
echo "tui $* | sudoers: $(cat {sudoers} 2>/dev/null) | answers: $(grep -c ADMIN_PW= "$2") | vpn: $(grep -c PrivateKey "$vpn") | umask: $(umask)" >> {calls}
[[ $n -ge 1 ]]
''')
        env = dict(os.environ, PATH=f'{b}:{os.environ["PATH"]}', WAPA_FIRSTBOOT_DIR=fb, WAPA_FIRSTBOOT_RUN=run,
                   WAPA_FIRSTBOOT_LOG=os.path.join(d, 'log'), WAPA_FIRSTBOOT_SUDOERS=sudoers, WAPA_USER='sam',
                   WAPA_SETUP_TUI=tui, WAPA_FIRSTBOOT_HOME=home, WAPA_FIRSTBOOT_DONE_WAIT='0')
        p = subprocess.Popen(['bash', os.path.join(ROOT, 'installer', 'firstboot.sh')], env=env,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        state = ''
        for _ in range(2000):
            try:
                with open(os.path.join(run, 'state')) as f:
                    state = f.read().strip()
            except OSError:
                pass
            if state == 'failed':
                break
            time.sleep(0.01)
        if state != 'failed':
            p.kill()
            self.fail(f'firstboot.sh never reached "failed" (state: {state!r}): {p.communicate()[0]}')
        self.assertFalse(os.path.exists(sudoers), 'no sudo without asking while it waits')
        self.assertTrue(os.path.exists(os.path.join(fb, 'answers')), 'kept for Try again')
        open(os.path.join(run, 'retry'), 'w').close()
        try:
            out, _ = p.communicate(timeout=30)
        except subprocess.TimeoutExpired:
            p.kill()
            out, _ = p.communicate()
            with open(os.path.join(d, 'log')) as f:
                self.fail(f'firstboot.sh hung.\n{out}\n--- its log:\n{f.read()}\n--- calls:\n{open(calls).read() if os.path.exists(calls) else ""}')
        self.assertEqual(p.returncode, 0, out)
        with open(calls) as f:
            lines = f.read().splitlines()
        tuis = [line for line in lines if line.startswith('tui ')]
        self.assertEqual(len(tuis), 2)
        self.assertTrue(all('--unattended' in t and 'sam ALL=(ALL:ALL) NOPASSWD: ALL' in t and 'answers: 1' in t and 'vpn: 1' in t and 'umask: 0022' in t for t in tuis), tuis)
        self.assertFalse(os.path.exists(os.path.join(fb, 'vpn.conf')), 'the VPN file is gone too')
        self.assertFalse(os.path.exists(sudoers))
        self.assertFalse(os.path.exists(os.path.join(fb, 'answers')), 'the passwords are gone')
        self.assertIn('systemctl disable wapa-box-firstboot.service', lines)
        self.assertEqual(lines[-1], 'systemctl reboot')
        with open(os.path.join(run, 'state')) as f:
            self.assertEqual(f.read().strip(), 'done')


@unittest.skipUnless(LINUX, 'needs bash on Linux')
class SetupTuiUnattended(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.bin = os.path.join(self.d, 'bin')
        os.makedirs(self.bin)
        self.calls = os.path.join(self.d, 'calls')
        stub(self.bin, 'sudo', 'while [[ ${1:-} == -* ]]; do shift; done; [[ $# -eq 0 || $1 == true ]] && exit 0; exec "$@"')
        stub(self.bin, 'curl', 'exit 7')
        self.install = os.path.join(self.d, 'install.sh')
        with open(self.install, 'w') as f:
            f.write(f'echo "install $* | FIREWALL=${{FIREWALL:-}}" >> {self.calls}\n')
        self.setup = os.path.join(self.d, 'setup.sh')
        with open(self.setup, 'w') as f:
            f.write(f'''[[ $1 == status ]] && exit 0
echo "step $1 | $(grep -c "^Admin password	{PW}$" "$WAPA_ANSWERS") $(grep -c "^Shoko password	" "$WAPA_ANSWERS")" >> {self.calls}
''')

    def run_tui(self, text):
        ans = os.path.join(self.d, 'answers')
        with open(ans, 'w') as f:
            f.write(text)
        os.chmod(ans, 0o600)
        env = dict(os.environ, PATH=f'{self.bin}:{os.environ["PATH"]}', HOME=self.d, XDG_CONFIG_HOME=os.path.join(self.d, 'cfg'),
                   XDG_CACHE_HOME=os.path.join(self.d, 'cache'), WAPA_INSTALL_SH=self.install, WAPA_SETUP_SH=self.setup, TERM='dumb')
        return subprocess.run(['bash', os.path.join(ROOT, 'setup-tui.sh'), '--unattended', ans], env=env, capture_output=True,
                              text=True, timeout=60, stdin=subprocess.DEVNULL)

    def test_no_questions_the_installers_picks_and_one_password(self):
        clean, _ = I.check_answers({**GOOD, 'picks': ['seerr', 'transmission']}, I.disks(), set(I.zones()))
        r = self.run_tui(I.answers_text(clean))
        self.assertEqual(r.returncode, 0, r.stderr)
        with open(self.calls) as f:
            lines = f.read().splitlines()
        self.assertRegex(lines[0], r'^install --with-seerr --with-transmission --with-kiosk \| FIREWALL=on$', 'no games, no Minecraft')
        self.assertEqual([line.split(' |')[0] for line in lines[1:]],
                         ['step jellyfin', 'step libraries', 'step plugins', 'step gpu', 'step seerr', 'step headless', 'step security'])
        self.assertTrue(all(line.endswith('| 1 1') for line in lines[1:]), lines)
        with open(os.path.join(self.d, 'cfg', 'wapa-box', 'answers.conf')) as f:
            self.assertNotIn(PW, f.read(), 'the saved answers never hold a password')

    def test_games_and_minecraft_with_its_eula(self):
        clean, _ = I.check_answers({**GOOD, 'picks': ['games', 'minecraft'], 'mcEula': True}, I.disks(), set(I.zones()))
        r = self.run_tui(I.answers_text(clean))
        self.assertEqual(r.returncode, 0, r.stderr)
        with open(self.calls) as f:
            first = f.readline()
        self.assertRegex(first, r'^install --with-games --with-minecraft --accept-minecraft-eula --with-kiosk ')

    def test_vpn_https_and_dynamic_dns_from_the_installer(self):
        clean, _ = I.check_answers({**GOOD, 'picks': ['transmission'], 'vpnConf': CONF, 'outside': OUTSIDE}, I.disks(), set(I.zones()))
        vpn = os.path.join(self.d, 'vpn.conf')
        with open(vpn, 'w') as f:
            f.write(CONF)
        conf = os.path.join(self.d, 'wapa-box.conf')
        with open(conf, 'w') as f:
            f.write('HTTPS=on\n')
        with open(self.setup, 'a') as f:
            f.write(f'[[ $1 == https ]] && grep -c "^Cloudflare API token	{TOKEN}$" "$WAPA_ANSWERS" >> {self.calls} || true\n'
                    f'[[ $1 == vpn ]] && grep "^Path to the .conf file" "$WAPA_ANSWERS" >> {self.calls} || true\n')
        os.environ['WAPA_CONF'] = conf
        try:
            r = self.run_tui(I.answers_text(clean) + f'VPN_FILE={vpn}\n')
        finally:
            del os.environ['WAPA_CONF']
        self.assertEqual(r.returncode, 0, r.stderr)
        with open(self.calls) as f:
            text = f.read()
        self.assertIn('step vpn', text)
        self.assertIn(f'Path to the .conf file from Proton\t{vpn}', text)
        self.assertIn('step https', text)
        self.assertIn('\n1\n', text, 'the token reaches setup.sh https')
        self.assertRegex(text, r'install  \| FIREWALL=', 'then install.sh again, for Dynamic DNS')

    def test_no_password_no_run(self):
        r = self.run_tui('ADMIN=sam\nPICKS=seerr\n')
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('no ADMIN_PW', r.stderr)
        self.assertFalse(os.path.exists(self.calls))


if __name__ == '__main__':
    unittest.main()
