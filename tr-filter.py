#!/usr/bin/env python3
# What the Downloads page may send to Transmission (PLAN 0.16). nginx passes /tr/ here (after
# access.sh said the account may manage downloads, and only from home), with the account's level
# in X-Wapa-Downloads (from access.sh, never from the browser) and Transmission's own sign-in in
# Authorization. Transmission has no accounts, so without this a household account could call
# anything: session-set (a program to run when a download finishes, the download folder, the
# RPC allow-list), torrent-add with a file on the server, torrent-set-location, and so on.
#   admin    anything, passed on as sent (Jellyfin admins; nginx already keeps /tr/ to home)
#   manage   only the calls and arguments the app sends (ALLOWED below), each argument checked
#   view     torrent-get and session-get only (nginx gives view accounts /tr/view/... instead,
#            so this is the same rule again, in case)
#   other    nothing
# A refused call gets 403 {"result": "refused: ..."} and never reaches Transmission. A call that
# passes is sent on re-written from what was checked (so Transmission reads exactly that), with
# the browser's X-Transmission-Session-Id; Transmission's 409 and new session id come back as
# they are, so the page's own session-id handling (downloads.js) is unchanged.
#
# install.sh installs this as /usr/lib/wapa-box/tr-filter, started by wapa-box-trfilter.socket for
# each request (one HTTP request on standard input, the answer on standard output), as a user
# with no rights of its own. Only nginx can open the socket. Settings, from the service:
#   TR_RPC              Transmission's RPC address (http://127.0.0.1:9091/transmission/rpc)
#   WAPA_DOWNLOAD_DIR   where downloads go (DOWNLOAD_DIR); with Transmission's own download-dir,
#                       the only folders (and their tv and movies folders) a call may name
# For tests: tr-filter.py --listen PORT serves the same on 127.0.0.1:PORT.
# Python's standard library only. Nothing from the request is logged.
import ipaddress
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

TR_RPC = os.environ.get('TR_RPC', 'http://127.0.0.1:9091/transmission/rpc')
DOWNLOAD_DIR = os.environ.get('WAPA_DOWNLOAD_DIR', '')
TIMEOUT = float(os.environ.get('WAPA_TR_TIMEOUT', '60'))   # torrent-add with an address waits for it
MAX_BODY = 16 * 1024 * 1024        # as nginx's client_max_body_size: a .torrent file, in base64
MAX_HEAD = 64 * 1024
SUBFOLDERS = ('tv', 'movies')      # Sonarr's and Radarr's categories (setup.sh arr_transmission)


class Refused(Exception):
    pass


# ---------- What each kind of value may be ----------

def boolean(v):
    if not isinstance(v, bool):
        raise Refused('not true or false')


def count(top):
    def check(v):
        if isinstance(v, bool) or not isinstance(v, int) or not 0 <= v <= top:
            raise Refused(f'not a whole number from 0 to {top}')
    return check


def ratio(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 <= v <= 10000:
        raise Refused('not a number from 0 to 10000')


def names(allowed):
    def check(v):
        if not isinstance(v, list) or not v or len(v) > len(allowed) or not all(isinstance(x, str) and x in allowed for x in v):
            raise Refused('asks for a field the app does not use')
    return check


HASH_RE = re.compile(r'^[0-9a-fA-F]{40}$')


def ids(v):
    if not isinstance(v, list) or not 1 <= len(v) <= 10000:
        raise Refused('ids must be a list')
    for x in v:
        if isinstance(x, bool) or not (isinstance(x, int) and 0 <= x < 2 ** 31 or isinstance(x, str) and HASH_RE.match(x)):
            raise Refused('ids must be numbers or info hashes')


def link(v):
    """A magnet link, or a .torrent's web address that isn't this machine or the home network
    written as a number (a name that leads there can't be told apart here). Never a file on the
    server, which Transmission would otherwise open."""
    if not isinstance(v, str) or not 0 < len(v) <= 65536 or any(ord(c) < 32 or ord(c) == 127 for c in v):
        raise Refused('not a magnet link or web address')
    if v[:8].lower() == 'magnet:?':
        return
    try:
        u = urllib.parse.urlsplit(v)
        host = u.hostname or ''
        u.port   # raises on a bad port
    except ValueError:
        raise Refused('not a magnet link or web address')
    if u.scheme.lower() not in ('http', 'https') or not host or u.username is not None or u.password is not None:
        raise Refused('not a magnet link or web address')
    host = host.rstrip('.').lower()
    if host == 'localhost' or host.endswith('.localhost'):
        raise Refused('an address on this machine')
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        if re.fullmatch(r'[0-9.]+|0x[0-9a-f.x]+', host):   # 127.1, 2130706433, 0x7f.1: numbers in other spellings
            raise Refused('an address on this machine or the home network')
        return
    if getattr(ip, 'ipv4_mapped', None):
        ip = ip.ipv4_mapped
    if not ip.is_global:
        raise Refused('an address on this machine or the home network')


B64_RE = re.compile(r'^[A-Za-z0-9+/]+={0,2}$')


def metainfo(v):
    if not isinstance(v, str) or not v or len(v) > MAX_BODY or len(v) % 4 or not B64_RE.match(v):
        raise Refused('not a .torrent file in base64')


def clean_dir(v):
    if not isinstance(v, str) or not v.startswith('/') or len(v) > 4096 or any(ord(c) < 32 or ord(c) == 127 for c in v):
        return None
    parts = [p for p in v.split('/') if p]
    if any(p in ('.', '..') for p in parts):
        return None
    return '/' + '/'.join(parts)


# ---------- The allow-list ----------

TORRENT_FIELDS = {'id', 'name', 'status', 'percentDone', 'rateDownload', 'rateUpload', 'eta', 'sizeWhenDone',
                  'leftUntilDone', 'peersConnected', 'error', 'errorString', 'addedDate', 'metadataPercentComplete',
                  'hashString'}
SESSION_FIELDS = {'version', 'download-dir', 'alt-speed-enabled', 'alt-speed-down', 'alt-speed-up',
                  'alt-speed-time-enabled', 'alt-speed-time-begin', 'alt-speed-time-end', 'alt-speed-time-day',
                  'speed-limit-down-enabled', 'speed-limit-down', 'speed-limit-up-enabled', 'speed-limit-up',
                  'seedRatioLimited', 'seedRatioLimit', 'peer-limit-global', 'peer-limit-per-torrent',
                  'dht-enabled', 'pex-enabled', 'lpd-enabled', 'utp-enabled'}
SPEED = count(10_000_000)    # KB/s
PEERS = count(65535)
MINUTE = count(1439)
# The Limits dialog, quiet mode, and "Remove all limits" (downloads.js openLimits): speeds, quiet
# hours, sharing, and how peers are found. Never the folders, the port, scripts, the RPC
# settings, the blocklist, the cache, encryption, or anything else session-set can change.
SESSION_SET = {
    'alt-speed-enabled': boolean, 'alt-speed-down': SPEED, 'alt-speed-up': SPEED,
    'alt-speed-time-enabled': boolean, 'alt-speed-time-begin': MINUTE, 'alt-speed-time-end': MINUTE,
    'alt-speed-time-day': count(127),
    'speed-limit-down-enabled': boolean, 'speed-limit-down': SPEED,
    'speed-limit-up-enabled': boolean, 'speed-limit-up': SPEED,
    'seedRatioLimited': boolean, 'seedRatioLimit': ratio,
    'peer-limit-global': PEERS, 'peer-limit-per-torrent': PEERS,
    'dht-enabled': boolean, 'pex-enabled': boolean, 'lpd-enabled': boolean, 'utp-enabled': boolean,
}
FOLDER = 'folder'    # checked against the download folders, which may need asking Transmission
# method: ({argument: check}, [arguments that must be there]). Anything not listed is refused.
ALLOWED = {
    'manage': {
        'torrent-get': ({'fields': names(TORRENT_FIELDS), 'ids': ids}, ['fields']),
        'session-get': ({'fields': names(SESSION_FIELDS)}, ['fields']),
        'session-set': (SESSION_SET, []),
        'free-space': ({'path': FOLDER}, ['path']),
        'torrent-add': ({'filename': link, 'metainfo': metainfo, 'paused': boolean, 'download-dir': FOLDER}, []),
        'torrent-start': ({'ids': ids}, []),
        'torrent-stop': ({'ids': ids}, []),
        'torrent-start-now': ({'ids': ids}, []),
        'torrent-reannounce': ({'ids': ids}, ['ids']),
        'torrent-remove': ({'ids': ids, 'delete-local-data': boolean}, ['ids']),
        'queue-move-top': ({'ids': ids}, ['ids']),
        'queue-move-up': ({'ids': ids}, ['ids']),
        'queue-move-down': ({'ids': ids}, ['ids']),
        'queue-move-bottom': ({'ids': ids}, ['ids']),
    },
}
ALLOWED['view'] = {m: ALLOWED['manage'][m] for m in ('torrent-get', 'session-get')}


def no_twins(pairs):
    keys = [k for k, _ in pairs]
    if len(set(keys)) != len(keys):
        raise Refused('a name given twice')
    return dict(pairs)


def no_constant(name):
    raise Refused(f'{name} is not JSON')


def parse(body):
    try:
        msg = json.loads(body.decode('utf-8'), object_pairs_hook=no_twins, parse_constant=no_constant)
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise Refused('not JSON')
    if not isinstance(msg, dict):
        raise Refused('not a JSON object')
    return msg


def in_folders(path, roots):
    for r in roots:
        r = clean_dir(r)
        if r and (path == r or path in (f'{r}/{s}' for s in SUBFOLDERS)):
            return True
    return False


def check(level, msg, folders=lambda: ()):
    """The request as it may be sent on, or Refused. folders: the download folders, as an
    iterable that is only gone through when a call names a folder, and only as far as needed."""
    table = ALLOWED.get(level)
    if table is None:
        raise Refused('this account may not change downloads')
    if not isinstance(msg, dict):
        raise Refused('not a JSON object')
    extra =set(msg) - {'method', 'arguments', 'tag'}
    if extra:
        raise Refused('unexpected ' + ', '.join(sorted(extra)))
    method = msg.get('method')
    if not isinstance(method, str) or method not in table:
        raise Refused(f'{str(method)[:40]} is not one the app uses')
    args = msg.get('arguments', {})
    if not isinstance(args, dict):
        raise Refused('arguments must be an object')
    tag = msg.get('tag')
    if 'tag' in msg and (isinstance(tag, bool) or not isinstance(tag, int) or not 0 <= tag < 2 ** 31):
        raise Refused('tag must be a number')
    rules, needed = table[method]
    for k, v in args.items():
        rule = rules.get(k)
        if rule is None:
            raise Refused(f'{method}: {k[:40]} is not one the app sends')
        if rule is FOLDER:
            path = clean_dir(v)
            if path is None or not in_folders(path, folders()):
                raise Refused(f'{method}: {k} must be the download folder (or its tv or movies folder)')
        else:
            try:
                rule(v)
            except Refused as e:
                raise Refused(f'{method}: {k}: {e}')
    for k in needed:
        if k not in args:
            raise Refused(f'{method} needs {k}')
    if method == 'torrent-add' and ('filename' in args) == ('metainfo' in args):
        raise Refused('torrent-add needs a magnet link or a .torrent file, one of them')
    if method == 'session-set' and not args:
        raise Refused('session-set with nothing to set')
    out = {'method': method, 'arguments': args}
    if 'tag' in msg:
        out['tag'] = tag
    return out


# ---------- Talking to Transmission ----------

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = urllib.request.build_opener(NoRedirect, urllib.request.ProxyHandler({}))


def transmission(body, session_id, auth):
    """(status, headers to pass back, body) from Transmission, or 502."""
    headers = {'Content-Type': 'application/json'}
    if session_id:
        headers['X-Transmission-Session-Id'] = session_id
    if auth:
        headers['Authorization'] = auth
    req = urllib.request.Request(TR_RPC, data=body, headers=headers, method='POST')
    try:
        res = OPENER.open(req, timeout=TIMEOUT)
    except urllib.error.HTTPError as e:
        res = e
    except (OSError, ValueError):
        return 502, {}, b''
    try:
        data = res.read(64 * 1024 * 1024)
    except OSError:
        return 502, {}, b''
    keep = {}
    for k in ('Content-Type', 'X-Transmission-Session-Id'):
        v = res.headers.get(k)
        if v and '\r' not in v and '\n' not in v:
            keep[k] = v
    return res.status if hasattr(res, 'status') else res.code, keep, data


def tr_download_dir(session_id, auth):
    """Transmission's own download folder (an admin may have moved it), or None."""
    body = json.dumps({'method': 'session-get', 'arguments': {'fields': ['download-dir']}}).encode()
    for _ in range(2):
        status, headers, data = transmission(body, session_id, auth)
        if status == 409 and headers.get('X-Transmission-Session-Id'):
            session_id = headers['X-Transmission-Session-Id']
            continue
        if status != 200:
            return None
        try:
            return json.loads(data)['arguments']['download-dir']
        except (ValueError, KeyError, TypeError):
            return None
    return None


# ---------- HTTP ----------

REASONS = {200: 'OK', 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed',
           409: 'Conflict', 411: 'Length Required', 413: 'Payload Too Large', 502: 'Bad Gateway'}


def reply(out, status, body=b'', headers=None):
    head = [f'HTTP/1.0 {status} {REASONS.get(status, "Answer")}', f'Content-Length: {len(body)}', 'Cache-Control: no-store']
    for k, v in (headers or {}).items():
        head.append(f'{k}: {v}')
    if not any(k.lower() == 'content-type' for k in (headers or {})):
        head.append('Content-Type: application/json')
    out.write(('\r\n'.join(head) + '\r\n\r\n').encode('latin-1') + body)
    out.flush()


def refuse(out, status, why):
    reply(out, status, json.dumps({'result': f'refused: {why}'}).encode())


def handle(rfile, out):
    first = rfile.readline(8192).decode('latin-1').rstrip('\r\n')
    parts = first.split(' ')
    if len(parts) != 3:
        return refuse(out, 400, 'bad request')
    headers, size = {}, 0
    while True:
        line = rfile.readline(8192)
        size += len(line)
        if size > MAX_HEAD:
            return refuse(out, 400, 'too many headers')
        line = line.decode('latin-1').rstrip('\r\n')
        if not line:
            break
        k, sep, v = line.partition(':')
        if sep:
            headers[k.strip().lower()] = v.strip()
    if parts[0] != 'POST':
        return refuse(out, 405, 'POST only')
    if 'transfer-encoding' in headers:
        return refuse(out, 411, 'needs Content-Length')
    try:
        length = int(headers.get('content-length', ''))
    except ValueError:
        return refuse(out, 411, 'needs Content-Length')
    if not 0 <= length <= MAX_BODY:
        return refuse(out, 413, 'too large')
    body = rfile.read(length)
    if len(body) != length:
        return refuse(out, 400, 'the body ended early')

    level = headers.get('x-wapa-downloads', '').lower()
    session_id = headers.get('x-transmission-session-id', '')
    auth = headers.get('authorization', '')
    if level != 'admin':
        def folders():   # the one install.sh set first; Transmission is asked only if that isn't it
            if DOWNLOAD_DIR:
                yield DOWNLOAD_DIR
            here = tr_download_dir(session_id, auth)
            if here:
                yield here
        try:
            body = json.dumps(check(level, parse(body), folders)).encode()
        except Refused as e:
            return refuse(out, 403, str(e))
    status, back, data = transmission(body, session_id, auth)
    if status == 502:
        return refuse(out, 502, "Transmission didn't answer")
    reply(out, status, data, back)


def main():
    if len(sys.argv) == 3 and sys.argv[1] == '--listen':
        import socketserver

        class One(socketserver.StreamRequestHandler):
            def handle(self):
                handle(self.rfile, self.wfile)

        socketserver.ThreadingTCPServer.allow_reuse_address = True
        with socketserver.ThreadingTCPServer(('127.0.0.1', int(sys.argv[2])), One) as srv:
            print('listening', flush=True)
            srv.serve_forever()
        return
    try:
        handle(sys.stdin.buffer, sys.stdout.buffer)
    except (BrokenPipeError, ConnectionResetError):
        pass


if __name__ == '__main__':
    main()
