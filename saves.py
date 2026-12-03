#!/usr/bin/env python3
# Game saves on the server, per account (PLAN 2.10b): the games' own saves (.srm) and the browser
# emulator's save states (.state), kept for each account so they follow it from one browser to
# another and to the TV. nginx passes /games/saves/ here after access.sh named the account
# (/_account): its Jellyfin id comes in X-Wapa-User-Id, which nginx sets itself and never takes
# from the browser. The TV's launcher (tv-launch.py, PLAN 2.10c) asks the same socket, for the
# account whose game it starts. Whoever can open the socket is trusted to say whose saves it
# wants, so only the wapa-saves group can: nginx's user and wapa-tv.
#   GET /games/saves/                  this account's saves, as JSON: [{"system", "file", "size", "when"}]
#                                      (when: the time it was stored, in seconds since 1970)
#   GET /games/saves/<system>/<file>   the save's bytes (200), or 404 when there's none yet
#   PUT /games/saves/<system>/<file>   stores it (204): atomically, keeping the one before as
#                                      <file>.bak (the same bytes again change nothing)
# <system> is a folder of the games folder (SYSTEMS, as GAME_SYSTEMS in web/js/games.js and
# install.sh). <file> is the game's file name without its extension, plus .srm (the game's own
# save: the same file for the browser's cores and RetroArch's, both libretro) or .state (a save
# state of the browser's emulator). Plain characters only (letters, digits, punctuation, symbols
# and spaces), not starting with a dot, no / or \ or "..", at most 250 bytes; percent-encoded in
# the address. At most 16 MB a save and 512 MB an account, backups included; 400 for a name it
# doesn't keep, 404 for a system it doesn't know, 413 past a limit.
# Saves are kept in WAPA_SAVES_DIR (/var/lib/wapa-box/saves)/<account id>/<system>/<file>.
#
# install.sh installs this as /usr/lib/wapa-box/saves, started by wapa-box-saves.socket for each
# request (one HTTP request on standard input, the answer on standard output), as its own user,
# wapa-saves, who owns nothing but the saves folder (0700: the group's members can't read it).
# For tests: saves.py --listen PORT serves the same on 127.0.0.1:PORT. WAPA_SAVES_MAX_FILE,
# WAPA_SAVES_MAX_ACCOUNT and WAPA_SAVES_MAX_FILES change the limits (in bytes, and files).
# Python's standard library only. Nothing from the request is logged.
import errno
import fcntl
import json
import os
import re
import secrets
import stat
import sys
import unicodedata
import urllib.parse

SAVES_DIR = os.environ.get('WAPA_SAVES_DIR', '/var/lib/wapa-box/saves')
MAX_FILE = int(os.environ.get('WAPA_SAVES_MAX_FILE', str(16 * 1024 * 1024)))        # as nginx's client_max_body_size
MAX_ACCOUNT = int(os.environ.get('WAPA_SAVES_MAX_ACCOUNT', str(512 * 1024 * 1024)))  # backups count too
MAX_FILES = int(os.environ.get('WAPA_SAVES_MAX_FILES', '10000'))                     # so tiny files can't fill the disk either
MAX_HEAD = 16 * 1024
MAX_NAME = 250      # bytes, so "<name>.bak" still fits in a file name (255)
PREFIX = '/games/saves/'
# The folders of the games folder, as GAME_SYSTEMS in web/js/games.js and install.sh.
SYSTEMS = ('nes', 'snes', 'gb', 'gbc', 'gba', 'megadrive', 'n64', 'psx')
KINDS = ('.srm', '.state')
BACKUP = '.bak'
ACCOUNT_RE = re.compile(r'[0-9a-f]{32}')


class Answer(Exception):
    def __init__(self, status, why=''):
        super().__init__(why)
        self.status = status
        self.why = why


def size_text(n):
    return f'{n // 2 ** 20} MB' if n >= 2 ** 20 else f'{n} bytes'


# ---------- Names ----------

def save_name(name):
    """name when it's the name of a save kept here, else None."""
    if not isinstance(name, str) or not name.endswith(KINDS) or name.startswith('.'):
        return None
    if '..' in name or '/' in name or '\\' in name:
        return None
    # No control or invisible characters (format, private use, unassigned), and no line breaks.
    if any(unicodedata.category(c)[0] == 'C' or unicodedata.category(c) in ('Zl', 'Zp') for c in name):
        return None
    try:
        if len(name.encode('utf-8')) > MAX_NAME:
            return None
    except UnicodeEncodeError:
        return None
    return name


def where(target):
    """(system, file) for a save's address, (None, None) for the list, or Answer."""
    if not target or any(not 0x21 <= ord(c) <= 0x7e for c in target):
        raise Answer(400, 'the address must be plain ASCII (other characters percent-encoded)')
    if '?' in target or '#' in target:
        raise Answer(400, 'no query string here')
    if not target.startswith(PREFIX):
        raise Answer(404, 'not a saves address')
    rest = target[len(PREFIX):]
    if not rest:
        return None, None
    parts = rest.split('/')
    if len(parts) != 2:
        raise Answer(404, 'not a saves address: /games/saves/<system>/<file>')
    try:
        system = urllib.parse.unquote(parts[0], errors='strict')
        name = urllib.parse.unquote(parts[1], errors='strict')
    except UnicodeDecodeError:
        raise Answer(400, 'not a plain file name')
    if system not in SYSTEMS:
        raise Answer(404, 'no such system')
    if save_name(name) is None:
        raise Answer(400, "not a save's name: the game's file name without its extension, then .srm or .state")
    return system, name


def account(headers):
    ids = headers.get('x-wapa-user-id', [])
    if len(ids) != 1 or not ACCOUNT_RE.fullmatch(ids[0]):
        raise Answer(401, 'no account: nginx says whose saves these are')
    return ids[0]


# ---------- The saves folder ----------

def real_dir(path, make=False):
    """Whether path is a folder (made first when make), and never a link to one elsewhere."""
    if make:
        os.makedirs(path, mode=0o700, exist_ok=True)
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return False
    if not stat.S_ISDIR(st.st_mode):
        raise Answer(500, "the saves folder isn't as expected")
    return True


def regular(path):
    """path's lstat when it's a plain file, else None (missing, a link, a folder)."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return None
    return st if stat.S_ISREG(st.st_mode) else None


def read_file(path):
    """(bytes, stat) of a plain file, or None. A link is never followed."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except OSError:
        return None
    with os.fdopen(fd, 'rb') as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode):
            return None
        return f.read(), st


def list_saves(uid):
    base = os.path.join(SAVES_DIR, uid)
    out = []
    if not real_dir(base):
        return out
    for system in SYSTEMS:
        d = os.path.join(base, system)
        if not real_dir(d):
            continue
        for name in sorted(os.listdir(d)):
            st = regular(os.path.join(d, name)) if save_name(name) else None
            if st:
                out.append({'system': system, 'file': name, 'size': st.st_size, 'when': int(st.st_mtime)})
    return out


def read_save(uid, system, name):
    base = os.path.join(SAVES_DIR, uid)
    if not real_dir(base) or not real_dir(os.path.join(base, system)):
        raise Answer(404, 'no save yet')
    got = read_file(os.path.join(base, system, name))
    if got is None:
        raise Answer(404, 'no save yet')
    return got[0]


def usage(base):
    """(bytes, files) an account uses: every file in its system folders, backups too."""
    total = files = 0
    for system in SYSTEMS:
        try:
            with os.scandir(os.path.join(base, system)) as it:
                for e in it:
                    if e.is_file(follow_symlinks=False):
                        total += e.stat(follow_symlinks=False).st_size
                        files += 1
        except FileNotFoundError:
            pass
    return total, files


def unlink(path):
    try:
        os.unlink(path)
    except OSError:
        pass


def temp_name(d):
    return os.path.join(d, f'.tmp-{secrets.token_hex(8)}')


def write_temp(d, data):
    """data in a new file beside the save, on the disk (fsync) before it takes the save's place."""
    tmp = temp_name(d)
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
    except BaseException:
        unlink(tmp)
        raise
    return tmp


def keep_backup(d, path, backup):
    """The current save becomes the backup, and stays the current one until the new one replaces
    it: a second name for the same file (a hard link), so there's never a moment without one."""
    cur, old = regular(path), regular(backup)
    if cur and old and (cur.st_dev, cur.st_ino) == (old.st_dev, old.st_ino):
        return   # it's the backup already (a store before this one stopped halfway); a rename onto it would do nothing
    tmp = temp_name(d)
    try:
        os.link(path, tmp, follow_symlinks=False)
    except OSError:   # a file system without hard links: a copy
        got = read_file(path)
        if got is None:
            return
        tmp = write_temp(d, got[0])
    try:
        os.replace(tmp, backup)
    except BaseException:
        unlink(tmp)
        raise


def sync_dir(d):
    fd = os.open(d, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def store(uid, system, name, data):
    """Keeps data as the account's save: written beside it, then renamed over it (atomic), the
    one before kept as <name>.bak. One writer per account at a time (a lock), so the limits hold."""
    base = os.path.join(SAVES_DIR, uid)
    d = os.path.join(base, system)
    real_dir(base, make=True)
    real_dir(d, make=True)
    lock = os.open(os.path.join(base, '.lock'), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = os.path.join(d, name)
        backup = path + BACKUP
        cur = regular(path)
        if cur is not None and cur.st_size == len(data):
            got = read_file(path)
            if got is not None and got[0] == data:
                return   # the same save again: nothing changes, and the backup stays the one before
        total, files = usage(base)
        if cur is not None:   # it becomes the backup, and the backup before it goes
            old = regular(backup)
            total += len(data) - (old.st_size if old else 0)
            files += 0 if old else 1
        else:
            total += len(data)
            files += 1
        if total > MAX_ACCOUNT:
            raise Answer(413, f"this account's saves are full ({size_text(MAX_ACCOUNT)})")
        if files > MAX_FILES:
            raise Answer(413, f'this account has {MAX_FILES} saves already')
        tmp = write_temp(d, data)
        try:
            if cur is not None:
                keep_backup(d, path, backup)
            os.replace(tmp, path)
            tmp = None
        finally:
            if tmp:
                unlink(tmp)
        sync_dir(d)
    finally:
        os.close(lock)


# ---------- HTTP ----------

REASONS = {200: 'OK', 204: 'No Content', 400: 'Bad Request', 401: 'Unauthorized', 404: 'Not Found',
           405: 'Method Not Allowed', 411: 'Length Required', 413: 'Payload Too Large',
           500: 'Internal Server Error', 507: 'Insufficient Storage'}


def reply(out, status, body=b'', ctype='application/json', head_only=False):
    head = [f'HTTP/1.0 {status} {REASONS.get(status, "Answer")}', 'Cache-Control: no-store', 'X-Content-Type-Options: nosniff']
    if status != 204:
        head += [f'Content-Length: {len(body)}', f'Content-Type: {ctype}']
    out.write(('\r\n'.join(head) + '\r\n\r\n').encode('latin-1') + (b'' if head_only or status == 204 else body))
    out.flush()


def read_head(rfile):
    first = rfile.readline(8192).decode('latin-1').rstrip('\r\n')
    parts = first.split(' ')
    if len(parts) != 3 or not parts[2].startswith('HTTP/'):
        raise Answer(400, 'bad request')
    headers, size = {}, 0
    while True:
        line = rfile.readline(8192)
        size += len(line)
        if size > MAX_HEAD:
            raise Answer(400, 'too many headers')
        line = line.decode('latin-1').rstrip('\r\n')
        if not line:
            break
        k, sep, v = line.partition(':')
        if sep:
            headers.setdefault(k.strip().lower(), []).append(v.strip())
    return parts[0], parts[1], headers


def read_body(rfile, headers):
    if 'transfer-encoding' in headers:
        raise Answer(411, 'needs Content-Length')
    lengths = headers.get('content-length', [])
    if len(lengths) != 1 or not lengths[0].isdigit():
        raise Answer(411, 'needs Content-Length')
    n = int(lengths[0])
    if n > MAX_FILE:
        raise Answer(413, f'a save is {size_text(MAX_FILE)} at most')
    data = rfile.read(n)
    if len(data) != n:
        raise Answer(400, 'the save ended early')
    if not n:
        raise Answer(400, 'an empty save')
    return data


def handle(rfile, out):
    method = ''
    try:
        method, target, headers = read_head(rfile)
        # A save's bytes are read first, even when they'll be refused: an answer before the
        # request is read through can reach nginx as a broken connection instead.
        data = read_body(rfile, headers) if method == 'PUT' else None
        uid = account(headers)
        system, name = where(target)
        if system is None:
            if method not in ('GET', 'HEAD'):
                raise Answer(405, 'GET only here')
            return reply(out, 200, json.dumps(list_saves(uid)).encode(), head_only=method == 'HEAD')
        if method in ('GET', 'HEAD'):
            return reply(out, 200, read_save(uid, system, name), 'application/octet-stream', method == 'HEAD')
        if method != 'PUT':
            raise Answer(405, 'GET and PUT only')
        store(uid, system, name, data)
        return reply(out, 204)
    except Answer as a:
        return reply(out, a.status, json.dumps({'error': a.why}).encode(), head_only=method == 'HEAD')
    except OSError as e:
        if e.errno in (errno.ENOSPC, errno.EDQUOT):
            return reply(out, 507, json.dumps({'error': "the server's disk is full"}).encode())
        return reply(out, 500, json.dumps({'error': "couldn't read or store the save"}).encode())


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
