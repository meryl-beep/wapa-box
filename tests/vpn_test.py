#!/usr/bin/env python3
# Tests for vpn.py (the VPN for downloads, PLAN 2.16): checking a WireGuard config from Proton
# (bad files, wg-quick's own settings, port forwarding off, free servers, a key never in what it
# says), saving it root-only, setting the tunnel up and down and again with stand-in ip and wg
# commands, and the watcher's rounds against a stand-in NAT-PMP gateway and a stand-in
# Transmission: the forwarded port going to Transmission, the port changing, the tunnel going
# down and being restarted (and not too often), and the status files, which hold no key and no
# address.
#   python3 -I tests/vpn_test.py
import base64
import importlib.util
import json
import os
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.dont_write_bytecode = True
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
VPN = os.path.join(ROOT, 'vpn.py')
spec = importlib.util.spec_from_file_location('vpn', VPN)
V = importlib.util.module_from_spec(spec)
spec.loader.exec_module(V)


def key(seed):
    return base64.b64encode(bytes((seed + i) % 256 for i in range(32))).decode()


PRIVATE = key(7)
PUBLIC = key(99)
PSK = key(150)
ENDPOINT_IP = '203.0.113.77'


def proton(server='NL#123', forwarding='on', extra_iface='', extra_peer='', private=PRIVATE, allowed='0.0.0.0/0',
           endpoint=f'{ENDPOINT_IP}:51820', address='10.2.0.2/32', dns='10.2.0.1'):
    """A config as Proton's site makes it."""
    lines = ['[Interface]', '# Key for wapa-box', '# Bouncing = 8', '# NetShield = 1', '# Moderate NAT = off']
    if forwarding is not None:
        lines.append(f'# NAT-PMP (Port Forwarding) = {forwarding}')
    lines += ['# VPN Accelerator = on', f'PrivateKey = {private}', f'Address = {address}', f'DNS = {dns}']
    lines += [extra_iface, '', '[Peer]']
    if server is not None:
        lines.append(f'# {server}')
    lines += [f'PublicKey = {PUBLIC}', f'AllowedIPs = {allowed}', f'Endpoint = {endpoint}', extra_peer, '']
    return '\n'.join(x for x in lines if x is not None)


# Stand-in commands. Each notes its arguments in $FAKE/<name>.log, one line per call.
IP = r'''#!/bin/bash
printf '%s\n' "$*" >> "$FAKE/ip.log"
if [[ -n ${FAKE_IP_FAIL:-} && "$*" =~ $FAKE_IP_FAIL ]]; then echo "RTNETLINK answers: File exists" >&2; exit 2; fi
case "$*" in
  "netns list") [[ -e $FAKE/netns ]] && echo "wapa-vpn (id: 0)"; exit 0 ;;
  "netns add wapa-vpn") touch "$FAKE/netns"; exit 0 ;;
  "netns del wapa-vpn") rm -f "$FAKE/netns"; exit 0 ;;
  "netns exec wapa-vpn "*) shift 3; exec "$@" ;;
  "link add dev wapa-wg type wireguard") touch "$FAKE/iface"; exit 0 ;;
  *"link del dev wapa-wg") [[ -e $FAKE/iface ]] || { echo "Cannot find device" >&2; exit 1; }; rm -f "$FAKE/iface"; exit 0 ;;
esac
exit 0
'''
WG = r'''#!/bin/bash
printf '%s\n' "$*" >> "$FAKE/wg.log"
if [[ $1 == setconf ]]; then
  cat > "$FAKE/wg.in"
  if [[ -e $FAKE/wg-fail ]]; then echo "Line unrecognized: \`PrivateKey=$(sed -n 's/^PrivateKey = //p' "$FAKE/wg.in")'" >&2; exit 1; fi
  exit 0
fi
if [[ $1 == show && ( ! -e $FAKE/iface || -e $FAKE/wg-missing ) ]]; then echo "Unable to access interface: No such device" >&2; exit 1; fi
case "$3" in
  latest-handshakes) printf '%s\t%s\n' "PEERKEYxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx=" "$(cat "$FAKE/handshake" 2>/dev/null || echo 0)" ;;
  transfer) printf '%s\t%s\t%s\n' "PEERKEYxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx=" 1000 2000 ;;
  *) echo "the stand-in wg doesn't do: $*" >&2; exit 64 ;;
esac
'''
SYSTEMCTL = r'''#!/bin/bash
printf '%s\n' "$*" >> "$FAKE/systemctl.log"
exit 0
'''


class Gateway:
    """A stand-in for Proton's NAT-PMP gateway (RFC 6886) on a UDP port of 127.0.0.1."""

    def __init__(self):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(('127.0.0.1', 0))
        self.port = self.sock.getsockname()[1]
        self.mapped = 45678
        self.result = 0
        self.silent = False
        self.asked = []
        self.stop = False
        self.thread = threading.Thread(target=self.serve, daemon=True)
        self.thread.start()

    def serve(self):
        self.sock.settimeout(0.2)
        while not self.stop:
            try:
                data, peer = self.sock.recvfrom(64)
            except socket.timeout:
                continue
            except OSError:
                return
            if len(data) < 2 or self.silent:
                continue
            op = data[1]
            self.asked.append(op if op == 0 else struct.unpack('!BBHHHI', data[:12]))
            epoch = 1000
            if op == 0:
                self.sock.sendto(struct.pack('!BBHI4s', 0, 128, self.result, epoch, socket.inet_aton('198.51.100.9')), peer)
            else:
                internal = struct.unpack('!H', data[4:6])[0]
                self.sock.sendto(struct.pack('!BBHIHHI', 0, 128 + op, self.result, epoch, internal, self.mapped, 60), peer)

    def close(self):
        self.stop = True
        self.sock.close()


class Transmission(BaseHTTPRequestHandler):
    """A stand-in Transmission RPC: the 409 session id dance, session-get and session-set."""
    session = {'peer-port': 51413, 'port-forwarding-enabled': True}
    calls = []
    down = False

    def log_message(self, *a):
        pass

    def do_POST(self):
        if Transmission.down:
            self.send_response(503)
            self.end_headers()
            return
        if self.headers.get('X-Transmission-Session-Id') != 'sid-1':
            self.send_response(409)
            self.send_header('X-Transmission-Session-Id', 'sid-1')
            self.end_headers()
            return
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        Transmission.calls.append(body)
        args = {}
        if body['method'] == 'session-get':
            args = dict(Transmission.session)
        elif body['method'] == 'session-set':
            Transmission.session.update(body['arguments'])
        out = json.dumps({'result': 'success', 'arguments': args}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(out)))
        self.end_headers()
        self.wfile.write(out)


class Base(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='wapa-vpn-')
        self.fake = os.path.join(self.dir, 'fake')
        self.bin = os.path.join(self.dir, 'bin')
        os.makedirs(self.fake)
        os.makedirs(self.bin)
        for name, text in (('ip', IP), ('wg', WG), ('systemctl', SYSTEMCTL)):
            p = os.path.join(self.bin, name)
            with open(p, 'w') as f:
                f.write(text)
            os.chmod(p, 0o755)
        self.nsswitch = os.path.join(self.dir, 'nsswitch.conf')
        with open(self.nsswitch, 'w') as f:
            f.write('# the server\'s own\npasswd: files systemd\ngroup: files [SUCCESS=merge] systemd\n'
                    'hosts: mymachines resolve [!UNAVAIL=return] files myhostname dns mdns_minimal\nnetworks: files\n')
        self.env = dict(os.environ, PATH=f"{self.bin}:{os.environ.get('PATH', '/usr/bin:/bin')}", FAKE=self.fake,
                        WAPA_VPN_DIR=os.path.join(self.dir, 'etc-vpn'), WAPA_VPN_NETNS_ETC=os.path.join(self.dir, 'netns-etc'),
                        WAPA_VPN_NSSWITCH=self.nsswitch, WAPA_STATE=os.path.join(self.dir, 'state'))
        self.env.pop('FAKE_IP_FAIL', None)

    def tearDown(self):
        subprocess.run(['rm', '-rf', self.dir])

    def vpn(self, *args, input=None, env=None):
        return subprocess.run([sys.executable, '-I', VPN, *args], input=input, capture_output=True, text=True,
                              env={**self.env, **(env or {})}, timeout=60)

    def read(self, name):
        try:
            with open(os.path.join(self.fake, name)) as f:
                return f.read()
        except FileNotFoundError:
            return ''

    def assertNoSecrets(self, text, where=''):
        for k in (PRIVATE, PSK):
            self.assertNotIn(k, text, f'a key in {where}')
            self.assertNotIn(k[:20], text, f'part of a key in {where}')


class ConfigChecks(Base):
    def test_a_config_from_proton_is_read_as_it_is(self):
        text = '﻿' + proton(server='NL#123').replace('\n', '\r\n')   # as saved on Windows
        cfg = V.parse(text)
        self.assertEqual(cfg.private_key, PRIVATE)
        self.assertEqual(cfg.endpoint, f'{ENDPOINT_IP}:51820')
        self.assertEqual((cfg.server, cfg.country, cfg.forwarding, cfg.ipv6), ('NL#123', 'NL', True, False))
        self.assertEqual([str(d) for d in cfg.dns], ['10.2.0.1'])
        self.assertEqual(cfg.keepalive, 25, 'a keepalive is added, for the home router')
        self.assertEqual(cfg.warnings, [])
        wg = V.wg_text(cfg)
        self.assertIn(f'PrivateKey = {PRIVATE}', wg)
        self.assertNotRegex(wg, r'(?m)^(Address|DNS)\b', "wg setconf doesn't take wg-quick's settings")
        self.assertIn('PersistentKeepalive = 25', wg)
        r = self.vpn('check', '-', input=text)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('NL#123, exit country NL', r.stdout)
        self.assertNotIn(ENDPOINT_IP, r.stdout, "the server's address isn't shown")
        self.assertNoSecrets(r.stdout + r.stderr, 'check')

    def test_ipv6_secure_core_and_city_servers(self):
        cfg = V.parse(proton(server='CH-SE#4', address='10.2.0.2/32, 2a07:b944::2:2/128', allowed='0.0.0.0/0, ::/0', dns='10.2.0.1'))
        self.assertEqual((cfg.country, cfg.ipv6), ('SE', True), 'Secure Core exits in the second country')
        self.assertEqual(V.parse(proton(server='US-NY#77')).country, 'US', 'a city server exits in its country')
        self.assertEqual(V.parse(proton(server='NL#5', extra_peer=f'PresharedKey = {PSK}\nPersistentKeepalive = 15')).keepalive, 15)
        self.assertFalse(V.parse(proton(allowed='0.0.0.0/0')).ipv6, 'IPv6 only when both an address and ::/0 are there')

    def test_bad_files_say_what_is_wrong_and_never_quote_a_value(self):
        bad = {
            'empty': ('', 'no \\[Interface\\]'),
            'not a config': ('hello there\nthis is a shopping list\n', "isn't a setting"),
            'cut short': (proton().split('[Peer]')[0], 'no \\[Peer\\]'),
            'short key': (proton(private=PRIVATE[:30]), 'PrivateKey isn.t a WireGuard key'),
            'hostname': (proton(endpoint='nl-123.protonvpn.net:51820'), 'Endpoint should be'),
            'postup': (proton(extra_iface=f'PostUp = curl http://x/?k={PRIVATE}'), "PostUp is one of wg-quick's own"),
            'table': (proton(extra_iface='Table = off'), "Table is one of wg-quick's own"),
            'unknown': (proton(extra_peer='Colour = blue'), "Colour isn't a setting"),
            'split': (proton(allowed='10.0.0.0/8'), 'AllowedIPs should be 0.0.0.0/0'),
            'no dns': (proton(dns='').replace('DNS = \n', ''), 'has no DNS'),
            'two peers': (proton() + '[Peer]\nPublicKey = ' + PUBLIC + '\n', 'one \\[Peer\\]'),
            'twice': (proton(extra_iface=f'PrivateKey = {PRIVATE}'), 'PrivateKey is there twice'),
            'binary': ('[Interface]\0\0\0', "isn't a text file"),
            'huge': ('# x\n' * 5000, 'too long'),
        }
        for name, (text, want) in bad.items():
            with self.subTest(name):
                r = self.vpn('check', '-', input=text)
                self.assertEqual(r.returncode, 1, name)
                self.assertRegex(r.stderr, want)
                self.assertNoSecrets(r.stdout + r.stderr, name)
                self.assertNotIn('nl-123.protonvpn.net', r.stderr)
                j = self.vpn('save', '-', '--json', input=text)
                self.assertEqual(j.returncode, 1)
                answer = json.loads(j.stdout)
                self.assertEqual(answer['ok'], False)
                self.assertRegex(' '.join(answer['problems']), want)
                self.assertNoSecrets(j.stdout + j.stderr, f'{name} (json)')
        self.assertFalse(os.path.exists(os.path.join(self.env['WAPA_VPN_DIR'], 'proton.conf')), 'nothing bad is saved')

    def test_port_forwarding_off_and_free_servers_are_refused(self):
        r = self.vpn('check', '-', input=proton(forwarding='off'))
        self.assertEqual(r.returncode, 1)
        self.assertIn('Port forwarding is off', r.stderr)
        self.assertIn('NAT-PMP (Port Forwarding) on', r.stderr)
        r = self.vpn('check', '-', input=proton(server='NL-FREE#12'))
        self.assertEqual(r.returncode, 1)
        self.assertIn('free servers', r.stderr)
        # Not said either way: allowed, with a note; the live check once it's up decides.
        r = self.vpn('check', '-', input=proton(forwarding=None, server=None))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("doesn't say whether port forwarding", r.stdout)
        self.assertIn('exit country will show as unknown', r.stdout)

    def test_saved_root_only_and_never_echoed(self):
        path = os.path.join(self.dir, 'from-proton.conf')
        with open(path, 'w') as f:
            f.write(proton(extra_peer=f'PresharedKey = {PSK}'))
        r = self.vpn('save', path)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNoSecrets(r.stdout + r.stderr, 'save')
        saved = os.path.join(self.env['WAPA_VPN_DIR'], 'proton.conf')
        self.assertEqual(stat.S_IMODE(os.stat(saved).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(self.env['WAPA_VPN_DIR']).st_mode), 0o700)
        with open(saved) as f:
            self.assertIn(PRIVATE, f.read())
        info = self.vpn('info')
        self.assertEqual(json.loads(info.stdout), {'server': 'NL#123', 'country': 'NL', 'forwarding': True, 'ipv6': False, 'warnings': []})
        self.assertNoSecrets(info.stdout, 'info')
        self.assertNotIn(ENDPOINT_IP, info.stdout)
        # Saved again from the page: the JSON answer, the same facts.
        j = self.vpn('save', '-', '--json', input=proton(server='SE#9'))
        self.assertEqual(json.loads(j.stdout), {'ok': True, 'config': {'server': 'SE#9', 'country': 'SE', 'forwarding': True, 'ipv6': False, 'warnings': []}})
        self.assertEqual(self.vpn('forget').returncode, 0)
        self.assertFalse(os.path.exists(saved))
        self.assertEqual(self.vpn('info').stdout.strip(), '{}')


class Tunnel(Base):
    def save(self, text=None):
        r = self.vpn('save', '-', input=text or proton())
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_up_down_and_up_again(self):
        self.save(proton(address='10.2.0.2/32, 2a07:b944::2:2/128', allowed='0.0.0.0/0, ::/0', extra_iface='MTU = 1420'))
        r = self.vpn('netns')
        self.assertEqual(r.returncode, 0, r.stderr)
        r = self.vpn('up')
        self.assertEqual(r.returncode, 0, r.stderr)
        calls = self.read('ip.log').splitlines()
        self.assertIn('netns add wapa-vpn', calls)
        self.assertIn('-n wapa-vpn link set dev lo up', calls)
        # Made in the server's own namespace, then moved in: its packets leave on the normal connection.
        made = calls.index('link add dev wapa-wg type wireguard')
        self.assertEqual(calls[made + 1], 'link set dev wapa-wg netns wapa-vpn')
        for want in ('-n wapa-vpn -4 address add 10.2.0.2/32 dev wapa-wg', '-n wapa-vpn -6 address add 2a07:b944::2:2/128 dev wapa-wg',
                     '-n wapa-vpn link set dev wapa-wg mtu 1420', 'netns exec wapa-vpn wg setconf wapa-wg /dev/stdin',
                     '-n wapa-vpn link set dev wapa-wg up', '-n wapa-vpn -4 route add default dev wapa-wg',
                     '-n wapa-vpn -6 route add default dev wapa-wg'):
            self.assertIn(want, calls)
        self.assertLess(calls.index('netns exec wapa-vpn wg setconf wapa-wg /dev/stdin'), calls.index('-n wapa-vpn link set dev wapa-wg up'))
        # The key reaches wg on its input, never on a command line.
        self.assertIn(f'PrivateKey = {PRIVATE}', self.read('wg.in'))
        self.assertNoSecrets(self.read('ip.log') + self.read('wg.log') + r.stdout + r.stderr, 'the commands')
        # Proton's name server inside, and lookups through it alone.
        etc = self.env['WAPA_VPN_NETNS_ETC']
        with open(os.path.join(etc, 'resolv.conf')) as f:
            self.assertRegex(f.read(), r'(?m)^nameserver 10\.2\.0\.1$')
        with open(os.path.join(etc, 'nsswitch.conf')) as f:
            ns = f.read()
        self.assertRegex(ns, r'(?m)^hosts: files dns$')
        self.assertNotIn('resolve', ns)
        self.assertNotIn('mdns', ns)
        self.assertRegex(ns, r'(?m)^passwd: files systemd$', 'the rest stays as the server has it')
        inode = os.stat(os.path.join(etc, 'resolv.conf')).st_ino
        # Again (a restart): what was there goes first, and the files stay the same files.
        self.save(proton(dns='10.2.0.1, 10.2.0.3'))
        open(os.path.join(self.fake, 'ip.log'), 'w').close()
        r = self.vpn('up')
        self.assertEqual(r.returncode, 0, r.stderr)
        calls = self.read('ip.log').splitlines()
        self.assertLess(calls.index('-n wapa-vpn link del dev wapa-wg'), calls.index('link add dev wapa-wg type wireguard'))
        self.assertNotIn('netns add wapa-vpn', calls, 'the namespace was there already')
        self.assertEqual(os.stat(os.path.join(etc, 'resolv.conf')).st_ino, inode, 'written in place, for the bind mount')
        with open(os.path.join(etc, 'resolv.conf')) as f:
            self.assertEqual([l for l in f.read().splitlines() if l.startswith('nameserver')], ['nameserver 10.2.0.1', 'nameserver 10.2.0.3'])
        # Down: the interface goes, so Transmission has no way out; the namespace stays.
        r = self.vpn('down')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(os.path.exists(os.path.join(self.fake, 'iface')))
        self.assertTrue(os.path.exists(os.path.join(self.fake, 'netns')))
        # Remove: the namespace and its files too.
        r = self.vpn('remove')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(os.path.exists(os.path.join(self.fake, 'netns')))
        self.assertFalse(os.path.exists(etc))

    def test_no_config_means_no_tunnel(self):
        r = self.vpn('netns')
        self.assertEqual(r.returncode, 0, r.stderr)
        with open(os.path.join(self.env['WAPA_VPN_NETNS_ETC'], 'resolv.conf')) as f:
            self.assertNotIn('nameserver', f.read(), 'no name server to leak to either')
        r = self.vpn('up')
        self.assertEqual(r.returncode, 1)
        self.assertIn('./setup.sh vpn', r.stderr)
        self.assertNotIn('link add dev wapa-wg type wireguard', self.read('ip.log'))

    def test_a_failed_start_cleans_up_and_hides_the_key(self):
        self.save()
        open(os.path.join(self.fake, 'wg-fail'), 'w').close()
        r = self.vpn('up')
        self.assertEqual(r.returncode, 1)
        self.assertIn("The tunnel didn't start", r.stderr)
        self.assertIn('(key hidden)', r.stderr)
        self.assertNoSecrets(r.stdout + r.stderr, "wg's complaint")
        self.assertFalse(os.path.exists(os.path.join(self.fake, 'iface')), 'the half-made interface is gone')
        os.unlink(os.path.join(self.fake, 'wg-fail'))
        r = self.vpn('up', env={'FAKE_IP_FAIL': 'route add default'})
        self.assertEqual(r.returncode, 1)
        self.assertIn('RTNETLINK', r.stderr)


class Watcher(Base):
    @classmethod
    def setUpClass(cls):
        cls.http = ThreadingHTTPServer(('127.0.0.1', 0), Transmission)
        threading.Thread(target=cls.http.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.http.shutdown()
        cls.http.server_close()

    def setUp(self):
        super().setUp()
        self.gw = Gateway()
        Transmission.session = {'peer-port': 51413, 'port-forwarding-enabled': True}
        Transmission.calls = []
        Transmission.down = False
        r = self.vpn('save', '-', input=proton(server='CH-NL#3', extra_peer=f'PresharedKey = {PSK}'))
        self.assertEqual(r.returncode, 0, r.stderr)
        open(os.path.join(self.fake, 'iface'), 'w').close()
        self.saved_env = dict(os.environ)
        os.environ.update(PATH=self.env['PATH'], FAKE=self.fake)
        self.patch = {'CONF': os.path.join(self.env['WAPA_VPN_DIR'], 'proton.conf'), 'STATUS': os.path.join(self.env['WAPA_STATE'], 'vpn.json'),
                      'PUBLIC': os.path.join(self.env['WAPA_STATE'], 'vpn-state.json'), 'GATEWAY': '127.0.0.1', 'NATPMP_PORT': self.gw.port,
                      'TR_RPC': f'http://127.0.0.1:{self.http.server_address[1]}/transmission/rpc', 'NATPMP_WAIT': 0.02}
        self.old = {k: getattr(V, k) for k in self.patch}
        for k, v in self.patch.items():
            setattr(V, k, v)
        V._sid = ''
        self.now = 2_000_000_000

    def tearDown(self):
        for k, v in self.old.items():
            setattr(V, k, v)
        os.environ.clear()
        os.environ.update(self.saved_env)
        self.gw.close()
        super().tearDown()

    def handshake(self, ago):
        with open(os.path.join(self.fake, 'handshake'), 'w') as f:
            f.write(str(int(self.now - ago) if ago is not None else 0))

    def files(self):
        with open(V.STATUS) as f:
            status = f.read()
        with open(V.PUBLIC) as f:
            public = json.load(f)
        self.assertEqual(stat.S_IMODE(os.stat(V.STATUS).st_mode), 0o644)
        return json.loads(status), public, status

    def test_connected_the_port_goes_to_transmission(self):
        st = V.fresh_state()
        self.handshake(20)
        report = V.tick(st, self.now)
        self.assertTrue(report['connected'], report['message'])
        self.assertEqual(report['port'], 45678)
        self.assertEqual(report['transmissionPort'], 45678)
        self.assertEqual(Transmission.session, {'peer-port': 45678, 'port-forwarding-enabled': False},
                         "Transmission listens on the forwarded port, and its own UPnP is off")
        # As natpmpc -a 1 0 udp 60 / tcp 60: the address first, then UDP, then TCP.
        self.assertEqual(self.gw.asked, [0, (0, 1, 0, 0, 1, 60), (0, 2, 0, 0, 1, 60)])
        status, public, text = self.files()
        self.assertEqual((status['country'], status['server'], status['port'], status['on']), ('NL', 'CH-NL#3', 45678, True))
        self.assertEqual(status['handshake'], V.iso(self.now - 20))
        self.assertEqual(public, {'on': True, 'up': True, 'checked': V.iso(self.now)})
        for secret in (PRIVATE, PSK, ENDPOINT_IP, '198.51.100.9', '10.2.0.2'):
            self.assertNotIn(secret, text, 'no key and no address in the status')
        self.assertNotIn('dump', self.read('wg.log'), "never wg show dump: its first line is the private key")
        # The next round: nothing to change in Transmission, so only a look.
        Transmission.calls = []
        V.tick(st, self.now + 45)
        self.assertEqual([c['method'] for c in Transmission.calls], ['session-get'])

    def test_the_port_changes(self):
        st = V.fresh_state()
        self.handshake(10)
        V.tick(st, self.now)
        self.gw.mapped = 50123
        self.handshake(5)
        report = V.tick(st, self.now + 45)
        self.assertEqual((report['port'], report['transmissionPort']), (50123, 50123))
        self.assertEqual(Transmission.session['peer-port'], 50123)
        self.assertIn('changed from 45678 to 50123', report['events'][0]['text'])
        self.assertEqual(report['portSince'], V.iso(self.now + 45))
        # A watcher started again remembers the port and what happened.
        again = V.fresh_state()
        self.assertEqual(again['port'], 50123)
        self.assertEqual(again['events'][0]['text'], report['events'][0]['text'])

    def test_the_tunnel_drops_and_is_restarted_not_too_often(self):
        st = V.fresh_state()
        self.handshake(10)
        V.tick(st, self.now)
        # No handshake for 4 minutes: down. NAT-PMP doesn't answer either.
        self.gw.silent = True
        self.handshake(240)   # the last one, 4 minutes before; it only gets older
        t = self.now
        reports = []
        for _ in range(3):
            t += 45
            reports.append(V.tick(st, t))
        self.assertFalse(reports[0]['connected'])
        self.assertIn('No handshake', reports[0]['message'])
        self.assertIn('went down', reports[0]['events'][0]['text'])
        self.assertEqual(self.read('systemctl.log'), 'restart wapa-box-vpn.service\n', 'restarted after 3 bad rounds')
        self.assertIn('Restarted the tunnel', reports[2]['events'][0]['text'])
        _, public, _ = self.files()
        self.assertEqual(public['up'], False, 'the Downloads page says why it is paused')
        # Still down: not again for 5 minutes.
        for _ in range(5):
            t += 45
            V.tick(st, t)
        self.assertEqual(self.read('systemctl.log').count('restart'), 1)
        t += 120
        V.tick(st, t)
        self.assertEqual(self.read('systemctl.log').count('restart'), 2, 'then again, 5 minutes on')
        self.assertEqual(st['backoff'], 1200, 'and the wait doubles, up to 30 minutes')
        # Back up: the count and the wait start over.
        self.gw.silent = False
        t += 45
        self.now = t
        self.handshake(3)
        report = V.tick(st, t)
        self.assertTrue(report['connected'])
        self.assertEqual(report['events'][0]['text'], 'The tunnel is up again.')
        self.assertEqual((st['bad'], st['backoff']), (0, 300))

    def test_the_interface_is_gone(self):
        os.unlink(os.path.join(self.fake, 'iface'))
        st = V.fresh_state()
        report = V.tick(st, self.now)
        self.assertFalse(report['connected'])
        self.assertIn("isn't up", report['message'])
        self.assertEqual(self.gw.asked, [], 'no tunnel, no NAT-PMP')
        self.assertEqual(Transmission.calls, [])

    def test_port_forwarding_refused(self):
        self.gw.result = 2
        self.handshake(15)
        report = V.tick(V.fresh_state(), self.now)
        self.assertTrue(report['connected'])
        self.assertIsNone(report['port'])
        self.assertIn('refused', report['portError'])
        self.assertIn('P2P server', report['message'])
        self.assertEqual(Transmission.calls, [])

    def test_transmission_not_answering(self):
        Transmission.down = True
        self.handshake(15)
        report = V.tick(V.fresh_state(), self.now)
        self.assertTrue(report['connected'])
        self.assertEqual(report['port'], 45678)
        self.assertIsNone(report['transmissionPort'])
        self.assertIn("Couldn't give Transmission the port", report['message'])

    def test_no_config(self):
        os.unlink(V.CONF)
        st = V.fresh_state()
        for i in range(4):
            report = V.tick(st, self.now + 45 * i)
        self.assertIn('./setup.sh vpn', report['message'])
        self.assertEqual(self.read('systemctl.log'), '', 'nothing to restart without a config')
        self.assertIsNone(report['country'])

    def test_watch_once_from_the_command_line(self):
        self.handshake(None)
        env = {'WAPA_VPN_GATEWAY': '127.0.0.1', 'WAPA_VPN_NATPMP_PORT': str(self.gw.port), 'TR_RPC': self.patch['TR_RPC']}
        r = self.vpn('watch', '--once', env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        with open(V.STATUS) as f:
            status = json.load(f)
        self.assertFalse(status['connected'])
        self.assertIn('No handshake', status['message'])
        self.assertEqual(status['port'], 45678, 'the port is asked for even before the first handshake shows')


if __name__ == '__main__':
    unittest.main(verbosity=2)
