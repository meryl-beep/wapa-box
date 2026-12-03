#!/usr/bin/env python3
# Tests for auth/wapa-auth.py. Each test starts the real service on a unix socket in a temporary
# directory, pointed at the small fake Jellyfin below, and talks to it the way nginx would.
#   python3 tests/auth_test.py
import base64
import hashlib
import hmac
import importlib.util
import json
import os
import re
import signal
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

sys.dont_write_bytecode = True   # loading the service below must not leave auth/__pycache__ behind

SERVICE = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'auth', 'wapa-auth.py')
CLIENT = 'MediaBrowser Client="wapa-box", Device="Browser", DeviceId="dev1", Version="1.0"'

ANA = 'a' * 32
BEN = 'b' * 32
CAT = 'c1c2c3c4-d1d2-e1e2-f1f2-a1a2a3a4a5a6'    # Jellyfin can write ids with dashes
ADMIN = 'd' * 32
SUSAN = 'e' * 32
API_KEY = '0123456789abcdef' * 2


def totp(secret, step):
    """Written apart from the service's, so the two check each other."""
    key = base64.b32decode(secret + '=' * (-len(secret) % 8))
    mac = hmac.new(key, struct.pack('>Q', step), hashlib.sha1).digest()
    at = mac[-1] & 15
    return '%06d' % ((struct.unpack('>I', mac[at:at + 4])[0] & 0x7fffffff) % 1000000)


def header_parts(header):
    """Jellyfin's own reading of the sign-in header (AuthorizationContext.GetParts), so a
    header that would fool Jellyfin fools this too. Without the URL decoding."""
    result, quoted, start, key = {}, False, 0, ''
    for i, c in enumerate(header):
        if c in '",':
            quoted = (not quoted) == (c == '"')
            if c == ',' and not quoted:
                if start < i:
                    result[key] = header[start:i].strip('"')
                    key = ''
                start = i + 1
        elif not quoted and c == '=':
            key = header[start:i].strip()
            start = i + 1
    if start < len(header):
        result[key] = header[start:].strip('"')
    return result


class FakeJellyfin:
    """The three Jellyfin routes the service uses, with a record of what it was sent."""

    def __init__(self):
        self.users = {
            'ana': {'Id': ANA, 'Name': 'ana', 'pw': 'ana-password', 'admin': False},
            'ben': {'Id': BEN, 'Name': 'ben', 'pw': 'ben-password', 'admin': False},
            'cat maria': {'Id': CAT, 'Name': 'Cat Maria', 'pw': 'cat-password', 'admin': False},
            'boss': {'Id': ADMIN, 'Name': 'boss', 'pw': 'boss-password', 'admin': True},
            'susan': {'Id': SUSAN, 'Name': 'susan', 'pw': 'susan-password', 'admin': False},
        }
        self.tokens = {}        # token -> user
        self.issued = []        # every token ever given out
        self.signed_out = []    # tokens the service signed out
        self.seen = []          # Authorization headers of sign-ins
        self.devices = {}       # token -> (user, DeviceId) of each sign-in
        self.mode = 'ok'        # or 'hang', 'error', 'junk'
        self.delay = {}         # name -> seconds to wait before answering
        self.items = {}         # item id -> what Jellyfin says about it
        self.item_gets = []     # (token, item id) of every item asked for
        self.api_key = API_KEY  # an admin's API key, for setup links
        self.me_calls = 0       # GET /Users/Me, to see /auth/session's answers kept
        self.me_down = False    # GET /Users/Me answers 500
        self.passwords = []     # (path, account id) of every password set
        self.password_mode = 'ok'   # or 'error', or 'legacy' (only /Users/{id}/Password)
        self.lock = threading.Lock()
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def send(self, status, body=None):
                data = body if isinstance(body, bytes) else json.dumps(body).encode() if body is not None else b''
                try:
                    self.send_response(status)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except OSError:
                    pass    # the service gave up waiting (the 'hang' test)

            def token(self):
                kind, _, rest = self.headers.get('Authorization', '').partition(' ')
                return header_parts(rest).get('Token', '') if kind == 'MediaBrowser' else ''

            def do_GET(self):
                user = fake.tokens.get(self.token())
                item = re.fullmatch(r'/Users/([0-9a-f-]+)/Items/([0-9a-f]+)', self.path)
                if item:    # an item, as the account whose sign-in asks sees it
                    fake.item_gets.append((self.token(), item.group(2)))
                    if not user or item.group(1).replace('-', '') != user['Id'].replace('-', ''):
                        return self.send(401)
                    if fake.mode == 'error':
                        return self.send(500)
                    return self.send(200, fake.items[item.group(2)]) if item.group(2) in fake.items else self.send(404)
                one = re.fullmatch(r'/Users/([0-9a-f]{32})', self.path)
                if one:     # one account, for an admin or the API key
                    if self.token() != fake.api_key and not (user and user['admin']):
                        return self.send(401 if not user else 403)
                    found = fake.by_id(one.group(1))
                    return self.send(200, fake.public(found)) if found else self.send(404)
                if self.path != '/Users/Me':
                    return self.send(404)
                fake.me_calls += 1
                if fake.me_down:
                    return self.send(500)
                if not user:
                    return self.send(401)
                self.send(200, fake.public(user))

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get('Content-Length') or 0))
                password = re.fullmatch(r'/Users/Password\?userId=([0-9a-f]{32})|/Users/([0-9a-f]{32})/Password', self.path)
                if password:
                    if self.token() != fake.api_key:
                        return self.send(401)
                    if fake.password_mode == 'error':
                        return self.send(500)
                    if fake.password_mode == 'legacy' and password.group(1):
                        return self.send(404)
                    found = fake.by_id(password.group(1) or password.group(2))
                    data = json.loads(body)
                    if not found or data.get('ResetPassword') or not data.get('NewPw'):
                        return self.send(404 if not found else 400)
                    found['pw'] = data['NewPw']
                    fake.passwords.append((self.path.split('?')[0], found['Id']))
                    return self.send(204)
                if self.path == '/Sessions/Logout':
                    with fake.lock:
                        if not fake.tokens.pop(self.token(), None):
                            return self.send(401)   # as Jellyfin: signing out needs a sign-in
                        fake.signed_out.append(self.token())
                    return self.send(204)
                if self.path != '/Users/AuthenticateByName':
                    return self.send(404)
                if fake.mode == 'hang':
                    time.sleep(3)
                    return self.send(500)
                if fake.mode == 'error':
                    return self.send(500)
                if fake.mode == 'junk':
                    return self.send(200, b'<html>not json</html>')
                data = json.loads(body)
                fake.seen.append(self.headers.get('Authorization', ''))
                # Jellyfin finds the account by the name in capitals, so "ſ" (long s) is an "s".
                user = fake.users.get(data['Username'].upper().lower())
                time.sleep(fake.delay.get(data['Username'].lower(), 0))
                if not user or user['pw'] != data['Pw']:
                    return self.send(401)
                kind, _, rest = self.headers.get('Authorization', '').partition(' ')
                device = header_parts(rest).get('DeviceId', '') if kind == 'MediaBrowser' else ''
                with fake.lock:
                    # As Jellyfin: signing in again on a device ends that device's other sign-ins.
                    for old, (who, dev) in list(fake.devices.items()):
                        if dev == device and who is user:
                            fake.tokens.pop(old, None)
                            del fake.devices[old]
                    token = 'tok%040x' % (len(fake.issued) + 1)
                    fake.issued.append(token)
                    fake.tokens[token] = user
                    fake.devices[token] = (user, device)
                # Odd spacing and an extra field: the service must hand this on byte for byte.
                self.send(200, ('{"User": {"Id":"%s","Name":"%s", "Policy":{"IsAdministrator":%s}},'
                                '  "AccessToken":"%s","ServerId":"srv",\n"Extra":[1, 2]}'
                                % (user['Id'], user['Name'], str(user['admin']).lower(), token)).encode())

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.url = 'http://127.0.0.1:%d' % self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True).start()

    def by_id(self, uid):
        return next((u for u in self.users.values() if u['Id'].replace('-', '') == uid), None)

    @staticmethod
    def public(user):
        return {'Id': user['Id'], 'Name': user['Name'], 'Policy': {'IsAdministrator': user['admin']}}

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class FakeAniList:
    """AniList's GraphQL endpoint, as far as the service uses it: whose a token is (Viewer), a
    show with the asking account's own entry (Media), saving an entry (SaveMediaListEntry), and
    an account's lists (MediaListCollection). Picks the answer by what the query names, and keeps
    every call."""

    def __init__(self):
        self.accounts = {}      # token -> {"id", "name"}
        self.media = {}         # AniList id -> {"episodes", "title"}
        self.entries = {}       # (token, AniList id) -> {"status", "progress"}
        self.lists = {}         # AniList account id -> {"CURRENT": [AniList ids], "PLANNING": [...], ...}
        self.calls = []         # (token, query, variables)
        self.mode = 'ok'        # or 'down' (500), 'busy' (429), 'hang', 'junk'
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def send(self, status, body):
                data = body if isinstance(body, bytes) else json.dumps(body).encode()
                try:
                    self.send_response(status)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except OSError:
                    pass

            def do_POST(self):
                sent = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)))
                kind, _, token = self.headers.get('Authorization', '').partition(' ')
                fake.calls.append((token if kind == 'Bearer' else '', sent['query'], sent['variables']))
                if fake.mode == 'hang':
                    time.sleep(3)
                if fake.mode in ('down', 'hang'):
                    return self.send(500, {'errors': [{'message': 'Internal Server Error', 'status': 500}]})
                if fake.mode == 'busy':
                    return self.send(429, {'errors': [{'message': 'Too Many Requests.', 'status': 429}]})
                if fake.mode == 'junk':
                    return self.send(200, b'<html>Cloudflare</html>')
                account = fake.accounts.get(token)
                if not account:     # as AniList: a token it doesn't know is a 400
                    return self.send(400, {'errors': [{'message': 'Invalid token', 'status': 400}], 'data': None})
                query, given = sent['query'], sent['variables']
                if 'SaveMediaListEntry' in query:
                    entry = {'status': given['status'], 'progress': given['progress']}
                    fake.entries[(token, given['mediaId'])] = entry
                    return self.send(200, {'data': {'SaveMediaListEntry': {'id': 1, **entry}}})
                if 'Viewer' in query:
                    return self.send(200, {'data': {'Viewer': account}})
                if 'MediaListCollection' in query:
                    # Every list the account has, whatever was asked: the service keeps only two.
                    lists = [{'status': k, 'entries': [{'mediaId': i} for i in ids]}
                             for k, ids in fake.lists.get(given['id'], {}).items()]
                    return self.send(200, {'data': {'MediaListCollection': {'lists': lists}}})
                media = fake.media.get(given['id'])
                if not media:
                    return self.send(404, {'errors': [{'message': 'Not Found.', 'status': 404}], 'data': {'Media': None}})
                return self.send(200, {'data': {'Media': {
                    'id': given['id'], 'episodes': media['episodes'], 'title': {'userPreferred': media['title']},
                    'mediaListEntry': fake.entries.get((token, given['id']))}}})

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.url = 'http://127.0.0.1:%d' % self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True).start()

    def saves(self):
        return [v for _, q, v in self.calls if 'SaveMediaListEntry' in q]

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class Case(unittest.TestCase):
    env = {}    # extra settings for the service, per test class

    def setUp(self):
        # Codes are handed out for the step the test starts in and the next one, so don't
        # start in a step's last moments.
        if time.time() % 30 > 27.5:
            time.sleep(30 - time.time() % 30 + 0.05)
        self.step = int(time.time()) // 30
        self.tmp = tempfile.TemporaryDirectory()
        self.sock = os.path.join(self.tmp.name, 'run', 'auth.sock')
        self.state = os.path.join(self.tmp.name, 'state')
        self.logfile = os.path.join(self.tmp.name, 'log')
        os.mkdir(os.path.dirname(self.sock))
        self.fake = FakeJellyfin()
        self.anilist = FakeAniList()
        self.conf = os.path.join(self.tmp.name, 'wapa-box.conf')     # setup.sh's saved settings
        self.keyfile = os.path.join(self.tmp.name, 'jellyfin.key')    # the API key setup links use
        with open(self.keyfile, 'w') as f:
            f.write(API_KEY + '\n')
        self.private = ['ana-password', 'ben-password', 'cat-password', 'boss-password', 'susan-password', API_KEY]
        self.expect_in_log = []     # 'error:' and the like, where a test brings one about
        self.proc = None
        self.start()

    def tearDown(self):
        self.stop()
        # Nothing secret in the log: no passwords, tokens, secrets, codes, or names typed.
        with open(self.logfile) as f:
            logged = f.read()
        for word in self.private + self.fake.issued:
            self.assertNotIn(word, logged)
        self.assertNotIn('Traceback', logged)
        self.assertNotIn('error:', logged)
        if 'could not save:' not in self.expect_in_log:
            self.assertNotIn('could not save:', logged)
        for words in self.expect_in_log:
            self.assertIn(words, logged)
        self.fake.close()
        self.anilist.close()
        self.tmp.cleanup()

    def service_env(self, **more):
        return {'PATH': os.environ.get('PATH', ''), 'WAPA_AUTH_SOCK': self.sock,
                'WAPA_AUTH_STATE': self.state, 'WAPA_JF': self.fake.url,
                'WAPA_ANILIST': self.anilist.url, 'WAPA_CONF': self.conf, 'WAPA_JF_KEY_FILE': self.keyfile,
                # Proxies set for this machine must not be used to reach Jellyfin (or AniList).
                'http_proxy': 'http://127.0.0.1:9', 'HTTP_PROXY': 'http://127.0.0.1:9',
                **self.env, **more}

    def start(self, wait=True, **more):
        env = self.service_env(**more)
        with open(self.logfile, 'a') as out:
            self.proc = subprocess.Popen([sys.executable, SERVICE], env=env, stdin=subprocess.DEVNULL,
                                         stdout=out, stderr=subprocess.STDOUT)
        if not wait:
            return
        for _ in range(500):
            if os.path.exists(self.sock):
                with socket.socket(socket.AF_UNIX) as probe:
                    try:
                        probe.connect(self.sock)
                        return
                    except OSError:
                        pass
            time.sleep(0.01)
        self.fail('the service did not start')

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            self.proc.wait(5)
        return self.proc.returncode

    def call(self, method, path, body=None, token=None, auth=CLIENT, raw=None, ip='10.0.0.1', headers=(), header='Authorization'):
        """One request, as nginx sends it. Returns (status, JSON or None, body bytes)."""
        data = raw if raw is not None else json.dumps(body).encode() if body is not None else b''
        lines = ['%s %s HTTP/1.0' % (method, path), 'Host: wapa']
        if ip:
            lines.append('X-Real-IP: ' + ip)
        if auth:
            lines.append(header + ': ' + auth + (', Token="%s"' % token if token else ''))
        if method == 'POST' and not any(h.lower().startswith('content-length') for h in headers):
            lines.append('Content-Length: %d' % len(data))
        lines.extend(headers)
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(10)
        s.connect(self.sock)
        answer = b''
        try:
            s.sendall('\r\n'.join(lines).encode() + b'\r\n\r\n' + data)
            while True:
                chunk = s.recv(65536)
                if not chunk:
                    break
                answer += chunk
        except (BrokenPipeError, ConnectionResetError):
            pass    # it answered and hung up before reading everything we sent
        finally:
            s.close()
        head, _, content = answer.partition(b'\r\n\r\n')
        self.last_head = head.decode()
        status = int(head.split()[1])
        try:
            parsed = json.loads(content) if content else None
        except ValueError:
            parsed = None
        return status, parsed, content

    def login(self, name, pw=None, code=None, **more):
        body = {'Username': name, 'Pw': pw if pw is not None else name.split()[0] + '-password'}
        if code is not None:
            body['Code'] = code
        return self.call('POST', '/auth/login', body, **more)

    def token(self, name):
        """A sign-in straight from the fake Jellyfin, as if made before two-step was on."""
        token = 'direct-' + name.split()[0]
        self.fake.tokens[token] = self.fake.users[name]
        self.private.append(token)
        return token

    def code(self, secret, offset=0):
        return totp(secret, self.step + offset)

    def turn_on(self, name):
        """Switches two-step sign-in on for an account. Uses up this step's code, so sign-ins
        after it use code(secret, 1). Returns (secret, recovery codes, token)."""
        token = self.token(name)
        status, setup, _ = self.call('POST', '/auth/2fa/setup', token=token)
        self.assertEqual(status, 200)
        self.private.append(setup['secret'])
        status, done, _ = self.call('POST', '/auth/2fa/enable', {'Code': self.code(setup['secret'])}, token=token)
        self.assertEqual(status, 200, done)
        self.private.extend(done['recoveryCodes'])
        return setup['secret'], done['recoveryCodes'], token


class Totp(unittest.TestCase):
    def test_rfc_6238_vectors(self):
        spec = importlib.util.spec_from_file_location('wapa_auth', SERVICE)
        service = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(service)
        secret = base64.b32encode(b'12345678901234567890').decode()
        # RFC 6238 appendix B, SHA1 rows, last six digits.
        for at, code in ((59, '287082'), (1111111109, '081804'), (1234567890, '005924'), (20000000000, '353130')):
            self.assertEqual(service.totp(secret, at // 30), code)
            self.assertEqual(totp(secret, at // 30), code)


class Login(Case):
    def test_without_two_step_passes_jellyfins_answer_on_unchanged(self):
        status, result, raw = self.login('ana')
        self.assertEqual(status, 200)
        self.assertIn(b'"Extra":[1, 2]}', raw)
        self.assertIn(b'{"User": {"Id":"', raw)
        self.assertIn(result['AccessToken'], self.fake.tokens)
        self.assertEqual(self.fake.signed_out, [])
        self.assertEqual(self.fake.seen, [CLIENT])   # the client's own header went to Jellyfin

    def test_an_old_token_in_the_header_is_not_sent_along(self):
        status, _, _ = self.login('ana', token='someone-elses')
        self.assertEqual(status, 200)
        self.assertEqual(self.fake.seen, [CLIENT])

    def test_the_client_header_is_written_again_for_jellyfin(self):
        # Jellyfin reads an open quote as swallowing whatever follows, a token added for the
        # sign-out included. Only the four known parts go on, each closed.
        self.turn_on('ana')
        odd = 'MediaBrowser Version="1.0",DeviceId="dev1" , Extra="x, Token=y", Device="Browser", Token="old", Client="wapa-box"'
        status, result, _ = self.login('ana', auth=odd)
        self.assertEqual((status, result), (401, {'error': 'code_required'}))
        self.assertEqual(self.fake.seen, [CLIENT])
        self.assertEqual(self.fake.signed_out, self.fake.issued)
        status, result, _ = self.login('ana', auth=CLIENT + ', X="')
        self.assertEqual((status, result), (400, {'error': 'bad_request'}))
        self.assertEqual(len(self.fake.issued), 1)
        # A signed-in call with a second token in a part Jellyfin would read differently.
        status, _, _ = self.call('GET', '/auth/2fa', auth='MediaBrowser Client="a", Token="direct-ana", X="')
        self.assertEqual(status, 401)
        status, _, _ = self.call('GET', '/auth/2fa', auth='MediaBrowser Token="direct-ana"')
        self.assertEqual(status, 401)   # who the client is, is needed too
        status, _, _ = self.call('GET', '/auth/2fa', auth='MediaBrowser Token="direct-ana", DeviceId="dev1"')
        self.assertEqual(status, 200)

    def test_older_x_emby_authorization_header_works_too(self):
        # The browser app sends Authorization; an older one sent X-Emby-Authorization.
        self.token('ana')
        status, _, _ = self.login('ana', header='X-Emby-Authorization')
        self.assertEqual(status, 200)
        status, _, _ = self.call('GET', '/auth/2fa', token='direct-ana', header='X-Emby-Authorization')
        self.assertEqual(status, 200)
        # Both: Authorization is the one read.
        status, _, _ = self.call('GET', '/auth/2fa', token='direct-ana',
                                 headers=['X-Emby-Authorization: ' + CLIENT + ', Token="nobody"'])
        self.assertEqual(status, 200)
        status, _, _ = self.call('GET', '/auth/2fa', token='nobody',
                                 headers=['X-Emby-Authorization: ' + CLIENT + ', Token="direct-ana"'])
        self.assertEqual(status, 401)

    def test_wrong_password(self):
        status, result, _ = self.login('ana', 'nope')
        self.assertEqual((status, result), (401, {'error': 'bad_login'}))
        status, result, _ = self.login('nobody', 'nope')
        self.assertEqual((status, result), (401, {'error': 'bad_login'}))

    def test_code_required_and_the_token_is_signed_out(self):
        self.turn_on('ana')
        status, result, _ = self.login('ana')
        self.assertEqual((status, result), (401, {'error': 'code_required'}))
        self.assertEqual(len(self.fake.issued), 1)
        self.assertEqual(self.fake.signed_out, self.fake.issued)
        self.assertNotIn(self.fake.issued[0], self.fake.tokens)
        status, result, _ = self.login('ana', code='')     # an empty code is no code
        self.assertEqual((status, result), (401, {'error': 'code_required'}))
        self.assertEqual(self.fake.signed_out, self.fake.issued)

    def test_wrong_password_with_two_step_says_only_bad_login(self):
        secret, _, _ = self.turn_on('ana')
        status, result, _ = self.login('ana', 'nope', code=self.code(secret, 1))
        self.assertEqual((status, result), (401, {'error': 'bad_login'}))

    def test_wrong_code_and_the_token_is_signed_out(self):
        secret, _, _ = self.turn_on('ana')
        wrong = '%06d' % ((int(self.code(secret, 1)) + 1) % 1000000)
        for code in (wrong, '12345', '1234567', 'abcdef', 'not-a-recovery-code'):
            status, result, _ = self.login('ana', code=code, ip='10.0.1.%d' % len(self.fake.issued))
            self.assertEqual((status, result), (401, {'error': 'bad_code'}), code)
            self.assertEqual(self.fake.signed_out, self.fake.issued)
            self.assertEqual(self.fake.tokens.keys(), {'direct-ana'})

    def test_right_code_signs_in(self):
        secret, _, _ = self.turn_on('ana')
        status, result, raw = self.login('ana', code=self.code(secret, 1))
        self.assertEqual(status, 200)
        self.assertIn(b'"Extra":[1, 2]}', raw)
        self.assertIn(result['AccessToken'], self.fake.tokens)
        self.assertEqual(self.fake.signed_out, [])

    def test_code_in_another_scripts_digits(self):
        secret, _, token = self.turn_on('ana')
        code = self.code(secret, 1)
        # A phone keyboard set to Arabic or Hindi types these; they are the same digits.
        arabic = code.translate({ord('0') + n: 0x0660 + n for n in range(10)})
        wrong = ('%06d' % ((int(code) + 1) % 1000000)).translate({ord('0') + n: 0x0966 + n for n in range(10)})
        status, result, _ = self.login('ana', code=wrong)
        self.assertEqual((status, result), (401, {'error': 'bad_code'}))
        self.assertEqual(self.fake.signed_out, self.fake.issued)
        status, _, _ = self.login('ana', code=arabic)
        self.assertEqual(status, 200)

    def test_a_code_that_is_not_plain_text_is_a_wrong_code(self):
        _, _, token = self.turn_on('ana')
        raws = [json.dumps({'Username': 'ana', 'Pw': 'ana-password', 'Code': code}).encode()
                for code in ('\u00e912345', '\u00b2\u00b2\u00b2\u00b2\u00b2\u00b2', 'abcd-efgh-ijkl-mn\u00f1o', '\U0001d7d8' * 5 + 'x')]
        raws.append(b'{"Username": "ana", "Pw": "ana-password", "Code": "\\ud800abc"}')    # half a character
        for n, raw in enumerate(raws):
            status, result, _ = self.call('POST', '/auth/login', raw=raw, ip='10.0.9.%d' % n)
            self.assertEqual((status, result), (401, {'error': 'bad_code'}), raw)
            self.assertEqual(self.fake.signed_out, self.fake.issued)
        self.assertEqual(self.fake.tokens.keys(), {'direct-ana'})
        # The same where it's switched on and off.
        self.call('POST', '/auth/2fa/reset/' + ANA, token=self.token('boss'))
        self.call('POST', '/auth/2fa/setup', token=token)
        for path in ('/auth/2fa/enable', '/auth/2fa/disable'):
            for raw in (b'{"Code": "\\u0661\\u0662\\u0663\\u0664\\u0665\\u0666"}', b'{"Code": "\\u00e912345"}',
                        b'{"Code": "\\ud800abc"}'):
                status, result, _ = self.call('POST', path, raw=raw, token=self.token('ben' if 'dis' in path else 'ana'))
                self.assertEqual((status, result), (403, {'error': 'bad_code'}), (path, raw))

    def test_code_typed_with_spaces(self):
        secret, _, _ = self.turn_on('ana')
        code = self.code(secret, 1)
        status, _, _ = self.login('ana', code=' %s %s ' % (code[:3], code[3:]))
        self.assertEqual(status, 200)

    def test_the_same_code_is_never_accepted_twice(self):
        secret, _, _ = self.turn_on('ana')
        # The code that switched it on was this step's, so it can't sign in.
        status, result, _ = self.login('ana', code=self.code(secret))
        self.assertEqual((status, result), (401, {'error': 'bad_code'}))
        status, _, _ = self.login('ana', code=self.code(secret, 1))
        self.assertEqual(status, 200)
        status, result, _ = self.login('ana', code=self.code(secret, 1))
        self.assertEqual((status, result), (401, {'error': 'bad_code'}))
        self.assertEqual(len(self.fake.signed_out), 2)   # only the two refused sign-ins
        self.assertIn('direct-ana', self.fake.tokens)

    def test_an_older_step_is_refused_after_a_newer_one(self):
        token = self.token('ana')
        _, setup, _ = self.call('POST', '/auth/2fa/setup', token=token)
        self.private.append(setup['secret'])
        self.call('POST', '/auth/2fa/enable', {'Code': self.code(setup['secret'], 1)}, token=token)
        status, result, _ = self.login('ana', code=self.code(setup['secret'], 0))
        self.assertEqual((status, result), (401, {'error': 'bad_code'}))

    def test_window_is_one_step_either_side(self):
        token = self.token('ana')
        _, setup, _ = self.call('POST', '/auth/2fa/setup', token=token)
        secret = setup['secret']
        self.private.append(secret)
        for offset in (-2, 2, -5, 40):
            status, result, _ = self.call('POST', '/auth/2fa/enable', {'Code': self.code(secret, offset)},
                                          token=token)
            self.assertEqual((status, result), (403, {'error': 'bad_code'}), offset)
        status, done, _ = self.call('POST', '/auth/2fa/enable', {'Code': self.code(secret, -1)}, token=token)
        self.assertEqual(status, 200)
        self.private.extend(done['recoveryCodes'])
        for offset in (0, 1):
            status, _, _ = self.login('ana', code=self.code(secret, offset))
            self.assertEqual(status, 200, offset)
        status, result, _ = self.login('ana', code=self.code(secret, 2))
        self.assertEqual((status, result), (401, {'error': 'bad_code'}))

    def test_recovery_code_works_once(self):
        _, codes, token = self.turn_on('ana')
        status, result, _ = self.login('ana', code=codes[3])
        self.assertEqual(status, 200)
        self.assertEqual(self.call('GET', '/auth/2fa', token=token)[1], {'enabled': True, 'recoveryLeft': 9, 'admin': False})
        status, result, _ = self.login('ana', code=codes[3])
        self.assertEqual((status, result), (401, {'error': 'bad_code'}))
        self.assertEqual(len(self.fake.signed_out), 1)
        # Typed in capitals, with spaces instead of dashes.
        status, _, _ = self.login('ana', code=codes[0].upper().replace('-', ' '))
        self.assertEqual(status, 200)
        self.assertEqual(self.call('GET', '/auth/2fa', token=token)[1], {'enabled': True, 'recoveryLeft': 8, 'admin': False})

    def test_someone_elses_recovery_code_is_no_use(self):
        _, anas, _ = self.turn_on('ana')
        self.turn_on('ben')
        status, result, _ = self.login('ben', code=anas[0])
        self.assertEqual((status, result), (401, {'error': 'bad_code'}))

    def test_bad_requests(self):
        for raw in (b'{"Username": "ana", "Pw": ', b'', b'[1, 2]', b'"text"', b'null', b'\xff\xfe',
                    b'{"Username": "ana"}', b'{"Pw": "x"}', b'{"Username": 5, "Pw": "x"}',
                    b'{"Username": "  ", "Pw": "x"}', b'{"Username": "ana", "Pw": ["x"]}',
                    b'{"Username": "ana", "Pw": "ana-password", "Code": 123456}'):
            status, result, _ = self.call('POST', '/auth/login', raw=raw)
            self.assertEqual((status, result), (400, {'error': 'bad_request'}), raw)
        self.assertEqual(self.fake.seen, [])
        status, result, _ = self.login('n' * 257, 'x')     # no name is that long
        self.assertEqual((status, result), (400, {'error': 'bad_request'}))
        # No client header, or one that isn't Jellyfin's kind, or isn't a plain key="value" list.
        for auth in (None, 'Bearer abc', 'MediaBrowser', 'MediaBrowser Token="abc"', CLIENT + ', X="',
                     CLIENT + ', Device=b', 'MediaBrowser Client="a" Device="b"', CLIENT + ',', CLIENT + ', X="\u00e9"'):
            status, result, _ = self.login('ana', auth=auth)
            self.assertEqual((status, result), (400, {'error': 'bad_request'}), auth)
        # No length, or a length that isn't a number.
        status, result, _ = self.call('POST', '/auth/login', headers=['Content-Length: lots'])
        self.assertEqual((status, result), (400, {'error': 'bad_request'}))
        status, result, _ = self.call('POST', '/auth/login', headers=['Content-Length: -5'])
        self.assertEqual((status, result), (400, {'error': 'bad_request'}))
        self.assertEqual(self.fake.seen, [])

    def test_oversized_body(self):
        big = json.dumps({'Username': 'ana', 'Pw': 'x' * (64 * 1024)}).encode()
        status, result, _ = self.call('POST', '/auth/login', raw=big)
        self.assertEqual((status, result), (413, {'error': 'too_large'}))
        # Refused on its stated length alone, before any of it is read.
        status, result, _ = self.call('POST', '/auth/login', headers=['Content-Length: 99999999999'])
        self.assertEqual((status, result), (413, {'error': 'too_large'}))
        status, result, _ = self.call('POST', '/auth/2fa/enable', raw=big, token=self.token('ana'))
        self.assertEqual((status, result), (413, {'error': 'too_large'}))
        self.assertEqual(self.fake.seen, [])
        # Exactly at the cap is read (and is then just a wrong password).
        pad = 64 * 1024 - len(json.dumps({'Username': 'ana', 'Pw': ''}))
        fits = json.dumps({'Username': 'ana', 'Pw': 'x' * pad}).encode()
        self.assertEqual(len(fits), 64 * 1024)
        status, result, _ = self.call('POST', '/auth/login', raw=fits)
        self.assertEqual((status, result), (401, {'error': 'bad_login'}))

    def test_unknown_paths(self):
        for method, path in (('GET', '/auth/login'), ('POST', '/auth/'), ('GET', '/auth/2fa/setup'),
                             ('POST', '/auth/2fa'), ('GET', '/'), ('POST', '/auth/2fa/reset/'),
                             ('GET', '/auth/2fa/reset/' + ANA), ('POST', '/auth/2fa/reset/xyz'),
                             ('POST', '/auth/login/'), ('POST', '/Users/AuthenticateByName'),
                             ('POST', '/auth/anilist'), ('GET', '/auth/anilist/link'),
                             ('GET', '/auth/anilist/watched'), ('POST', '/auth/anilist/token')):
            status, result, _ = self.call(method, path, token=self.token('boss'))
            self.assertEqual((status, result), (404, {'error': 'not_found'}), path)
        status, _, _ = self.call('DELETE', '/auth/2fa')
        self.assertEqual(status, 501)

    def test_answers_are_not_cached(self):
        self.login('ana')
        self.assertIn('Cache-Control: no-store', self.last_head)

    def test_many_at_once(self):
        results = []
        threads = [threading.Thread(target=lambda n=n: results.append(self.login(n, ip='10.0.2.%d' % i)[0]))
                   for i, n in enumerate(['ana', 'ben', 'boss', 'cat maria'] * 5)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(results, [200] * 20)

    def test_too_many_at_once_get_503(self):
        idle = []
        try:
            for _ in range(32):     # connected, saying nothing
                s = socket.socket(socket.AF_UNIX)
                s.connect(self.sock)
                idle.append(s)
            time.sleep(0.3)
            status, result, _ = self.login('ana')
            self.assertEqual((status, result), (503, {'error': 'busy'}))
        finally:
            for s in idle:
                s.close()
        time.sleep(0.3)
        self.assertEqual(self.login('ana')[0], 200)

    def test_a_slow_sign_in_does_not_hold_up_the_others(self):
        self.fake.delay['ben'] = 1.5
        slow = threading.Thread(target=lambda: self.login('ben'))
        slow.start()
        time.sleep(0.2)
        began = time.time()
        self.assertEqual(self.login('ana')[0], 200)
        self.assertLess(time.time() - began, 1)
        slow.join()


class JellyfinTrouble(Case):
    env = {'WAPA_AUTH_TIMEOUT': '1', 'WAPA_AUTH_TRIES': '2'}

    def test_jellyfin_errors_are_502_and_not_counted(self):
        for mode in ('error', 'junk'):
            self.fake.mode = mode
            for _ in range(4):
                status, result, _ = self.login('ana')
                self.assertEqual((status, result), (502, {'error': 'server'}))
        self.fake.mode = 'ok'
        self.assertEqual(self.login('ana')[0], 200)

    def test_jellyfin_that_does_not_answer_times_out(self):
        self.fake.mode = 'hang'
        began = time.time()
        status, result, _ = self.login('ana')
        self.assertEqual((status, result), (502, {'error': 'server'}))
        self.assertLess(time.time() - began, 2.5)

    def test_jellyfin_down(self):
        self.stop()
        os.unlink(self.sock) if os.path.exists(self.sock) else None
        self.start(WAPA_JF='http://127.0.0.1:1')
        status, result, _ = self.login('ana')
        self.assertEqual((status, result), (502, {'error': 'server'}))
        status, result, _ = self.call('GET', '/auth/2fa', token='whatever-token')
        self.assertEqual((status, result), (502, {'error': 'server'}))
        self.private.append('whatever-token')


class RateLimit(Case):
    env = {'WAPA_AUTH_TRIES': '3', 'WAPA_AUTH_ADDR_TRIES': '6', 'WAPA_AUTH_WINDOW': '2'}

    def test_per_name_and_address(self):
        for _ in range(3):
            self.assertEqual(self.login('ana', 'nope', ip='10.0.3.1')[0], 401)
        asked = len(self.fake.seen)
        # Even the right password has to wait now, from that address.
        status, result, _ = self.login('ana', ip='10.0.3.1')
        self.assertEqual(status, 429)
        self.assertEqual(result['error'], 'slow_down')
        self.assertIsInstance(result['retryAfter'], int)
        self.assertTrue(1 <= result['retryAfter'] <= 2, result)
        self.assertIn('Retry-After: %d' % result['retryAfter'], self.last_head)
        for name in ('ANA ', '\uff21na'):    # the same account, typed differently
            self.assertEqual(self.login(name, 'nope', ip='10.0.3.1')[0], 429)
        self.assertEqual(len(self.fake.seen), asked)    # Jellyfin wasn't even asked
        self.assertEqual(self.login('ben', ip='10.0.3.1')[0], 200)    # other accounts are fine
        time.sleep(2.1)
        self.assertEqual(self.login('ana', ip='10.0.3.1')[0], 200)

    def test_wrong_passwords_from_elsewhere_do_not_lock_the_owner_out(self):
        # Someone who only knows the name keeps guessing, from as many addresses as they like.
        for i in range(4):
            for _ in range(4):
                self.login('ana', 'nope', ip='6.6.6.%d' % i)
            self.assertEqual(self.login('ana', 'nope', ip='6.6.6.%d' % i)[0], 429)
        self.assertEqual(self.login('ana', ip='10.0.3.9')[0], 200)
        secret, _, _ = self.turn_on('ana')
        for i in range(4, 8):
            for _ in range(4):
                self.login('ana', 'nope', ip='6.6.6.%d' % i)
        status, _, _ = self.login('ana', code=self.code(secret, 1), ip='10.0.3.9')
        self.assertEqual(status, 200)

    def test_per_address(self):
        for i in range(6):
            self.assertEqual(self.login('nobody%d' % i, 'nope', ip='10.0.4.4')[0], 401)
        status, result, _ = self.login('ana', ip='10.0.4.4')
        self.assertEqual((status, result['error']), (429, 'slow_down'))
        self.assertEqual(self.login('ana', ip='10.0.4.5')[0], 200)
        self.assertEqual(self.login('ana', ip='fd00:db8::1')[0], 200)
        self.assertEqual(self.login('ana', ip='::ffff:10.0.4.4')[0], 429)   # the same address, written as IPv6

    def test_an_ipv6_network_counts_as_one_address(self):
        for i in range(6):
            self.assertEqual(self.login('nobody%d' % i, 'nope', ip='fd00:db8:1:2::%x' % (i + 1))[0], 401)
        self.assertEqual(self.login('ana', ip='fd00:db8:1:2:aaaa:bbbb:cccc:dddd')[0], 429)
        self.assertEqual(self.login('ana', ip='fd00:db8:1:3::1')[0], 200)

    def test_requests_without_an_address_share_one(self):
        for i in range(6):
            self.assertEqual(self.login('nobody%d' % i, 'nope', ip=None)[0], 401)
        self.assertEqual(self.login('ana', ip=None)[0], 429)
        self.assertEqual(self.login('ben', ip='not an address')[0], 429)

    def test_wrong_codes_count(self):
        secret, _, _ = self.turn_on('ana')
        for i in range(3):
            self.assertEqual(self.login('ana', code='000000', ip='10.0.5.%d' % i)[1], {'error': 'bad_code'})
        status, result, _ = self.login('ana', code=self.code(secret, 1), ip='10.0.5.9')
        self.assertEqual((status, result['error']), (429, 'slow_down'))
        self.assertTrue(1 <= result['retryAfter'] <= 2, result)
        self.assertEqual(self.fake.signed_out, self.fake.issued)    # told to wait, and signed out all the same
        self.assertEqual(self.login('ben', ip='10.0.5.9')[0], 200)
        time.sleep(2.1)
        self.assertEqual(self.login('ana', code=self.code(secret, 1), ip='10.0.5.9')[0], 200)

    def test_wrong_codes_count_for_the_account_however_its_name_is_typed(self):
        secret, _, _ = self.turn_on('susan')
        # Jellyfin takes all of these for the same account; so must the count.
        for i, name in enumerate(('susan', '\u017fusan', 'su\u017fan')):
            status, result, _ = self.login(name, 'susan-password', code='000000', ip='10.0.5.%d' % i)
            self.assertEqual((status, result), (401, {'error': 'bad_code'}), name)
        for i, name in enumerate(('\u017fu\u017fan', 'SUSAN', 'susan')):
            status, result, _ = self.login(name, 'susan-password', code=self.code(secret, 1), ip='10.0.5.1%d' % i)
            self.assertEqual((status, result['error']), (429, 'slow_down'), name)
        self.assertEqual(self.fake.signed_out, self.fake.issued)

    def test_refused_sign_ins_leave_nothing_behind_to_count(self):
        # Once an address is told to wait, what it sends isn't remembered: not the names it
        # types, however many or however long.
        spec = importlib.util.spec_from_file_location('wapa_auth', SERVICE)
        service = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(service)
        limiter = service.Limiter()
        addr = 'addr:' + service.addr_key('10.0.0.1')
        for n in range(50):
            limiter.start({service.name_key('n' * 200 + str(n), addr): 5, addr: 20})
        self.assertEqual(len(limiter.fails), 21)    # the address, and the twenty names it got to try
        self.assertTrue(all(len(key) < 80 for key in limiter.fails))
        wait, stamp = limiter.start({'id:x': 5})
        limiter.forgive(['id:x'], stamp)
        self.assertNotIn('id:x', limiter.fails)

    def test_being_asked_for_the_code_does_not_count(self):
        secret, _, _ = self.turn_on('ana')
        for _ in range(8):
            self.assertEqual(self.login('ana')[1], {'error': 'code_required'})
        self.assertEqual(self.login('ana', code=self.code(secret, 1))[0], 200)

    def test_signing_in_clears_the_account_count(self):
        for _ in range(3):
            for _ in range(2):
                self.assertEqual(self.login('ana', 'nope')[0], 401)
            self.assertEqual(self.login('ana')[0], 200)
            time.sleep(2.1)     # the address count is not cleared by signing in

    def test_side_by_side_tries_cannot_pass_the_limit(self):
        self.fake.delay['ana'] = 0.3
        results = []
        threads = [threading.Thread(target=lambda: results.append(self.login('ana', 'nope', ip='10.0.6.1')[0]))
                   for _ in range(10)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(sorted(results), [401] * 3 + [429] * 7)
        self.assertEqual(len(self.fake.seen), 3)

    def test_wrong_codes_when_switching_on_or_off_count(self):
        secret, _, token = self.turn_on('ana')
        for _ in range(3):
            status, result, _ = self.call('POST', '/auth/2fa/disable', {'Code': '000000'}, token=token)
            self.assertEqual((status, result), (403, {'error': 'bad_code'}))
        status, result, _ = self.call('POST', '/auth/2fa/disable', {'Code': self.code(secret, 1)}, token=token)
        self.assertEqual((status, result['error']), (429, 'slow_down'))
        self.assertEqual(self.call('GET', '/auth/2fa', token=token)[1]['enabled'], True)
        # Signing in is held up as well: it is the same code being guessed.
        status, result, _ = self.login('ana', code=self.code(secret, 1))
        self.assertEqual((status, result['error']), (429, 'slow_down'))
        # Another account isn't held up by it.
        ben = self.token('ben')
        self.call('POST', '/auth/2fa/setup', token=ben)
        status, result, _ = self.call('POST', '/auth/2fa/enable', {'Code': '000000'}, token=ben)
        self.assertEqual((status, result), (403, {'error': 'bad_code'}))


class TwoStep(Case):
    def test_needs_a_sign_in(self):
        for method, path in (('GET', '/auth/2fa'), ('POST', '/auth/2fa/setup'), ('POST', '/auth/2fa/enable'),
                             ('POST', '/auth/2fa/disable'), ('GET', '/auth/2fa/users'),
                             ('POST', '/auth/2fa/reset/' + ANA), ('GET', '/auth/anilist'),
                             ('POST', '/auth/anilist/link'), ('POST', '/auth/anilist/unlink'),
                             ('POST', '/auth/anilist/enable'), ('POST', '/auth/anilist/watched')):
            body = {'Code': '123456'} if method == 'POST' else None
            for kind in ({'auth': None}, {}, {'token': 'made-up'}, {'auth': 'Bearer made-up'}):
                status, result, _ = self.call(method, path, body, **kind)
                self.assertEqual((status, result), (401, {'error': 'unauthorized'}), (path, kind))
        self.private.append('made-up')
        self.assertFalse(os.path.exists(os.path.join(self.state, 'auth.json')))

    def test_a_signed_out_token_is_refused(self):
        token = self.token('ana')
        self.assertEqual(self.call('GET', '/auth/2fa', token=token)[0], 200)
        del self.fake.tokens[token]
        self.assertEqual(self.call('GET', '/auth/2fa', token=token)[0], 401)

    def test_status_starts_off(self):
        status, result, _ = self.call('GET', '/auth/2fa', token=self.token('ana'))
        self.assertEqual((status, result), (200, {'enabled': False, 'recoveryLeft': 0, 'admin': False}))

    def test_status_says_who_is_an_admin(self):
        # Settings warns an admin without two-factor; signing in isn't refused for it.
        status, result, _ = self.call('GET', '/auth/2fa', token=self.token('boss'))
        self.assertEqual((status, result), (200, {'enabled': False, 'recoveryLeft': 0, 'admin': True}))
        self.assertEqual(self.login('boss')[0], 200)

    def test_setup_waits_to_be_confirmed(self):
        token = self.token('cat maria')
        status, setup, _ = self.call('POST', '/auth/2fa/setup', token=token)
        self.private.append(setup['secret'])
        self.assertEqual(status, 200)
        self.assertRegex(setup['secret'], r'^[A-Z2-7]{32}$')
        self.assertEqual(setup['uri'], 'otpauth://totp/wapa-box:Cat%%20Maria?secret=%s&issuer=wapa-box' % setup['secret'])
        self.assertEqual(self.call('GET', '/auth/2fa', token=token)[1], {'enabled': False, 'recoveryLeft': 0, 'admin': False})
        self.assertEqual(self.login('cat maria')[0], 200)    # no code asked for yet
        # Asking again gives a new secret; only the newest can be confirmed.
        _, again, _ = self.call('POST', '/auth/2fa/setup', token=token)
        self.private.append(again['secret'])
        self.assertNotEqual(again['secret'], setup['secret'])
        status, result, _ = self.call('POST', '/auth/2fa/enable', {'Code': self.code(setup['secret'])}, token=token)
        self.assertEqual((status, result), (403, {'error': 'bad_code'}))
        status, result, _ = self.call('POST', '/auth/2fa/enable', {'Code': self.code(again['secret'])}, token=token)
        self.assertEqual(status, 200)
        self.private.extend(result['recoveryCodes'])

    def test_enable(self):
        token = self.token('ana')
        status, result, _ = self.call('POST', '/auth/2fa/enable', {'Code': '123456'}, token=token)
        self.assertEqual((status, result), (409, {'error': 'no_setup'}))
        _, setup, _ = self.call('POST', '/auth/2fa/setup', token=token)
        self.private.append(setup['secret'])
        wrong = '%06d' % ((int(self.code(setup['secret'])) + 1) % 1000000)
        status, result, _ = self.call('POST', '/auth/2fa/enable', {'Code': wrong}, token=token)
        self.assertEqual((status, result), (403, {'error': 'bad_code'}))
        for body in ({}, {'Code': 123456}, {'Code': ''}, {'Code': None}, {'Code': 'x' * 100}):
            status, result, _ = self.call('POST', '/auth/2fa/enable', body, token=token)
            self.assertEqual((status, result), (400, {'error': 'bad_request'}), body)
        status, result, _ = self.call('POST', '/auth/2fa/enable', raw=b'{"Code": ', token=token)
        self.assertEqual((status, result), (400, {'error': 'bad_request'}))
        self.assertEqual(self.call('GET', '/auth/2fa', token=token)[1], {'enabled': False, 'recoveryLeft': 0, 'admin': False})

        status, result, _ = self.call('POST', '/auth/2fa/enable', {'Code': self.code(setup['secret'])}, token=token)
        self.assertEqual(status, 200)
        codes = result['recoveryCodes']
        self.private.extend(codes)
        self.assertEqual(list(result), ['recoveryCodes'])
        self.assertEqual(len(set(codes)), 10)
        for code in codes:
            self.assertRegex(code, r'^[a-z2-9]{4}(-[a-z2-9]{4}){3}$')
        self.assertEqual(self.call('GET', '/auth/2fa', token=token)[1], {'enabled': True, 'recoveryLeft': 10, 'admin': False})
        self.assertEqual(self.login('ana')[1], {'error': 'code_required'})
        self.assertEqual(self.login('ben')[0], 200)     # only that account
        # Confirmed once; the waiting secret is gone.
        status, result, _ = self.call('POST', '/auth/2fa/enable', {'Code': self.code(setup['secret'], 1)}, token=token)
        self.assertEqual((status, result), (409, {'error': 'no_setup'}))

    def test_setup_again_needs_the_current_code(self):
        # Otherwise whoever holds a signed-in session could move the second step to their phone.
        old, codes, token = self.turn_on('ana')
        with open(os.path.join(self.state, 'auth.json')) as f:
            before = f.read()
        for body in (None, {}, {'Code': ''}, {'Code': None}, {'Code': '   '}):
            status, result, _ = self.call('POST', '/auth/2fa/setup', body, token=token)
            self.assertEqual((status, result), (403, {'error': 'code_required'}), body)
        status, result, _ = self.call('POST', '/auth/2fa/setup', {'Code': 123456}, token=token)
        self.assertEqual((status, result), (400, {'error': 'bad_request'}))
        for code in ('000000', self.code(old), 'aaaa-bbbb-cccc-dddd'):     # wrong, used, made up
            status, result, _ = self.call('POST', '/auth/2fa/setup', {'Code': code}, token=token)
            self.assertEqual((status, result), (403, {'error': 'bad_code'}), code)
        with open(os.path.join(self.state, 'auth.json')) as f:
            self.assertEqual(f.read(), before)
        # Nothing is waiting, so there is nothing to confirm either.
        status, result, _ = self.call('POST', '/auth/2fa/enable', {'Code': self.code(old, 1)}, token=token)
        self.assertEqual((status, result), (409, {'error': 'no_setup'}))
        self.assertEqual(self.login('ana', code=self.code(old, 1))[0], 200)

    def test_wrong_codes_for_setup_again_count(self):
        old, _, token = self.turn_on('ana')
        for _ in range(5):
            status, result, _ = self.call('POST', '/auth/2fa/setup', {'Code': '000000'}, token=token)
            self.assertEqual((status, result), (403, {'error': 'bad_code'}))
        status, result, _ = self.call('POST', '/auth/2fa/setup', {'Code': self.code(old, 1)}, token=token)
        self.assertEqual((status, result['error']), (429, 'slow_down'))

    def test_setup_again_keeps_the_old_secret_until_confirmed(self):
        old, codes, token = self.turn_on('ana')
        status, setup, _ = self.call('POST', '/auth/2fa/setup', {'Code': self.code(old, 1)}, token=token)
        self.assertEqual(status, 200)
        new = setup['secret']
        self.private.append(new)
        self.assertEqual(self.call('GET', '/auth/2fa', token=token)[1], {'enabled': True, 'recoveryLeft': 10, 'admin': False})
        self.assertEqual(self.login('ana', code=self.code(new, 1))[1], {'error': 'bad_code'})
        self.assertEqual(self.login('ana', code=self.code(old, 1))[1], {'error': 'bad_code'})  # used, for the setup
        self.assertEqual(self.login('ana', code=codes[0])[0], 200)
        status, result, _ = self.call('POST', '/auth/2fa/enable', {'Code': self.code(new)}, token=token)
        self.assertEqual(status, 200)
        self.private.extend(result['recoveryCodes'])
        self.assertEqual(self.login('ana', code=self.code(new, 1), ip='10.0.7.1')[0], 200)

    def test_after_confirming_a_new_secret_the_old_one_and_its_recovery_codes_stop(self):
        old, old_codes, token = self.turn_on('ana')
        # A recovery code opens it too (the phone is gone), and is used up by that.
        status, setup, _ = self.call('POST', '/auth/2fa/setup', {'Code': old_codes[9]}, token=token)
        self.assertEqual(status, 200)
        self.private.append(setup['secret'])
        self.assertEqual(self.call('GET', '/auth/2fa', token=token)[1], {'enabled': True, 'recoveryLeft': 9, 'admin': False})
        status, result, _ = self.call('POST', '/auth/2fa/enable', {'Code': self.code(setup['secret'])}, token=token)
        self.assertEqual(status, 200)
        self.private.extend(result['recoveryCodes'])
        self.assertEqual(self.login('ana', code=self.code(old, 1))[1], {'error': 'bad_code'})
        self.assertEqual(self.login('ana', code=old_codes[0])[1], {'error': 'bad_code'})
        self.assertEqual(self.login('ana', code=result['recoveryCodes'][0])[0], 200)

    def test_disable_needs_a_code(self):
        secret, codes, token = self.turn_on('ana')
        for body in ({}, {'Code': ''}, {'Code': 5}):
            status, result, _ = self.call('POST', '/auth/2fa/disable', body, token=token)
            self.assertEqual((status, result), (400, {'error': 'bad_request'}), body)
        for code in ('000000', self.code(secret), 'aaaa-bbbb-cccc-dddd'):   # wrong, used, made up
            status, result, _ = self.call('POST', '/auth/2fa/disable', {'Code': code}, token=token)
            self.assertEqual((status, result), (403, {'error': 'bad_code'}), code)
        self.assertEqual(self.call('GET', '/auth/2fa', token=token)[1], {'enabled': True, 'recoveryLeft': 10, 'admin': False})
        # Someone else's code doesn't switch it off either.
        bens, _, ben = self.turn_on('ben')
        status, _, _ = self.call('POST', '/auth/2fa/disable', {'Code': self.code(bens, 1)}, token=token)
        self.assertEqual(status, 403)

        status, _, raw = self.call('POST', '/auth/2fa/disable', {'Code': self.code(secret, 1)}, token=token)
        self.assertEqual((status, raw), (204, b''))
        self.assertEqual(self.call('GET', '/auth/2fa', token=token)[1], {'enabled': False, 'recoveryLeft': 0, 'admin': False})
        self.assertEqual(self.login('ana', ip='10.0.8.1')[0], 200)
        self.assertEqual(self.call('GET', '/auth/2fa', token=ben)[1]['enabled'], True)
        # Off means off: nothing left to switch off.
        status, result, _ = self.call('POST', '/auth/2fa/disable', {'Code': codes[0]}, token=token)
        self.assertEqual((status, result), (403, {'error': 'bad_code'}))

    def test_disable_with_a_recovery_code(self):
        _, codes, token = self.turn_on('ana')
        status, _, _ = self.call('POST', '/auth/2fa/disable', {'Code': codes[9]}, token=token)
        self.assertEqual(status, 204)
        self.assertEqual(self.login('ana')[0], 200)

    def test_reset_is_for_admins(self):
        self.turn_on('ana')
        self.turn_on('cat maria')
        boss = self.token('boss')
        for token in (self.token('ben'), 'direct-ana'):
            status, result, _ = self.call('POST', '/auth/2fa/reset/' + ANA, token=token)
            self.assertEqual((status, result), (403, {'error': 'forbidden'}))
        self.assertEqual(self.login('ana')[1], {'error': 'code_required'})

        status, _, raw = self.call('POST', '/auth/2fa/reset/' + ANA, token=boss)
        self.assertEqual((status, raw), (204, b''))
        self.assertEqual(self.login('ana')[0], 200)
        self.assertEqual(self.call('GET', '/auth/2fa', token='direct-ana')[1], {'enabled': False, 'recoveryLeft': 0, 'admin': False})
        self.assertEqual(self.login('cat maria')[1], {'error': 'code_required'})    # the others stay on
        # The id may come with dashes and capitals; an account with nothing to reset is fine too.
        self.assertEqual(self.call('POST', '/auth/2fa/reset/' + CAT.upper(), token=boss)[0], 204)
        self.assertEqual(self.login('cat maria')[0], 200)
        self.assertEqual(self.call('POST', '/auth/2fa/reset/' + BEN, token=boss)[0], 204)
        for bad in ('a' * 31, 'a' * 33, 'g' * 32, '-' * 32, '../../etc/passwd'):
            self.assertEqual(self.call('POST', '/auth/2fa/reset/' + bad, token=boss)[0], 404, bad)

    def test_an_admin_cannot_reset_their_own(self):
        # Their own is switched off with a code, like anyone's: a session alone isn't enough.
        secret, _, boss = self.turn_on('boss')
        for target in (ADMIN, ADMIN.upper(), '%s-%s' % (ADMIN[:8], ADMIN[8:])):
            status, result, _ = self.call('POST', '/auth/2fa/reset/' + target, token=boss)
            self.assertEqual((status, result), (403, {'error': 'forbidden'}), target)
        self.assertEqual(self.call('GET', '/auth/2fa', token=boss)[1], {'enabled': True, 'recoveryLeft': 10, 'admin': True})
        self.assertEqual(self.login('boss')[1], {'error': 'code_required'})
        status, _, _ = self.call('POST', '/auth/2fa/disable', {'Code': self.code(secret, 1)}, token=boss)
        self.assertEqual(status, 204)

    def test_users_is_for_admins(self):
        boss = self.token('boss')
        nobody = {'users': [], 'exempt': [], 'super': [], 'setupLinks': {}, 'setupAvailable': True}
        self.assertEqual(self.call('GET', '/auth/2fa/users', token=boss)[1], nobody)
        self.turn_on('ana')
        self.turn_on('cat maria')
        self.call('POST', '/auth/2fa/setup', token=self.token('ben'))    # asked, never confirmed
        status, result, _ = self.call('GET', '/auth/2fa/users', token=boss)
        self.assertEqual((status, result), (200, {**nobody, 'users': sorted([ANA, CAT.replace('-', '')])}))
        status, result, _ = self.call('GET', '/auth/2fa/users', token='direct-ana')
        self.assertEqual((status, result), (403, {'error': 'forbidden'}))

    def test_an_admin_needs_a_code_too(self):
        secret, _, _ = self.turn_on('boss')
        self.assertEqual(self.login('boss')[1], {'error': 'code_required'})
        self.assertEqual(self.login('boss', code=self.code(secret, 1))[0], 200)


class State(Case):
    def mode(self, path):
        return stat.S_IMODE(os.stat(path).st_mode)

    def test_file_permissions(self):
        self.assertEqual(self.mode(self.state), 0o700)
        self.assertEqual(self.mode(self.sock), 0o660)
        self.assertTrue(stat.S_ISSOCK(os.stat(self.sock).st_mode))
        secret, codes, _ = self.turn_on('ana')
        self.login('ana', code=codes[0])
        self.assertEqual(os.listdir(self.state), ['auth.json'])     # no temporary file left
        self.assertEqual(self.mode(os.path.join(self.state, 'auth.json')), 0o600)

    def test_recovery_codes_are_stored_hashed(self):
        secret, codes, _ = self.turn_on('ana')
        with open(os.path.join(self.state, 'auth.json')) as f:
            text = f.read()
        saved = json.loads(text)['users'][ANA]
        self.assertEqual(saved['secret'], secret)
        self.assertEqual(len(saved['recovery']), 10)
        for code in codes:
            self.assertNotIn(code, text)
            self.assertNotIn(code.replace('-', ''), text)

    def test_a_loose_state_directory_is_tightened(self):
        self.stop()
        os.chmod(self.state, 0o755)
        self.start()
        self.assertEqual(self.mode(self.state), 0o700)

    def test_a_write_that_fails_changes_nothing(self):
        secret, codes, token = self.turn_on('ana')
        ben = self.token('ben')
        _, setup, _ = self.call('POST', '/auth/2fa/setup', token=ben)
        self.private.append(setup['secret'])
        with open(os.path.join(self.state, 'auth.json')) as f:
            before = f.read()
        os.mkdir(os.path.join(self.state, 'auth.json.tmp'))     # the next write can't happen
        self.expect_in_log.append('could not save:')
        code = self.code(secret, 1)
        for typed in (code, codes[0]):
            status, result, _ = self.login('ana', code=typed)
            self.assertEqual((status, result), (500, {'error': 'server'}))
            self.assertEqual(self.fake.signed_out, self.fake.issued)    # no token left behind
        status, _, _ = self.call('POST', '/auth/2fa/disable', {'Code': code}, token=token)
        self.assertEqual(status, 500)
        status, _, _ = self.call('POST', '/auth/2fa/enable', {'Code': self.code(setup['secret'])}, token=ben)
        self.assertEqual(status, 500)
        self.assertEqual(self.call('POST', '/auth/2fa/reset/' + ANA, token=self.token('boss'))[0], 500)
        self.assertEqual(self.call('POST', '/auth/2fa/setup', token=self.token('cat maria'))[0], 500)
        with open(os.path.join(self.state, 'auth.json')) as f:
            self.assertEqual(f.read(), before)
        # In memory nothing moved either: ana still has it on, ben still doesn't.
        self.assertEqual(self.call('GET', '/auth/2fa', token=token)[1], {'enabled': True, 'recoveryLeft': 10, 'admin': False})
        self.assertEqual(self.call('GET', '/auth/2fa', token=ben)[1], {'enabled': False, 'recoveryLeft': 0, 'admin': False})
        os.rmdir(os.path.join(self.state, 'auth.json.tmp'))
        # The code and the recovery code weren't used up, and the failed tries weren't counted.
        self.assertEqual(self.login('ana', code=code)[0], 200)
        self.assertEqual(self.login('ana', code=codes[0])[0], 200)
        status, done, _ = self.call('POST', '/auth/2fa/enable', {'Code': self.code(setup['secret'])}, token=ben)
        self.assertEqual(status, 200)
        self.private.extend(done['recoveryCodes'])

    def test_sigterm_right_after_starting(self):
        # Used to hang now and then: the signal went to the thread that wasn't waiting for it.
        for _ in range(15):
            self.assertEqual(self.stop(), 0)
            self.assertFalse(os.path.exists(self.sock))
            self.start()

    def test_survives_a_restart(self):
        secret, codes, token = self.turn_on('ana')
        self.assertEqual(self.login('ana', code=self.code(secret, 1))[0], 200)
        self.assertEqual(self.login('ana', code=codes[0])[0], 200)
        self.assertEqual(self.stop(), 0)
        self.start()
        self.assertEqual(self.call('GET', '/auth/2fa', token=token)[1], {'enabled': True, 'recoveryLeft': 9, 'admin': False})
        self.assertEqual(self.login('ana')[1], {'error': 'code_required'})
        # What was used before the restart stays used.
        self.assertEqual(self.login('ana', code=self.code(secret, 1))[1], {'error': 'bad_code'})
        self.assertEqual(self.login('ana', code=codes[0])[1], {'error': 'bad_code'})
        self.assertEqual(self.login('ana', code=codes[1])[0], 200)

    def test_a_stale_socket_file_is_replaced(self):
        self.proc.kill()
        self.proc.wait()
        self.assertTrue(os.path.exists(self.sock))
        self.start()
        self.assertEqual(self.login('ana')[0], 200)

    def test_damaged_state_stops_the_service(self):
        self.turn_on('ana')
        self.stop()
        for text in ('{"users": {"aaaa', '[]', '{"users": []}', ''):
            with open(os.path.join(self.state, 'auth.json'), 'w') as f:
                f.write(text)
            self.start(wait=False)
            self.assertEqual(self.proc.wait(5), 1, text)
            self.assertFalse(os.path.exists(self.sock))

    def test_sigterm_stops_cleanly(self):
        self.fake.delay['ben'] = 0.5
        got = []
        waiting = threading.Thread(target=lambda: got.append(self.login('ben')[0]))
        waiting.start()
        time.sleep(0.1)
        self.proc.send_signal(signal.SIGTERM)
        self.assertEqual(self.proc.wait(5), 0)
        waiting.join()
        self.assertEqual(got, [200])    # the sign-in under way was still answered
        self.assertFalse(os.path.exists(self.sock))
        with open(self.logfile) as f:
            self.assertIn('wapa-auth: stopped', f.read())

    def test_writes_side_by_side_keep_the_file_whole(self):
        names = ['ana', 'ben', 'cat maria', 'boss']
        tokens = {n: self.token(n) for n in names}
        errors = []

        def work(name):
            try:
                for _ in range(15):
                    status, setup, _ = self.call('POST', '/auth/2fa/setup', token=tokens[name])
                    self.private.append(setup['secret'])
                    with open(os.path.join(self.state, 'auth.json')) as f:
                        json.load(f)
            except Exception as err:
                errors.append(err)
        threads = [threading.Thread(target=work, args=(n,)) for n in names]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        with open(os.path.join(self.state, 'auth.json')) as f:
            self.assertEqual(len(json.load(f)['users']), 4)

    def test_log_has_outcomes_but_nothing_typed(self):
        secret, codes, _ = self.turn_on('ana')
        self.login('ana', 'a-wrong-password-typed', code='654321')
        self.login('ana', code=codes[0])
        self.login('ana', code='typed-recovery-code')
        self.login('MisTyped-Name', 'x')
        self.call('GET', '/auth/2fa?api_key=query-token', token='direct-ana')
        self.call('GET', '/auth/2fa?ApiKey=query-token', token='direct-ana')
        self.private += ['a-wrong-password-typed', '654321', 'typed-recovery-code', 'MisTyped-Name', 'query-token',
                         self.code(secret)]
        with open(self.logfile) as f:
            logged = f.read()
        self.assertIn('POST /auth/login 401 10.0.0.1 bad_login', logged)
        self.assertIn('POST /auth/login 401 10.0.0.1 bad_code', logged)
        self.assertIn('POST /auth/login 200 10.0.0.1 signed in with a code', logged)


class SavedTries(Case):
    """Failed tries are kept in fails.json, so a restart doesn't give a guesser a fresh start."""
    env = {'WAPA_AUTH_TRIES': '3', 'WAPA_AUTH_ADDR_TRIES': '6', 'WAPA_AUTH_WINDOW': '30',
           'WAPA_AUTH_SAVE_EVERY': '0.2'}

    def fails_file(self):
        return os.path.join(self.state, 'fails.json')

    def write_fails(self, fails):
        with open(self.fails_file(), 'w') as f:
            json.dump({'version': 1, 'fails': fails}, f)

    def test_wrong_passwords_survive_a_restart(self):
        for _ in range(3):
            self.assertEqual(self.login('ana', 'nope', ip='10.0.7.1')[0], 401)
        self.assertEqual(self.stop(), 0)
        self.start()
        status, result, _ = self.login('ana', ip='10.0.7.1')
        self.assertEqual((status, result['error']), (429, 'slow_down'))
        self.assertTrue(25 <= result['retryAfter'] <= 30, result)
        self.assertEqual(self.login('ana', ip='10.0.7.2')[0], 200)     # only that address waits
        self.assertEqual(stat.S_IMODE(os.stat(self.fails_file()).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(self.state).st_mode), 0o700)
        self.assertNotIn('fails.json.tmp', os.listdir(self.state))
        with open(self.fails_file()) as f:
            text = f.read()
        self.assertNotIn('ana', text)   # names are kept hashed, as in memory
        self.assertNotIn('nope', text)

    def test_saved_on_the_way_not_only_when_stopping(self):
        for _ in range(3):
            self.login('ana', 'nope', ip='10.0.7.3')
        time.sleep(0.8)
        self.proc.kill()    # no chance to write anything on the way out
        self.proc.wait()
        self.start()
        self.assertEqual(self.login('ana', ip='10.0.7.3')[0], 429)

    def test_wrong_codes_survive_a_restart(self):
        secret, _, _ = self.turn_on('ana')
        for i in range(3):
            self.assertEqual(self.login('ana', code='000000', ip='10.0.7.%d' % (10 + i))[1], {'error': 'bad_code'})
        self.assertEqual(self.stop(), 0)
        self.start()
        status, result, _ = self.login('ana', code=self.code(secret, 1), ip='10.0.7.20')
        self.assertEqual((status, result['error']), (429, 'slow_down'))
        self.assertEqual(self.fake.signed_out, self.fake.issued)

    def test_only_tries_inside_the_window_are_kept(self):
        self.stop()
        now = time.time()
        self.write_fails({'addr:10.0.8.1': [now - 10] * 6,     # recent: still waiting
                          'addr:10.0.8.2': [now - 40] * 6,     # older than the window
                          'addr:10.0.8.3': [now + 3600] * 6})  # the clock was set back: counts as now
        self.start()
        self.assertEqual(self.login('ana', ip='10.0.8.1')[0], 429)
        self.assertEqual(self.login('ana', ip='10.0.8.2')[0], 200)
        status, result, _ = self.login('ana', ip='10.0.8.3')
        self.assertEqual(status, 429)
        self.assertLessEqual(result['retryAfter'], 30)
        self.assertEqual(self.stop(), 0)
        with open(self.fails_file()) as f:
            saved = json.load(f)['fails']
        self.assertNotIn('addr:10.0.8.2', saved)
        self.assertTrue(all(t <= time.time() for t in saved['addr:10.0.8.3']))

    def test_no_file_while_there_is_nothing_to_remember(self):
        self.assertEqual(self.login('ana')[0], 200)
        time.sleep(0.5)
        self.assertEqual(self.stop(), 0)
        self.assertFalse(os.path.exists(self.fails_file()))

    def test_a_damaged_file_does_not_stop_sign_in(self):
        self.expect_in_log.append('fails.json is damaged')
        for text in ('{"fails": {"addr:1', '[]', '{"fails": []}', '{"fails": {"addr:1": "x"}}',
                     '{"fails": {"addr:1": [true]}}', '{"users": {}}', ''):
            self.stop()
            with open(self.fails_file(), 'w') as f:
                f.write(text)
            self.start()
            self.assertEqual(self.login('ana')[0], 200, text)
            self.assertTrue(os.path.exists(self.fails_file() + '.damaged'), text)
            os.unlink(self.fails_file() + '.damaged')
        # And counting goes on as usual.
        for _ in range(3):
            self.login('ben', 'nope')
        self.assertEqual(self.login('ben')[0], 429)


class Unlock(Case):
    """wapa-auth.py --unlock ID, for an account whose phone and recovery codes are gone."""
    env = {'WAPA_AUTH_TRIES': '3', 'WAPA_AUTH_WINDOW': '30'}

    def unlock(self, *args):
        done = subprocess.run([sys.executable, SERVICE, *args], env=self.service_env(), stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, timeout=10)
        return done.returncode, done.stdout + done.stderr

    def saved(self):
        with open(os.path.join(self.state, 'auth.json')) as f:
            return json.load(f)['users']

    def test_switches_two_factor_off_for_that_account_only(self):
        self.turn_on('boss')
        ben_secret, _, _ = self.turn_on('ben')
        for i in range(3):
            self.login('boss', code='000000', ip='10.0.9.%d' % i)
        self.assertEqual(self.stop(), 0)
        status, said = self.unlock('--unlock', ADMIN.upper())
        self.assertEqual(status, 0, said)
        self.assertIn('Two-factor is off for account ' + ADMIN, said)
        self.assertEqual(sorted(self.saved()), [BEN])
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.state, 'auth.json')).st_mode), 0o600)
        self.start()
        self.assertEqual(self.login('boss', ip='10.0.9.9')[0], 200)    # and its wrong codes are forgotten
        self.assertEqual(self.login('ben')[1], {'error': 'code_required'})
        self.assertEqual(self.login('ben', code=self.code(ben_secret, 1))[0], 200)

    def test_an_id_with_dashes(self):
        self.turn_on('cat maria')
        self.assertEqual(self.stop(), 0)
        self.assertEqual(self.unlock('--unlock', CAT)[0], 0)
        self.assertEqual(self.saved(), {})

    def test_refused_while_the_service_runs(self):
        self.turn_on('ana')
        status, said = self.unlock('--unlock', ANA)
        self.assertEqual(status, 1)
        self.assertIn('Stop it first', said)
        self.assertEqual(sorted(self.saved()), [ANA])

    def test_not_an_id(self):
        self.turn_on('ana')
        self.assertEqual(self.stop(), 0)
        status, said = self.unlock('--unlock', 'ana')
        self.assertEqual(status, 2)
        self.assertIn('./setup.sh unlock NAME', said)
        self.assertEqual(sorted(self.saved()), [ANA])

    def test_an_account_without_two_factor(self):
        self.turn_on('ana')
        self.assertEqual(self.stop(), 0)
        status, said = self.unlock('--unlock', BEN)
        self.assertEqual(status, 0)
        self.assertIn('nothing to change', said)
        self.assertEqual(sorted(self.saved()), [ANA])

    @unittest.skipUnless(os.geteuid() == 0, 'needs root to hand the folder to another user')
    def test_refused_as_another_user_than_the_folders_owner(self):
        # Run as root by mistake, it would leave an auth.json the service can't read.
        self.turn_on('ana')
        self.assertEqual(self.stop(), 0)
        os.chown(self.state, 65534, 65534)
        status, said = self.unlock('--unlock', ANA)
        os.chown(self.state, 0, 0)
        self.assertEqual(status, 1)
        self.assertIn('sudo -u wapa-auth', said)
        self.assertEqual(sorted(self.saved()), [ANA])

    def test_damaged_state_is_left_alone(self):
        self.assertEqual(self.stop(), 0)
        with open(os.path.join(self.state, 'auth.json'), 'w') as f:
            f.write('{"users": {"aaaa')
        status, said = self.unlock('--unlock', ANA)
        self.assertEqual(status, 1)
        self.assertIn('nothing was changed', said)
        with open(os.path.join(self.state, 'auth.json')) as f:
            self.assertEqual(f.read(), '{"users": {"aaaa')

    def test_other_arguments_do_not_start_the_service(self):
        self.assertEqual(self.stop(), 0)
        for args in (['--unlock'], ['--unlock', ANA, BEN], ['--help']):
            status, said = self.unlock(*args)
            self.assertEqual(status, 1, args)
            self.assertIn('usage:', said)
            self.assertFalse(os.path.exists(self.sock))


# Jellyfin items for the AniList tests: ids are 32 hex digits, like Jellyfin's.
def jf_id(n):
    return '%032x' % n


SHOW, SHOW_S1, SHOW_S2 = jf_id(1), jf_id(2), jf_id(3)          # one AniList id for the show
SPLIT, SPLIT_S2 = jf_id(10), jf_id(11)                          # its second season has its own
SHOKO, SHOKO_S1 = jf_id(20), jf_id(21)                          # matched by Shoko only
MOVIE = jf_id(30)
EP3, EP12, S2_EP1, SPLIT_EP4, SHOKO_EP1, SPECIAL = (jf_id(n) for n in (100, 101, 102, 103, 104, 105))


def episode(index, season, season_id, series_id, number=None):
    return {'Type': 'Episode', 'IndexNumber': number if number is not None else index,
            'ParentIndexNumber': season, 'SeasonId': season_id, 'SeriesId': series_id, 'ProviderIds': {}}


class AniListTracking(Case):
    def setUp(self):
        super().setUp()
        with open(self.conf, 'w') as f:
            f.write('PORT=8080\nANILIST_CLIENT_ID=12345\n')
        # AniList's tokens are long JWTs; these look enough like them.
        self.ana_al = 'eyJ0eXAiOiJKV1Qi.' + 'a1' * 300 + '.sig-ana_x'
        self.ben_al = 'eyJ0eXAiOiJKV1Qi.' + 'b2' * 300 + '.sig-ben_x'
        self.anilist.accounts = {self.ana_al: {'id': 501, 'name': 'AnaOnAniList'},
                                 self.ben_al: {'id': 502, 'name': 'BenOnAniList'}}
        self.anilist.media = {5114: {'episodes': 12, 'title': 'Steel Alchemist'},
                              777: {'episodes': 6, 'title': 'Second Half'},
                              900: {'episodes': None, 'title': 'Still Airing'}}
        self.private += [self.ana_al, self.ben_al, 'AnaOnAniList', 'BenOnAniList', 'Steel Alchemist', 'Second Half']
        self.fake.items = {
            SHOW: {'Type': 'Series', 'ProviderIds': {'AniList': '5114', 'Tvdb': '1'}},
            SHOW_S1: {'Type': 'Season', 'ProviderIds': {}},
            SHOW_S2: {'Type': 'Season', 'ProviderIds': {}},
            SPLIT: {'Type': 'Series', 'ProviderIds': {'AniList': '5114'}},
            SPLIT_S2: {'Type': 'Season', 'ProviderIds': {'AniList': '777'}},
            SHOKO: {'Type': 'Series', 'ProviderIds': {'Shoko Series': '12', 'AniDB': '4321'}},
            SHOKO_S1: {'Type': 'Season'},
            MOVIE: {'Type': 'Movie', 'ProviderIds': {'AniList': '5114'}},
            EP3: episode(3, 1, SHOW_S1, SHOW),
            EP12: episode(12, 1, SHOW_S1, SHOW),
            S2_EP1: episode(1, 2, SHOW_S2, SHOW),
            SPLIT_EP4: episode(4, 2, SPLIT_S2, SPLIT),
            SHOKO_EP1: episode(1, 1, SHOKO_S1, SHOKO),
            SPECIAL: episode(1, 0, SHOW_S1, SHOW),
        }
        self.ana = self.token('ana')
        self.ben = self.token('ben')

    def link(self, token, al_token):
        status, result, _ = self.call('POST', '/auth/anilist/link', {'Token': al_token}, token=token)
        self.assertEqual(status, 200, result)
        return result

    def watched(self, item, token=None):
        status, result, _ = self.call('POST', '/auth/anilist/watched', {'ItemId': item}, token=token or self.ana)
        self.assertEqual(status, 200, result)
        return result['result']

    def status(self, token=None):
        return self.call('GET', '/auth/anilist', token=token or self.ana)[1]

    def test_status_before_linking(self):
        self.assertEqual(self.status(), {'clientId': '12345', 'linked': False, 'name': '', 'on': False, 'last': None})
        os.remove(self.conf)    # no client id saved yet: the page says so
        self.assertEqual(self.status()['clientId'], '')
        with open(self.conf, 'w') as f:
            f.write('ANILIST_CLIENT_ID=12345; rm -rf /\n')
        self.assertEqual(self.status()['clientId'], '')
        self.assertEqual(self.anilist.calls, [])

    def test_link_checks_the_token_with_anilist_and_never_shows_it_again(self):
        result = self.link(self.ana, '  %s\n' % self.ana_al)     # as pasted, with spaces around
        self.assertEqual(result, {'clientId': '12345', 'linked': True, 'name': 'AnaOnAniList', 'on': True, 'last': None})
        self.assertEqual(self.anilist.calls, [(self.ana_al, 'query { Viewer { id name } }', {})])
        _, _, raw = self.call('GET', '/auth/anilist', token=self.ana)
        self.assertNotIn(self.ana_al.encode(), raw)
        self.assertNotIn(b'token', raw.lower())
        path = os.path.join(self.state, 'anilist.json')
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        with open(path) as f:
            self.assertEqual(json.load(f)['users'][ANA]['token'], self.ana_al)
        self.assertFalse(os.path.exists(os.path.join(self.state, 'auth.json')))   # two-factor's file is apart
        # It is still linked after a restart.
        self.assertEqual(self.stop(), 0)
        self.start()
        self.assertEqual(self.status()['name'], 'AnaOnAniList')

    def test_a_bad_token_is_not_linked(self):
        for typed in ('', 'short', 'x' * 5000, 'has spaces inside it, not a token at all', 42, None):
            status, result, _ = self.call('POST', '/auth/anilist/link', {'Token': typed}, token=self.ana)
            self.assertEqual((status, result), (400, {'error': 'bad_token'}), typed)
        self.assertEqual(self.anilist.calls, [])    # not even asked
        unknown = 'eyJ0eXAiOiJKV1Qi.' + 'z9' * 300 + '.sig'
        self.private.append(unknown)
        status, result, _ = self.call('POST', '/auth/anilist/link', {'Token': unknown}, token=self.ana)
        self.assertEqual((status, result), (400, {'error': 'bad_token'}))
        self.anilist.mode = 'down'
        status, result, _ = self.call('POST', '/auth/anilist/link', {'Token': self.ana_al}, token=self.ana)
        self.assertEqual((status, result), (502, {'error': 'anilist'}))
        self.assertFalse(self.status()['linked'])
        self.assertFalse(os.path.exists(os.path.join(self.state, 'anilist.json')))

    def test_unlink(self):
        self.link(self.ana, self.ana_al)
        status, _, _ = self.call('POST', '/auth/anilist/unlink', token=self.ana)
        self.assertEqual(status, 204)
        self.assertFalse(self.status()['linked'])
        with open(os.path.join(self.state, 'anilist.json')) as f:
            self.assertNotIn(self.ana_al, f.read())
        self.assertEqual(self.watched(EP3), 'not_linked')
        self.assertEqual(self.call('POST', '/auth/anilist/unlink', token=self.ana)[0], 204)   # again: nothing to do

    def test_accounts_are_kept_apart(self):
        self.link(self.ana, self.ana_al)
        # Ben sees only his own: nothing linked, and no way to name Ana's.
        self.assertEqual(self.status(self.ben)['linked'], False)
        self.assertEqual(self.call('POST', '/auth/anilist/enable', {'On': False}, token=self.ben)[:2],
                         (409, {'error': 'not_linked'}))
        self.assertEqual(self.call('POST', '/auth/anilist/unlink', token=self.ben)[0], 204)
        self.assertEqual(self.call('POST', '/auth/anilist/unlink/' + ANA, token=self.ben)[0], 404)
        self.assertEqual(self.watched(EP3, self.ben), 'not_linked')
        self.assertEqual(self.status(), {'clientId': '12345', 'linked': True, 'name': 'AnaOnAniList', 'on': True, 'last': None})
        # Each one's episodes go to their own AniList account.
        self.link(self.ben, self.ben_al)
        self.assertEqual(self.watched(EP3, self.ben), 'saved')
        self.assertEqual(self.anilist.entries, {(self.ben_al, 5114): {'status': 'CURRENT', 'progress': 3}})
        self.assertTrue(all(token == self.ben_al for token, _, _ in self.anilist.calls[2:]))
        # Not even an admin can see someone else's link.
        boss = self.token('boss')
        self.assertFalse(self.status(boss)['linked'])

    def test_a_finished_episode_updates_the_list(self):
        self.link(self.ana, self.ana_al)
        self.assertEqual(self.watched(EP3), 'saved')
        self.assertEqual(self.anilist.saves(), [{'mediaId': 5114, 'progress': 3, 'status': 'CURRENT'}])
        # Jellyfin was asked with Ana's own sign-in: the episode, its season, then the show.
        self.assertEqual(self.fake.item_gets, [(self.ana, EP3), (self.ana, SHOW_S1), (self.ana, SHOW)])
        last = self.status()['last']
        self.assertEqual((last['ok'], last['text']), (True, 'Steel Alchemist: episode 3, watching'))
        self.assertLess(abs(last['at'] - time.time()), 30)
        # The last episode completes it.
        self.assertEqual(self.watched(EP12), 'saved')
        self.assertEqual(self.anilist.saves()[-1], {'mediaId': 5114, 'progress': 12, 'status': 'COMPLETED'})
        self.assertEqual(self.status()['last']['text'], 'Steel Alchemist: episode 12, completed')

    def test_planned_becomes_watching(self):
        self.link(self.ana, self.ana_al)
        self.anilist.entries[(self.ana_al, 5114)] = {'status': 'PLANNING', 'progress': 0}
        self.assertEqual(self.watched(EP3), 'saved')
        self.assertEqual(self.anilist.saves(), [{'mediaId': 5114, 'progress': 3, 'status': 'CURRENT'}])

    def test_the_list_never_goes_back(self):
        self.link(self.ana, self.ana_al)
        self.anilist.entries[(self.ana_al, 5114)] = {'status': 'CURRENT', 'progress': 5}
        self.assertEqual(self.watched(EP3), 'skipped')
        self.anilist.entries[(self.ana_al, 5114)] = {'status': 'COMPLETED', 'progress': 12}
        self.assertEqual(self.watched(EP3), 'skipped')
        self.assertEqual(self.anilist.saves(), [])
        self.assertIsNone(self.status()['last'])    # nothing to report
        # Paused or dropped, and watching on: back to watching.
        self.anilist.entries[(self.ana_al, 5114)] = {'status': 'PAUSED', 'progress': 2}
        self.assertEqual(self.watched(EP3), 'saved')
        self.assertEqual(self.anilist.saves(), [{'mediaId': 5114, 'progress': 3, 'status': 'CURRENT'}])

    def test_a_season_with_its_own_anilist_id_comes_first(self):
        self.link(self.ana, self.ana_al)
        self.assertEqual(self.watched(SPLIT_EP4), 'saved')
        self.assertEqual(self.anilist.saves(), [{'mediaId': 777, 'progress': 4, 'status': 'CURRENT'}])

    def test_an_airing_show_is_never_completed(self):
        self.link(self.ana, self.ana_al)
        self.fake.items[SHOW]['ProviderIds']['AniList'] = '900'
        self.assertEqual(self.watched(EP12), 'saved')
        self.assertEqual(self.anilist.saves(), [{'mediaId': 900, 'progress': 12, 'status': 'CURRENT'}])

    def test_nothing_is_sent_without_an_anilist_id(self):
        self.link(self.ana, self.ana_al)
        before = len(self.anilist.calls)
        # Shoko's ids only, a movie, a special, a second season of a show AniList has as one
        # entry, something Jellyfin doesn't have, and an episode past the show's last.
        for item in (SHOKO_EP1, MOVIE, SPECIAL, S2_EP1, jf_id(999)):
            self.assertEqual(self.watched(item), 'skipped', item)
        self.assertEqual(len(self.anilist.calls), before)
        self.fake.items[EP12]['IndexNumber'] = 13
        self.assertEqual(self.watched(EP12), 'skipped')
        self.assertEqual(self.anilist.saves(), [])
        self.assertIn('episode 13 is past its last (12)', self.status()['last']['text'])
        for bad in ('', 'not-an-id', 7, None, '../../Users'):
            status, result, _ = self.call('POST', '/auth/anilist/watched', {'ItemId': bad}, token=self.ana)
            self.assertEqual((status, result), (400, {'error': 'bad_request'}), bad)

    def test_switched_off_sends_nothing(self):
        self.link(self.ana, self.ana_al)
        status, result, _ = self.call('POST', '/auth/anilist/enable', {'On': False}, token=self.ana)
        self.assertEqual((status, result['on'], result['linked']), (200, False, True))
        before = len(self.anilist.calls)
        self.assertEqual(self.watched(EP3), 'off')
        self.assertEqual(len(self.anilist.calls), before)
        self.assertEqual(self.fake.item_gets, [])
        for bad in ({'On': 'yes'}, {'On': 1}, {}):
            self.assertEqual(self.call('POST', '/auth/anilist/enable', bad, token=self.ana)[0], 400)
        self.call('POST', '/auth/anilist/enable', {'On': True}, token=self.ana)
        self.assertEqual(self.watched(EP3), 'saved')

    def test_anilist_trouble_is_reported_not_an_error(self):
        self.link(self.ana, self.ana_al)
        for mode, words in (('down', 'turned the update down'), ('busy', 'asked to slow down'),
                            ('junk', 'turned the update down')):
            self.anilist.mode = mode
            self.assertEqual(self.watched(EP3), 'failed', mode)
            last = self.status()['last']
            self.assertFalse(last['ok'])
            self.assertIn(words, last['text'])
        self.anilist.mode = 'ok'
        del self.anilist.accounts[self.ana_al]      # revoked on AniList, or a year old
        self.assertEqual(self.watched(EP3), 'failed')
        self.assertIn('Unlink, then link again', self.status()['last']['text'])
        self.assertTrue(self.status()['linked'])    # it stays linked until the person unlinks
        self.assertEqual(self.anilist.saves(), [])
        self.fake.mode = 'error'                    # Jellyfin in trouble
        status, result, _ = self.call('POST', '/auth/anilist/watched', {'ItemId': EP3}, token=self.ana)
        self.assertEqual((status, result), (502, {'error': 'server'}))

    def test_two_factor_changes_leave_the_link_alone(self):
        self.link(self.ana, self.ana_al)
        self.turn_on('ana')
        self.assertEqual(self.call('POST', '/auth/2fa/reset/' + ANA, token=self.token('boss'))[0], 204)
        self.assertTrue(self.status()['linked'])

    def test_a_damaged_link_file_does_not_stop_sign_in(self):
        self.link(self.ana, self.ana_al)
        self.stop()
        with open(os.path.join(self.state, 'anilist.json'), 'w') as f:
            f.write('{"users": {"aaaa')
        self.expect_in_log.append('anilist.json is damaged')
        self.start()
        self.assertEqual(self.login('ana')[0], 200)
        self.assertFalse(self.status()['linked'])
        self.assertTrue(os.path.exists(os.path.join(self.state, 'anilist.json.damaged')))
        self.link(self.ana, self.ana_al)

    def test_log_has_outcomes_but_not_what_was_watched(self):
        self.link(self.ana, self.ana_al)
        self.watched(EP3)
        self.watched(SHOKO_EP1)
        with open(self.logfile) as f:
            logged = f.read()
        self.assertIn('POST /auth/anilist/link 200 10.0.0.1 linked for ' + ANA, logged)
        self.assertIn('POST /auth/anilist/watched 200 10.0.0.1 saved', logged)
        self.assertIn('POST /auth/anilist/watched 200 10.0.0.1 skipped: no AniList id', logged)
        for word in (EP3, SHOKO_EP1, SHOW, '5114', 'episode 3'):
            self.assertNotIn(word, logged)

    def following(self, token=None):
        status, result, _ = self.call('GET', '/auth/anilist/following', token=token or self.ana)
        return status, result

    def test_following_gives_the_ids_on_watching_and_planning_only(self):
        self.assertEqual(self.following(), (200, {'linked': False}))
        self.assertEqual(self.anilist.calls, [])
        self.link(self.ana, self.ana_al)
        self.anilist.lists = {501: {'CURRENT': [5114, 21, 21], 'PLANNING': [777], 'COMPLETED': [900], 'DROPPED': [1],
                                    'PAUSED': ['x', None, True, -4]},
                              502: {'CURRENT': [42]}}
        self.assertEqual(self.following(), (200, {'linked': True, 'current': [21, 5114], 'planning': [777]}))
        token, query, variables = self.anilist.calls[-1]
        self.assertEqual(token, self.ana_al)            # the account's own token, to AniList only
        self.assertIn('MediaListCollection(userId: $id, type: ANIME, status_in: [CURRENT, PLANNING])', query)
        self.assertNotIn('mutation', query)             # it only reads
        self.assertEqual(variables, {'id': 501})
        # Kept a while: the page is opened often, from several devices.
        calls = len(self.anilist.calls)
        self.assertEqual(self.following()[1]['current'], [21, 5114])
        self.assertEqual(len(self.anilist.calls), calls)
        # Each account its own lists; list updates switched off don't matter, since this only reads.
        self.assertEqual(self.following(self.ben), (200, {'linked': False}))
        self.link(self.ben, self.ben_al)
        self.assertEqual(self.call('POST', '/auth/anilist/enable', {'On': False}, token=self.ben)[0], 200)
        self.assertEqual(self.following(self.ben), (200, {'linked': True, 'current': [42], 'planning': []}))
        self.assertEqual(self.anilist.calls[-1][0], self.ben_al)
        # Linking again (here, to Ben's AniList) is seen at once, not after the kept copy runs out.
        self.link(self.ana, self.ben_al)
        self.assertEqual(self.following(), (200, {'linked': True, 'current': [42], 'planning': []}))
        # Signed in only.
        self.assertEqual(self.call('GET', '/auth/anilist/following', token='')[0], 401)

    def test_following_when_anilist_is_in_trouble(self):
        self.link(self.ana, self.ana_al)
        for mode in ('down', 'busy', 'junk'):
            self.anilist.mode = mode
            self.assertEqual(self.following(), (502, {'error': 'anilist'}), mode)
        self.anilist.mode = 'ok'
        del self.anilist.accounts[self.ana_al]      # revoked: AniList says 400
        self.assertEqual(self.following(), (502, {'error': 'anilist'}))
        self.assertTrue(self.status()['linked'])    # still linked: the person decides
        with open(self.logfile) as f:
            logged = f.read()
        self.assertIn('GET /auth/anilist/following 502 10.0.0.1 following: ', logged)

    def test_the_log_gets_nothing_of_what_an_account_follows(self):
        self.link(self.ana, self.ana_al)
        self.anilist.lists = {501: {'CURRENT': [5114], 'PLANNING': [777]}}
        self.assertEqual(self.following()[0], 200)
        with open(self.logfile) as f:
            logged = f.read()
        self.assertNotIn('/auth/anilist/following', logged)
        for word in ('5114', '777'):
            self.assertNotIn(word, logged)


class AniListTimeout(Case):
    env = {'WAPA_ANILIST_TIMEOUT': '1'}

    def test_anilist_that_does_not_answer_times_out(self):
        token = 'eyJ0eXAiOiJKV1Qi.' + 'c3' * 300 + '.sig'
        self.private.append(token)
        self.anilist.mode = 'hang'
        started = time.monotonic()
        status, result, _ = self.call('POST', '/auth/anilist/link', {'Token': token}, token=self.token('ana'))
        self.assertEqual((status, result), (502, {'error': 'anilist'}))
        self.assertLess(time.monotonic() - started, 2.5)


def load_service():
    spec = importlib.util.spec_from_file_location('wapa_auth', SERVICE)
    service = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(service)
    return service


OUTSIDE = '203.0.113.5'     # a documentation address: never one of the home networks
TWOFACTOR = {'error': 'twofactor_required',
             'message': 'Signing in from outside the home network needs two-factor. Turn it on in '
                        'Settings while at home, or use the setup link you were sent.'}
BAD_LINK = (404, {'error': 'bad_link'})


class HomeNetworks(unittest.TestCase):
    def test_the_default_home_networks(self):
        service = load_service()
        for ip in ('192.168.3.7', '10.1.2.3', '172.16.0.1', '172.31.255.255', '127.0.0.1', '::1',
                   'fd12:3456::1', 'fc00::1', 'fe80::1', '::ffff:192.168.1.5', 'FE80::ABCD'):
            self.assertTrue(service.at_home(ip), ip)
        for ip in ('203.0.113.5', '8.8.8.8', '172.32.0.1', '11.0.0.1', '2001:db8::1', '::ffff:8.8.8.8',
                   'fec0::1', 'local', '', 'not an address', '192.168.1.5/24'):
            self.assertFalse(service.at_home(ip), ip)

    def test_networks_of_its_own_and_one_that_cannot_be_read(self):
        service = load_service()
        said = []
        service.log = lambda *words: said.append(' '.join(map(str, words)))
        service.HOME_NETS = service.home_nets('192.168.3.0/24  2001:db8:5::/48 nonsense 10.0.0.1/40')
        self.assertEqual(said, ["WAPA_HOME_NETS: 'nonsense' is not a network; left out",
                                "WAPA_HOME_NETS: '10.0.0.1/40' is not a network; left out"])
        self.assertEqual(len(service.HOME_NETS), 2)    # what can't be read only makes home smaller
        self.assertTrue(service.at_home('192.168.3.200'))
        self.assertTrue(service.at_home('2001:db8:5:ffff::9'))
        self.assertFalse(service.at_home('192.168.1.5'))
        self.assertFalse(service.at_home('10.0.0.1'))
        service.HOME_NETS = service.home_nets('')
        self.assertFalse(service.at_home('127.0.0.1'))

    def test_session_answers_are_kept_for_a_bounded_number_of_tokens(self):
        service = load_service()
        service.SESSIONS_KEPT = 3
        kept = service.Sessions()
        for n in range(5):
            kept.put('k%d' % n, n % 2 == 0)
        self.assertEqual(len(kept.kept), 3)
        self.assertIsNone(kept.get('k0'))   # the oldest went first
        self.assertEqual((kept.get('k3'), kept.get('k4')), (False, True))
        service.SESSION_FOR = 0
        kept.put('k5', True)
        self.assertIsNone(kept.get('k5'))   # past its time it isn't used


class Outside(Case):
    def test_at_home_a_password_alone_still_signs_in(self):
        for ip in ('192.168.3.7', '10.0.0.1', '::1', 'fd00::5', '::ffff:192.168.3.7'):
            self.assertEqual(self.login('ana', ip=ip)[0], 200, ip)
        self.assertEqual(self.fake.signed_out, [])

    def test_from_outside_two_factor_is_required(self):
        for ip in (OUTSIDE, '2001:db8::7', '::ffff:203.0.113.5', None, 'not an address', '172.32.0.1'):
            status, result, _ = self.login('ana', ip=ip)
            self.assertEqual((status, result), (403, TWOFACTOR), ip)
        # Every token Jellyfin issued for those was signed out again.
        self.assertEqual(len(self.fake.issued), 6)
        self.assertEqual(self.fake.signed_out, self.fake.issued)

    def test_a_wrong_password_from_outside_says_only_that(self):
        self.assertEqual(self.login('ana', 'nope', ip=OUTSIDE), (401, {'error': 'bad_login'}, b'{"error": "bad_login"}'))

    def test_with_two_factor_outside_is_fine(self):
        secret, _, _ = self.turn_on('ana')
        self.assertEqual(self.login('ana', ip=OUTSIDE)[1], {'error': 'code_required'})
        self.assertEqual(self.login('ana', code=self.code(secret, 1), ip='2001:db8::7')[0], 200)

    def test_being_refused_for_two_factor_does_not_count_as_a_wrong_try(self):
        for _ in range(25):     # more than the address may get wrong
            self.assertEqual(self.login('ana', ip=OUTSIDE)[1], TWOFACTOR)
        self.assertEqual(self.login('ben', 'nope', ip=OUTSIDE)[0], 401)

    def test_https_is_not_required_unless_switched_on(self):
        self.assertEqual(self.login('ana', headers=['X-Forwarded-Proto: http'])[0], 200)
        self.assertEqual(self.login('ana')[0], 200)

    def test_unknown_paths(self):
        boss = self.token('boss')
        for method, path in (('GET', '/auth/setup/start'), ('POST', '/auth/session'), ('GET', '/auth/setup/new/' + ANA),
                             ('POST', '/auth/setup/new/'), ('POST', '/auth/2fa/exempt/xyz'), ('POST', '/auth/setup/' + ANA),
                             ('GET', '/auth/2fa/exempt/' + ANA), ('POST', '/auth/setup'), ('GET', '/auth/session/x')):
            self.assertEqual(self.call(method, path, token=boss)[:2], (404, {'error': 'not_found'}), path)


class OwnHomeNetworks(Case):
    env = {'WAPA_HOME_NETS': '192.168.3.0/24 fd00:1::/64 bogus'}

    def test_only_those_count_as_home(self):
        self.assertEqual(self.login('ana', ip='192.168.3.9')[0], 200)
        self.assertEqual(self.login('ana', ip='fd00:1::9')[0], 200)
        for ip in ('10.0.0.1', '192.168.1.5', 'fd00:2::9', '127.0.0.1'):
            self.assertEqual(self.login('ana', ip=ip)[1], TWOFACTOR, ip)
        self.expect_in_log.append("WAPA_HOME_NETS: 'bogus' is not a network")


class HttpsOnly(Case):
    env = {'WAPA_REQUIRE_HTTPS': '1'}

    def test_sign_in_is_refused_over_plain_http(self):
        for headers in ([], ['X-Forwarded-Proto: http'], ['X-Forwarded-Proto: '], ['X-Forwarded-Proto: https, http']):
            self.assertEqual(self.login('ana', headers=headers)[:2], (403, {'error': 'https_required'}), headers)
        self.assertEqual(self.fake.seen, [])    # Jellyfin wasn't asked
        self.assertEqual(self.login('ana', headers=['X-Forwarded-Proto: https'])[0], 200)
        self.assertEqual(self.login('ana', headers=['X-Forwarded-Proto: HTTPS'])[0], 200)

    def test_setup_links_too(self):
        token = SetupLinks.new_link(self, ANA)
        for path in ('/auth/setup/start', '/auth/setup/finish'):
            status, result, _ = self.call('POST', path, {'Token': token, 'Pw': 'x' * 12, 'Code': '123456'})
            self.assertEqual((status, result), (403, {'error': 'https_required'}), path)
        status, result, _ = self.call('POST', '/auth/setup/start', {'Token': token}, headers=['X-Forwarded-Proto: https'])
        self.assertEqual(status, 200)
        self.private.append(result['secret'])

    def test_signed_in_pages_are_left_alone(self):
        # nginx answers those only to a sign-in that already got through.
        self.assertEqual(self.call('GET', '/auth/2fa', token=self.token('ana'))[0], 200)


class Exemptions(Case):
    def exempt(self, uid, on=True, token=None):
        return self.call('POST', '/auth/2fa/exempt/' + uid, {'Exempt': on}, token=token or self.token('boss'))[:2]

    def listed(self):
        return self.call('GET', '/auth/2fa/users', token=self.token('boss'))[1]['exempt']

    def test_an_admin_exempts_an_account_and_it_signs_in_from_outside(self):
        self.assertEqual(self.exempt(ANA), (200, {'exempt': True}))
        self.assertEqual(self.listed(), [ANA])
        self.assertEqual(self.login('ana', ip=OUTSIDE)[0], 200)
        self.assertEqual(self.login('ben', ip=OUTSIDE)[1], TWOFACTOR)   # only that account
        self.assertEqual(self.exempt(CAT.upper()), (200, {'exempt': True}))     # any spelling of an id
        self.assertEqual(self.listed(), sorted([ANA, CAT.replace('-', '')]))
        self.assertEqual(self.exempt(ANA, False), (200, {'exempt': False}))
        self.assertEqual(self.login('ana', ip=OUTSIDE)[1], TWOFACTOR)
        self.assertEqual(self.exempt(ANA, False), (200, {'exempt': False}))     # twice is fine

    def test_only_admins_may_exempt(self):
        for token in (self.token('ben'), self.token('ana')):
            self.assertEqual(self.exempt(ANA, token=token), (403, {'error': 'forbidden'}))
        self.assertEqual(self.call('POST', '/auth/2fa/exempt/' + ANA, {'Exempt': True})[:2], (401, {'error': 'unauthorized'}))
        self.assertEqual(self.listed(), [])
        self.assertEqual(self.login('ana', ip=OUTSIDE)[1], TWOFACTOR)

    def test_an_admin_account_is_never_exempt(self):
        self.assertEqual(self.exempt(ADMIN), (409, {'error': 'admin_account'}))
        self.assertEqual(self.listed(), [])
        self.assertEqual(self.login('boss', ip=OUTSIDE)[1], TWOFACTOR)

    def test_an_exempt_account_that_becomes_an_admin_loses_it(self):
        self.exempt(ANA)
        self.fake.users['ana']['admin'] = True
        self.assertEqual(self.login('ana', ip=OUTSIDE)[1], TWOFACTOR)
        self.assertEqual(self.listed(), [])
        self.fake.users['ana']['admin'] = False
        self.assertEqual(self.login('ana', ip=OUTSIDE)[1], TWOFACTOR)   # gone for good
        self.expect_in_log.append('exemption dropped for ' + ANA)

    def test_an_admin_exempt_in_the_file_is_still_refused(self):
        self.stop()
        with open(os.path.join(self.state, 'access.json'), 'w') as f:
            json.dump({'version': 1, 'users': {ADMIN: {'exempt': True}}}, f)
        self.start()
        self.assertEqual(self.login('boss', ip=OUTSIDE)[1], TWOFACTOR)
        self.assertEqual(self.listed(), [])

    def test_bad_requests(self):
        for body in ({'Exempt': 'yes'}, {}, {'Exempt': 1}):
            status, result, _ = self.call('POST', '/auth/2fa/exempt/' + ANA, body, token=self.token('boss'))
            self.assertEqual((status, result), (400, {'error': 'bad_request'}), body)
        self.assertEqual(self.exempt('f' * 32), (404, {'error': 'not_found'}))
        self.assertEqual(self.exempt('-' * 32), (404, {'error': 'not_found'}))

    def test_two_factor_still_asks_for_the_code(self):
        secret, _, _ = self.turn_on('ana')
        self.exempt(ANA)
        self.assertEqual(self.login('ana', ip=OUTSIDE)[1], {'error': 'code_required'})

    def test_kept_across_a_restart_and_a_two_factor_reset(self):
        self.exempt(ANA)
        self.turn_on('ana')
        self.assertEqual(self.call('POST', '/auth/2fa/reset/' + ANA, token=self.token('boss'))[0], 204)
        self.assertEqual(self.stop(), 0)
        self.start()
        self.assertEqual(self.listed(), [ANA])
        self.assertEqual(self.login('ana', ip=OUTSIDE)[0], 200)
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.state, 'access.json')).st_mode), 0o600)

    def test_a_damaged_file_means_no_exemptions(self):
        self.exempt(ANA)
        self.stop()
        with open(os.path.join(self.state, 'access.json'), 'w') as f:
            f.write('{"users": {"aaaa')
        self.expect_in_log.append('access.json is damaged')
        self.start()
        self.assertEqual(self.login('ana', ip=OUTSIDE)[1], TWOFACTOR)
        self.assertEqual(self.login('ana')[0], 200)
        self.assertTrue(os.path.exists(os.path.join(self.state, 'access.json.damaged')))


class SetupLinks(Case):
    def new_link(self, uid):
        status, result, _ = self.call('POST', '/auth/setup/new/' + uid, token=self.token('boss'))
        self.assertEqual(status, 200, result)
        self.private.append(result['token'])
        return result['token']

    def start_link(self, token, ip=OUTSIDE):
        status, result, raw = self.call('POST', '/auth/setup/start', {'Token': token}, ip=ip)
        if status == 200:
            self.private.append(result['secret'])
        return status, result, raw

    def finish(self, token, pw='a-brand-new-password', code=None, secret=None, ip=OUTSIDE):
        self.private.append(pw)
        body = {'Token': token, 'Pw': pw, 'Code': code if code is not None else self.code(secret)}
        status, result, raw = self.call('POST', '/auth/setup/finish', body, ip=ip)
        if status == 200:
            self.private.extend(result['recoveryCodes'])
        return status, result, raw

    def test_the_whole_way_from_outside(self):
        token = self.new_link(ANA)
        self.assertEqual(len(token), 43)
        links = self.call('GET', '/auth/2fa/users', token=self.token('boss'))[1]['setupLinks']
        self.assertEqual(list(links), [ANA])
        self.assertAlmostEqual(links[ANA], time.time() + 48 * 3600, delta=10)
        status, started, _ = self.start_link(token)
        self.assertEqual(status, 200)
        self.assertEqual(started['name'], 'ana')
        self.assertEqual(started['uri'], 'otpauth://totp/wapa-box:ana?secret=%s&issuer=wapa-box' % started['secret'])
        status, done, _ = self.finish(token, secret=started['secret'])
        self.assertEqual(status, 200, done)
        self.assertEqual((done['name'], len(done['recoveryCodes'])), ('ana', 10))
        self.assertEqual(self.fake.passwords, [('/Users/Password', ANA)])
        # Now ana signs in from outside with the new password and a code, like anyone.
        self.assertEqual(self.login('ana', ip=OUTSIDE)[1], {'error': 'bad_login'})
        self.assertEqual(self.login('ana', 'a-brand-new-password', ip=OUTSIDE)[1], {'error': 'code_required'})
        status, _, _ = self.login('ana', 'a-brand-new-password', code=self.code(started['secret'], 1), ip=OUTSIDE)
        self.assertEqual(status, 200)
        # The link is used up.
        self.assertEqual(self.start_link(token)[:2], BAD_LINK)
        self.assertEqual(self.finish(token, secret=started['secret'])[:2], BAD_LINK)
        self.assertEqual(self.call('GET', '/auth/2fa/users', token=self.token('boss'))[1]['setupLinks'], {})

    def test_only_the_hash_is_kept(self):
        token = self.new_link(ANA)
        with open(os.path.join(self.state, 'access.json')) as f:
            text = f.read()
        self.assertNotIn(token, text)
        self.assertIn(hashlib.sha256(token.encode()).hexdigest(), text)

    def test_older_jellyfin_password_address(self):
        self.fake.password_mode = 'legacy'
        token = self.new_link(CAT.replace('-', ''))
        secret = self.start_link(token)[1]['secret']
        self.assertEqual(self.finish(token, secret=secret)[0], 200)
        self.assertEqual(self.fake.passwords, [('/Users/%s/Password' % CAT.replace('-', ''), CAT)])

    def test_wrong_expired_and_used_links_look_the_same(self):
        used = self.new_link(BEN)
        secret = self.start_link(used)[1]['secret']
        self.assertEqual(self.finish(used, secret=secret)[0], 200)
        expired = self.new_link(ANA)
        self.stop()
        path = os.path.join(self.state, 'access.json')
        with open(path) as f:
            saved = json.load(f)
        saved['users'][ANA]['setup']['expires'] = int(time.time()) - 1
        with open(path, 'w') as f:
            json.dump(saved, f)
        self.start()
        wrong = 'A' * 43
        answers = set()
        for token in (used, expired, wrong, 'short', used[:-1] + ('A' if used[-1] != 'A' else 'B')):
            answers.add(self.start_link(token, ip='10.9.%d.1' % len(answers))[::2])
            answers.add(self.finish(token, code='123456', ip='10.9.%d.2' % len(answers))[::2])
        self.assertEqual(answers, {(404, b'{"error": "bad_link"}')})

    def test_a_new_link_replaces_the_old_one(self):
        first = self.new_link(ANA)
        second = self.new_link(ANA)
        self.assertEqual(self.start_link(first)[:2], BAD_LINK)
        self.assertEqual(self.start_link(second)[0], 200)

    def test_cancel(self):
        token = self.new_link(ANA)
        self.assertEqual(self.call('POST', '/auth/setup/cancel/' + ANA, token=self.token('ben'))[0], 403)
        self.assertEqual(self.call('POST', '/auth/setup/cancel/' + ANA, token=self.token('boss'))[0], 204)
        self.assertEqual(self.start_link(token)[:2], BAD_LINK)

    def test_only_admins_make_links(self):
        for token in (self.token('ben'), self.token('ana')):
            self.assertEqual(self.call('POST', '/auth/setup/new/' + ANA, token=token)[:2], (403, {'error': 'forbidden'}))
        self.assertEqual(self.call('POST', '/auth/setup/new/' + ANA)[:2], (401, {'error': 'unauthorized'}))
        self.assertEqual(self.call('POST', '/auth/setup/new/' + 'f' * 32, token=self.token('boss'))[:2],
                         (404, {'error': 'not_found'}))

    def test_without_an_api_key_there_are_no_links(self):
        token = self.new_link(ANA)
        for content in (None, 'not a key!', ''):
            if content is None:
                os.unlink(self.keyfile)
            else:
                with open(self.keyfile, 'w') as f:
                    f.write(content)
            users = self.call('GET', '/auth/2fa/users', token=self.token('boss'))[1]
            self.assertFalse(users['setupAvailable'])
            self.assertEqual(self.call('POST', '/auth/setup/new/' + BEN, token=self.token('boss'))[:2],
                             (503, {'error': 'setup_unavailable'}))
            self.assertEqual(self.start_link(token)[:2], (503, {'error': 'setup_unavailable'}))
        # A key Jellyfin doesn't take.
        with open(self.keyfile, 'w') as f:
            f.write('f' * 32)
        self.assertEqual(self.call('POST', '/auth/setup/new/' + BEN, token=self.token('boss'))[:2],
                         (503, {'error': 'setup_unavailable'}))
        self.assertEqual(self.start_link(token)[:2], (503, {'error': 'setup_unavailable'}))
        # Put back, it works again without a restart, and the link survived.
        with open(self.keyfile, 'w') as f:
            f.write(API_KEY)
        self.assertEqual(self.start_link(token)[0], 200)

    def test_a_weak_password_or_a_wrong_code_changes_nothing(self):
        token = self.new_link(ANA)
        secret = self.start_link(token)[1]['secret']
        self.assertEqual(self.finish(token, pw='short', secret=secret)[:2], (400, {'error': 'weak_password', 'minLength': 10}))
        self.assertEqual(self.finish(token, pw='x' * 257, secret=secret)[:2], (400, {'error': 'weak_password', 'minLength': 10}))
        self.assertEqual(self.finish(token, code='000000')[:2], (403, {'error': 'bad_code'}))
        self.assertEqual(self.finish(token, code='not a code')[:2], (403, {'error': 'bad_code'}))
        self.assertEqual(self.fake.passwords, [])
        self.assertEqual(self.login('ana')[0], 200)     # the old password, no two-factor yet
        self.assertEqual(self.finish(token, secret=secret)[0], 200)

    def test_finish_needs_start_first(self):
        token = self.new_link(ANA)
        self.assertEqual(self.finish(token, code='123456')[:2], (409, {'error': 'no_setup'}))
        for body in ({'Token': token}, {'Token': token, 'Pw': 5, 'Code': '1'}, {'Pw': 'x', 'Code': '1'}):
            self.assertEqual(self.call('POST', '/auth/setup/finish', body)[:2], (400, {'error': 'bad_request'}), body)

    def test_jellyfin_refusing_the_password_keeps_the_link(self):
        token = self.new_link(ANA)
        secret = self.start_link(token)[1]['secret']
        self.fake.password_mode = 'error'
        self.assertEqual(self.finish(token, secret=secret)[:2], (502, {'error': 'server'}))
        self.assertEqual(self.call('GET', '/auth/2fa', token=self.token('ana'))[1]['enabled'], False)
        self.fake.password_mode = 'ok'
        self.assertEqual(self.finish(token, secret=secret)[0], 200)

    def test_a_removed_account_has_no_link(self):
        token = self.new_link(ANA)
        del self.fake.users['ana']
        self.assertEqual(self.start_link(token)[:2], BAD_LINK)


class SetupLinkLimits(Case):
    env = {'WAPA_AUTH_ADDR_TRIES': '3', 'WAPA_AUTH_TRIES': '2'}

    def test_wrong_links_are_counted_per_address(self):
        token = SetupLinks.new_link(self, ANA)
        for i in range(3):
            self.assertEqual(SetupLinks.start_link(self, 'B' * 42 + str(i))[:2], BAD_LINK)
        status, result, _ = SetupLinks.start_link(self, token)
        self.assertEqual((status, result['error']), (429, 'slow_down'))
        self.assertEqual(SetupLinks.start_link(self, token, ip='198.51.100.1')[0], 200)
        # The right link isn't counted against the address.
        for _ in range(4):
            self.assertEqual(SetupLinks.start_link(self, token, ip='198.51.100.1')[0], 200)

    def test_wrong_codes_are_counted_per_account(self):
        token = SetupLinks.new_link(self, ANA)
        SetupLinks.start_link(self, token)
        for i in range(2):
            self.assertEqual(SetupLinks.finish(self, token, code='000000', ip='198.51.100.%d' % i)[1], {'error': 'bad_code'})
        self.assertEqual(SetupLinks.finish(self, token, code='000000', ip='198.51.100.9')[1]['error'], 'slow_down')


class SessionCheck(Case):
    env = {'WAPA_AUTH_SESSION_FOR': '1'}

    def session(self, token=None, header='Authorization', auth=CLIENT):
        if header == 'X-Emby-Token':
            return self.call('GET', '/auth/session', auth=None, headers=['X-Emby-Token: ' + token])[0]
        return self.call('GET', '/auth/session', token=token, auth=auth, header=header)[0]

    def test_a_good_sign_in_with_two_factor(self):
        _, _, token = self.turn_on('ana')
        self.assertEqual(self.session(token), 204)
        self.assertEqual(self.session(token, 'X-Emby-Token'), 204)
        # No client parts: only the token.
        self.assertEqual(self.call('GET', '/auth/session', auth='MediaBrowser Token="%s"' % token)[0], 204)
        self.assertEqual(self.last_head.split('\r\n')[0], 'HTTP/1.0 204 No Content')

    def test_refused(self):
        self.assertEqual(self.session(), 401)                       # no token
        self.assertEqual(self.session(auth=None), 401)              # no header at all
        self.assertEqual(self.session('not-a-token'), 401)          # Jellyfin doesn't know it
        self.assertEqual(self.session('bad"token'), 401)
        self.assertEqual(self.session(self.token('ben')), 401)      # good, but no two-factor
        _, _, boss = self.turn_on('boss')
        self.assertEqual(self.session(boss), 204)

    def test_exempt_but_never_an_admin(self):
        boss = self.token('boss')
        self.call('POST', '/auth/2fa/exempt/' + ANA, {'Exempt': True}, token=boss)
        self.assertEqual(self.session(self.token('ana')), 204)
        self.stop()
        with open(os.path.join(self.state, 'access.json'), 'w') as f:
            json.dump({'version': 1, 'users': {ADMIN: {'exempt': True}}}, f)
        self.start()
        self.assertEqual(self.session(boss), 401)

    def test_answers_are_kept_a_while(self):
        _, _, token = self.turn_on('ana')
        before = self.fake.me_calls
        for _ in range(5):
            self.assertEqual(self.session(token), 204)
        self.assertEqual(self.fake.me_calls, before + 1)
        del self.fake.tokens[token]     # signed out in Jellyfin: still let in, briefly
        self.assertEqual(self.session(token), 204)
        time.sleep(1.1)
        self.assertEqual(self.session(token), 401)
        # A refusal is kept too.
        late = 'tok-later'
        self.private.append(late)
        self.assertEqual(self.session(late), 401)
        self.fake.tokens[late] = self.fake.users['ana']
        calls = self.fake.me_calls
        self.assertEqual(self.session(late), 401)
        self.assertEqual(self.fake.me_calls, calls)
        time.sleep(1.1)
        self.assertEqual(self.session(late), 204)

    def test_jellyfin_down_is_not_kept(self):
        _, _, token = self.turn_on('ana')
        self.fake.me_down = True
        self.assertEqual(self.session(token), 502)
        self.fake.me_down = False
        self.assertEqual(self.session(token), 204)

    def test_only_fresh_answers_are_logged(self):
        _, _, token = self.turn_on('ana')
        for _ in range(3):
            self.session(token)
        with open(self.logfile) as f:
            logged = f.read()
        self.assertEqual(logged.count('GET /auth/session 204'), 1)


class AdminTools(Case):
    """/auth/admin-tools: nginx's check in front of the server tools."""
    env = {'WAPA_AUTH_SESSION_FOR': '1'}

    def tools(self, token=None, auth=CLIENT):
        return self.call('GET', '/auth/admin-tools', token=token, auth=auth)

    def test_only_an_admin_with_two_factor(self):
        self.assertEqual(self.tools()[0], 401)
        self.assertEqual(self.tools('not-a-token')[0], 401)
        self.assertEqual(self.tools(self.token('ben'))[:2], (403, {'error': 'not_admin'}))
        status, body, _ = self.tools(self.token('boss'))
        self.assertEqual((status, body), (403, {'error': 'twofactor_off'}))
        _, _, ana = self.turn_on('ana')     # two-factor, but not an admin
        self.assertEqual(self.tools(ana)[1], {'error': 'not_admin'})

    def test_names_the_admin_for_the_log(self):
        self.fake.users['boss']['Name'] = 'Boss "<b>"\r\nX-Evil: 1 é'
        _, _, boss = self.turn_on('boss')
        status, _, _ = self.tools(boss)
        self.assertEqual(status, 204)
        head = self.last_head.split('\r\n')
        self.assertIn('X-Wapa-User-Id: ' + ADMIN.replace('-', ''), head)
        named = [h for h in head if h.startswith('X-Wapa-User: ')]
        self.assertEqual(len(named), 1)
        self.assertRegex(named[0], r'^X-Wapa-User: [A-Za-z0-9 ._@-]{1,64}$')
        self.assertFalse(any(h.startswith('X-Evil') for h in head))

    def test_switching_two_factor_off_closes_them_soon(self):
        secret, _, boss = self.turn_on('boss')
        self.assertEqual(self.tools(boss)[0], 204)
        before = self.fake.me_calls
        self.assertEqual(self.tools(boss)[0], 204)
        self.assertEqual(self.fake.me_calls, before, 'kept a moment')
        status, _, _ = self.call('POST', '/auth/2fa/disable', {'Code': self.code(secret, 1)}, token=boss)
        self.assertEqual(status, 204)
        time.sleep(1.1)
        self.assertEqual(self.tools(boss)[1], {'error': 'twofactor_off'})

    def test_jellyfin_down_is_502_and_not_kept(self):
        _, _, boss = self.turn_on('boss')
        self.fake.me_down = True
        self.assertEqual(self.tools(boss)[0], 502)
        self.fake.me_down = False
        self.assertEqual(self.tools(boss)[0], 204)


class RemoteTools(Case):
    """Super admins, and the server tools from outside: /auth/super, /auth/remote, and what
    /auth/admin-tools and /auth/admin-gate answer from outside."""
    env = {'WAPA_AUTH_SESSION_FOR': '1'}

    def gate(self, token, path='/auth/admin-tools', ip=OUTSIDE):
        return self.call('GET', path, token=token, ip=ip)[:2]

    def make_super(self, uid, on=True, token=None, ip='10.0.0.1'):
        return self.call('POST', '/auth/super/' + uid, {'On': on}, token=token or self.token('boss'), ip=ip)[:2]

    def unlock(self, token, pw='boss-password', code='', ip=OUTSIDE):
        return self.call('POST', '/auth/remote/unlock', {'Pw': pw, 'Code': code}, token=token, ip=ip)[:2]

    def test_a_super_admin_signs_in_again_from_outside_and_it_opens_for_that_sign_in(self):
        secret, _, boss = self.turn_on('boss')
        self.fake.devices[boss] = (self.fake.users['boss'], 'dev1')     # this browser's own sign-in
        # At home, as before: an admin with two-factor; the System page wants any admin.
        self.assertEqual(self.gate(boss, ip='10.0.0.1')[0], 204)
        self.assertEqual(self.gate(self.token('boss'), '/auth/admin-gate', ip='10.0.0.1')[0], 204)
        # From outside: not a super admin yet.
        self.assertEqual(self.gate(boss), (403, {'error': 'not_super'}))
        self.assertEqual(self.unlock(boss, code=self.code(secret, 1)), (403, {'error': 'not_super'}))
        self.assertEqual(self.make_super(ADMIN), (200, {'super': True}))
        self.assertEqual(self.gate(boss), (403, {'error': 'remote_locked'}))
        self.assertEqual(self.gate(boss, '/auth/admin-gate'), (403, {'error': 'remote_locked'}))
        status, state, _ = self.call('GET', '/auth/remote', token=boss, ip=OUTSIDE)
        self.assertEqual((status, state), (200, {'home': False, 'admin': True, 'super': True, 'twofactor': True, 'anySuper': True, 'left': 0}))
        # A wrong password or code opens nothing; the password check leaves no sign-in behind.
        issued = len(self.fake.issued)
        self.assertEqual(self.unlock(boss, pw='nope', code=self.code(secret, 1)), (401, {'error': 'bad_login'}))
        self.assertEqual(self.unlock(boss, code='000000')[0], 403)
        for checked in self.fake.issued[issued:]:
            self.assertIn(checked, self.fake.signed_out)
        # The password is checked as a device of its own, so the page's sign-in lives on.
        self.assertEqual(self.call('GET', '/auth/remote', token=boss, ip=OUTSIDE)[0], 200)
        for seen in self.fake.seen[-2:]:
            self.assertNotIn('DeviceId="dev1"', seen)
        self.assertEqual(self.gate(boss), (403, {'error': 'remote_locked'}))
        status, body = self.unlock(boss, code=self.code(secret, 1))
        self.assertEqual((status, body), (200, {'left': 1200}))
        self.assertIn(boss, self.fake.tokens)
        self.assertEqual(self.gate(boss)[0], 204)
        self.assertEqual(self.gate(boss, '/auth/admin-gate')[0], 204)
        self.assertIn('X-Wapa-User-Id: ' + ADMIN, self.last_head)
        self.assertGreater(self.call('GET', '/auth/remote', token=boss, ip=OUTSIDE)[1]['left'], 1190)
        # Only that sign-in: another of the same account still has to sign in again.
        other = 'direct-boss-2'
        self.fake.tokens[other] = self.fake.users['boss']
        self.private.append(other)
        self.assertEqual(self.gate(other), (403, {'error': 'remote_locked'}))
        # Closed again on request.
        self.assertEqual(self.call('POST', '/auth/remote/lock', token=boss, ip=OUTSIDE)[0], 204)
        self.assertEqual(self.gate(boss), (403, {'error': 'remote_locked'}))
        self.expect_in_log.append('remote tools opened for ' + ADMIN)

    def test_it_closes_when_the_time_is_up(self):
        self.stop()
        self.start(WAPA_AUTH_REMOTE_FOR='3')
        secret, _, boss = self.turn_on('boss')
        self.make_super(ADMIN)
        self.assertEqual(self.unlock(boss, code=self.code(secret, 1))[0], 200)
        self.assertEqual(self.gate(boss)[0], 204)
        time.sleep(3.2)
        self.assertEqual(self.gate(boss), (403, {'error': 'remote_locked'}))

    def test_two_factor_off_or_no_longer_super_closes_it(self):
        secret, _, boss = self.turn_on('boss')
        self.make_super(ADMIN)
        self.unlock(boss, code=self.code(secret, 1))
        self.assertEqual(self.gate(boss)[0], 204)
        self.assertEqual(self.make_super(ADMIN, False), (200, {'super': False}))
        self.assertEqual(self.gate(boss), (403, {'error': 'not_super'}))
        self.make_super(ADMIN)
        self.assertEqual(self.gate(boss)[0], 204)
        self.fake.users['boss']['admin'] = False
        time.sleep(1.1)
        self.assertEqual(self.gate(boss), (403, {'error': 'not_admin'}))

    def test_who_may_make_super_admins(self):
        self.fake.users['susan']['admin'] = True
        susan = self.token('susan')
        # From outside, never.
        self.assertEqual(self.make_super(ADMIN, ip=OUTSIDE), (403, {'error': 'home_only'}))
        # Not an admin: never; an account that isn't an admin can't be one.
        self.assertEqual(self.make_super(ANA, token=self.token('ana')), (403, {'error': 'forbidden'}))
        self.assertEqual(self.make_super(ANA), (409, {'error': 'not_admin'}))
        # The first may be made by any admin at home; after that only by a super admin.
        self.assertEqual(self.make_super(ADMIN, token=susan), (200, {'super': True}))
        self.assertEqual(self.make_super(SUSAN, token=susan), (403, {'error': 'not_super'}))
        self.assertEqual(self.make_super(SUSAN), (200, {'super': True}))
        self.assertEqual(self.call('GET', '/auth/2fa/users', token=self.token('boss'))[1]['super'], sorted([ADMIN, SUSAN]))
        # Kept across a restart.
        self.stop()
        self.start()
        self.assertEqual(self.call('GET', '/auth/2fa/users', token=self.token('boss'))[1]['super'], sorted([ADMIN, SUSAN]))
        self.expect_in_log.append('made super admin')

    def test_a_restart_asks_again(self):
        secret, _, boss = self.turn_on('boss')
        self.make_super(ADMIN)
        self.unlock(boss, code=self.code(secret, 1))
        self.stop()
        self.start()
        self.assertEqual(self.gate(boss), (403, {'error': 'remote_locked'}))

    def test_at_home_nothing_changes(self):
        # Any admin for the System page; admin with two-factor for the tools; others refused.
        self.assertEqual(self.gate(self.token('boss'), '/auth/admin-gate', ip='10.0.0.1')[0], 204)
        self.assertEqual(self.gate(self.token('boss'), ip='10.0.0.1'), (403, {'error': 'twofactor_off'}))
        self.assertEqual(self.gate(self.token('ben'), '/auth/admin-gate', ip='10.0.0.1'), (403, {'error': 'not_admin'}))
        self.assertEqual(self.gate(None, '/auth/admin-gate', ip='10.0.0.1')[0], 401)
        # And from outside without a super admin: no System page either.
        self.assertEqual(self.gate(self.token('boss'), '/auth/admin-gate'), (403, {'error': 'twofactor_off'}))


# Cast links (web/js/cast.js): items for them, and the HTTPS address a TV loads them from.
FILM, CLIP, HIDDEN = jf_id(40), jf_id(41), jf_id(42)
CAST_BASE = 'https://box.example.net'


class CastCase(Case):
    env = {'WAPA_CAST_BASE': CAST_BASE + '/'}     # the slash at the end is dropped

    def setUp(self):
        super().setUp()
        self.fake.items[FILM] = {'Id': FILM, 'RunTimeTicks': 2 * 3600 * 10 ** 7}    # two hours
        self.fake.items[CLIP] = {'Id': CLIP}                                        # no running time

    def new(self, token, item=FILM, **more):
        """POST /auth/cast/new: (status, answer). The link goes on the list of what the log must
        never show."""
        status, result, _ = self.call('POST', '/auth/cast/new', {'ItemId': item}, token=token, **more)
        if status == 200:
            self.private.append(result['id'])
        return status, result

    def revoke(self, token, link=None):
        return self.call('POST', '/auth/cast/revoke', {'Id': link} if link else {}, token=token)[0]

    def check(self, uri):
        """What nginx's auth_request in front of /cast/ gets for a TV asking for uri: (status, the
        Authorization header nginx would send Jellyfin, or None)."""
        status, _, _ = self.call('GET', '/cast/check', auth=None, headers=['X-Original-URI: ' + uri])
        found = re.search(r'^X-Wapa-Cast-Auth: (.*)$', self.last_head, re.M)
        return status, found.group(1).strip() if found else None

    @staticmethod
    def stream(link, item=FILM):
        return '/cast/%s/Videos/%s/stream?static=true&MediaSourceId=%s' % (link, item, item)


class CastLinks(CastCase):
    def test_where_a_tv_loads_from_and_whether_this_is_home(self):
        self.assertEqual(self.call('GET', '/auth/cast', auth=None)[:2], (200, {'home': True, 'base': CAST_BASE}))
        self.assertEqual(self.call('GET', '/auth/cast', auth=None, ip=OUTSIDE)[:2], (200, {'home': False, 'base': CAST_BASE}))

    def test_a_link_plays_its_item_with_the_sign_in_in_a_header_only(self):
        ana = self.token('ana')
        status, link = self.new(ana)
        self.assertEqual(status, 200, link)
        self.assertRegex(link['id'], r'^[0-9a-f]{32}$')
        self.assertEqual((link['base'], link['home']), (CAST_BASE, True))
        # Four hours, and the film's two on top.
        self.assertAlmostEqual(link['expires'], time.time() + 6 * 3600, delta=10)
        self.assertEqual(self.fake.item_gets, [(ana, FILM)], "Jellyfin was asked, with ana's own sign-in")
        base = '/cast/%s/' % link['id']
        for path in ('Videos/%s/stream?static=true&MediaSourceId=%s&PlaySessionId=p1&DeviceId=d1' % (FILM, FILM),
                     'Videos/%s/stream.mp4' % FILM,
                     'Videos/%s/master.m3u8?MediaSourceId=%s&VideoCodec=h264&SubtitleStreamIndex=3&SubtitleMethod=Encode' % (FILM, FILM),
                     'Videos/%s/main.m3u8?MediaSourceId=%s&AudioStreamIndex=2' % (FILM, FILM),
                     'Videos/%s/hls1/main/0.ts?runtimeTicks=0&actualSegmentLengthTicks=60000000' % FILM,
                     'Videos/%s/hls1/main/-1.mp4' % FILM,
                     'Videos/%s/%s/Subtitles/3/Stream.vtt' % (FILM, FILM),
                     'Videos/%s/%s/Subtitles/12/0/Stream.vtt' % (FILM, FILM),
                     'Items/%s/Images/Primary?maxHeight=720&quality=90' % FILM,
                     'Items/%s/Images/Backdrop/0' % FILM):
            self.assertEqual(self.check(base + path), (204, 'MediaBrowser Token="%s"' % ana), path)
        # The token for nginx to take out of any playlist or subtitle that might carry it.
        self.assertIn('X-Wapa-Cast-Token: ' + ana, self.last_head)

    def test_an_item_without_a_running_time_gets_four_hours(self):
        _, link = self.new(self.token('ana'), CLIP)
        self.assertAlmostEqual(link['expires'], time.time() + 4 * 3600, delta=10)

    def test_another_item_or_an_unknown_link_is_refused(self):
        ana = self.token('ana')
        _, link = self.new(ana)
        self.assertEqual(self.check(self.stream(link['id'], CLIP)), (403, None))
        self.assertEqual(self.check('/cast/%s/Items/%s/Images/Primary' % (link['id'], CLIP)), (403, None))
        self.assertEqual(self.check(self.stream('0' * 32)), (403, None))
        self.assertEqual(self.check(self.stream(link['id'][:-1] + ('0' if link['id'][-1] != '0' else '1'))), (403, None))
        self.assertEqual(self.check(self.stream(link['id'])), (204, 'MediaBrowser Token="%s"' % ana), 'the right one still plays')
        self.expect_in_log += ['cast: another item', 'cast: unknown or ended link']

    def test_odd_addresses_are_refused(self):
        _, link = self.new(self.token('ana'))
        base = '/cast/%s/' % link['id']
        for path in (
                # A sign-in of its own, in any letter case, and the options that would make
                # Jellyfin write the token into a playlist.
                'Videos/%s/stream?ApiKey=x' % FILM, 'Videos/%s/stream?api_key=x' % FILM, 'Videos/%s/stream?APIKEY=x' % FILM,
                'Videos/%s/master.m3u8?EnableTrickplay=true' % FILM,
                'Videos/%s/master.m3u8?enableSubtitlesInManifest=true' % FILM,
                'Videos/%s/master.m3u8?SubtitleMethod=Hls' % FILM,
                'Videos/%s/master.m3u8?SubtitleMethod=External' % FILM,
                # Addresses nginx would clean up into something else, and odd options.
                'Videos/%s/%%2e%%2e/stream' % FILM, 'Videos/%s/../%s/stream' % (FILM, FILM), 'Videos/%s//stream' % FILM,
                'Videos/%s/stream%%3FApiKey=x' % FILM, 'Videos/%s/stream?=x' % FILM, 'Videos/%s/stream?a=1&&b=2' % FILM,
                'Videos/%s/stream?a%%26b=1' % FILM, 'Videos/%s/stream?x=%s' % (FILM, 'y' * 1100),
                # Other things Jellyfin answers.
                'Videos/%s/Download' % FILM, 'Videos/%s/stream/../../Users' % FILM, 'Items/%s/PlaybackInfo' % FILM,
                'Items/%s/Images/Logo' % FILM, 'Users/%s/Items' % ANA, 'Videos/%s/stream' % CAT, 'Videos/%s/stream' % ('F' * 32),
                'Videos/%s/hls1/main/0.ts/x' % FILM, 'Videos/%s/%s/Subtitles/3/Stream.ass' % (FILM, FILM)):
            self.assertEqual(self.check(base + path), (403, None), path)
        self.assertEqual(self.check('/jf/Videos/%s/stream' % FILM), (403, None))
        self.assertEqual(self.check('/cast/%s/Videos/%s/stream' % ('F' + link['id'][1:], FILM)), (403, None))
        self.assertEqual(self.check(base + 'Videos/%s/stream?' % FILM + 'a=1&' * 1100), (403, None))
        status, _, _ = self.call('GET', '/cast/check', auth=None)
        self.assertEqual(status, 403, 'no address at all')
        self.expect_in_log += ['cast: refused option', 'cast: not a cast address', 'cast: odd option', 'cast: too long']

    def test_only_an_item_the_account_can_see(self):
        ana = self.token('ana')
        # Jellyfin answers 404 for an item the account can't see (HIDDEN isn't in fake.items).
        self.assertEqual(self.new(ana, HIDDEN), (404, {'error': 'not_found'}))
        self.assertEqual(self.check(self.stream('0' * 32, HIDDEN))[0], 403)
        self.assertEqual(self.new(ana, 'not an id'), (400, {'error': 'bad_request'}))
        self.assertEqual(self.new(None), (401, {'error': 'unauthorized'}))
        self.assertEqual(self.new('made-up'), (401, {'error': 'unauthorized'}))
        self.private.append('made-up')
        self.expect_in_log.append('cast: unknown or ended link')

    def test_signing_out_ends_every_link_of_that_sign_in_and_no_other(self):
        ana, ben = self.token('ana'), self.token('ben')
        _, a1 = self.new(ana)
        _, a2 = self.new(ana, CLIP)
        _, b1 = self.new(ben)
        # Someone else's link can't be ended, even by its id.
        self.assertEqual(self.revoke(ben, a1['id']), 204)
        self.assertEqual(self.check(self.stream(a1['id']))[0], 204)
        # One link of one's own.
        self.assertEqual(self.revoke(ana, a2['id']), 204)
        self.assertEqual(self.check(self.stream(a2['id'], CLIP))[0], 403)
        self.assertEqual(self.check(self.stream(a1['id']))[0], 204)
        # Sign-out (core.js's logout): every link of the sign-in, even once Jellyfin has ended it.
        del self.fake.tokens[ana]
        self.assertEqual(self.revoke(ana), 204)
        self.assertEqual(self.check(self.stream(a1['id'])), (403, None))
        self.assertEqual(self.check(self.stream(b1['id'])), (204, 'MediaBrowser Token="%s"' % ben))
        # The signed-out token makes no new ones.
        self.assertEqual(self.new(ana)[0], 401)
        self.expect_in_log.append('cast: unknown or ended link')

    def test_revoking_needs_a_sign_in_and_a_link_id(self):
        self.assertEqual(self.call('POST', '/auth/cast/revoke', {}, auth=None)[:2], (401, {'error': 'unauthorized'}))
        self.assertEqual(self.revoke(self.token('ana'), 'not-a-link'), 400)
        self.assertEqual(self.call('POST', '/auth/cast/revoke', {'Id': 5}, token=self.token('ana'))[0], 400)

    def test_one_sign_in_keeps_twenty_links_at_most(self):
        ana = self.token('ana')
        links = [self.new(ana)[1]['id'] for _ in range(21)]
        self.assertEqual(self.check(self.stream(links[0]))[0], 403, 'the oldest ended')
        for link in (links[1], links[20]):
            self.assertEqual(self.check(self.stream(link))[0], 204)
        self.expect_in_log.append('cast: unknown or ended link')

    def test_other_methods_and_paths(self):
        ana = self.token('ana')
        for method, path in (('GET', '/auth/cast/new'), ('POST', '/auth/cast'), ('GET', '/auth/cast/revoke'),
                             ('POST', '/cast/check'), ('GET', '/cast/check/'), ('GET', '/auth/cast/check')):
            status, result, _ = self.call(method, path, token=ana)
            self.assertEqual((status, result), (404, {'error': 'not_found'}), (method, path))


class CastLinkTime(CastCase):
    env = {'WAPA_AUTH_CAST_FOR': '1'}     # and no HTTPS address

    def test_a_link_ends_after_its_time(self):
        status, link = self.new(self.token('ana'), CLIP)
        self.assertEqual(status, 200)
        self.assertEqual(link['base'], '', 'no HTTPS address: none to cast from')
        self.assertEqual(self.check(self.stream(link['id'], CLIP))[0], 204)
        time.sleep(1.3)
        self.assertEqual(self.check(self.stream(link['id'], CLIP)), (403, None))
        self.expect_in_log.append('cast: unknown or ended link')


class CastBaseRefused(Case):
    def test_only_an_https_address_is_offered(self):
        for base in ('http://box.example.net', 'https://box.example.net/path', 'https://', 'ftp://x', 'https://a b'):
            self.stop()
            self.start(WAPA_CAST_BASE=base)
            self.assertEqual(self.call('GET', '/auth/cast', auth=None)[1]['base'], '', base)
        self.stop()
        self.start(WAPA_CAST_BASE='https://box.example.net:8443')
        self.assertEqual(self.call('GET', '/auth/cast', auth=None)[1]['base'], 'https://box.example.net:8443')


if __name__ == '__main__':
    unittest.main()
