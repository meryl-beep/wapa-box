#!/usr/bin/env python3
# Tests for saves.py: the names and addresses it keeps saves under, then the service itself, as a
# small server (as nginx would ask it, with the account in X-Wapa-User-Id) and as systemd runs it
# (one request on standard input): identity, sizes, the account's limits, atomic replace with a
# backup, and links planted in the saves folder.
#   python3 tests/saves_test.py
import concurrent.futures
import errno
import http.client
import importlib.util
import io
import json
import os
import re
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.parse
from unittest import mock

sys.dont_write_bytecode = True
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
SAVES = os.path.join(ROOT, 'saves.py')
spec = importlib.util.spec_from_file_location('saves', SAVES)
S = importlib.util.module_from_spec(spec)
spec.loader.exec_module(S)

ALICE = 'a' * 32
BOB = 'b' * 32


class Names(unittest.TestCase):
    def test_a_games_file_name_with_srm_or_state_is_a_save(self):
        for name in ['Static Runner.srm', 'Super Mario World (USA).state', 'Pokémon Red.srm', 'Zelda - A Link to the Past [!].srm',
                     "Kirby's Dream Land.v1.1.srm", 'x.srm', 'ドラゴンクエスト.state', 'a' * 246 + '.srm']:
            self.assertEqual(S.save_name(name), name, name)

    def test_anything_else_is_not(self):
        for name in ['', 'x', '.srm', '.state', 'x.sav', 'x.SRM', 'x.srm.bak', 'x.state.tmp', '.hidden.srm', '.tmp-0123.srm',
                     'a..b.srm', '..srm', '../x.srm', 'a/b.srm', 'a\\b.srm', 'a\x00b.srm', 'a\nb.srm', 'a\rb.srm', 'a\tb.srm',
                     'a\x7fb.srm', 'a​b.srm', 'a‮b.srm', 'a b.srm', 'ab.srm', 'a\ud800.srm',
                     'a' * 247 + '.srm', 'é' * 124 + '.state', None, 5]:
            self.assertIsNone(S.save_name(name), repr(name))

    def test_addresses(self):
        self.assertEqual(S.where('/games/saves/'), (None, None))
        self.assertEqual(S.where('/games/saves/nes/Static%20Runner.srm'), ('nes', 'Static Runner.srm'))
        self.assertEqual(S.where('/games/saves/snes/Pok%C3%A9mon%20Red%20(USA).state'), ('snes', 'Pokémon Red (USA).state'))
        self.assertEqual(S.where("/games/saves/psx/Final_Fantasy_VII_(Disc_1).srm"), ('psx', 'Final_Fantasy_VII_(Disc_1).srm'))
        for system in S.SYSTEMS:
            self.assertEqual(S.where(f'/games/saves/{system}/x.srm'), (system, 'x.srm'))

    def refused(self, target, status):
        with self.assertRaises(S.Answer) as e:
            S.where(target)
        self.assertEqual(e.exception.status, status, target)
        self.assertTrue(e.exception.why, target)

    def test_ways_out_of_the_folder_and_odd_addresses_are_refused(self):
        for target in ['/games/saves', '/games/list/nes/x.srm', '/games/list/../saves/nes/x.srm', '//games/saves/nes/x.srm',
                       'http://box/games/saves/nes/x.srm', '/games/saves/nes', '/games/saves/nes/a/b.srm', '/games/saves/nes/../nes/x.srm',
                       '/games/saves/../saves/nes/x.srm', '/games/saves/nes/x.srm/', '/games/saves//x.srm',
                       '/games/saves/dreamcast/x.srm', '/games/saves/NES/x.srm', '/games/saves/..%2Fnes/x.srm', '/games/saves/.%2E/x.srm']:
            self.refused(target, 404)
        for target in ['', '/games/saves/nes/', '/games/saves/nes/a%2Fb.srm', '/games/saves/nes/a%2fb.srm', '/games/saves/nes/a%5Cb.srm',
                       '/games/saves/nes/..%2Fx.srm', '/games/saves/nes/%2E%2E%2F%2E%2E%2Fx.srm', '/games/saves/nes/%2Ehidden.srm',
                       '/games/saves/nes/..', '/games/saves/nes/%2E%2E', '/games/saves/nes/a%00b.srm', '/games/saves/nes/a%0Ab.srm',
                       '/games/saves/nes/%FF.srm', '/games/saves/nes/%C3.srm', '/games/saves/nes/x.sav', '/games/saves/nes/x.srm.bak',
                       '/games/saves/nes/x.srm?a=1', '/games/saves/?x', '/games/saves/nes/x.srm#y', '/games/saves/nes/x y.srm',
                       '/games/saves/nes/é.srm', '/games/saves/nes/x\x00.srm', '/games/saves/nes/x\t.srm']:
            self.refused(target, 400)

    def test_the_account_is_exactly_one_id_of_32_lowercase_hex(self):
        self.assertEqual(S.account({'x-wapa-user-id': [ALICE]}), ALICE)
        for ids in [None, [], [''], ['A' * 32], [ALICE[:-1]], [ALICE + '0'], [ALICE, ALICE], [ALICE, BOB], ['g' * 32],
                    ['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'], ['../' + ALICE[3:]], [ALICE + '\n'], [' ' + ALICE[1:]]]:
            with self.assertRaises(S.Answer) as e:
                S.account({} if ids is None else {'x-wapa-user-id': ids})
            self.assertEqual(e.exception.status, 401, ids)

    def test_the_systems_are_the_games_pages(self):
        with open(os.path.join(ROOT, 'install.sh'), encoding='utf-8') as f:
            folders = re.search(r'^GAME_SYSTEMS=\(([^)]*)\)', f.read(), re.M).group(1)
        self.assertEqual(tuple(folders.split()), S.SYSTEMS)


class Atomic(unittest.TestCase):
    """Storing: the new save is written beside the old one and renamed over it."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='wapa-saves-')
        self.addCleanup(shutil.rmtree, self.dir)
        patch = mock.patch.object(S, 'SAVES_DIR', self.dir)
        patch.start()
        self.addCleanup(patch.stop)
        self.folder = os.path.join(self.dir, ALICE, 'nes')
        self.path = os.path.join(self.folder, 'x.srm')

    def read(self, path):
        with open(path, 'rb') as f:
            return f.read()

    def leftovers(self):
        return [n for n in os.listdir(self.folder) if n.startswith('.tmp-')]

    def test_the_save_before_becomes_the_backup_and_the_new_one_is_a_new_file(self):
        S.store(ALICE, 'nes', 'x.srm', b'one')
        first = os.stat(self.path).st_ino
        S.store(ALICE, 'nes', 'x.srm', b'two')
        self.assertEqual(self.read(self.path), b'two')
        self.assertEqual(self.read(self.path + '.bak'), b'one')
        self.assertEqual(os.stat(self.path + '.bak').st_ino, first, 'the old file itself, never rewritten in place')
        self.assertNotEqual(os.stat(self.path).st_ino, first)
        self.assertEqual(self.leftovers(), [])

    def test_a_failed_rename_leaves_the_save_as_it_was(self):
        S.store(ALICE, 'nes', 'x.srm', b'one')
        real = os.replace

        def failing(src, dst, *a, **k):
            if dst == self.path:
                raise OSError(errno.EIO, 'the disk had trouble')
            return real(src, dst, *a, **k)
        with mock.patch.object(S.os, 'replace', failing):
            with self.assertRaises(OSError):
                S.store(ALICE, 'nes', 'x.srm', b'two')
            # And over HTTP: a 500 that says so.
            out = io.BytesIO()
            S.handle(io.BytesIO(b'PUT /games/saves/nes/x.srm HTTP/1.0\r\nX-Wapa-User-Id: ' + ALICE.encode()
                                + b'\r\nContent-Length: 5\r\n\r\nthree'), out)
            self.assertTrue(out.getvalue().startswith(b'HTTP/1.0 500 '))
            self.assertIn(b'"error"', out.getvalue())
        self.assertEqual(self.read(self.path), b'one')
        self.assertEqual(self.leftovers(), [], 'nothing left behind, even when the backup is the save itself')
        # The next store, after ones that stopped halfway, goes through as usual.
        S.store(ALICE, 'nes', 'x.srm', b'four')
        self.assertEqual(self.read(self.path), b'four')
        self.assertEqual(self.read(self.path + '.bak'), b'one')
        self.assertEqual(self.leftovers(), [])

    def test_a_failed_write_leaves_the_save_as_it_was(self):
        S.store(ALICE, 'nes', 'x.srm', b'one')
        with mock.patch.object(S.os, 'fsync', side_effect=OSError(errno.ENOSPC, 'full')):
            out = io.BytesIO()
            S.handle(io.BytesIO(b'PUT /games/saves/nes/x.srm HTTP/1.0\r\nX-Wapa-User-Id: ' + ALICE.encode()
                                + b'\r\nContent-Length: 3\r\n\r\ntwo'), out)
            self.assertTrue(out.getvalue().startswith(b'HTTP/1.0 507 '), 'a full disk says so')
        self.assertEqual(self.read(self.path), b'one')
        self.assertFalse(os.path.exists(self.path + '.bak'))
        self.assertEqual(self.leftovers(), [])

    def test_the_same_save_again_changes_nothing(self):
        S.store(ALICE, 'nes', 'x.srm', b'one')
        S.store(ALICE, 'nes', 'x.srm', b'two')
        ino = os.stat(self.path).st_ino
        S.store(ALICE, 'nes', 'x.srm', b'two')
        self.assertEqual(os.stat(self.path).st_ino, ino)
        self.assertEqual(self.read(self.path + '.bak'), b'one', 'the backup is still the one before')


def free_port():
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    port = s.getsockname()[1]
    s.close()
    return port


def request(method, target, uid=ALICE, body=None, extra=''):
    head = f'{method} {target} HTTP/1.0\r\n'
    if uid is not None:
        head += f'X-Wapa-User-Id: {uid}\r\n'
    if body is not None:
        head += f'Content-Length: {len(body)}\r\n'
    return (head + extra + '\r\n').encode('utf-8') + (body or b'')


def parse(out):
    head, _, body = out.partition(b'\r\n\r\n')
    lines = head.decode('latin-1').split('\r\n')
    headers = {k.lower(): v.strip() for k, _, v in (l.partition(':') for l in lines[1:])}
    return int(lines[0].split()[1]), headers, body


class Service(unittest.TestCase):
    MAX_FILE, MAX_ACCOUNT, MAX_FILES = 1000, 5000, 20

    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp(prefix='wapa-saves-')
        cls.env = {**os.environ, 'WAPA_SAVES_DIR': cls.dir, 'WAPA_SAVES_MAX_FILE': str(cls.MAX_FILE),
                   'WAPA_SAVES_MAX_ACCOUNT': str(cls.MAX_ACCOUNT), 'WAPA_SAVES_MAX_FILES': str(cls.MAX_FILES)}
        cls.port = free_port()
        cls.proc = subprocess.Popen([sys.executable, '-I', SAVES, '--listen', str(cls.port)], env=cls.env,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        cls.proc.stdout.readline()

    @classmethod
    def tearDownClass(cls):
        cls.proc.kill()
        cls.proc.wait()
        cls.proc.stdout.close()
        shutil.rmtree(cls.dir)

    def setUp(self):
        self.uid = secrets.token_hex(16)   # an account of its own for each test

    def raw(self, data):
        # A request refused before it was read through (no Content-Length, a body on a GET) ends
        # with a reset after the answer, as the service closes with bytes it didn't read.
        out = b''
        with socket.create_connection(('127.0.0.1', self.port), timeout=10) as s:
            try:
                s.sendall(data)
                s.shutdown(socket.SHUT_WR)
            except OSError:   # answered and gone already: the answer is still there to read
                pass
            try:
                while True:
                    chunk = s.recv(65536)
                    if not chunk:
                        break
                    out += chunk
            except ConnectionResetError:
                if not out:
                    raise
        return parse(out)

    def ask(self, method, target, body=None, uid=None, extra=''):
        return self.raw(request(method, target, self.uid if uid is None else uid, body, extra))

    def put(self, target, body, uid=None):
        return self.ask('PUT', target, body, uid)[0]

    def on_disk(self, *parts):
        return os.path.join(self.dir, self.uid, *parts)

    def test_no_account_no_saves(self):
        self.assertEqual(self.put('/games/saves/nes/x.srm', b'mine'), 204)
        for uid in ['', 'A' * 32, self.uid.upper(), self.uid[:-1], 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', f'{self.uid}, {BOB}']:
            for method, target, body in [('GET', '/games/saves/', None), ('GET', '/games/saves/nes/x.srm', None), ('PUT', '/games/saves/nes/x.srm', b'theirs')]:
                status, _, body_out = self.ask(method, target, body, uid=uid)
                self.assertEqual(status, 401, (uid, method, target))
                self.assertNotIn(b'mine', body_out)
        status, _, body = self.raw(b'GET /games/saves/nes/x.srm HTTP/1.0\r\n\r\n')
        self.assertEqual(status, 401)
        self.assertIn(b'"error"', body)
        # Two ids, even the same one twice: refused.
        status, _, _ = self.ask('GET', '/games/saves/nes/x.srm', extra=f'X-Wapa-User-Id: {self.uid}\r\n')
        self.assertEqual(status, 401)
        self.assertNotIn(self.uid.upper(), os.listdir(self.dir))
        with open(self.on_disk('nes', 'x.srm'), 'rb') as f:
            self.assertEqual(f.read(), b'mine')

    def test_a_save_goes_in_and_comes_back(self):
        status, headers, body = self.ask('GET', '/games/saves/nes/Static%20Runner.srm')
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(body), {'error': 'no save yet'})
        self.assertEqual(self.put('/games/saves/nes/Static%20Runner.srm', b'\x00\x01SAVE\xff'), 204)
        status, headers, body = self.ask('GET', '/games/saves/nes/Static%20Runner.srm')
        self.assertEqual(status, 200)
        self.assertEqual(body, b'\x00\x01SAVE\xff')
        self.assertEqual(headers['content-type'], 'application/octet-stream')
        self.assertEqual(headers['cache-control'], 'no-store')
        self.assertEqual(headers['x-content-type-options'], 'nosniff')
        self.assertEqual(headers['content-length'], '7')
        status, headers, body = self.ask('HEAD', '/games/saves/nes/Static%20Runner.srm')
        self.assertEqual((status, headers['content-length'], body), (200, '7', b''))
        # Kept under the account, the system and the save's own name.
        self.assertTrue(os.path.isfile(self.on_disk('nes', 'Static Runner.srm')))
        self.assertEqual(self.put('/games/saves/snes/Pok%C3%A9mon%20Red.state', b'state'), 204)
        self.assertTrue(os.path.isfile(self.on_disk('snes', 'Pokémon Red.state')))
        status, headers, body = self.ask('GET', '/games/saves/')
        self.assertEqual(status, 200)
        self.assertEqual(headers['content-type'], 'application/json')
        listed = json.loads(body)
        self.assertEqual([(e['system'], e['file'], e['size']) for e in listed], [('nes', 'Static Runner.srm', 7), ('snes', 'Pokémon Red.state', 5)])
        for e in listed:
            self.assertIsInstance(e['when'], int)
            self.assertLess(abs(e['when'] - time.time()), 60)

    def test_each_account_has_its_own(self):
        other = secrets.token_hex(16)
        self.assertEqual(self.put('/games/saves/gba/x.srm', b'mine'), 204)
        self.assertEqual(self.ask('GET', '/games/saves/gba/x.srm', uid=other)[0], 404)
        self.assertEqual(json.loads(self.ask('GET', '/games/saves/', uid=other)[2]), [])
        self.assertEqual(self.put('/games/saves/gba/x.srm', b'theirs', uid=other), 204)
        self.assertEqual(self.ask('GET', '/games/saves/gba/x.srm')[2], b'mine')
        self.assertEqual(self.ask('GET', '/games/saves/gba/x.srm', uid=other)[2], b'theirs')

    def test_the_save_before_is_kept_as_a_backup(self):
        target = '/games/saves/n64/Mario.srm'
        self.assertEqual(self.put(target, b'one'), 204)
        self.assertFalse(os.path.exists(self.on_disk('n64', 'Mario.srm.bak')))
        self.assertEqual(self.put(target, b'two'), 204)
        self.assertEqual(self.put(target, b'two'), 204)
        with open(self.on_disk('n64', 'Mario.srm.bak'), 'rb') as f:
            self.assertEqual(f.read(), b'one', 'the same save again leaves the backup as it was')
        self.assertEqual(self.put(target, b'three'), 204)
        with open(self.on_disk('n64', 'Mario.srm.bak'), 'rb') as f:
            self.assertEqual(f.read(), b'two')
        self.assertEqual(self.ask('GET', target)[2], b'three')
        # Not a save of its own: not listed, and not asked for by its name.
        self.assertEqual([e['file'] for e in json.loads(self.ask('GET', '/games/saves/')[2])], ['Mario.srm'])
        self.assertEqual(self.ask('GET', target + '.bak')[0], 400)
        self.assertEqual(sorted(os.listdir(self.on_disk('n64'))), ['Mario.srm', 'Mario.srm.bak'], 'nothing left behind')

    def test_sizes(self):
        target = '/games/saves/gb/x.srm'
        self.assertEqual(self.put(target, b'x' * self.MAX_FILE), 204)
        status, _, body = self.ask('PUT', target, b'y' * (self.MAX_FILE + 1))
        self.assertEqual(status, 413)
        self.assertIn('at most', json.loads(body)['error'])
        self.assertEqual(self.ask('GET', target)[2], b'x' * self.MAX_FILE)
        self.assertEqual(self.put(target, b''), 400, 'an empty save')
        # Content-Length, once and plain; no chunks.
        for extra in ['', 'Content-Length: -1\r\n', 'Content-Length: 1e3\r\n', 'Content-Length: 3\r\nContent-Length: 3\r\n',
                      'Transfer-Encoding: chunked\r\nContent-Length: 3\r\n']:
            status, _, _ = self.raw(request('PUT', target, self.uid, None, extra) + b'abc')
            self.assertEqual(status, 411, extra)
        # Shorter than it said.
        status, _, _ = self.raw(request('PUT', target, self.uid, None, 'Content-Length: 10\r\n') + b'abc')
        self.assertEqual(status, 400)
        self.assertEqual(self.ask('GET', target)[2], b'x' * self.MAX_FILE, 'the save is as it was')
        # Too many headers.
        self.assertEqual(self.ask('GET', target, extra='X-Pad: ' + 'p' * 17000 + '\r\n')[0], 400)

    def test_an_account_has_room_for_so_much_backups_included(self):
        for i in range(5):
            self.assertEqual(self.put(f'/games/saves/psx/game{i}.srm', b's' * 1000), 204, i)
        status, _, body = self.ask('PUT', '/games/saves/psx/game5.srm', b's')
        self.assertEqual(status, 413)
        self.assertIn('full', json.loads(body)['error'])
        self.assertEqual(self.put('/games/saves/psx/game0.srm', b't' * 1000), 413, 'a change would need room for the backup')
        self.assertEqual(self.ask('GET', '/games/saves/psx/game0.srm')[2], b's' * 1000)
        self.assertEqual(self.put('/games/saves/psx/game0.srm', b's' * 1000), 204, 'the same save again needs no room')
        self.assertEqual(self.put('/games/saves/psx/game5.srm', b's', uid=secrets.token_hex(16)), 204, 'other accounts have their own room')

    def test_an_account_has_room_for_so_many_files(self):
        for i in range(self.MAX_FILES):
            self.assertEqual(self.put(f'/games/saves/megadrive/g{i}.state', b'1'), 204, i)
        self.assertEqual(self.put('/games/saves/megadrive/one-more.state', b'1'), 413)
        self.assertEqual(self.put('/games/saves/megadrive/g0.state', b'2'), 413, 'its backup would be one more')

    def test_writers_take_turns_so_the_limits_hold(self):
        with concurrent.futures.ThreadPoolExecutor(10) as pool:
            got = list(pool.map(lambda i: self.put(f'/games/saves/snes/g{i}.srm', b'z' * 1000), range(10)))
        self.assertEqual(sorted(got), [204] * 5 + [413] * 5)
        self.assertEqual(len(json.loads(self.ask('GET', '/games/saves/')[2])), 5)

    def test_names_systems_and_methods(self):
        self.assertEqual(self.put('/games/saves/dreamcast/x.srm', b'x'), 404)
        self.assertEqual(self.put('/games/saves/nes/x.sav', b'x'), 400)
        for target in ['/games/saves/nes/..%2F..%2F..%2Fescaped.srm', '/games/saves/nes/%2E%2E%2Fescaped.srm', '/games/saves/nes/a%2Fescaped.srm']:
            self.assertEqual(self.put(target, b'x'), 400, target)
        self.assertEqual(self.put('/games/saves/../escaped.srm', b'x'), 404)
        for root, _, files in os.walk(self.dir):
            self.assertNotIn('escaped.srm', files, root)
        for method in ['POST', 'DELETE', 'PATCH', 'OPTIONS']:
            self.assertEqual(self.ask(method, '/games/saves/nes/x.srm', b'x')[0], 405, method)
        self.assertEqual(self.ask('PUT', '/games/saves/', b'[]')[0], 405)
        self.assertEqual(self.raw(b'nonsense\r\n\r\n')[0], 400)

    def test_files_and_folders_are_the_services_own(self):
        self.assertEqual(self.put('/games/saves/gbc/x.srm', b'x'), 204)
        self.assertEqual(stat.S_IMODE(os.stat(self.on_disk()).st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(os.stat(self.on_disk('gbc')).st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(os.stat(self.on_disk('gbc', 'x.srm')).st_mode), 0o600)

    def test_links_in_the_saves_folder_are_never_followed(self):
        outside = tempfile.mkdtemp(prefix='wapa-outside-')
        self.addCleanup(shutil.rmtree, outside)
        secret = os.path.join(outside, 'secret.srm')
        with open(secret, 'wb') as f:
            f.write(b'SECRET')
        # A save that's a link: not read, not listed, and storing replaces the link, not what it points at.
        self.assertEqual(self.put('/games/saves/nes/real.srm', b'real'), 204)
        os.symlink(secret, self.on_disk('nes', 'linked.srm'))
        os.symlink(outside, self.on_disk('nes', 'folder.srm'))
        status, _, body = self.ask('GET', '/games/saves/nes/linked.srm')
        self.assertEqual(status, 404)
        self.assertNotIn(b'SECRET', body)
        self.assertEqual([e['file'] for e in json.loads(self.ask('GET', '/games/saves/')[2])], ['real.srm'])
        self.assertEqual(self.put('/games/saves/nes/linked.srm', b'mine'), 204)
        self.assertFalse(os.path.islink(self.on_disk('nes', 'linked.srm')))
        with open(secret, 'rb') as f:
            self.assertEqual(f.read(), b'SECRET')
        # A system folder, or the account's, that's a link elsewhere: refused.
        os.symlink(outside, self.on_disk('psx'))
        for method, body in [('GET', None), ('PUT', b'x')]:
            status, _, out = self.ask(method, '/games/saves/psx/secret.srm', body)
            self.assertEqual(status, 500, method)
            self.assertNotIn(b'SECRET', out)
        other = secrets.token_hex(16)
        os.symlink(outside, os.path.join(self.dir, other))
        self.assertEqual(self.ask('GET', '/games/saves/', uid=other)[0], 500)
        self.assertEqual(self.put('/games/saves/nes/x.srm', b'x', uid=other), 500)
        self.assertEqual(sorted(os.listdir(outside)), ['secret.srm'])

    def test_as_the_tv_launcher_asks(self):
        # tv-launch.py (PLAN 2.10c): http.client's HTTP/1.1, the save's name quoted with safe=''.
        target = f"/games/saves/snes/{urllib.parse.quote('Super Metroid (USA) [!].srm', safe='')}"

        def call(method, body=None):
            conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=10)
            try:
                headers = {'X-Wapa-User-Id': self.uid}
                if body is not None:
                    headers['Content-Type'] = 'application/octet-stream'
                conn.request(method, target, body=body, headers=headers)
                res = conn.getresponse()
                return res.status, res.read()
            finally:
                conn.close()
        self.assertEqual(call('GET'), (404, b'{"error": "no save yet"}'))
        self.assertEqual(call('PUT', b'SRAM'), (204, b''))
        self.assertEqual(call('GET'), (200, b'SRAM'))
        self.assertTrue(os.path.isfile(self.on_disk('snes', 'Super Metroid (USA) [!].srm')))

    def test_one_request_on_standard_input_as_systemd_starts_it(self):
        def run(req):
            out = subprocess.run([sys.executable, '-I', SAVES], input=req, env=self.env, capture_output=True, timeout=20)
            self.assertEqual(out.returncode, 0, out.stderr)
            return parse(out.stdout)
        self.assertEqual(run(request('PUT', '/games/saves/gba/Golden%20Sun.srm', self.uid, b'GS'))[0], 204)
        status, _, body = run(request('GET', '/games/saves/gba/Golden%20Sun.srm', self.uid))
        self.assertEqual((status, body), (200, b'GS'))
        self.assertEqual(run(request('GET', '/games/saves/gba/Golden%20Sun.srm', None))[0], 401)
        self.assertEqual(run(b'')[0], 400, 'a connection that closes at once')


if __name__ == '__main__':
    unittest.main()
