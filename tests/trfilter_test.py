#!/usr/bin/env python3
# Tests for tr-filter.py: what each downloads level may send to Transmission (the allow-list,
# call by call and argument by argument), then the filter itself, run as nginx runs it (one
# request on standard input) and as a small server, in front of a fake Transmission.
#   python3 tests/trfilter_test.py
import base64
import importlib.util
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.dont_write_bytecode = True
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
FILTER = os.path.join(ROOT, 'tr-filter.py')
spec = importlib.util.spec_from_file_location('trfilter', FILTER)
F = importlib.util.module_from_spec(spec)
spec.loader.exec_module(F)

DL = '/srv/downloads'
TORRENT = base64.b64encode(b'd8:announce3:abc4:infod4:name1:xee').decode()
MAGNET = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=x&tr=udp%3A%2F%2Ftracker%3A1337'


def ok(level, method, args=None, folders=(DL,)):
    msg = {'method': method} if args is None else {'method': method, 'arguments': args}
    return F.check(level, msg, lambda: iter(folders))


class AllowList(unittest.TestCase):
    def refused(self, level, method, args=None, folders=(DL,), why=None):
        with self.assertRaises(F.Refused) as e:
            ok(level, method, args, folders)
        if why:
            self.assertRegex(str(e.exception), why)

    # ---------- what the app sends (web/js/downloads.js, notify.js) ----------

    def test_the_apps_own_calls_pass_for_manage(self):
        calls = [
            ('session-get', {'fields': sorted(F.SESSION_FIELDS)}),
            ('torrent-get', {'fields': ['id', 'name', 'status', 'percentDone']}),
            ('torrent-get', {'fields': ['id', 'name', 'percentDone', 'hashString']}),
            ('free-space', {'path': DL}),
            ('free-space', {'path': DL + '/'}),
            ('torrent-start', {'ids': [3]}),
            ('torrent-stop', {'ids': [3]}),
            ('torrent-start', {}),
            ('torrent-stop', None),
            ('torrent-start-now', {'ids': [3]}),
            ('torrent-reannounce', {'ids': [3]}),
            ('queue-move-top', {'ids': [3]}),
            ('queue-move-up', {'ids': [3]}),
            ('queue-move-down', {'ids': [3]}),
            ('queue-move-bottom', {'ids': ['0123456789abcdef0123456789ABCDEF01234567']}),
            ('torrent-remove', {'ids': [3], 'delete-local-data': True}),
            ('torrent-remove', {'ids': [3], 'delete-local-data': False}),
            ('torrent-remove', {'ids': [3]}),
            ('torrent-add', {'filename': MAGNET}),
            ('torrent-add', {'filename': 'https://nyaa.si/download/1789000.torrent'}),
            ('torrent-add', {'filename': 'http://8.8.8.8/x.torrent'}),
            ('torrent-add', {'metainfo': TORRENT}),
            ('torrent-add', {'metainfo': TORRENT, 'paused': True, 'download-dir': DL + '/tv'}),
            ('torrent-add', {'filename': MAGNET, 'download-dir': DL + '/movies'}),
            ('torrent-add', {'filename': MAGNET, 'download-dir': DL}),
            ('session-set', {'alt-speed-enabled': True}),
            ('session-set', {'speed-limit-down-enabled': False, 'speed-limit-up-enabled': False, 'alt-speed-enabled': False, 'alt-speed-time-enabled': False}),
            ('session-set', {
                'speed-limit-down-enabled': True, 'speed-limit-down': 5000, 'speed-limit-up-enabled': True, 'speed-limit-up': 500,
                'alt-speed-down': 2000, 'alt-speed-up': 200, 'seedRatioLimited': True, 'seedRatioLimit': 2.5,
                'peer-limit-per-torrent': 50, 'peer-limit-global': 200, 'dht-enabled': True, 'pex-enabled': True,
                'lpd-enabled': False, 'utp-enabled': True, 'alt-speed-time-enabled': True,
                'alt-speed-time-begin': 1140, 'alt-speed-time-end': 420, 'alt-speed-time-day': 62}),
        ]
        for method, args in calls:
            with self.subTest(method=method, args=args):
                out = ok('manage', method, args)
                self.assertEqual(out, {'method': method, 'arguments': args or {}})

    def test_the_tag_is_kept(self):
        self.assertEqual(F.check('manage', {'method': 'torrent-stop', 'arguments': {}, 'tag': 7}), {'method': 'torrent-stop', 'arguments': {}, 'tag': 7})
        with self.assertRaises(F.Refused):
            F.check('manage', {'method': 'torrent-stop', 'tag': 'x'})

    def test_every_field_the_page_asks_for_is_allowed(self):
        """Fields named in downloads.js and notify.js: a new one has to be added here too."""
        js = ''
        for f in ('downloads.js', 'notify.js'):
            with open(os.path.join(ROOT, 'web', 'js', f), encoding='utf-8') as fh:
                js += fh.read()
        for const, allowed in (('TR_FIELDS', F.TORRENT_FIELDS), ('TR_SESSION_FIELDS', F.SESSION_FIELDS)):
            body = re.search(const + r" = \[([^\]]*)\]", js).group(1)
            for name in re.findall(r"'([^']+)'", body):
                self.assertIn(name, allowed, f'{const}: {name}')
        for fields in re.findall(r"tr\('torrent-get', \{ fields: \[([^\]]*)\]", js):
            for name in re.findall(r"'([^']+)'", fields):
                self.assertIn(name, F.TORRENT_FIELDS, name)
        limits = js[js.index("if (how === 'unlimit')"):js.index("await tr('session-set', args)")]
        for args in re.findall(r"'([a-zA-Z-]+)': ", limits):
            self.assertIn(args, F.SESSION_SET, args)
        for method in set(re.findall(r"tr\('([a-z-]+)'", js)) | {'torrent-start', 'torrent-stop'}:
            self.assertIn(method, F.ALLOWED['manage'], method)

    # ---------- what manage may not ----------

    def test_calls_the_app_never_makes_are_refused(self):
        for method in ('torrent-set', 'torrent-set-location', 'torrent-rename-path', 'torrent-verify', 'blocklist-update',
                       'port-test', 'session-close', 'session-stats', 'group-set', 'group-get', 'queue-move', 'TORRENT-GET', '', None, 5):
            with self.subTest(method=method):
                with self.assertRaises(F.Refused):
                    F.check('manage', {'method': method, 'arguments': {}})

    def test_session_set_only_changes_the_limits(self):
        for key, value in (('download-dir', '/etc'), ('incomplete-dir', '/tmp'), ('script-torrent-done-enabled', True),
                           ('script-torrent-done-filename', '/bin/sh'), ('script-torrent-added-filename', '/x'),
                           ('script-torrent-done-seeding-filename', '/x'), ('rpc-whitelist', '*'), ('peer-port', 1),
                           ('port-forwarding-enabled', True), ('blocklist-url', 'http://x'), ('blocklist-enabled', True),
                           ('encryption', 'tolerated'), ('cache-size-mb', 9999), ('start-added-torrents', True),
                           ('rename-partial-files', False), ('trash-original-torrent-files', True), ('queue-stalled-minutes', 1),
                           ('default-trackers', 'http://x'), ('idle-seeding-limit', 1)):
            with self.subTest(key=key):
                self.refused('manage', 'session-set', {'alt-speed-enabled': True, key: value}, why='not one the app sends')
        self.refused('manage', 'session-set', {})

    def test_session_set_values_are_checked(self):
        for key, value in (('alt-speed-enabled', 1), ('alt-speed-enabled', 'true'), ('speed-limit-down', -1),
                           ('speed-limit-down', 1.5), ('speed-limit-down', True), ('speed-limit-down', 10 ** 9),
                           ('alt-speed-time-begin', 1440), ('alt-speed-time-day', 128), ('peer-limit-global', 70000),
                           ('seedRatioLimit', -1), ('seedRatioLimit', '2'), ('seedRatioLimit', None), ('dht-enabled', None)):
            with self.subTest(key=key, value=value):
                self.refused('manage', 'session-set', {key: value})

    def test_torrent_add_only_links_and_torrent_files(self):
        bad_links = ['/etc/passwd', 'file:///etc/passwd', '/var/lib/transmission/x.torrent', 'ftp://x/y.torrent',
                     'http://127.0.0.1:9091/transmission/rpc', 'http://localhost/x', 'http://foo.localhost/x',
                     'http://LOCALHOST./x', 'http://192.168.1.10/x.torrent', 'http://10.0.0.1/', 'http://172.16.0.1/',
                     'http://169.254.169.254/latest', 'http://[::1]/x', 'http://[fe80::1]/x', 'http://[::ffff:127.0.0.1]/x',
                     'http://0.0.0.0/x', 'http://127.1/x', 'http://2130706433/x', 'http://0x7f.1/x', 'http://100.64.0.1/x',
                     'http://user:pw@example.com/x', 'http://example.com:99999/x', 'http:///x', 'magnet:', 'MAGNET?x',
                     'magnet:?xt=x\nhttp://y', '', 'x' * 70000, 5, None, ['magnet:?xt=1']]
        for link in bad_links:
            with self.subTest(link=link):
                self.refused('manage', 'torrent-add', {'filename': link})
        for meta in ('not base64!', 'abc', '', 5, TORRENT + '\n'):
            with self.subTest(meta=meta):
                self.refused('manage', 'torrent-add', {'metainfo': meta})
        self.refused('manage', 'torrent-add', {}, why='one of them')
        self.refused('manage', 'torrent-add', {'filename': MAGNET, 'metainfo': TORRENT}, why='one of them')
        self.refused('manage', 'torrent-add', {'filename': MAGNET, 'paused': 'yes'})
        for key, value in (('cookies', 'a=b'), ('peer-limit', 5), ('files-wanted', [0]), ('bandwidthPriority', 1), ('labels', ['x']),
                           ('sequential_download', True), ('priority-high', [0])):
            with self.subTest(key=key):
                self.refused('manage', 'torrent-add', {'filename': MAGNET, key: value})

    def test_folders_only_the_download_folder_and_its_tv_and_movies(self):
        for path in ('/', '/etc', '/srv', '/srv/downloads2', DL + '/other', DL + '/tv/x', DL + '/../etc', DL + '/./tv',
                     DL + '/tv/..', 'srv/downloads', '', DL + '\n', 5, None):
            with self.subTest(path=path):
                self.refused('manage', 'torrent-add', {'filename': MAGNET, 'download-dir': path})
                self.refused('manage', 'free-space', {'path': path})
        self.refused('manage', 'free-space', {})
        self.refused('manage', 'free-space', {'path': DL}, folders=())
        # Transmission's own download folder counts too (an admin may have moved it).
        self.assertTrue(ok('manage', 'free-space', {'path': '/mnt/big/dl'}, folders=(DL, '/mnt/big/dl/')))
        self.assertTrue(ok('manage', 'torrent-add', {'filename': MAGNET, 'download-dir': '//srv//downloads/tv/'}))

    def test_folders_ask_transmission_only_when_needed(self):
        asked = []

        def folders():
            yield DL
            asked.append(1)
            yield '/mnt/other'
        F.check('manage', {'method': 'free-space', 'arguments': {'path': DL}}, folders)
        self.assertEqual(asked, [])
        F.check('manage', {'method': 'free-space', 'arguments': {'path': '/mnt/other/tv'}}, folders)
        self.assertEqual(asked, [1])

    def test_ids_and_fields_are_checked(self):
        for method in ('torrent-remove', 'torrent-reannounce', 'queue-move-top'):
            with self.subTest(method=method):
                self.refused('manage', method, {}, why='needs ids')
        for value in ([], [True], [-1], ['recently-active'], 'recently-active', [1.5], ['abc'], [[1]], list(range(10001))):
            with self.subTest(ids=value):
                self.refused('manage', 'torrent-stop', {'ids': value})
        self.refused('manage', 'torrent-remove', {'ids': [1], 'delete-local-data': 'yes'})
        self.refused('manage', 'torrent-get', {}, why='needs fields')
        self.refused('manage', 'torrent-get', {'fields': ['id', 'files']}, why='field')
        self.refused('manage', 'torrent-get', {'fields': ['id', 'downloadDir']})
        self.refused('manage', 'torrent-get', {'fields': []})
        self.refused('manage', 'torrent-get', {'fields': 'id'})
        self.refused('manage', 'torrent-get', {'fields': ['id'], 'format': 'table'})
        self.refused('manage', 'session-get', None, why='needs fields')
        self.refused('manage', 'session-get', {'fields': ['script-torrent-done-filename']})
        self.refused('manage', 'session-get', {'fields': ['rpc-whitelist']})

    def test_the_shape_of_the_request(self):
        for msg in ([], 'x', {'method': 'torrent-get', 'arguments': []}, {'method': 'torrent-get', 'arguments': {'fields': ['id']}, 'x': 1}):
            with self.subTest(msg=msg):
                with self.assertRaises(F.Refused):
                    F.check('manage', msg)
        for body in (b'{', b'\xff', b'[]', b'{"method":"torrent-stop","method":"session-set"}',
                     b'{"method":"session-set","arguments":{"alt-speed-down":NaN}}', b'[' * 100000):
            with self.subTest(body=body[:40]):
                with self.assertRaises(F.Refused):
                    F.check('manage', F.parse(body))

    # ---------- other levels ----------

    def test_view_may_only_read(self):
        self.assertTrue(ok('view', 'torrent-get', {'fields': ['id', 'name']}))
        self.assertTrue(ok('view', 'session-get', {'fields': ['version']}))
        for method, args in (('torrent-stop', {}), ('torrent-add', {'filename': MAGNET}), ('session-set', {'alt-speed-enabled': True}),
                             ('free-space', {'path': DL}), ('torrent-remove', {'ids': [1]})):
            with self.subTest(method=method):
                self.refused('view', method, args)
        self.refused('view', 'session-get', {'fields': ['rpc-whitelist']})

    def test_no_level_may_do_nothing(self):
        for level in ('', 'none', 'Manage', 'admin ', 'root'):
            with self.subTest(level=level):
                self.refused(level, 'torrent-get', {'fields': ['id']}, why='may not')


# ---------- The filter itself ----------

class FakeTransmission(BaseHTTPRequestHandler):
    seen = []
    session = 'sid-1'
    download_dir = DL

    def log_message(self, *args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        if self.headers.get('X-Transmission-Session-Id') != self.session:
            self.send_response(409)
            self.send_header('X-Transmission-Session-Id', self.session)
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        msg = json.loads(body)
        FakeTransmission.seen.append({'path': self.path, 'msg': msg, 'auth': self.headers.get('Authorization'), 'raw': body})
        args = {'download-dir': self.download_dir} if msg['method'] == 'session-get' else {}
        out = json.dumps({'result': 'success', 'arguments': args}).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(out)))
        self.end_headers()
        self.wfile.write(out)


def free_port():
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    port = s.getsockname()[1]
    s.close()
    return port


class Service(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tr = ThreadingHTTPServer(('127.0.0.1', 0), FakeTransmission)
        threading.Thread(target=cls.tr.serve_forever, daemon=True).start()
        cls.env = {**os.environ, 'TR_RPC': f'http://127.0.0.1:{cls.tr.server_address[1]}/transmission/rpc',
                   'WAPA_DOWNLOAD_DIR': '/srv/elsewhere', 'PYTHONDONTWRITEBYTECODE': '1'}
        cls.port = free_port()
        cls.proc = subprocess.Popen([sys.executable, '-I', FILTER, '--listen', str(cls.port)], env=cls.env,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        cls.proc.stdout.readline()

    @classmethod
    def tearDownClass(cls):
        cls.proc.kill()
        cls.proc.wait()
        cls.proc.stdout.close()
        cls.tr.shutdown()
        cls.tr.server_close()

    def setUp(self):
        FakeTransmission.seen.clear()

    def raw(self, data):
        with socket.create_connection(('127.0.0.1', self.port), timeout=10) as s:
            s.sendall(data)
            s.shutdown(socket.SHUT_WR)
            out = b''
            while True:
                chunk = s.recv(65536)
                if not chunk:
                    break
                out += chunk
        head, _, body = out.partition(b'\r\n\r\n')
        lines = head.decode('latin-1').split('\r\n')
        headers = {k.lower(): v.strip() for k, _, v in (l.partition(':') for l in lines[1:])}
        return int(lines[0].split()[1]), headers, body

    def post(self, msg, level='manage', sid='sid-1', auth='Basic dHI6c2VjcmV0', extra=''):
        body = msg if isinstance(msg, bytes) else json.dumps(msg).encode()
        head = f'POST /rpc HTTP/1.0\r\nContent-Length: {len(body)}\r\nContent-Type: application/json\r\n'
        if level is not None:
            head += f'X-Wapa-Downloads: {level}\r\n'
        if sid:
            head += f'X-Transmission-Session-Id: {sid}\r\n'
        if auth:
            head += f'Authorization: {auth}\r\n'
        return self.raw((head + extra + '\r\n').encode() + body)

    def test_allowed_calls_reach_transmission_with_its_sign_in(self):
        status, _, body = self.post({'method': 'torrent-get', 'arguments': {'fields': ['id', 'name']}})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)['result'], 'success')
        self.assertEqual(len(self.seen()), 1)
        self.assertEqual(self.seen()[0]['path'], '/transmission/rpc')
        self.assertEqual(self.seen()[0]['auth'], 'Basic dHI6c2VjcmV0')
        self.assertEqual(self.seen()[0]['msg'], {'method': 'torrent-get', 'arguments': {'fields': ['id', 'name']}})

    def seen(self):
        return FakeTransmission.seen

    def test_the_session_id_dance_passes_through(self):
        status, headers, _ = self.post({'method': 'torrent-stop'}, sid='')
        self.assertEqual(status, 409)
        self.assertEqual(headers['x-transmission-session-id'], 'sid-1')
        self.assertEqual(self.post({'method': 'torrent-stop'}, sid=headers['x-transmission-session-id'])[0], 200)

    def test_refused_calls_never_reach_transmission(self):
        for msg in ({'method': 'session-set', 'arguments': {'script-torrent-done-filename': '/bin/sh', 'script-torrent-done-enabled': True}},
                    {'method': 'torrent-add', 'arguments': {'filename': '/etc/passwd'}},
                    {'method': 'torrent-set-location', 'arguments': {'ids': [1], 'location': '/etc', 'move': True}},
                    {'method': 'blocklist-update'}, b'not json',
                    b'{"method":"torrent-get","arguments":{"fields":["id"]},"method":"session-set"}'):
            with self.subTest(msg=msg):
                status, _, body = self.post(msg)
                self.assertEqual(status, 403)
                self.assertRegex(json.loads(body)['result'], '^refused: ')
        self.assertEqual(self.post({'method': 'torrent-stop'}, level='view')[0], 403)
        self.assertEqual(self.post({'method': 'torrent-get', 'arguments': {'fields': ['id']}}, level=None)[0], 403)
        self.assertEqual(self.seen(), [])

    def test_what_was_checked_is_what_is_sent(self):
        # Python and Transmission might read a doubled name differently; it never gets that far,
        # and what goes on is written again from what was checked.
        status, _, _ = self.post(b'{"method":"torrent-stop", "arguments":{"ids":[1]} ,"tag":4}')
        self.assertEqual(status, 200)
        self.assertEqual(self.seen()[0]['raw'], b'{"method": "torrent-stop", "arguments": {"ids": [1]}, "tag": 4}')

    def test_admins_send_anything_as_it_is(self):
        raw = b'{"method":"session-set","arguments":{"download-dir":"/mnt/new"}}'
        self.assertEqual(self.post(raw, level='admin')[0], 200)
        self.assertEqual(self.seen()[0]['raw'], raw)

    def test_folders_from_transmission_itself(self):
        # WAPA_DOWNLOAD_DIR is /srv/elsewhere here; Transmission says /srv/downloads.
        self.assertEqual(self.post({'method': 'free-space', 'arguments': {'path': '/srv/elsewhere'}})[0], 200)
        self.assertEqual([s['msg']['method'] for s in self.seen()], ['free-space'])
        self.seen().clear()
        self.assertEqual(self.post({'method': 'free-space', 'arguments': {'path': DL}}, sid='stale')[0], 409)
        self.assertEqual(self.post({'method': 'free-space', 'arguments': {'path': DL}})[0], 200)
        self.assertEqual([s['msg']['method'] for s in self.seen()], ['session-get', 'session-get', 'free-space'])
        self.seen().clear()
        self.assertEqual(self.post({'method': 'free-space', 'arguments': {'path': '/etc'}})[0], 403)
        self.assertEqual([s['msg']['method'] for s in self.seen()], ['session-get'])

    def test_bad_requests(self):
        self.assertEqual(self.raw(b'GET /rpc HTTP/1.0\r\n\r\n')[0], 405)
        self.assertEqual(self.raw(b'POST /rpc HTTP/1.0\r\nX-Wapa-Downloads: manage\r\n\r\n')[0], 411)
        self.assertEqual(self.raw(b'POST /rpc HTTP/1.0\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n')[0], 411)
        self.assertEqual(self.raw(b'POST /rpc HTTP/1.0\r\nContent-Length: 99999999\r\n\r\n')[0], 413)
        self.assertEqual(self.raw(b'POST /rpc HTTP/1.0\r\nContent-Length: 50\r\n\r\n{"method"')[0], 400)
        self.assertEqual(self.raw(b'nonsense\r\n\r\n')[0], 400)
        self.assertEqual(self.seen(), [])

    def test_a_torrent_file_of_a_few_megabytes(self):
        meta = base64.b64encode(os.urandom(3 * 1024 * 1024)).decode()
        self.assertEqual(self.post({'method': 'torrent-add', 'arguments': {'metainfo': meta}})[0], 200)
        self.assertEqual(self.seen()[0]['msg']['arguments']['metainfo'], meta)

    def test_one_request_on_standard_input_as_systemd_runs_it(self):
        body = json.dumps({'method': 'torrent-get', 'arguments': {'fields': ['id']}}).encode()
        req = (f'POST /rpc HTTP/1.0\r\nContent-Length: {len(body)}\r\nX-Wapa-Downloads: manage\r\n'
               'X-Transmission-Session-Id: sid-1\r\n\r\n').encode() + body
        out = subprocess.run([sys.executable, '-I', FILTER], input=req, env=self.env, capture_output=True, timeout=20).stdout
        self.assertTrue(out.startswith(b'HTTP/1.0 200 OK\r\n'), out[:80])
        self.assertIn(b'"result": "success"', out)
        refused = subprocess.run([sys.executable, '-I', FILTER], input=req.replace(b'manage', b'view').replace(b'torrent-get', b'torrent-add'),
                                 env=self.env, capture_output=True, timeout=20).stdout
        self.assertTrue(refused.startswith(b'HTTP/1.0 403 Forbidden\r\n'), refused[:80])

    def test_transmission_down(self):
        env = {**self.env, 'TR_RPC': f'http://127.0.0.1:{free_port()}/transmission/rpc'}
        req = b'POST /rpc HTTP/1.0\r\nContent-Length: 24\r\nX-Wapa-Downloads: admin\r\n\r\n{"method":"torrent-get"}'
        out = subprocess.run([sys.executable, '-I', FILTER], input=req, env=env, capture_output=True, timeout=20).stdout
        self.assertTrue(out.startswith(b'HTTP/1.0 502 '), out[:80])


if __name__ == '__main__':
    unittest.main()
