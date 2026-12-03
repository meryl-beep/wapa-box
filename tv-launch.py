#!/usr/bin/env python3
# Play on TV (PLAN 2.10c): starts a game in RetroArch on the TV screen, stops it, and says what's
# running. kiosk.sh starts this as wapa-tv inside cage, before the browser, so the RetroArch it
# starts is a window of the same session: cage always shows its newest window full screen, so the
# game covers the menu while it runs, and quitting it brings the menu back. One game at a time.
#
# nginx passes /tv/ here (home network only, any signed-in account) on a socket in /run/wapa-box-tv/
# (wapa-tv can't make one in /run itself; install.sh makes that folder, which nginx's group may
# enter), with the account in X-Wapa-User-Id and its name in X-Wapa-User, from access.sh and never
# from the browser:
#   POST /tv/play   {"system": "snes", "file": "Super Metroid (USA).sfc", "replace": false}
#                   204; 409 while a game runs, unless "replace" is true, which stops that one first
#   POST /tv/stop   204, once RetroArch has quit (asked as its own quit button asks, so it saves)
#   GET  /tv/state  {"running": true, "system", "file", "user_id", "user", "started"}, or
#                   {"running": false, "last": the game before (with "ended" and its exit "status"), or null}
# A refusal comes with {"error": "..."} in plain words.
#
# The game must be in GAMES_DIR/<system>/: file names come from browsers, so one with a "/", a
# leading dot, an extension the system's emulator doesn't read, or a real path that leaves that
# folder (a link) is refused. Each system has an emulator ("core") from Arch's repos; a missing one
# is named. In-game saves (.srm) follow the account (PLAN 2.10, the shared contract): before the
# game starts, the account's copy comes from the saves service into the TV's folder for that
# account, and when RetroArch closes, it goes back if it changed. Without the saves service the
# game plays anyway, with the TV's own copy, which is sent the next time the service is there.
# Save states stay on the TV, per account (they don't move between emulators).
#
# Settings, from the environment (the defaults are the installed ones; the tests change them):
#   WAPA_CONF           /etc/wapa-box.conf, for GAMES_DIR
#   WAPA_GAMES_DIR      the games folder (else GAMES_DIR from WAPA_CONF, else /srv/media/games)
#   WAPA_TV_SOCKET      where nginx reaches this (/run/wapa-box-tv/tv.sock)
#   WAPA_SAVES_SOCKET   the saves service (/run/wapa-box-saves.sock)
#   WAPA_RETROARCH      RetroArch itself (/usr/bin/retroarch)
#   WAPA_LIBRETRO_DIR   the cores (/usr/lib/libretro)
#   WAPA_RETROARCH_CFG  RetroArch's settings for the TV (/etc/wapa-box/retroarch.cfg, from install.sh)
#   WAPA_TV_HOME        wapa-tv's home ($HOME): each account's saves and states, in games/<account id>/
#   WAPA_TV_STOP_WAIT   seconds RetroArch gets to quit before it's closed by force (10)
#   WAPA_TV_SETTLE      seconds to watch a new game for closing straight away (1)
# What happens goes to standard error, which kiosk.sh sends to the TV screen's log.
# Python's standard library only.
import http.client
import json
import os
import re
import signal
import socket
import socketserver
import subprocess
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler


def saved(name):
    """A setting from /etc/wapa-box.conf, as install.sh wrote it (the last one wins)."""
    value = ''
    try:
        with open(os.environ.get('WAPA_CONF', '/etc/wapa-box.conf'), encoding='utf-8') as f:
            for line in f:
                if line.startswith(name + '='):
                    value = line[len(name) + 1:].rstrip('\n')
    except OSError:
        pass
    return value


GAMES_DIR = (os.environ.get('WAPA_GAMES_DIR') or saved('GAMES_DIR') or '/srv/media/games').rstrip('/') or '/'
HOME = os.environ.get('WAPA_TV_HOME') or os.path.expanduser('~')
SOCKET = os.environ.get('WAPA_TV_SOCKET', '/run/wapa-box-tv/tv.sock')
SAVES_SOCKET = os.environ.get('WAPA_SAVES_SOCKET', '/run/wapa-box-saves.sock')
RETROARCH = os.environ.get('WAPA_RETROARCH', '/usr/bin/retroarch')
CORES_DIR = os.environ.get('WAPA_LIBRETRO_DIR', '/usr/lib/libretro')
BASE_CFG = os.environ.get('WAPA_RETROARCH_CFG', '/etc/wapa-box/retroarch.cfg')   # install.sh writes it
DATA = os.path.join(HOME, 'games')
STOP_WAIT = float(os.environ.get('WAPA_TV_STOP_WAIT', '10'))
SETTLE = float(os.environ.get('WAPA_TV_SETTLE', '1'))
SAVES_TIMEOUT = 5
MAX_BODY = 4096                    # as nginx's client_max_body_size for /tv/
MAX_SAVE = 64 * 1024 * 1024        # far above the saves service's own limit (16 MB)

ARCHIVES = ('zip', '7z')           # RetroArch opens these itself
# The folders web/js/games.js knows. cores: (core, Arch package), the first one installed is used.
# ext: what that core reads, as games.js lists it (tests/tvlaunch_test.py checks they agree).
SYSTEMS = {
    'nes': {'name': 'NES', 'cores': (('mesen', 'libretro-mesen'), ('nestopia', 'libretro-nestopia')),
            'ext': ('nes', 'fds', 'unf', 'unif') + ARCHIVES},
    'snes': {'name': 'Super Nintendo', 'cores': (('snes9x', 'libretro-snes9x'),),
             'ext': ('sfc', 'smc', 'fig', 'swc', 'bs') + ARCHIVES},
    'gb': {'name': 'Game Boy', 'cores': (('gambatte', 'libretro-gambatte'),), 'ext': ('gb',) + ARCHIVES},
    'gbc': {'name': 'Game Boy Color', 'cores': (('gambatte', 'libretro-gambatte'),), 'ext': ('gbc', 'gb') + ARCHIVES},
    'gba': {'name': 'Game Boy Advance', 'cores': (('mgba', 'libretro-mgba'),), 'ext': ('gba',) + ARCHIVES},
    'megadrive': {'name': 'Mega Drive', 'cores': (('genesis_plus_gx', 'libretro-genesis-plus-gx'),),
                  'ext': ('md', 'gen', 'smd', 'bin', '68k', 'sgd') + ARCHIVES},
    'n64': {'name': 'Nintendo 64', 'cores': (('mupen64plus_next', 'libretro-mupen64plus-next'),),
            'ext': ('n64', 'z64', 'v64') + ARCHIVES},
    # Beetle PSX (Mednafen's) reads discs as .chd or .pbp only: not the .iso, .img and archives the
    # browser's PCSX ReARMed also takes, and those aren't packaged for Arch. It needs a real BIOS.
    'psx': {'name': 'PlayStation', 'cores': (('mednafen_psx_hw', 'libretro-beetle-psx-hw'),), 'ext': ('chd', 'pbp'),
            'not_on_tv': ('iso', 'img') + ARCHIVES},
}
PSX_BIOS = ('scph5501.bin', 'scph5500.bin', 'scph5502.bin')   # USA, Japan, Europe: the names Beetle PSX looks for
UID_RE = re.compile(r'^[0-9a-f]{32}$')


def log(msg):
    print(f'{time.strftime("%Y-%m-%d %H:%M:%S")} tv-launch: {msg}', file=sys.stderr, flush=True)


def now():
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


class Refused(Exception):
    def __init__(self, status, why):
        super().__init__(why)
        self.status = status


# ---------- Which game, and with what ----------

def check_game(msg):
    """(system, file name, its path) for a play request, or Refused."""
    if not isinstance(msg, dict) or set(msg) - {'system', 'file', 'replace'}:
        raise Refused(400, 'Send {"system": ..., "file": ...}, and "replace" if a game may be stopped for it.')
    system, name = msg.get('system'), msg.get('file')
    if not isinstance(msg.get('replace', False), bool):
        raise Refused(400, '"replace" is true or false.')
    sys_ = SYSTEMS.get(system) if isinstance(system, str) else None
    if sys_ is None:
        raise Refused(400, "wapa-box doesn't play that system.")
    try:
        size = len(name.encode('utf-8')) if isinstance(name, str) else 0
    except UnicodeEncodeError:
        size = 0
    if not 0 < size <= 255 or '/' in name or name.startswith('.') or any(ord(c) < 32 or ord(c) == 127 for c in name):
        raise Refused(400, "That isn't a game's file name.")
    low = name.lower()
    # RetroArch reads "a.zip#b" as the file b inside a.zip, whatever is really on the disk.
    if any(d in low for d in ('.zip#', '.7z#', '.apk#')):
        raise Refused(400, "That isn't a game's file name.")
    ext = low.rsplit('.', 1)[1] if '.' in low else ''
    if ext in sys_.get('not_on_tv', ()):
        raise Refused(400, f'{sys_["name"]} games on the TV need to be ' + ' or '.join('.' + e for e in sys_['ext'])
                      + f' files (the TV\'s emulator can\'t read .{ext}). chdman, from the mame-tools package, makes a .chd.')
    if ext not in sys_['ext']:
        raise Refused(400, f"That isn't a {sys_['name']} game: they're " + ', '.join('.' + e for e in sys_['ext']) + ' files.')
    folder = os.path.realpath(os.path.join(GAMES_DIR, system))
    path = os.path.join(GAMES_DIR, system, name)
    real = os.path.realpath(path)
    if real == folder or os.path.commonpath([folder, real]) != folder or not os.path.isfile(real):
        raise Refused(404, "That game isn't in the games folder.")
    if not os.access(real, os.R_OK):
        raise Refused(503, "The TV can't read that game's file: make it readable for everyone (chmod a+r).")
    return system, name, path


def core_for(system):
    """The core's file, the first of the system's that is installed, or Refused naming the package."""
    for core, _ in SYSTEMS[system]['cores']:
        p = os.path.join(CORES_DIR, f'{core}_libretro.so')
        if os.path.isfile(p):
            return p
    package = SYSTEMS[system]['cores'][0][1]
    raise Refused(503, f"The TV's {SYSTEMS[system]['name']} emulator isn't installed ({package}). "
                       'Running sudo ./install.sh again puts it back.')


def check_bios(system):
    if system == 'psx' and not any(os.path.isfile(os.path.join(GAMES_DIR, 'psx', b)) for b in PSX_BIOS):
        raise Refused(503, 'PlayStation games on the TV need a BIOS from your own console, named in small letters in the '
                           'games folder\'s psx folder: scph5501.bin (USA), scph5500.bin (Japan) or scph5502.bin (Europe).')


def cfg_line(key, value):
    if any(c in value for c in '"\n\r'):
        raise Refused(500, f"{key} can't go in RetroArch's settings: {value!r}")
    return f'{key} = "{value}"\n'


def write_atomic(path, data):
    tmp = path + '.part'
    with open(tmp, 'wb') as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def read_file(path):
    try:
        with open(path, 'rb') as f:
            return f.read(MAX_SAVE)
    except FileNotFoundError:
        return None


# ---------- The saves service (2.10b) ----------

class UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path, timeout):
        super().__init__('localhost', timeout=timeout)
        self.unix_path = path

    def connect(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(self.timeout)
        try:
            s.connect(self.unix_path)
        except OSError:
            s.close()
            raise
        self.sock = s


def saves_call(method, game, body=None):
    """(status, bytes) from the saves service for this game's .srm; OSError when it isn't there."""
    conn = UnixHTTP(SAVES_SOCKET, SAVES_TIMEOUT)
    try:
        headers = {'X-Wapa-User-Id': game['user_id']}
        if body is not None:
            headers['Content-Type'] = 'application/octet-stream'
        conn.request(method, f"/games/saves/{game['system']}/{urllib.parse.quote(game['stem'] + '.srm', safe='')}",
                     body=body, headers=headers)
        res = conn.getresponse()
        return res.status, res.read(MAX_SAVE)
    except http.client.HTTPException as e:
        raise OSError(f'a broken answer: {e.__class__.__name__}')
    finally:
        conn.close()


def fetch_save(game):
    """Before the game: the account's save into the TV's folder for it. Returns what the game's
    save is compared with afterwards (None: there was none), or 'unsent' for a TV copy that
    couldn't be sent last time, which is kept and sent this time."""
    srm = game['srm']
    if os.path.exists(srm + '.unsent'):
        log(f"{game['system']}/{game['stem']}.srm: keeping the TV's copy, which the saves service hasn't had yet")
        return 'unsent'
    here = read_file(srm)
    try:
        status, data = saves_call('GET', game)
    except OSError as e:
        hint = ''
        if isinstance(e, PermissionError):
            hint = ' wapa-tv joins the wapa-saves group at its next sign-in: sudo systemctl restart greetd, or a reboot.'
        log(f"the saves service isn't there ({e}); playing with the TV's own save.{hint}")
        return here
    if status == 200:
        if here is not None and here != data:
            os.replace(srm, srm + '.bak')   # the TV's copy before, in case
        write_atomic(srm, data)
        return data
    if status == 404:
        if here is not None:
            os.replace(srm, srm + '.bak')   # the account has none (any more): start without one
        return None
    log(f"the saves service answered {status}; playing with the TV's own save")
    return here


def put_back(game, before):
    """After the game: its save to the saves service, if it changed (or wasn't sent last time)."""
    srm = game['srm']
    data = read_file(srm)
    if data is None or (before != 'unsent' and data == before):
        return
    why = None
    try:
        status, _ = saves_call('PUT', game, data)
        if status not in (200, 201, 204):
            why = f'it answered {status}'
    except OSError as e:
        why = f"it isn't there ({e})"
    if why is None:
        try:
            os.unlink(srm + '.unsent')
        except FileNotFoundError:
            pass
        log(f"{game['system']}/{game['stem']}.srm went to the saves service")
    else:
        with open(srm + '.unsent', 'w'):
            pass
        log(f"{game['system']}/{game['stem']}.srm couldn't go to the saves service: {why}. It stays on the TV and goes next time.")


# ---------- RetroArch ----------

class TV:
    def __init__(self):
        self.lock = threading.Lock()    # guards game and last
        self.busy = threading.Lock()    # one start or stop at a time
        self.game = None
        self.last = None

    def state(self):
        with self.lock:
            if self.game:
                return {'running': True, **public(self.game)}
            return {'running': False, 'last': self.last}

    def play(self, msg, user_id, user):
        system, name, path = check_game(msg)
        core = core_for(system)
        check_bios(system)
        with self.busy:
            with self.lock:
                running = self.game
            if running and not msg.get('replace'):
                raise Refused(409, f"{running['user']} is playing {running['file']} on the TV. Stop it first.")
            if running:
                log(f"{user} asked for {system}/{name} in place of {running['system']}/{running['file']}")
                self.end(running)
            game = self.start(system, name, path, core, user_id, user)
            if game['done'].wait(SETTLE) and game['status'] != 0:
                raise Refused(502, f"RetroArch closed straight away (status {game['status']}). "
                                   "The TV screen's log, /var/lib/wapa-tv/kiosk.log, says why.")

    def stop(self):
        with self.busy:
            with self.lock:
                running = self.game
            if running:
                self.end(running)

    def start(self, system, name, path, core, user_id, user):
        stem = name.rsplit('.', 1)[0]
        mine = os.path.join(DATA, user_id)
        saves = os.path.join(mine, 'saves', system)
        states = os.path.join(mine, 'states', system)
        cache = os.path.join(HOME, '.cache', 'retroarch')
        for d in (DATA, mine, saves, states, cache):
            os.makedirs(d, mode=0o700, exist_ok=True)
        game = {'system': system, 'file': name, 'stem': stem, 'user_id': user_id, 'user': user, 'started': now(),
                'srm': os.path.join(saves, stem + '.srm'), 'done': threading.Event(), 'status': None}
        # This game's folders, read after the base settings (install.sh's retroarch.cfg).
        cfg = os.path.join(DATA, 'game.cfg')
        text = '# Written by tv-launch.py for the game on the TV now; RetroArch reads it after retroarch.cfg.\n'
        for key, value in (('savefile_directory', saves), ('savestate_directory', states),
                           ('system_directory', os.path.join(GAMES_DIR, 'psx')), ('cache_directory', cache),
                           ('video_fullscreen', 'true'), ('config_save_on_exit', 'false'),
                           ('savefiles_in_content_dir', 'false'), ('savestates_in_content_dir', 'false'),
                           ('systemfiles_in_content_dir', 'false'), ('sort_savefiles_enable', 'false'),
                           ('sort_savestates_enable', 'false'), ('sort_savefiles_by_content_enable', 'false'),
                           ('sort_savestates_by_content_enable', 'false')):
            text += cfg_line(key, value)
        write_atomic(cfg, text.encode())
        before = fetch_save(game)
        args = [RETROARCH, '-L', core]
        if os.path.isfile(BASE_CFG):
            args += ['--config', BASE_CFG]
        # --save names the .srm outright, so a game in a .zip saves under the .zip's name too, which
        # is the name the browser uses.
        args += ['--appendconfig', cfg, '--save', game['srm'], path]
        try:
            proc = subprocess.Popen(args, stdin=subprocess.DEVNULL, start_new_session=True)
        except OSError as e:
            raise Refused(503, f"RetroArch didn't start ({e.strerror}). Running sudo ./install.sh again installs it.")
        game['proc'] = proc
        with self.lock:
            self.game = game
        log(f'{user} started {system}/{name} ({os.path.basename(core)})')
        threading.Thread(target=self.watch, args=(game, before), daemon=True).start()
        return game

    def watch(self, game, before):
        status = game['proc'].wait()
        log(f"{game['system']}/{game['file']} ended (status {status})")
        try:
            put_back(game, before)
        except Exception as e:   # a full disk, say: the game has ended all the same
            log(f"{game['system']}/{game['stem']}.srm: {e}")
        finally:
            with self.lock:
                if self.game is game:
                    self.game = None
                self.last = {**public(game), 'ended': now(), 'status': status}
            game['status'] = status
            game['done'].set()

    def end(self, game):
        """Ask RetroArch to quit (SIGTERM, which it takes as its quit button: the game is saved),
        then close it by force if it hasn't; returns once its save has gone back."""
        signal_game(game, signal.SIGTERM)
        if not game['done'].wait(STOP_WAIT):
            log(f"RetroArch didn't quit within {STOP_WAIT:g} seconds, so it's closed")
            signal_game(game, signal.SIGKILL)
            game['done'].wait(STOP_WAIT + 2 * SAVES_TIMEOUT)


def signal_game(game, sig):
    proc = game['proc']
    if proc.returncode is None and not game['done'].is_set():
        try:
            os.killpg(proc.pid, sig)   # RetroArch leads a process group of its own (start_new_session)
        except (ProcessLookupError, PermissionError):
            pass


def public(game):
    return {k: game[k] for k in ('system', 'file', 'user_id', 'user', 'started')}


# ---------- HTTP, from nginx ----------

class Handler(BaseHTTPRequestHandler):
    server_version = 'wapa-box-tv'
    sys_version = ''
    timeout = 30   # a request that stalls doesn't hold a thread for ever

    def log_message(self, *args):   # requests aren't logged; what happens to games is
        pass

    def answer(self, status, body=None):
        data = b'' if body is None else json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Cache-Control', 'no-store')
        if status != 204:
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def account(self):
        ids = self.headers.get_all('X-Wapa-User-Id') or []
        if len(ids) != 1 or not UID_RE.match(ids[0]):
            raise Refused(403, 'Sign in first.')
        user = re.sub(r'[^A-Za-z0-9 ._@+-]', '_', self.headers.get('X-Wapa-User', ''))[:64]
        return ids[0], user or ids[0]

    def body(self):
        if 'Transfer-Encoding' in self.headers:
            raise Refused(411, 'Send a Content-Length.')
        try:
            n = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            raise Refused(400, 'Send a Content-Length.')
        if not 0 <= n <= MAX_BODY:
            raise Refused(413, 'That is too long.')
        data = self.rfile.read(n)
        if len(data) != n:
            raise Refused(400, 'The request ended early.')
        return data

    def handle_one(self, method):
        try:
            route = {('GET', '/tv/state'): 'state', ('POST', '/tv/play'): 'play', ('POST', '/tv/stop'): 'stop'}
            path = self.path.split('?', 1)[0]   # nginx passes /tv/state's query on; nothing here reads one
            what = route.get((method, path))
            if what is None:
                known = any(p == path for _, p in route)
                raise Refused(405 if known else 404, 'Not here.' if not known else f'Not with {method}.')
            data = self.body() if method == 'POST' else b''
            user_id, user = self.account()
            tv = self.server.tv
            if what == 'state':
                return self.answer(200, tv.state())
            if what == 'stop':
                tv.stop()
                return self.answer(204)
            try:
                msg = json.loads(data.decode('utf-8'), object_pairs_hook=no_twins, parse_constant=no_constant)
            except (UnicodeDecodeError, ValueError, RecursionError):
                raise Refused(400, 'Send JSON.')
            tv.play(msg, user_id, user)
            return self.answer(204)
        except Refused as e:
            return self.answer(e.status, {'error': str(e)})
        except Exception as e:   # anything else is a bug here: say so, and keep serving
            log(f'{method} {self.path[:40]}: {e.__class__.__name__}: {e}')
            return self.answer(500, {'error': "Something went wrong on the TV's side; its log says what."})

    def do_GET(self):
        self.handle_one('GET')

    def do_POST(self):
        self.handle_one('POST')

    def do_PUT(self):
        self.handle_one('PUT')

    def do_DELETE(self):
        self.handle_one('DELETE')


def no_twins(pairs):
    keys = [k for k, _ in pairs]
    if len(set(keys)) != len(keys):
        raise ValueError('a name given twice')
    return dict(pairs)


def no_constant(name):
    raise ValueError(f'{name} is not JSON')


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True

    def __init__(self, path, tv):
        self.tv = tv
        # A socket left by a session that ended without tidying up: this session's launcher takes over.
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        super().__init__(path, Handler)
        # The folder is wapa-tv's, with nginx's group (setgid), so the socket gets that group too.
        os.chmod(path, 0o660)


def main():
    os.umask(0o077)
    # If kiosk.sh goes without stopping this (killed, say), this goes too: a launcher on a screen
    # that's gone would start games nobody sees.
    try:
        import ctypes
        ctypes.CDLL(None).prctl(1, signal.SIGTERM)   # PR_SET_PDEATHSIG
    except (OSError, AttributeError):
        pass
    tv = TV()
    server = Server(SOCKET, tv)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    stopping = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, lambda *_: stopping.set())
    log(f'ready on {SOCKET}, games from {GAMES_DIR}')
    while not stopping.wait(1):
        pass
    # The TV screen is closing: the game goes too, with its save sent back first.
    server.shutdown()
    tv.stop()
    try:
        os.unlink(SOCKET)
    except FileNotFoundError:
        pass
    log('stopped')


if __name__ == '__main__':
    main()
