#!/usr/bin/env python3
# The server tools' file manager (PLAN 2.5, decision D5: our own, small). system-trigger.sh hands
# it requests under /tools/files/ (only for a Jellyfin admin with two-factor on, at home: nginx and
# the sign-in service checked that, see nginx.conf) and the download links under /files-get/.
#   files.py <method> <path?query> <admin's account id> <admin's name> <body length>
# with the request's body (an upload's piece) on its input, and the HTTP answer on its output.
#   GET  /tools/files/roots                     the folders it may touch
#   GET  /tools/files/list?root=&path=&offset=&limit=   a folder: folders first, then files, paged
#   POST /tools/files/ticket?root=&path=        a download link for a file, for a few hours
#   GET  /files-get/<ticket>                    the file, sent by nginx (X-Accel-Redirect)
#   POST /tools/files/mkdir?root=&path=&name=   a new folder in path
#   POST /tools/files/rename?root=&path=&name=
#   POST /tools/files/move?root=&path=&toRoot=&to=   into the folder `to` (202 when it copies)
#   POST /tools/files/delete?root=&path=        to the trash; from the trash, for good (202)
#   POST /tools/files/empty-trash?root=&path=   path: a trash folder, or the root's (202)
#   POST /tools/files/upload?root=&path=&name=&id=&offset=&size=   one piece, at most 8 MB
#   POST /tools/files/upload-cancel?root=&path=&id=
# Run by systemd-run as wapa-box-admin-job for what can take long (a move to another drive,
# deleting for good, emptying the trash):  files.py job <job id>
#
# Only the media library folders (Jellyfin's libraries, Sonarr's and Radarr's root folders, and
# /srv/media), the download folder (DOWNLOAD_DIR) and, with games on, the games folder (GAMES_DIR)
# can be reached. A path is a root's id and a
# path inside it; every part is checked (no "..", ".", empty parts, NUL or control characters),
# then resolved with realpath and must still be inside that root, so a symlink can't lead out.
# Changes act on the item itself, never on what a symlink points to. Nothing here goes through a
# shell. Deleting moves to a trash folder (.wapa-trash) on the same drive, inside the root;
# only what's in the trash is deleted for good. New files and folders get their folder's owner
# and group (the media group, from setgid; see install.sh "Shared media group"). Every change
# goes in the server tools' log, and Jellyfin is asked to rescan the libraries it touched.
import errno
import fcntl
import hashlib
import json
import mimetypes
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
import time
import urllib.parse
import urllib.request

E = os.environ.get
STATE = E('WAPA_STATE', '/var/lib/wapa-box')
DISKS = E('WAPA_DISKS', '/srv/disks')   # wapa-box's drives (drives.sh)
RUN = E('WAPA_FILES_RUN', '/run/wapa-box-files')   # tickets, jobs, and the roots for nginx
TOOLS_LOG = E('WAPA_TOOLS_LOG', '/var/log/wapa-box/admin-tools.log')
TOOLS_LOG_MAX = int(E('WAPA_TOOLS_LOG_MAX', '262144'))
ADMIN_LOCK = E('WAPA_ADMIN_LOCK', '/run/wapa-box-admin.lock')
CONF = E('WAPA_CONF', '/etc/wapa-box.conf')
JF = E('WAPA_JF', 'http://127.0.0.1:8096')
JF_KEY = E('WAPA_JF_KEY', '/etc/wapa-box-jellyfin.key')
JOB = os.path.join(STATE, 'admin-job.json')
JOB_LOG = os.path.join(STATE, 'admin-job.log')
JOB_UNIT = 'wapa-box-admin-job'
SELF = os.path.realpath(__file__)

TRASH = '.wapa-trash'
PART = '.wapa-upload-'        # an upload on its way: hidden, in the folder it goes to
RESERVED = '.wapa-'           # names wapa-box keeps for itself
PIECE_MAX = 8 * 1024 * 1024   # nginx allows a little more (client_max_body_size 9m)
PAGE = 200
PAGE_MAX = 500
TICKET_FOR = 4 * 3600
ROOTS_FOR = 60
VIDEO = {'.mkv': 'video/x-matroska', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.avi': 'video/x-msvideo',
         '.ts': 'video/mp2t', '.srt': 'application/x-subrip', '.ass': 'text/x-ssa', '.flac': 'audio/flac', '.mka': 'audio/x-matroska'}
CTRL = re.compile(r'[\x00-\x1f\x7f]')
UID_RE = re.compile(r'[0-9a-f]{32}')
USER_RE = re.compile(r'[A-Za-z0-9 ._@-]{1,64}')
# Never a root, whatever Jellyfin, Sonarr or the settings say: the system's own folders, and
# folders so wide that they hold the system's.
DENY = ('/', '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib64', '/media', '/mnt', '/opt', '/proc',
        '/root', '/run', '/sbin', '/srv', '/sys', '/tmp', '/usr', '/var')
DENY_UNDER = ('/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr',
              '/var/lib/pacman', '/var/lib/wapa-box', '/var/lib/wapa-box-auth', '/var/log', '/var/cache', '/var/tmp')


class Refuse(Exception):
    def __init__(self, status, message, **more):
        super().__init__(message)
        self.status, self.message, self.more = status, message, more


STATUS = {200: 'OK', 202: 'Accepted', 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed',
          409: 'Conflict', 413: 'Payload Too Large', 500: 'Internal Server Error', 507: 'Insufficient Storage'}


def reply(status, body, headers=()):
    data = json.dumps(body, separators=(',', ':')).encode() if body is not None else b''
    head = 'HTTP/1.0 %d %s\r\n' % (status, STATUS.get(status, 'OK'))
    if body is not None:
        head += 'Content-Type: application/json\r\n'
    head += 'Content-Length: %d\r\nCache-Control: no-store\r\n' % len(data)
    for name, value in headers:
        head += '%s: %s\r\n' % (name, value)
    out = sys.stdout.buffer
    out.write(head.encode('latin-1', 'replace') + b'\r\n' + data)
    out.flush()


# ---------- The log, the lock, and the job file (the same ones system-trigger.sh uses) ----------

def tools_log(user, uid, action, target, result):
    clean = lambda s: re.sub(r'[\t\r\n]', ' ', str(s or '-'))
    line = '\t'.join([now_iso(), clean(user), clean(uid), clean(action), clean(target), clean(result)])
    try:
        os.makedirs(os.path.dirname(TOOLS_LOG), exist_ok=True)
        with open(TOOLS_LOG, 'a', encoding='utf-8', errors='replace') as f:
            f.write(line + '\n')
        os.chmod(TOOLS_LOG, 0o640)
        if os.path.getsize(TOOLS_LOG) > TOOLS_LOG_MAX:
            with open(TOOLS_LOG, 'rb') as f:
                f.seek(-(TOOLS_LOG_MAX // 2), os.SEEK_END)
                keep = f.read().split(b'\n', 1)[-1]
            with open(TOOLS_LOG + '.new', 'wb') as f:
                f.write(keep)
            os.replace(TOOLS_LOG + '.new', TOOLS_LOG)
    except OSError:
        pass


def lock(wait=3.0):
    """The server tools' lock (ADMIN_LOCK), held until this process ends; 409 when a long action
    holds it for longer than `wait` seconds."""
    fd = os.open(ADMIN_LOCK, os.O_WRONLY | os.O_CREAT, 0o644)
    until = time.time() + wait
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except BlockingIOError:
            if time.time() >= until:
                os.close(fd)
                raise Refuse(409, 'Another server tool action is running. Wait for it to finish.', busy=True)
            time.sleep(0.1)


def now_iso():
    t = time.strftime('%Y-%m-%dT%H:%M:%S%z')
    return t[:-2] + ':' + t[-2:]


def job_write(job, state, detail=''):
    os.makedirs(STATE, exist_ok=True)
    body = {'id': job['id'], 'action': job['action'], 'target': job.get('target') or None, 'by': job['user'],
            'state': state, 'detail': detail, 'started': job['started'],
            'finished': None if state in ('queued', 'running') else now_iso()}
    with open(JOB + '.new', 'w') as f:
        json.dump(body, f)
    os.chmod(JOB + '.new', 0o644)
    os.replace(JOB + '.new', JOB)


def start_job(who, action, target, work):
    """Starts a long action as wapa-box-admin-job (like system-trigger.sh's start_job), unless one
    runs already. work: what the job does, kept where only root can read it."""
    fd = os.open(ADMIN_LOCK, os.O_WRONLY | os.O_CREAT, 0o644)
    busy = False
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            with open(JOB) as f:
                last = json.load(f)
            if last.get('state') == 'queued':
                started = time.mktime(time.strptime(last['started'][:19], '%Y-%m-%dT%H:%M:%S'))
                busy = time.time() - started < 60
        except (OSError, ValueError, KeyError, TypeError):
            pass
    except BlockingIOError:
        busy = True
    if busy:
        tools_log(who[1], who[0], action, target, 'refused: busy')
        raise Refuse(409, 'Another server tool action is running. Wait for it to finish.', busy=True)
    job = {'id': '%d-%d' % (time.time(), secrets.randbelow(10 ** 9)), 'action': action, 'target': target,
           'uid': who[0], 'user': who[1], 'started': now_iso(), 'work': work}
    jobs = private_dir('jobs')
    with open(os.path.join(jobs, job['id'] + '.json'), 'w') as f:
        json.dump(job, f)
    job_write(job, 'queued')
    cmd = ['systemd-run', '--quiet', '--no-block', '--collect', '--unit=' + JOB_UNIT,
           '--description=wapa-box server tools: ' + action, '--property=TimeoutStartSec=6h', '--',
           sys.executable, '-I', SELF, 'job', job['id']]
    if subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL).returncode == 0:
        tools_log(who[1], who[0], action, target, 'started')
        return {'started': True, 'id': job['id']}
    job_write(job, 'failed', "The action didn't start.")
    tools_log(who[1], who[0], action, target, "failed: didn't start")
    raise Refuse(500, 'The action did not start. Check: journalctl -u wapa-box-admin-job')


def private_dir(name):
    os.makedirs(RUN, mode=0o711, exist_ok=True)
    os.chmod(RUN, 0o711)   # nginx passes through to roots/; tickets and jobs stay root's
    d = os.path.join(RUN, name)
    os.makedirs(d, mode=0o700, exist_ok=True)
    os.chmod(d, 0o700)
    return d


# ---------- Roots ----------

def conf_value(key):
    try:
        with open(CONF) as f:
            vals = [l.split('=', 1)[1].strip() for l in f if l.startswith(key + '=')]
        return vals[-1].strip('"\'') if vals else ''
    except OSError:
        return ''


def jf_key():
    try:
        with open(JF_KEY) as f:
            return f.read().strip()
    except OSError:
        return ''


def jellyfin(method, path, timeout=4):
    key = jf_key()
    if not re.fullmatch(r'[0-9a-f]{32}', key):
        return None
    req = urllib.request.Request(JF + path, method=method, data=b'' if method == 'POST' else None,
                                 headers={'Authorization': 'MediaBrowser Client="wapa-box", Token="%s"' % key})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read()
            return json.loads(body) if body else {}
    except (OSError, ValueError):
        return None


def libraries():
    """Jellyfin's libraries: [(id, name, [paths])]."""
    out = []
    got = jellyfin('GET', '/Library/VirtualFolders')
    for lib in got if isinstance(got, list) else []:
        if not isinstance(lib, dict):
            continue
        locs = [p for p in lib.get('Locations') or [] if isinstance(p, str) and p.startswith('/')]
        lid = str(lib.get('ItemId') or '')
        out.append((lid if re.fullmatch(r'[0-9a-f]{32}', lid) else '', str(lib.get('Name') or 'Library'), locs))
    return out


def arr_roots():
    out = []
    for name, port in (('Sonarr', 8989), ('Radarr', 7878)):
        try:
            with open('/var/lib/%s/config.xml' % name.lower()) as f:
                cfg = f.read()
        except OSError:
            continue
        key = re.search(r'<ApiKey>([^<]*)</ApiKey>', cfg)
        p = re.search(r'<Port>([0-9]+)</Port>', cfg)
        base = re.search(r'<UrlBase>([^<]*)</UrlBase>', cfg)
        if not key:
            continue
        url = 'http://127.0.0.1:%s%s/api/v3/rootfolder' % (p.group(1) if p else port, (base.group(1) if base else '').rstrip('/'))
        try:
            req = urllib.request.Request(url, headers={'X-Api-Key': key.group(1)})
            with urllib.request.urlopen(req, timeout=3) as r:
                for f in json.loads(r.read()):
                    if isinstance(f, dict) and isinstance(f.get('path'), str):
                        out.append((name, f['path']))
        except (OSError, ValueError):
            continue
    return out


def root_allowed(real):
    if real in DENY:
        return False
    return not any(real == d or real.startswith(d + '/') for d in DENY_UNDER)


def within(path, top):
    return path == top or path.startswith(top.rstrip('/') + '/')


def roots():
    """[{id, name, path, kind}]: each folder once (by its real path), only existing folders, and
    never one of the system's own. Asked again at most once a minute."""
    fixed = E('WAPA_FILES_ROOTS')   # for the tests: a JSON list of {name, path, kind}
    cache = os.path.join(RUN, 'roots.json')
    if fixed is None:
        try:
            if time.time() - os.path.getmtime(cache) < ROOTS_FOR:
                with open(cache) as f:
                    return json.load(f)
        except (OSError, ValueError):
            pass
    found = []
    if fixed is not None:
        found = [(r.get('name', ''), r.get('path', ''), r.get('kind', 'library')) for r in json.loads(fixed)]
    else:
        for _, name, locs in libraries():
            found += [(name if len(locs) == 1 else '%s · %s' % (name, os.path.basename(p.rstrip('/'))), p, 'library') for p in locs]
        found += [(name + ' · ' + os.path.basename(p.rstrip('/')), p, 'library') for name, p in arr_roots()]
        found.append(('Media', '/srv/media', 'library'))
        found.append(('Downloads', conf_value('DOWNLOAD_DIR') or '/srv/downloads', 'downloads'))
        # The games folder (install.sh --with-games): the Games page adds games through it.
        if conf_value('WITH_GAMES') == 'yes':
            found.append(('Games', conf_value('GAMES_DIR') or '/srv/media/games', 'games'))
        # wapa-box's drives (drives.sh), whole: a drive used as it was may have files outside the
        # folders it added to the libraries.
        try:
            with open(os.path.join(STATE, 'drives.json')) as f:
                drives = json.load(f)
        except (OSError, ValueError):
            drives = {}
        for name in sorted(drives) if isinstance(drives, dict) else []:
            if re.fullmatch(r'[a-z0-9][a-z0-9-]{0,23}', name) and os.path.ismount(os.path.join(DISKS, name)):
                found.append(('Drive · ' + name, os.path.join(DISKS, name), 'library'))
    out, seen = [], set()
    for name, p, kind in found:
        if not isinstance(p, str) or not p.startswith('/') or CTRL.search(p):
            continue
        real = os.path.realpath(p)
        if real in seen or not os.path.isdir(real) or not root_allowed(real):
            continue
        seen.add(real)
        out.append({'id': hashlib.sha256(real.encode('utf-8', 'surrogateescape')).hexdigest()[:12],
                    'name': name or os.path.basename(real), 'path': real, 'kind': kind})
    if fixed is None:
        try:
            os.makedirs(RUN, mode=0o711, exist_ok=True)
            with open(cache + '.new', 'w') as f:
                json.dump(out, f)
            os.replace(cache + '.new', cache)
        except OSError:
            pass
    return out


def root_of(rid):
    if not isinstance(rid, str) or not re.fullmatch(r'[0-9a-f]{12}', rid):
        raise Refuse(400, 'That is not a folder wapa-box manages.')
    for r in roots():
        if r['id'] == rid:
            return r
    raise Refuse(404, 'That folder is not one wapa-box manages (any more).')


# ---------- Paths ----------

def parts_of(rel):
    """A path inside a root as its parts; refuses anything but plain names joined by '/'."""
    if not isinstance(rel, str) or len(rel.encode('utf-8', 'surrogateescape')) > 4000:
        raise Refuse(400, 'That path is too long.')
    if CTRL.search(rel):
        raise Refuse(400, 'Paths with control characters are not handled here.')
    if rel == '':
        return []
    parts = rel.split('/')
    if any(p in ('', '.', '..') for p in parts):
        raise Refuse(400, 'That is not a path inside the folder.')
    return parts


def name_ok(name):
    """Why a new name won't do, or '' when it will."""
    if not isinstance(name, str) or not name.strip():
        return 'Give it a name.'
    if len(name.encode('utf-8', 'surrogateescape')) > 255:
        return 'That name is too long (255 bytes at most).'
    if '/' in name or CTRL.search(name):
        return 'Names cannot have / or control characters in them.'
    if name in ('.', '..'):
        return 'That name is not allowed.'
    if name.startswith(RESERVED):
        return 'Names starting with %s are kept for wapa-box.' % RESERVED
    return ''


def follow(root, rel):
    """The real path of rel in root (symlinks followed), which must still be inside the root."""
    parts = parts_of(rel)
    real = os.path.realpath(os.path.join(root['path'], *parts))
    if not within(real, root['path']):
        raise Refuse(403, 'That leads outside the folder.')
    if not os.path.lexists(real):
        raise Refuse(404, 'It is not there any more.')
    return real, parts


def item(root, rel):
    """The item rel names itself (a symlink is the link, not what it points to): its folder's real
    path must be inside the root. Never the root itself, a mount point, or the trash folder."""
    parts = parts_of(rel)
    if not parts:
        raise Refuse(400, 'Not the top folder itself.')
    parent = os.path.realpath(os.path.join(root['path'], *parts[:-1]))
    if not within(parent, root['path']):
        raise Refuse(403, 'That leads outside the folder.')
    path = os.path.join(parent, parts[-1])
    if not os.path.lexists(path):
        raise Refuse(404, 'It is not there any more.')
    if parts[-1] == TRASH:
        raise Refuse(400, 'The trash folder stays; empty it instead.')
    if os.path.ismount(path):
        raise Refuse(400, 'That is a drive, not a folder on one.')
    if parts[-1].startswith(PART):
        raise Refuse(400, 'That is an upload on its way.')
    return path, parts


def shown(root, path):
    """A path as the log and the page show it: the root's name and the path inside it."""
    rel = os.path.relpath(path, root['path'])
    return root['name'] + ('' if rel == '.' else '/' + rel)


def fit(path, parent_st, is_dir):
    """A new file or folder gets its folder's owner and group (as root), and group write."""
    try:
        os.lchown(path, parent_st.st_uid, parent_st.st_gid)
    except OSError:
        if os.geteuid() == 0:
            raise
    if not os.path.islink(path):
        mode = 0o775 if is_dir else 0o664
        if is_dir and parent_st.st_mode & stat.S_ISGID:
            mode |= stat.S_ISGID
        os.chmod(path, mode)


def free_name(folder, name):
    """name, or "name (2)", "stem (3).ext", ... whichever isn't taken in folder."""
    if not os.path.lexists(os.path.join(folder, name)):
        return name
    stem, ext = os.path.splitext(name)
    if not stem:
        stem, ext = name, ''
    for n in range(2, 10000):
        candidate = '%s (%d)%s' % (stem, n, ext)
        if not os.path.lexists(os.path.join(folder, candidate)):
            return candidate
    raise Refuse(409, 'The trash has too many items by that name. Empty it first.')


def trash_for(root, path):
    """The trash folder for an item: .wapa-trash in the highest folder of the root that's on the
    same drive, so going to the trash is a rename and never a copy. Made when missing, with a
    .ignore inside so Jellyfin leaves it out."""
    dev = os.lstat(path).st_dev
    rel = os.path.relpath(os.path.dirname(path), root['path'])
    top = root['path']
    for part in ([] if rel == '.' else rel.split('/')):
        if os.stat(top).st_dev == dev:
            break
        top = os.path.join(top, part)
    trash = os.path.join(top, TRASH)
    if not os.path.isdir(trash):
        st = os.stat(top)
        os.mkdir(trash, 0o775)
        fit(trash, st, True)
        with open(os.path.join(trash, '.ignore'), 'w') as f:
            f.write('wapa-box trash: Jellyfin leaves this folder out.\n')
    return trash


def in_trash(parts):
    return TRASH in parts[:-1] if parts else False


# ---------- Jellyfin ----------

def rescan(paths):
    """Asks Jellyfin to rescan each library one of the paths is in, or holds; their names."""
    hit = {}
    for lid, name, locs in libraries():
        for loc in locs:
            real = os.path.realpath(loc)
            if lid and any(within(p, real) or within(real, p) for p in paths):
                hit[lid] = name
    for lid in hit:
        jellyfin('POST', '/Items/%s/Refresh?Recursive=true&MetadataRefreshMode=Default&ImageRefreshMode=Default'
                 '&ReplaceAllMetadata=false&ReplaceAllImages=false' % lid, timeout=3)
    return sorted(set(hit.values()))


def rescan_note(names):
    return ' (rescanning %s)' % ', '.join(names) if names else ''


# ---------- Actions ----------

def entry_of(e):
    st = e.stat(follow_symlinks=False)
    kind = 'dir' if stat.S_ISDIR(st.st_mode) else 'file' if stat.S_ISREG(st.st_mode) else 'link' if stat.S_ISLNK(st.st_mode) else 'other'
    out = {'name': e.name, 'type': kind, 'modified': int(st.st_mtime)}
    if kind == 'file':
        out['size'] = st.st_size
    if kind == 'link':
        try:
            t = os.stat(e.path)
            out['to'] = 'dir' if stat.S_ISDIR(t.st_mode) else 'file'
            if out['to'] == 'file':
                out['size'] = t.st_size
        except OSError:
            out['to'] = 'broken'
    if kind == 'dir' and e.name == TRASH:
        out['type'] = 'trash'
    try:
        e.name.encode('utf-8')
    except UnicodeEncodeError:
        out['odd'] = True   # not UTF-8 on disk: shown, but can't be named back from the page
    return out


def natural(name):
    return [(0, int(t), '') if t.isdigit() else (1, 0, t) for t in re.split(r'(\d+)', name.casefold()) if t]


ORDER = {'trash': 0, 'dir': 1, 'link': 2, 'file': 2, 'other': 2}


def do_roots(q, who):
    return 200, {'roots': [{'id': r['id'], 'name': r['name'], 'path': r['path'], 'kind': r['kind']} for r in roots()]}


def do_list(q, who):
    root = root_of(q.get('root'))
    real, parts = follow(root, q.get('path', ''))
    if not os.path.isdir(real):
        raise Refuse(400, 'That is not a folder.')
    try:
        offset = int(q.get('offset') or 0)
        limit = int(q.get('limit') or PAGE)
    except ValueError:
        raise Refuse(400, 'Bad page.')
    offset, limit = max(0, offset), min(max(1, limit), PAGE_MAX)
    entries = []
    trash_here = bool(parts) and parts[-1] == TRASH
    try:
        with os.scandir(real) as it:
            for e in it:
                if e.name.startswith(PART) or (trash_here and e.name == '.ignore'):
                    continue
                try:
                    entries.append(entry_of(e))
                except OSError:
                    continue
    except PermissionError:
        raise Refuse(403, 'That folder cannot be read.')
    entries.sort(key=lambda x: (ORDER[x['type']] if not (x['type'] == 'link' and x.get('to') == 'dir') else 1, natural(x['name'])))
    vfs = os.statvfs(real)
    return 200, {'root': root['id'], 'path': '/'.join(parts), 'total': len(entries), 'offset': offset,
                 'entries': entries[offset:offset + limit], 'inTrash': TRASH in parts, 'trashFolder': trash_here,
                 'free': vfs.f_bavail * vfs.f_frsize, 'size': vfs.f_blocks * vfs.f_frsize}


def do_mkdir(q, who):
    root = root_of(q.get('root'))
    folder, parts = follow(root, q.get('path', ''))
    name = q.get('name', '')
    why = name_ok(name)
    if why:
        raise Refuse(400, why)
    if not os.path.isdir(folder):
        raise Refuse(400, 'That is not a folder.')
    target = os.path.join(folder, name)
    lock()
    if os.path.lexists(target):
        raise Refuse(409, 'There is something by that name there already.')
    os.mkdir(target, 0o775)
    fit(target, os.stat(folder), True)
    tools_log(who[1], who[0], 'new folder', shown(root, target), 'ok')
    return 200, {'done': True}


def do_rename(q, who):
    root = root_of(q.get('root'))
    path, parts = item(root, q.get('path', ''))
    name = q.get('name', '')
    why = name_ok(name)
    if why:
        raise Refuse(400, why)
    if name == parts[-1]:
        return 200, {'done': True}
    target = os.path.join(os.path.dirname(path), name)
    lock()
    # A change of letter case only is fine on a drive that ignores case (the same file).
    if os.path.lexists(target) and not os.path.samefile(path, target):
        raise Refuse(409, 'There is something by that name there already.')
    os.rename(path, target)
    names = rescan([path, target])
    tools_log(who[1], who[0], 'rename', '%s -> %s' % (shown(root, path), name), 'ok' + rescan_note(names))
    return 200, {'done': True, 'rescan': names}


def do_move(q, who):
    root = root_of(q.get('root'))
    path, parts = item(root, q.get('path', ''))
    to_root = root_of(q.get('toRoot') or root['id'])
    folder, to_parts = follow(to_root, q.get('to', ''))
    if not os.path.isdir(folder):
        raise Refuse(400, 'Move it into a folder.')
    name = parts[-1]
    target = os.path.join(folder, name)
    is_dir = os.path.isdir(path) and not os.path.islink(path)
    if is_dir and within(folder, os.path.realpath(path)):
        raise Refuse(400, 'A folder cannot go inside itself.')
    if os.path.dirname(path) == folder:
        return 200, {'done': True}
    what = '%s -> %s' % (shown(root, path), shown(to_root, folder))
    if os.lstat(path).st_dev != os.stat(folder).st_dev:
        # Another drive: a copy, then the original goes, in the background.
        if os.path.lexists(target):
            raise Refuse(409, 'There is something by that name there already.')
        return 202, start_job(who, 'move', what, {'kind': 'move', 'src': path, 'dst': target})
    lock()
    if os.path.lexists(target):
        raise Refuse(409, 'There is something by that name there already.')
    os.rename(path, target)
    names = rescan([path, target])
    tools_log(who[1], who[0], 'move', what, 'ok' + rescan_note(names))
    return 200, {'done': True, 'rescan': names}


def do_delete(q, who):
    root = root_of(q.get('root'))
    path, parts = item(root, q.get('path', ''))
    if in_trash(parts):
        return 202, start_job(who, 'delete forever', shown(root, path), {'kind': 'purge', 'paths': [path]})
    lock()
    trash = trash_for(root, path)
    target = os.path.join(trash, free_name(trash, parts[-1]))
    os.rename(path, target)
    names = rescan([path])
    tools_log(who[1], who[0], 'delete', shown(root, path), 'ok: in %s%s' % (shown(root, trash), rescan_note(names)))
    return 200, {'done': True, 'trash': os.path.relpath(trash, root['path']), 'rescan': names}


def do_empty_trash(q, who):
    root = root_of(q.get('root'))
    rel = q.get('path') or TRASH
    real, parts = follow(root, rel)
    if parts[-1:] != [TRASH] or not os.path.isdir(real) or os.path.islink(os.path.join(root['path'], *parts)):
        raise Refuse(400, 'That is not a trash folder.')
    inside = [os.path.join(real, n) for n in os.listdir(real) if n != '.ignore']
    if not inside:
        return 200, {'done': True, 'empty': True}
    return 202, start_job(who, 'empty trash', shown(root, real), {'kind': 'purge', 'paths': inside})


def body_pieces(length):
    left = length
    src = sys.stdin.buffer
    while left > 0:
        block = src.read(min(left, 1024 * 1024))
        if not block:
            raise Refuse(400, 'The piece came in short.')
        left -= len(block)
        yield block


def do_upload(q, who, length):
    root = root_of(q.get('root'))
    folder, parts = follow(root, q.get('path', ''))
    if not os.path.isdir(folder):
        raise Refuse(400, 'Upload into a folder.')
    name = q.get('name', '')
    why = name_ok(name)
    if why:
        raise Refuse(400, why)
    uid = q.get('id', '')
    if not re.fullmatch(r'[0-9a-f]{16,64}', uid):
        raise Refuse(400, 'Bad upload id.')
    try:
        offset, size = int(q.get('offset', '')), int(q.get('size', ''))
    except ValueError:
        raise Refuse(400, 'Bad offset or size.')
    if offset < 0 or size < 0 or size > 1 << 44:
        raise Refuse(400, 'Bad offset or size.')
    if length > PIECE_MAX:
        raise Refuse(413, 'Pieces are 8 MB at most.')
    if offset + length > size:
        raise Refuse(400, 'That piece goes past the end of the file.')
    target = os.path.join(folder, name)
    part = os.path.join(folder, PART + uid)
    if not os.path.exists(part):
        if offset:
            raise Refuse(404, 'That upload is not there any more. Start it again.')
        if os.path.lexists(target):
            raise Refuse(409, 'There is something by that name there already.')
        vfs = os.statvfs(folder)
        if size + 64 * 1024 * 1024 > vfs.f_bavail * vfs.f_frsize:
            raise Refuse(507, 'There is not enough free space on that drive.')
        # Pieces left behind by uploads that stopped a day ago go.
        for n in os.listdir(folder):
            p = os.path.join(folder, n)
            if n.startswith(PART) and time.time() - os.lstat(p).st_mtime > 86400:
                try:
                    os.unlink(p)
                except OSError:
                    pass
        os.close(os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600))
    if os.path.islink(part) or not os.path.isfile(part):
        raise Refuse(409, 'That upload is not a plain file.')
    have = os.path.getsize(part)
    if offset != have:
        raise Refuse(409, 'The upload is at another place.', have=have)
    fd = os.open(part, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW)
    try:
        for block in body_pieces(length):
            os.write(fd, block)
    except Refuse:
        os.ftruncate(fd, have)
        raise
    finally:
        os.close(fd)
    have += length
    if have < size:
        return 200, {'have': have}
    lock(10)
    if os.path.lexists(target):
        os.unlink(part)
        tools_log(who[1], who[0], 'upload', shown(root, target), 'refused: there is something by that name')
        raise Refuse(409, 'There is something by that name there already.')
    os.rename(part, target)
    fit(target, os.stat(folder), False)
    names = rescan([target])
    tools_log(who[1], who[0], 'upload', shown(root, target), 'ok: %d bytes%s' % (size, rescan_note(names)))
    return 200, {'have': have, 'done': True, 'rescan': names}


def do_upload_cancel(q, who):
    root = root_of(q.get('root'))
    folder, parts = follow(root, q.get('path', ''))
    uid = q.get('id', '')
    if not re.fullmatch(r'[0-9a-f]{16,64}', uid):
        raise Refuse(400, 'Bad upload id.')
    part = os.path.join(folder, PART + uid)
    if os.path.lexists(part):
        os.unlink(part)
    return 200, {'done': True}


def do_ticket(q, who):
    root = root_of(q.get('root'))
    real, parts = follow(root, q.get('path', ''))
    if not os.path.isfile(real):
        raise Refuse(400, 'Only files can be downloaded.')
    st = os.stat(real)
    if not st.st_mode & stat.S_IROTH:
        raise Refuse(403, "The web server can't read this file: its permissions keep everyone but its owner and group out.")
    tickets = private_dir('tickets')
    for n in os.listdir(tickets):   # old ones go
        try:
            if time.time() - os.path.getmtime(os.path.join(tickets, n)) > TICKET_FOR:
                os.unlink(os.path.join(tickets, n))
        except OSError:
            pass
    token = secrets.token_hex(16)
    with open(os.path.join(tickets, token), 'w') as f:
        json.dump({'root': root['id'], 'path': real, 'until': time.time() + TICKET_FOR}, f)
    tools_log(who[1], who[0], 'download', shown(root, real), 'ok')
    return 200, {'url': '/status/files-get/%s/%s' % (token, urllib.parse.quote(os.path.basename(real), safe=''))}


def get_file(token):
    """nginx sends the file itself (X-Accel-Redirect to /_wapa_files/, which only reaches the
    roots), so big videos come with Range and at the disk's speed."""
    if not re.fullmatch(r'[0-9a-f]{32}', token):
        raise Refuse(404, 'That download link is not good.')
    try:
        with open(os.path.join(RUN, 'tickets', token)) as f:
            t = json.load(f)
    except (OSError, ValueError):
        raise Refuse(404, 'That download link is not good (any more).')
    if t.get('until', 0) < time.time():
        raise Refuse(404, 'That download link is too old. Download it again from the page.')
    root = root_of(t.get('root'))
    real = t.get('path', '')
    if os.path.realpath(real) != real or not within(real, root['path']) or not os.path.isfile(real):
        raise Refuse(404, 'That file is not there any more.')
    links = os.path.join(RUN, 'roots')
    os.makedirs(links, mode=0o755, exist_ok=True)
    os.chmod(links, 0o755)
    link = os.path.join(links, root['id'])
    if os.path.realpath(link) != root['path']:
        tmp = link + '.new'
        if os.path.lexists(tmp):
            os.unlink(tmp)
        os.symlink(root['path'], tmp)
        os.replace(tmp, link)
    rel = os.path.relpath(real, root['path'])
    name = os.path.basename(real)
    ascii_name = re.sub(r'[^A-Za-z0-9 ._()-]', '_', name)
    ext = os.path.splitext(name)[1].lower()
    kind = VIDEO.get(ext) or mimetypes.guess_type(name)[0] or 'application/octet-stream'
    reply(200, None, (('X-Accel-Redirect', '/_wapa_files/%s/%s' % (root['id'], urllib.parse.quote(rel))),
                      ('Content-Type', kind),
                      ('Content-Disposition', 'attachment; filename="%s"; filename*=UTF-8\'\'%s' % (ascii_name, urllib.parse.quote(name, safe='')))))


# ---------- The long ones, as wapa-box-admin-job ----------

def say(text):
    print(text, flush=True)


def copy_over(src, dst):
    """src to dst on another drive, keeping owner, group, permissions and times."""
    def one(s, d):
        say('Copying %s (%d bytes)' % (s, os.lstat(s).st_size))
        shutil.copy2(s, d, follow_symlinks=False)
    if os.path.isdir(src) and not os.path.islink(src):
        shutil.copytree(src, dst, symlinks=True, copy_function=one)
    else:
        one(src, dst)

    def keep(s, d):
        st = os.lstat(s)
        os.lchown(d, st.st_uid, st.st_gid)
        if not stat.S_ISLNK(st.st_mode):
            os.chmod(d, stat.S_IMODE(st.st_mode))
    for top, dirs, files in os.walk(src):
        for n in dirs + files:
            s = os.path.join(top, n)
            keep(s, os.path.join(dst, os.path.relpath(s, src)))
    keep(src, dst)


def purge(path):
    say('Deleting %s' % path)
    if os.path.isdir(path) and not os.path.islink(path):
        shutil.rmtree(path)
    else:
        os.unlink(path)


def run_job(jid):
    if not re.fullmatch(r'[0-9]{10,}-[0-9]{1,12}', jid):
        print('Bad job.', file=sys.stderr)
        return 2
    path = os.path.join(RUN, 'jobs', jid + '.json')
    try:
        with open(path) as f:
            job = json.load(f)
    except (OSError, ValueError):
        print('No such job.', file=sys.stderr)
        return 1
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
    fd = os.open(ADMIN_LOCK, os.O_WRONLY | os.O_CREAT, 0o644)
    until = time.time() + 30
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if time.time() > until:
                print('Another server tool action is running.', file=sys.stderr)
                return 1
            time.sleep(0.2)
    try:
        with open(JOB) as f:
            if json.load(f).get('id') != jid:
                print('This job was replaced.', file=sys.stderr)
                return 1
    except (OSError, ValueError):
        return 1
    os.makedirs(STATE, exist_ok=True)
    out = open(JOB_LOG, 'w')
    os.chmod(JOB_LOG, 0o644)
    os.dup2(out.fileno(), 1)
    os.dup2(out.fileno(), 2)
    sys.stdout = os.fdopen(1, 'w', buffering=1)
    job_write(job, 'running')
    work = job['work']
    say('==== %s  %s %s (by %s)' % (now_iso(), job['action'], job.get('target') or '', job['user']))
    ok, detail, touched, tmp = False, '', [], None
    try:
        if work['kind'] == 'move':
            src, dst = work['src'], work['dst']
            if os.path.lexists(dst):
                raise OSError(errno.EEXIST, 'There is something by that name there already')
            tmp = os.path.join(os.path.dirname(dst), PART + 'move-' + jid.replace('-', ''))
            copy_over(src, tmp)
            os.rename(tmp, dst)
            say('Copied; removing the original')
            purge(src)
            touched = [src, dst]
            ok, detail = True, 'Moved %s' % os.path.basename(dst)
        elif work['kind'] == 'purge':
            for p in work['paths']:
                if os.path.lexists(p):
                    purge(p)
            n = len(work['paths'])
            ok, detail = True, 'Deleted %d item%s for good' % (n, '' if n == 1 else 's')
    except OSError as e:
        detail = 'Stopped: %s' % (e.strerror or e)
        if work['kind'] == 'move' and tmp and os.path.lexists(tmp):
            say('Removing the part copied so far')
            try:
                purge(tmp)
            except OSError:
                pass
    names = rescan(touched) if touched else []
    say('\n%s\n==== Finished at %s' % (detail, now_iso()))
    job_write(job, 'done' if ok else 'failed', detail)
    tools_log(job['user'], job['uid'], job['action'], job.get('target'), ('ok: ' if ok else 'failed: ') + detail + rescan_note(names))
    return 0 if ok else 1


# ---------- The request ----------

ROUTES = {('GET', 'roots'): do_roots, ('GET', 'list'): do_list, ('POST', 'ticket'): do_ticket,
          ('POST', 'mkdir'): do_mkdir, ('POST', 'rename'): do_rename, ('POST', 'move'): do_move,
          ('POST', 'delete'): do_delete, ('POST', 'empty-trash'): do_empty_trash,
          ('POST', 'upload-cancel'): do_upload_cancel}


def query(qs):
    try:
        pairs = urllib.parse.parse_qsl(qs, keep_blank_values=True, errors='strict')
    except (UnicodeDecodeError, ValueError):
        raise Refuse(400, 'Bad request.')
    q = {}
    for k, v in pairs:
        if k in q:
            raise Refuse(400, 'Bad request.')
        q[k] = v
    return q


def serve(method, target, uid, user, length):
    path, _, qs = target.partition('?')
    try:
        length = int(length or 0)
    except ValueError:
        length = 0
    os.umask(0o002)
    try:
        m = re.fullmatch(r'/files-get/([0-9a-f]{32})', path)
        if m and method in ('GET', 'HEAD'):
            return get_file(m.group(1))
        if not UID_RE.fullmatch(uid or ''):
            raise Refuse(403, 'The server tools are for admins with two-factor on.')
        who = (uid, user if USER_RE.fullmatch(user or '') else 'unknown')
        action = path[len('/tools/files/'):] if path.startswith('/tools/files/') else ''
        if (method, action) == ('POST', 'upload'):
            status, body = do_upload(query(qs), who, length)
        elif (method, action) in ROUTES:
            status, body = ROUTES[(method, action)](query(qs), who)
        else:
            raise Refuse(404, 'Unknown request.')
        reply(status, body)
    except Refuse as e:
        reply(e.status, dict({'error': e.message}, **e.more))
    except OSError as e:
        reply(409 if e.errno in (errno.EEXIST, errno.ENOTEMPTY, errno.EBUSY, errno.EXDEV) else 500,
              {'error': "That didn't work: %s." % (e.strerror or 'an error on the server')})


if __name__ == '__main__':
    if sys.argv[1:2] == ['job']:
        sys.exit(run_job(sys.argv[2] if len(sys.argv) > 2 else ''))
    a = sys.argv[1:] + [''] * 5
    serve(a[0], a[1], a[2], a[3], a[4])
