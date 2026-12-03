#!/usr/bin/env python3
"""wapa-box's Minecraft helper: an RCON client and the server.properties settings the page changes.

Installed as /usr/lib/wapa-box/minecraft-rcon (install.sh --with-minecraft), run with python3 -I.
minecraft.sh runs it as the minecraft user (runuser), so it reaches only what that user can; the
service's ExecStop runs it as that user too. Standard library only.

    minecraft-rcon [--dir DIR] run COMMAND...      one command; prints the server's answer
    minecraft-rcon [--dir DIR] status              players, TPS or tick time, PvP, as JSON
    minecraft-rcon [--dir DIR] stop [PID]          "stop", then waits for PID to end (ExecStop)
    minecraft-rcon [--dir DIR] props               the settings the page shows, as JSON
    minecraft-rcon [--dir DIR] set-props           changes them: JSON on standard input
    minecraft-rcon [--dir DIR] setup-props         what wapa-box needs in server.properties: RCON on
                                                   127.0.0.1's port 25575 with a random password,
                                                   the game on 25565, query and the management
                                                   server off; the whitelist on the first time

RCON's port and password come from server.properties (DIR, default WAPA_MC_DIR or /srv/minecraft),
which only the minecraft user (and root) can read. RCON listens on every address Minecraft has, so
the service drops it from anywhere but this machine (nftables, see minecraft.sh), and wapa-box's
firewall never opens it.

Exit status: 0 done, 1 refused or failed (a line on standard error says why), 2 the server isn't
answering on RCON, 3 RCON refused the password.
"""

import json
import os
import re
import secrets
import socket
import struct
import sys
import tempfile
import time

DEFAULT_DIR = os.environ.get('WAPA_MC_DIR') or '/srv/minecraft'
RCON_PORT = 25575
GAME_PORT = 25565
TIMEOUT = float(os.environ.get('WAPA_MC_RCON_TIMEOUT') or 5)
STOP_WAIT = float(os.environ.get('WAPA_MC_STOP_WAIT') or 120)
DIMENSIONS = ('minecraft:overworld', 'minecraft:the_nether', 'minecraft:the_end')

# The settings the page shows and changes, with what each may be.
DIFFICULTIES = ('peaceful', 'easy', 'normal', 'hard')
GAMEMODES = ('survival', 'creative', 'adventure', 'spectator')
SHOWN = ('motd', 'difficulty', 'gamemode', 'max-players', 'view-distance', 'white-list')
# Always so, whatever the file says: RCON for wapa-box, the one port the firewall opens, and no
# other listeners.
ENFORCED = {
    'enable-rcon': 'true',
    'rcon.port': str(RCON_PORT),
    'broadcast-rcon-to-ops': 'false',
    'server-port': str(GAME_PORT),
    'enable-query': 'false',
    'management-server-enabled': 'false',
}
# Only when the file doesn't have them yet (Minecraft writes the rest itself at its first start).
FIRST_TIME = {
    'white-list': 'true',
    'enforce-whitelist': 'true',
    'online-mode': 'true',
    'motd': 'A wapa-box Minecraft server',
    'view-distance': '10',
}


class Refused(Exception):
    """Something the caller asked for that can't be done; the message says why."""


class NoServer(Exception):
    """RCON isn't answering (the server is stopped, or still starting)."""


class BadPassword(Exception):
    """RCON refused the password."""


# ---------- server.properties ----------

def _unescape(s):
    out = []
    i = 0
    while i < len(s):
        c = s[i]
        if c != '\\' or i + 1 == len(s):
            out.append(c)
            i += 1
            continue
        n = s[i + 1]
        if n == 'u' and re.fullmatch(r'[0-9A-Fa-f]{4}', s[i + 2:i + 6] or ''):
            out.append(chr(int(s[i + 2:i + 6], 16)))
            i += 6
            continue
        out.append({'t': '\t', 'n': '\n', 'r': '\r', 'f': '\f'}.get(n, n))
        i += 2
    # \uXXXX pairs (characters past U+FFFF) become one character again.
    return ''.join(out).encode('utf-16-le', 'surrogatepass').decode('utf-16-le', 'replace')


def _escape(value):
    """A value as java.util.Properties writes it, non-ASCII as \\uXXXX (read back the same way)."""
    out = []
    for i, c in enumerate(value):
        if c == '\\':
            out.append('\\\\')
        elif c in '=:#!':
            out.append('\\' + c)
        elif c == ' ' and i == 0:
            out.append('\\ ')
        elif c == '\t':
            out.append('\\t')
        elif ord(c) < 0x20 or ord(c) > 0x7e:
            out.append('\\u%04x' % ord(c) if ord(c) <= 0xffff else ''.join('\\u%04x' % u for u in struct.unpack('>2H', c.encode('utf-16-be'))))
        else:
            out.append(c)
    return ''.join(out)


def _logical_lines(text):
    """(raw lines, key or None, value) for each logical line; a trailing odd backslash continues it."""
    raw = text.split('\n')
    if raw and raw[-1] == '':
        raw.pop()
    i = 0
    while i < len(raw):
        group = [raw[i]]
        joined = raw[i].lstrip(' \t\f')
        while (len(joined) - len(joined.rstrip('\\'))) % 2 == 1 and i + 1 < len(raw):
            i += 1
            group.append(raw[i])
            joined = joined[:-1] + raw[i].lstrip(' \t\f')
        i += 1
        if not joined or joined[0] in '#!':
            yield group, None, None
            continue
        m = re.match(r'((?:[^\\=: \t\f]|\\.)*)[ \t\f]*[=:]?[ \t\f]*(.*)$', joined, re.S)
        yield group, _unescape(m.group(1)), _unescape(m.group(2))


def props_path(d):
    return os.path.join(d, 'server.properties')


def read_text(path):
    """The file's text, never through a symbolic link; '' when it isn't there."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except FileNotFoundError:
        return ''
    except OSError as e:
        raise Refused('%s could not be read (%s).' % (path, e.strerror))
    with os.fdopen(fd, 'rb') as f:
        data = f.read(1 << 20)
    try:
        return data.decode('utf-8')
    except UnicodeDecodeError:
        return data.decode('latin-1')


def read_props(d):
    props = {}
    for _, key, value in _logical_lines(read_text(props_path(d))):
        if key is not None:
            props[key] = value
    return props


def write_props(d, changes, owner=None):
    """Sets these keys (others stay as they are, in their order); missing ones go at the end."""
    path = props_path(d)
    text = read_text(path)
    left = dict(changes)
    out = []
    for group, key, _ in _logical_lines(text):
        if key is not None and key in left:
            out.append('%s=%s' % (key, _escape(left.pop(key))))
        elif key is None or key not in changes:
            out.extend(group)
    for key, value in left.items():
        out.append('%s=%s' % (key, _escape(value)))
    try:
        st = os.stat(path, follow_symlinks=False)
        uid, gid, mode = st.st_uid, st.st_gid, st.st_mode & 0o777
    except FileNotFoundError:
        uid, gid, mode = os.getuid(), os.getgid(), 0o600
    if owner is not None:
        uid, gid = owner
    mode &= 0o660
    fd, tmp = tempfile.mkstemp(prefix='.server.properties.', dir=d)
    try:
        with os.fdopen(fd, 'w', encoding='ascii', newline='\n') as f:
            f.write('\n'.join(out) + '\n')
            f.flush()
            if os.getuid() == 0:
                os.fchown(f.fileno(), uid, gid)
            os.fchmod(f.fileno(), mode or 0o600)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def setup_props(d, owner=None):
    props = read_props(d)
    changes = {k: v for k, v in ENFORCED.items() if props.get(k) != v}
    pw = props.get('rcon.password', '')
    if not re.fullmatch(r'[0-9a-f]{32,64}', pw):
        changes['rcon.password'] = secrets.token_hex(16)
    for k, v in FIRST_TIME.items():
        if k not in props:
            changes[k] = v
    if changes or not os.path.exists(props_path(d)) or owner is not None:
        write_props(d, changes, owner)
    return sorted(k for k in changes if k != 'rcon.password')


def shown_props(d):
    p = read_props(d)

    def num(k, default):
        try:
            return int(p.get(k, default))
        except ValueError:
            return default
    return {
        'motd': p.get('motd', 'A Minecraft Server'),
        'difficulty': p.get('difficulty', 'easy') if p.get('difficulty', 'easy') in DIFFICULTIES else 'easy',
        'gamemode': p.get('gamemode', 'survival') if p.get('gamemode', 'survival') in GAMEMODES else 'survival',
        'maxPlayers': num('max-players', 20),
        'viewDistance': num('view-distance', 10),
        'whitelist': p.get('white-list', 'false') == 'true',
    }


MOTD_MAX = 120


def check_props(new):
    """The changes asked for, checked: {property: value}, and the PvP setting (or None)."""
    if not isinstance(new, dict):
        raise Refused('Send the settings as a JSON object.')
    allowed = {'motd', 'difficulty', 'gamemode', 'maxPlayers', 'viewDistance', 'whitelist', 'pvp'}
    extra = sorted(set(new) - allowed)
    if extra:
        raise Refused('Unknown setting: %s.' % ', '.join(extra))
    changes = {}
    if 'motd' in new:
        m = new['motd']
        if not isinstance(m, str) or len(m) > MOTD_MAX or re.search(r'[\x00-\x1f\x7f  ]', m):
            raise Refused('The message of the day is one line of at most %d characters.' % MOTD_MAX)
        changes['motd'] = m
    if 'difficulty' in new:
        if new['difficulty'] not in DIFFICULTIES:
            raise Refused('Difficulty is peaceful, easy, normal, or hard.')
        changes['difficulty'] = new['difficulty']
    if 'gamemode' in new:
        if new['gamemode'] not in GAMEMODES:
            raise Refused('Game mode is survival, creative, adventure, or spectator.')
        changes['gamemode'] = new['gamemode']
    for key, prop, lo, hi in (('maxPlayers', 'max-players', 1, 1000), ('viewDistance', 'view-distance', 3, 32)):
        if key in new:
            v = new[key]
            if not isinstance(v, int) or isinstance(v, bool) or not lo <= v <= hi:
                raise Refused('%s is a whole number from %d to %d.' % ('Max players' if key == 'maxPlayers' else 'View distance', lo, hi))
            changes[prop] = str(v)
    if 'whitelist' in new:
        if not isinstance(new['whitelist'], bool):
            raise Refused('The whitelist is on or off.')
        changes['white-list'] = 'true' if new['whitelist'] else 'false'
    pvp = new.get('pvp')
    if 'pvp' in new and not isinstance(pvp, bool):
        raise Refused('PvP is on or off.')
    return changes, pvp


# ---------- RCON ----------

COLOR = re.compile('§.')


class Rcon:
    """One RCON connection (Minecraft's: login, then commands; long answers come in pieces)."""

    def __init__(self, d, timeout=TIMEOUT):
        p = read_props(d)
        if p.get('enable-rcon') != 'true' or not p.get('rcon.password'):
            raise NoServer('RCON is off in server.properties.')
        try:
            port = int(p.get('rcon.port', RCON_PORT))
        except ValueError:
            port = RCON_PORT
        self.next_id = 1
        try:
            self.sock = socket.create_connection(('127.0.0.1', port), timeout=timeout)
        except OSError:
            raise NoServer("The server isn't answering (it is stopped, or still starting).")
        try:
            rid = self._send(3, p['rcon.password'])
            while True:
                pid, ptype, _ = self._read()
                if ptype == 2:
                    break
            if pid == -1 or pid != rid:
                raise BadPassword('RCON refused the password in server.properties.')
        except (OSError, struct.error):
            self.close()
            raise NoServer("The server isn't answering on RCON yet.")
        except BadPassword:
            self.close()
            raise

    def _send(self, ptype, body):
        rid = self.next_id
        self.next_id += 1
        data = struct.pack('<ii', rid, ptype) + body.encode('utf-8') + b'\x00\x00'
        self.sock.sendall(struct.pack('<i', len(data)) + data)
        return rid

    def _exact(self, n):
        buf = b''
        while len(buf) < n:
            chunk = self.sock.recv(n - len(buf))
            if not chunk:
                raise OSError('closed')
            buf += chunk
        return buf

    def _read(self):
        (length,) = struct.unpack('<i', self._exact(4))
        if not 10 <= length <= 1 << 20:
            raise OSError('bad packet')
        data = self._exact(length)
        pid, ptype = struct.unpack('<ii', data[:8])
        return pid, ptype, data[8:-2].decode('utf-8', 'replace')

    def command(self, cmd, whole=True):
        """The whole answer: after the command, a packet of no known type, whose answer marks the end.
        whole=False: only the first piece (for "stop", after which the server answers nothing more)."""
        rid = self._send(2, cmd)
        if not whole:
            while True:
                pid, _, body = self._read()
                if pid == rid:
                    return COLOR.sub('', body)
        end = self._send(200, '')
        parts = []
        while True:
            pid, _, body = self._read()
            if pid == end:
                break
            if pid == rid:
                parts.append(body)
        return COLOR.sub('', ''.join(parts))

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


def rcon_run(d, cmd):
    r = Rcon(d)
    try:
        return r.command(cmd)
    finally:
        r.close()


LIST = re.compile(r'There are (\d+) of a max(?: of)? (\d+) players online:?\s*(.*)', re.S)


def status(d):
    """What RCON can say: players, ticks per second (Paper) or time per tick (vanilla), PvP."""
    r = Rcon(d, timeout=3)
    out = {'online': True, 'players': [], 'count': 0, 'max': None, 'tps': None, 'mspt': None, 'pvp': None}
    try:
        m = LIST.search(r.command('list'))
        if m:
            out['count'], out['max'] = int(m.group(1)), int(m.group(2))
            out['players'] = [n for n in re.split(r'[,\s]+', m.group(3).strip()) if re.fullmatch(r'[A-Za-z0-9_]{1,16}', n)]
        tps = r.command('tps')
        nums = re.findall(r'\*?(\d+(?:\.\d+)?)', tps.split(':', 1)[-1]) if 'TPS' in tps else []
        if nums:
            out['tps'] = [float(n) for n in nums[:3]]
        else:
            m = re.search(r'Average time per tick: ([\d.]+) ?ms', r.command('tick query'))
            if m:
                out['mspt'] = float(m.group(1))
        m = re.search(r'\b(true|false)\s*\.?\s*$', r.command('gamerule pvp'))
        if m:
            out['pvp'] = m.group(1) == 'true'
    finally:
        r.close()
    return out


def _alive(pid):
    """Whether the process is still there (one that has ended but not been collected counts as ended)."""
    try:
        with open('/proc/%d/stat' % pid) as f:
            return f.read().rsplit(')', 1)[-1].split()[0] not in ('Z', 'X')
    except (OSError, IndexError):
        return False


def stop(d, pid=None):
    """Asks the server to stop (it saves the world first), then waits for its process to end."""
    try:
        r = Rcon(d)
    except (NoServer, BadPassword) as e:
        raise Refused('%s systemd stops it instead.' % e)
    try:
        r.command('stop', whole=False)
    except (OSError, struct.error):
        pass   # it may close the connection as it goes
    finally:
        r.close()
    if not pid:
        return 'Asked the server to stop.'
    end = time.monotonic() + STOP_WAIT
    while time.monotonic() < end:
        if not _alive(pid):
            return 'The server stopped.'
        time.sleep(0.5)
    raise Refused('The server was still running after %d seconds; systemd stops it instead.' % STOP_WAIT)


def set_props(d, new):
    changes, pvp = check_props(new)
    try:
        r = Rcon(d, timeout=3)
    except NoServer:
        r = None
    said = []
    try:
        if pvp is not None:
            if r is None:
                raise Refused('PvP is a game rule kept in the world: start the server to change it.')
            for dim in DIMENSIONS:
                r.command('execute in %s run gamerule pvp %s' % (dim, 'true' if pvp else 'false'))
            said.append('PvP %s' % ('on' if pvp else 'off'))
        if changes:
            write_props(d, changes)
        live = []
        if r is not None:
            if 'difficulty' in changes:
                r.command('difficulty ' + changes['difficulty'])
                live.append('difficulty')
            if 'gamemode' in changes:
                r.command('defaultgamemode ' + changes['gamemode'])
                live.append('game mode')
            if 'white-list' in changes:
                r.command('whitelist ' + ('on' if changes['white-list'] == 'true' else 'off'))
                live.append('whitelist')
    finally:
        if r is not None:
            r.close()
    later = [n for k, n in (('motd', 'message of the day'), ('max-players', 'max players'), ('view-distance', 'view distance')) if k in changes]
    if changes and r is None:
        said.insert(0, 'Saved; the server uses them when it starts')
    elif changes:
        said.insert(0, 'Saved' + ('; %s changed right away' % _join(live, False) if live else ''))
        if later:
            said.append('%s change%s at the next restart' % (_join(later), 's' if len(later) == 1 else ''))
    return '. '.join(said) + '.' if said else 'Nothing changed.'


def _join(names, capital=True):
    names = [n[0].upper() + n[1:] if i == 0 and capital else n for i, n in enumerate(names)]
    return names[0] if len(names) == 1 else ', '.join(names[:-1]) + ' and ' + names[-1]


def main(argv):
    d = DEFAULT_DIR
    owner = None
    while argv and argv[0].startswith('--'):
        if argv[0] == '--dir' and len(argv) > 1:
            d, argv = argv[1], argv[2:]
        elif argv[0] == '--owner' and len(argv) > 1:
            import pwd
            u = pwd.getpwnam(argv[1])
            owner, argv = (u.pw_uid, u.pw_gid), argv[2:]
        else:
            break
    if not argv:
        print(__doc__.strip(), file=sys.stderr)
        return 1
    what, args = argv[0], argv[1:]
    try:
        if what == 'run' and args:
            cmd = ' '.join(args).lstrip('/')
            if not cmd or len(cmd) > 256 or re.search(r'[\x00-\x1f\x7f]', cmd):
                raise Refused('A command is one line of at most 256 characters.')
            print(rcon_run(d, cmd))
        elif what == 'status':
            print(json.dumps(status(d)))
        elif what == 'stop':
            pid = int(args[0]) if args and args[0].isdigit() else None
            print(stop(d, pid))
        elif what == 'props':
            print(json.dumps(shown_props(d)))
        elif what == 'set-props':
            try:
                new = json.loads(sys.stdin.read(4096) or 'null')
            except ValueError:
                raise Refused('Send the settings as a JSON object.')
            print(set_props(d, new))
        elif what == 'setup-props':
            changed = setup_props(d, owner)
            print('server.properties: %s' % (', '.join(changed) if changed else 'as it was'))
        else:
            print(__doc__.strip(), file=sys.stderr)
            return 1
    except Refused as e:
        print(e, file=sys.stderr)
        return 1
    except NoServer as e:
        print(e, file=sys.stderr)
        return 2
    except BadPassword as e:
        print(e, file=sys.stderr)
        return 3
    except (OSError, struct.error) as e:
        print("The server stopped answering on RCON (%s)." % (getattr(e, 'strerror', None) or e), file=sys.stderr)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
