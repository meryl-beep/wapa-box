#!/usr/bin/env python3
# Tests for tv-launch.py (Play on TV): the real launcher on its socket, with a stand-in RetroArch
# (a script that notes how it was started and writes an in-game save as it quits) and a stand-in
# saves service on a socket of its own. One game at a time, 409 and replace, stop, state, file
# names that try to leave the games folder, unknown systems and file types, a missing core, saves
# fetched before the game and put back after it, and the saves service not being there.
#   python3 tests/tvlaunch_test.py
import importlib.util
import json
import os
import re
import shutil
import signal
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler

sys.dont_write_bytecode = True
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
LAUNCHER = os.path.join(ROOT, 'tv-launch.py')
spec = importlib.util.spec_from_file_location('tvlaunch', LAUNCHER)
L = importlib.util.module_from_spec(spec)
spec.loader.exec_module(L)

UID = 'a' * 32
OTHER = 'b' * 32

# The stand-in RetroArch. It reads what to do from FAKE_RA_CONTROL when it starts:
#   {"write": "..."}   the in-game save it writes when it quits (none without)
#   {"exit": 3}        closes straight away with that status
#   {"quit": path}     quits by itself once that file is there (as with Select+Start)
#   {"stubborn": true} ignores the request to quit
# and notes each start and exit in FAKE_RA_LOG, one JSON line each.
FAKE = r'''
import json, os, signal, sys, time
args = sys.argv[1:]
try:
    with open(os.environ['FAKE_RA_CONTROL']) as f:
        ctl = json.load(f)
except FileNotFoundError:
    ctl = {}
save = args[args.index('--save') + 1]
with open(args[args.index('--appendconfig') + 1]) as f:
    cfg = f.read()
def read(p):
    try:
        with open(p, 'rb') as f:
            return f.read().decode('latin-1')
    except FileNotFoundError:
        return None
def note(**kv):
    with open(os.environ['FAKE_RA_LOG'], 'a') as f:
        f.write(json.dumps(kv) + '\n')
def finish(how, code=0):
    if ctl.get('write') is not None:
        with open(save, 'wb') as f:
            f.write(ctl['write'].encode('latin-1'))
    note(event='exit', how=how, file=args[-1])
    sys.exit(code)
if ctl.get('stubborn'):
    signal.signal(signal.SIGTERM, lambda *_: note(event='ignored'))
else:
    signal.signal(signal.SIGTERM, lambda *_: finish('asked'))
note(event='start', args=args, cfg=cfg, srm=read(save), pid=os.getpid(), pgid=os.getpgrp())
if 'exit' in ctl:
    finish('crash', ctl['exit'])
while True:
    if ctl.get('quit') and os.path.exists(ctl['quit']):
        finish('pad')
    time.sleep(0.02)
'''


class UnixHTTP(HTTPConnection):
    def __init__(self, path):
        super().__init__('localhost', timeout=30)
        self.unix_path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.unix_path)


class SavesStandIn:
    """The saves service (2.10b), as the contract has it: GET and PUT /games/saves/<system>/<file>
    for the account in X-Wapa-User-Id."""

    def __init__(self, path):
        self.files = {}    # (account, '/games/saves/<system>/<file>') -> bytes
        self.calls = []    # (method, account, path, body)
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                key = (self.headers.get('X-Wapa-User-Id'), urllib.parse.unquote(self.path))
                outer.calls.append(('GET', key[0], key[1], None))
                data = outer.files.get(key)
                self.send_response(200 if data is not None else 404)
                self.send_header('Content-Length', str(len(data or b'')))
                self.end_headers()
                self.wfile.write(data or b'')

            def do_PUT(self):
                key = (self.headers.get('X-Wapa-User-Id'), urllib.parse.unquote(self.path))
                body = self.rfile.read(int(self.headers.get('Content-Length', '0')))
                outer.calls.append(('PUT', key[0], key[1], body))
                outer.files[key] = body
                self.send_response(204)
                self.end_headers()

        class S(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
            daemon_threads = True

        self.server = S(path, H)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        os.unlink(self.server.server_address)

    def puts(self):
        return [c for c in self.calls if c[0] == 'PUT']


def wait_for(cond, timeout=10, what='it'):
    end = time.time() + timeout
    while time.time() < end:
        v = cond()
        if v:
            return v
        time.sleep(0.02)
    raise AssertionError(f'waited {timeout}s for {what}')


class Launcher(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='wt-tv-')
        d = self.dir
        self.games = os.path.join(d, 'games')
        for s in L.SYSTEMS:
            os.makedirs(os.path.join(self.games, s))
        self.put('snes/Super Mario World.sfc')
        self.put('snes/Other Game (USA).smc')
        self.put('nes/Static Runner.nes')
        self.put('nes/Packed.zip')
        self.put('n64/Kart.z64')
        self.put('psx/Red.chd')
        self.put('psx/Blue.iso')
        self.put('snes/notes.txt')
        self.put('snes/.hidden.sfc')
        os.makedirs(os.path.join(d, 'outside'))
        with open(os.path.join(d, 'outside', 'secret.sfc'), 'w') as f:
            f.write('SECRET')
        os.symlink(os.path.join(d, 'outside', 'secret.sfc'), os.path.join(self.games, 'snes', 'Link.sfc'))
        os.symlink(os.path.join(self.games, 'snes', 'Super Mario World.sfc'), os.path.join(self.games, 'snes', 'Alias.sfc'))
        # The cores, all but the Nintendo 64's.
        self.cores = os.path.join(d, 'cores')
        os.makedirs(self.cores)
        for core in ('mesen', 'nestopia', 'snes9x', 'gambatte', 'mgba', 'genesis_plus_gx', 'mednafen_psx_hw'):
            open(os.path.join(self.cores, f'{core}_libretro.so'), 'w').close()
        self.home = os.path.join(d, 'home')
        os.makedirs(self.home)
        self.base_cfg = os.path.join(d, 'retroarch.cfg')
        with open(self.base_cfg, 'w') as f:
            f.write('config_save_on_exit = "false"\n')
        self.ra = os.path.join(d, 'retroarch')
        with open(self.ra, 'w') as f:
            f.write(f'#!{sys.executable}\n{FAKE}')
        os.chmod(self.ra, 0o755)
        self.control = os.path.join(d, 'control.json')
        self.ra_log = os.path.join(d, 'retroarch.log')
        self.sock = os.path.join(d, 'tv.sock')
        self.saves_sock = os.path.join(d, 'saves.sock')
        self.saves = SavesStandIn(self.saves_sock)
        self.launcher = None
        self.start()

    def tearDown(self):
        self.end()
        if self.saves:
            self.saves.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def put(self, rel, body='ROM'):
        with open(os.path.join(self.games, rel), 'w') as f:
            f.write(body)

    def start(self, **env):
        self.log_path = os.path.join(self.dir, 'launcher.log')
        conf = os.path.join(self.dir, 'wapa-box.conf')
        with open(conf, 'w') as f:
            f.write(f'PORT=8080\nGAMES_DIR={self.games}\n')
        full = {**os.environ, 'WAPA_CONF': conf, 'WAPA_TV_SOCKET': self.sock, 'WAPA_SAVES_SOCKET': self.saves_sock,
                'WAPA_RETROARCH': self.ra, 'WAPA_LIBRETRO_DIR': self.cores, 'WAPA_RETROARCH_CFG': self.base_cfg,
                'WAPA_TV_HOME': self.home, 'WAPA_TV_STOP_WAIT': '2', 'WAPA_TV_SETTLE': '0.5',
                'FAKE_RA_CONTROL': self.control, 'FAKE_RA_LOG': self.ra_log, **env}
        full.pop('WAPA_GAMES_DIR', None)
        self.launcher_log = open(self.log_path, 'a')
        self.launcher = subprocess.Popen([sys.executable, '-I', LAUNCHER], env=full, stderr=self.launcher_log)

        def up():
            try:
                with socket.socket(socket.AF_UNIX) as s:
                    s.connect(self.sock)
                return True
            except OSError:
                return False
        wait_for(up, what='the launcher to listen')

    def end(self):
        if self.launcher and self.launcher.poll() is None:
            self.launcher.send_signal(signal.SIGTERM)
            self.launcher.wait(20)
        if self.launcher:
            self.launcher_log.close()
        self.launcher = None

    def ctl(self, **c):
        with open(self.control, 'w') as f:
            json.dump(c, f)

    def ask(self, method, path, body=None, uid=UID, user='alex', headers=None):
        conn = UnixHTTP(self.sock)
        h = dict(headers or {})
        if uid:
            h['X-Wapa-User-Id'] = uid
        if user:
            h['X-Wapa-User'] = user
        if body is not None and not isinstance(body, bytes):
            body = json.dumps(body).encode()
        conn.request(method, path, body=body, headers=h)
        res = conn.getresponse()
        data = res.read()
        conn.close()
        return res.status, (json.loads(data) if data else None)

    def play(self, system, file, replace=None, **kw):
        msg = {'system': system, 'file': file}
        if replace is not None:
            msg['replace'] = replace
        return self.ask('POST', '/tv/play', msg, **kw)

    def events(self, kind=None):
        try:
            with open(self.ra_log) as f:
                out = [json.loads(line) for line in f if line.strip()]
        except FileNotFoundError:
            return []
        return [e for e in out if kind is None or e['event'] == kind]

    def state(self):
        status, body = self.ask('GET', '/tv/state')
        self.assertEqual(status, 200)
        return body

    def log_text(self):
        with open(self.log_path) as f:
            return f.read()

    def srm(self, system, stem, uid=UID):
        return os.path.join(self.home, 'games', uid, 'saves', system, stem + '.srm')

    # ---------- Starting, one at a time, stopping ----------

    def test_nothing_running_at_first(self):
        self.assertEqual(self.state(), {'running': False, 'last': None})

    def test_play_starts_retroarch_with_the_core_the_settings_and_the_accounts_folders(self):
        self.ctl()
        self.assertEqual(self.play('snes', 'Super Mario World.sfc'), (204, None))
        start = wait_for(lambda: self.events('start'), what='RetroArch to start')[0]
        a = start['args']
        self.assertEqual(a[:3], ['-L', os.path.join(self.cores, 'snes9x_libretro.so'), '--config'])
        self.assertEqual(a[3], self.base_cfg)
        self.assertEqual(a[a.index('--save') + 1], self.srm('snes', 'Super Mario World'))
        self.assertEqual(a[-1], os.path.join(self.games, 'snes', 'Super Mario World.sfc'))
        mine = os.path.join(self.home, 'games', UID)
        cfg = start['cfg']
        self.assertIn(f'savefile_directory = "{mine}/saves/snes"\n', cfg)
        self.assertIn(f'savestate_directory = "{mine}/states/snes"\n', cfg)
        self.assertIn(f'system_directory = "{self.games}/psx"\n', cfg)
        self.assertIn('video_fullscreen = "true"\n', cfg)
        self.assertIn('config_save_on_exit = "false"\n', cfg)
        self.assertNotEqual(start['pgid'], os.getpgrp(), 'RetroArch leads a process group of its own')
        st = self.state()
        self.assertEqual({k: st[k] for k in ('running', 'system', 'file', 'user_id', 'user')},
                         {'running': True, 'system': 'snes', 'file': 'Super Mario World.sfc', 'user_id': UID, 'user': 'alex'})
        self.assertRegex(st['started'], r'^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$')
        self.assertEqual(os.stat(mine).st_mode & 0o777, 0o700, "an account's folder is the TV's own")

    def test_one_game_at_a_time_409_unless_replace(self):
        self.ctl()
        self.assertEqual(self.play('snes', 'Super Mario World.sfc')[0], 204)
        wait_for(lambda: self.events('start'))
        status, body = self.play('nes', 'Static Runner.nes', user='mallory', uid=OTHER)
        self.assertEqual(status, 409)
        self.assertIn('alex is playing Super Mario World.sfc', body['error'])
        self.assertEqual(self.state()['file'], 'Super Mario World.sfc', 'the game goes on')
        self.assertEqual(len(self.events('start')), 1)
        # replace: false is the same as leaving it out.
        self.assertEqual(self.play('nes', 'Static Runner.nes', replace=False)[0], 409)
        self.assertEqual(self.play('nes', 'Static Runner.nes', replace=True, user='mallory', uid=OTHER), (204, None))
        ev = self.events()
        self.assertEqual([e['event'] for e in ev], ['start', 'exit', 'start'], 'the old game quits before the new one starts')
        self.assertEqual(ev[1]['how'], 'asked')
        self.assertEqual(ev[2]['args'][1], os.path.join(self.cores, 'mesen_libretro.so'), 'Mesen first for the NES')
        st = self.state()
        self.assertEqual((st['system'], st['file'], st['user']), ('nes', 'Static Runner.nes', 'mallory'))

    def test_stop_asks_retroarch_to_quit_and_says_so_after(self):
        self.ctl()
        self.assertEqual(self.ask('POST', '/tv/stop'), (204, None), 'nothing to stop is fine')
        self.put('gba/Advance.gba')
        self.assertEqual(self.play('gba', 'Advance.gba')[0], 204)
        wait_for(lambda: self.events('start'))
        self.assertEqual(self.ask('POST', '/tv/stop'), (204, None))
        self.assertEqual([e['how'] for e in self.events('exit')], ['asked'])
        st = self.state()
        self.assertFalse(st['running'])
        self.assertEqual({k: st['last'][k] for k in ('system', 'file', 'user_id', 'status')},
                         {'system': 'gba', 'file': 'Advance.gba', 'user_id': UID, 'status': 0})

    def test_a_retroarch_that_will_not_quit_is_closed(self):
        self.ctl(stubborn=True)
        self.play('snes', 'Super Mario World.sfc')
        wait_for(lambda: self.events('start'))
        t = time.time()
        self.assertEqual(self.ask('POST', '/tv/stop'), (204, None))
        self.assertGreater(time.time() - t, 1.5, 'it had its 2 seconds first')
        self.assertEqual([e['event'] for e in self.events()], ['start', 'ignored'])
        st = self.state()
        self.assertFalse(st['running'])
        self.assertEqual(st['last']['status'], -signal.SIGKILL)
        self.assertIn("didn't quit within 2 seconds", self.log_text())

    def test_quitting_on_the_tv_ends_the_game_too(self):
        quit_file = os.path.join(self.dir, 'quit')
        self.ctl(quit=quit_file)
        self.play('snes', 'Super Mario World.sfc')
        wait_for(lambda: self.events('start'))
        open(quit_file, 'w').close()
        wait_for(lambda: not self.state()['running'], what='the game to end')
        self.assertEqual(self.events('exit')[0]['how'], 'pad')
        self.assertEqual(self.state()['last']['status'], 0)

    def test_retroarch_closing_straight_away_is_an_error(self):
        self.ctl(exit=3)
        status, body = self.play('snes', 'Super Mario World.sfc')
        self.assertEqual(status, 502)
        self.assertIn('closed straight away (status 3)', body['error'])
        self.assertIn('kiosk.log', body['error'])
        self.assertEqual(self.state()['last']['status'], 3)

    def test_the_launcher_stopping_stops_the_game_and_puts_its_save_back(self):
        self.ctl(write='SAVED')
        self.play('snes', 'Super Mario World.sfc')
        wait_for(lambda: self.events('start'))
        self.end()
        self.assertEqual([e['how'] for e in self.events('exit')], ['asked'])
        self.assertEqual(self.saves.files[(UID, '/games/saves/snes/Super Mario World.srm')], b'SAVED')
        self.assertFalse(os.path.exists(self.sock), 'its socket goes with it')

    def test_a_socket_left_behind_is_taken_over(self):
        self.end()
        self.assertFalse(os.path.exists(self.sock))
        with socket.socket(socket.AF_UNIX) as s:
            s.bind(self.sock)   # nobody listening on it
        self.start()
        self.assertEqual(self.state()['running'], False)
        self.assertEqual(os.stat(self.sock).st_mode & 0o777, 0o660)

    # ---------- Which games ----------

    def test_names_that_leave_the_games_folder_are_refused(self):
        self.ctl()
        bad = [('snes', '../outside/secret.sfc', 400), ('snes', 'sub/x.sfc', 400), ('snes', '/etc/passwd.sfc', 400),
               ('snes', '.hidden.sfc', 400), ('snes', '..', 400), ('snes', '.', 400), ('snes', '', 400),
               ('snes', 'x\x00.sfc', 400), ('snes', 'x\n.sfc', 400), ('snes', 'a' * 300 + '.sfc', 400),
               ('snes', '\ud800.sfc', 400), ('nes', 'Packed.zip#../../../outside/secret.nes', 400),
               ('nes', 'Packed.zip#inside.nes', 400), ('nes', 'PACKED.7Z#inside.nes', 400),
               ('snes', 'Link.sfc', 404), ('snes', 'Missing.sfc', 404), ('../snes', 'Super Mario World.sfc', 400),
               ('snes/..', 'Super Mario World.sfc', 400), ('', 'x.sfc', 400)]
        for system, name, want in bad:
            status, body = self.play(system, name)
            self.assertEqual(status, want, f'{system!r} {name!r}')
            self.assertNotIn('SECRET', json.dumps(body))
        for body in ({'system': 'snes'}, {'file': 'x.sfc'}, {'system': ['snes'], 'file': 'x.sfc'},
                     {'system': 'snes', 'file': 5}, {'system': 'snes', 'file': 'Super Mario World.sfc', 'replace': 'yes'},
                     {'system': 'snes', 'file': 'Super Mario World.sfc', 'path': '/etc'}, ['snes', 'x.sfc'], 'snes'):
            self.assertEqual(self.ask('POST', '/tv/play', body)[0], 400, body)
        for raw in (b'{"system":"snes","system":"nes","file":"Static Runner.nes"}', b'{"system":', b'\xff\xfe',
                    b'{"system":"snes","file":"Super Mario World.sfc","replace":NaN}'):
            self.assertEqual(self.ask('POST', '/tv/play', raw)[0], 400, raw)
        self.assertEqual(self.events(), [], 'RetroArch never started')
        # A link that stays inside the folder is fine; RetroArch gets the name as asked, so the save
        # is named after it.
        self.assertEqual(self.play('snes', 'Alias.sfc')[0], 204)
        start = wait_for(lambda: self.events('start'))[0]
        self.assertEqual(start['args'][-1], os.path.join(self.games, 'snes', 'Alias.sfc'))
        self.assertTrue(start['args'][start['args'].index('--save') + 1].endswith('/Alias.srm'))

    def test_unknown_systems_and_file_types_are_refused(self):
        for system, name, why in (('dreamcast', 'x.cdi', "doesn't play that system"), ('NES', 'Static Runner.nes', "doesn't play"),
                                  ('snes', 'notes.txt', "isn't a Super Nintendo game: they're .sfc"),
                                  ('snes', 'Super Mario World', "isn't a Super Nintendo game"),
                                  ('nes', 'Super Mario World.sfc', "isn't a NES game"),
                                  ('psx', 'Blue.iso', 'need to be .chd or .pbp'), ('psx', 'Red.zip', 'need to be .chd or .pbp')):
            status, body = self.play(system, name)
            self.assertEqual(status, 400, name)
            self.assertIn(why, body['error'])
        self.assertEqual(self.events(), [])

    def test_a_missing_core_is_named(self):
        self.ctl()
        status, body = self.play('n64', 'Kart.z64')
        self.assertEqual(status, 503)
        self.assertIn('Nintendo 64 emulator', body['error'])
        self.assertIn('libretro-mupen64plus-next', body['error'])
        # The NES has two: without Mesen, Nestopia.
        os.unlink(os.path.join(self.cores, 'mesen_libretro.so'))
        self.assertEqual(self.play('nes', 'Static Runner.nes')[0], 204)
        start = wait_for(lambda: self.events('start'))[0]
        self.assertEqual(start['args'][1], os.path.join(self.cores, 'nestopia_libretro.so'))

    def test_the_playstation_needs_its_bios_in_small_letters(self):
        self.ctl()
        self.put('psx/SCPH5501.BIN', 'BIOS')
        status, body = self.play('psx', 'Red.chd')
        self.assertEqual(status, 503)
        self.assertIn('scph5501.bin (USA)', body['error'])
        self.put('psx/scph5502.bin', 'BIOS')
        self.assertEqual(self.play('psx', 'Red.chd')[0], 204)
        start = wait_for(lambda: self.events('start'))[0]
        self.assertEqual(start['args'][1], os.path.join(self.cores, 'mednafen_psx_hw_libretro.so'))

    @unittest.skipIf(os.geteuid() == 0, 'root reads everything')
    def test_a_game_the_tv_cannot_read_is_named(self):
        os.chmod(os.path.join(self.games, 'snes', 'Super Mario World.sfc'), 0)
        status, body = self.play('snes', 'Super Mario World.sfc')
        self.assertEqual(status, 503)
        self.assertIn('chmod a+r', body['error'])

    def test_retroarch_missing_is_named(self):
        self.end()
        self.start(WAPA_RETROARCH=os.path.join(self.dir, 'no-retroarch'))
        status, body = self.play('snes', 'Super Mario World.sfc')
        self.assertEqual(status, 503)
        self.assertIn("RetroArch didn't start", body['error'])
        self.assertFalse(self.state()['running'])

    # ---------- Requests ----------

    def test_requests_need_an_account_and_the_right_shape(self):
        for path, method in (('/tv/state', 'GET'), ('/tv/stop', 'POST'), ('/tv/play', 'POST')):
            # A GET goes without a body, as nginx sends it: the launcher doesn't read one, and
            # closing on a body still arriving can break the pipe before the answer is read.
            body = b'{}' if method == 'POST' else None
            self.assertEqual(self.ask(method, path, body, uid=None)[0], 403, path)
            self.assertEqual(self.ask(method, path, body, uid='A' * 32)[0], 403, path)
            self.assertEqual(self.ask(method, path, body, uid='a' * 31)[0], 403, path)
        self.assertEqual(self.ask('GET', '/tv/play')[0], 405)
        self.assertEqual(self.ask('POST', '/tv/state')[0], 405)
        self.assertEqual(self.ask('PUT', '/tv/stop')[0], 405)
        self.assertEqual(self.ask('GET', '/tv/other')[0], 404)
        self.assertEqual(self.ask('GET', '/tv/state?t=1')[0], 200, 'a query, as a browser may add, changes nothing')
        self.assertEqual(self.ask('GET', '/tv/states')[0], 404)
        self.assertEqual(self.ask('POST', '/tv/play', b'x' * 5000)[0], 413)
        # The name shown is plain characters only, and never more than 64.
        self.ctl()
        self.play('snes', 'Super Mario World.sfc', user='<b>' + 'x' * 100)
        self.assertEqual(self.state()['user'], '_b_' + 'x' * 61)

    # ---------- Saves ----------

    def test_the_accounts_save_comes_before_the_game_and_goes_back_after(self):
        key = (UID, '/games/saves/snes/Super Mario World.srm')
        self.saves.files[key] = b'OLD'
        self.saves.files[(OTHER, key[1])] = b'NOT YOURS'
        self.ctl(write='NEW')
        self.play('snes', 'Super Mario World.sfc')
        start = wait_for(lambda: self.events('start'))[0]
        self.assertEqual(start['srm'], 'OLD', "the account's save was in place when RetroArch started")
        self.assertEqual(self.saves.calls, [('GET', UID, key[1], None)])
        self.ask('POST', '/tv/stop')
        self.assertEqual(self.saves.puts(), [('PUT', UID, key[1], b'NEW')])
        self.assertEqual(self.saves.files[(OTHER, key[1])], b'NOT YOURS')
        self.assertIn('Super Mario World.srm went to the saves service', self.log_text())
        # Names go %-encoded, and the save under the game's own name.
        self.put('snes/A #1 & 100%.sfc')
        self.ctl()
        self.play('snes', 'A #1 & 100%.sfc')
        wait_for(lambda: len(self.events('start')) == 2)
        self.assertEqual(self.saves.calls[-1], ('GET', UID, '/games/saves/snes/A #1 & 100%.srm', None))

    def test_an_unchanged_save_is_not_sent(self):
        self.saves.files[(UID, '/games/saves/snes/Super Mario World.srm')] = b'SAME'
        self.ctl(write='SAME')
        self.play('snes', 'Super Mario World.sfc')
        wait_for(lambda: self.events('start'))
        self.ask('POST', '/tv/stop')
        self.assertEqual(self.saves.puts(), [])
        # Nor a game that saves nothing.
        self.ctl()
        self.play('snes', 'Other Game (USA).smc')
        wait_for(lambda: len(self.events('start')) == 2)
        self.ask('POST', '/tv/stop')
        self.assertEqual(self.saves.puts(), [])

    def test_saves_per_account_and_a_save_the_account_no_longer_has(self):
        # Another account's save on the TV is never in the way; a save the service doesn't have
        # (any more) is put aside, so the game starts without one.
        mine = self.srm('snes', 'Super Mario World')
        os.makedirs(os.path.dirname(mine))
        with open(mine, 'wb') as f:
            f.write(b'STALE')
        self.ctl()
        self.play('snes', 'Super Mario World.sfc')
        start = wait_for(lambda: self.events('start'))[0]
        self.assertIsNone(start['srm'])
        with open(mine + '.bak', 'rb') as f:
            self.assertEqual(f.read(), b'STALE')
        self.ask('POST', '/tv/play', {'system': 'snes', 'file': 'Super Mario World.sfc', 'replace': True}, uid=OTHER)
        start = wait_for(lambda: len(self.events('start')) == 2 and self.events('start'))[1]
        self.assertEqual(start['args'][start['args'].index('--save') + 1], self.srm('snes', 'Super Mario World', OTHER))

    def test_replacing_a_game_puts_its_save_back_before_the_next_one_fetches(self):
        self.ctl(write='FIRST')
        self.play('snes', 'Super Mario World.sfc')
        wait_for(lambda: self.events('start'))
        self.ctl(write='SECOND')
        self.assertEqual(self.play('snes', 'Super Mario World.sfc', replace=True)[0], 204)
        second = wait_for(lambda: len(self.events('start')) == 2 and self.events('start'))[1]
        self.assertEqual(second['srm'], 'FIRST')
        methods = [c[0] for c in self.saves.calls]
        self.assertEqual(methods, ['GET', 'PUT', 'GET'])

    def test_without_the_saves_service_the_game_plays_and_its_save_goes_later(self):
        self.saves.close()
        self.saves = None
        self.ctl(write='TV ONLY')
        self.assertEqual(self.play('snes', 'Super Mario World.sfc'), (204, None))
        start = wait_for(lambda: self.events('start'))[0]
        self.assertIsNone(start['srm'])
        self.assertEqual(self.ask('POST', '/tv/stop'), (204, None))
        mine = self.srm('snes', 'Super Mario World')
        with open(mine, 'rb') as f:
            self.assertEqual(f.read(), b'TV ONLY')
        self.assertTrue(os.path.exists(mine + '.unsent'))
        log = self.log_text()
        self.assertIn("the saves service isn't there", log)
        self.assertIn("couldn't go to the saves service", log)
        # The service is back, with an older save: the TV's copy is kept (not overwritten), played
        # with, and sent after, even though the game didn't change it this time.
        self.saves = SavesStandIn(self.saves_sock)
        self.saves.files[(UID, '/games/saves/snes/Super Mario World.srm')] = b'OLDER'
        self.ctl()
        self.play('snes', 'Super Mario World.sfc')
        start = wait_for(lambda: len(self.events('start')) == 2 and self.events('start'))[1]
        self.assertEqual(start['srm'], 'TV ONLY')
        self.assertEqual([c[0] for c in self.saves.calls], [], 'not even asked: the TV has the newest')
        self.ask('POST', '/tv/stop')
        self.assertEqual(self.saves.puts(), [('PUT', UID, '/games/saves/snes/Super Mario World.srm', b'TV ONLY')])
        self.assertFalse(os.path.exists(mine + '.unsent'))


class Systems(unittest.TestCase):
    def test_the_tv_knows_the_systems_and_files_the_games_page_does(self):
        with open(os.path.join(ROOT, 'web', 'js', 'games.js'), encoding='utf-8') as f:
            js = f.read()
        found = {m[1]: {e.strip().strip("'") for e in m[2].split(',')}
                 for m in re.finditer(r"\{ dir: '(\w+)'.*?ext: \[([^\]]*)\]", js)}
        archives = set(re.search(r"GAME_ARCHIVES = \[([^\]]*)\]", js)[1].replace("'", '').replace(' ', '').split(','))
        self.assertEqual(set(found), set(L.SYSTEMS))
        for d, ext in found.items():
            tv = set(L.SYSTEMS[d]['ext']) | set(L.SYSTEMS[d].get('not_on_tv', ()))
            self.assertEqual(tv, ext | archives, d)

    def test_the_games_page_offers_play_on_tv_for_the_files_the_tv_takes(self):
        # games.js's tvTakes: a system's tv list where it has one, else its files and the archives.
        with open(os.path.join(ROOT, 'web', 'js', 'games.js'), encoding='utf-8') as f:
            js = f.read()
        archives = set(re.search(r"GAME_ARCHIVES = \[([^\]]*)\]", js)[1].replace("'", '').replace(' ', '').split(','))
        words = lambda s: {e.strip().strip("'") for e in s.split(',')}
        seen = set()
        for line in re.finditer(r"^\s*\{ dir: '(\w+)'.*$", js, re.M):
            d = line[1]
            ext = words(re.search(r"\bext: \[([^\]]*)\]", line[0])[1])
            tv = re.search(r"\btv: \[([^\]]*)\]", line[0])
            offered = words(tv[1]) if tv else ext | archives
            self.assertEqual(offered, set(L.SYSTEMS[d]['ext']), d)
            seen.add(d)
        self.assertEqual(seen, set(L.SYSTEMS))

    def test_install_sh_installs_every_core_the_tv_uses(self):
        with open(os.path.join(ROOT, 'install.sh'), encoding='utf-8') as f:
            src = f.read()
        pkgs = set(re.search(r'^TV_PACKAGES=\(([^)]*)\)', src, re.M)[1].split())
        self.assertIn('retroarch', pkgs)
        for s in L.SYSTEMS.values():
            for _, package in s['cores']:
                self.assertIn(package, pkgs)
        # Cores by the names their Arch packages install (archlinux.org's file lists, December 2026).
        cores = {c for s in L.SYSTEMS.values() for c, _ in s['cores']}
        self.assertEqual(cores, {'mesen', 'nestopia', 'snes9x', 'gambatte', 'mgba', 'genesis_plus_gx',
                                 'mupen64plus_next', 'mednafen_psx_hw'})


if __name__ == '__main__':
    unittest.main()
