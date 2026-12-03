#!/usr/bin/env python3
"""wapa-box's USB installer: the page's server, on 127.0.0.1:8090 (Python's standard library only).

    installer.py               the installer (as root, on the USB stick's live system)
    installer.py --firstboot   the first-boot progress page (installer/firstboot.sh starts it)
    WAPA_FAKE=1 installer.py   pretend: made-up disks and Wi-Fi, an install that only waits
                               (the preview and the browser tests)

The page (installer/web/) uses wapa-box's own look and scripts (web/css, web/js). What it asks:
Wi-Fi, the disk, your name, the server's name, the time zone, one password (and a second, for the
Linux login, if wanted), what wapa-box is for, the accounts the extras use (AniDB, OpenSubtitles,
Proton VPN's file; each can be left empty), and whether it's used away from home (then a domain on
Cloudflare and a token, checked with Cloudflare before going on). Then installer/arch-install.sh erases the disk,
installs Arch and wapa-box, and leaves the answers for first boot (installer/firstboot.sh), which
sets everything up with that one password: the Linux account, Jellyfin's admin (Jellyseerr signs
in with it), Shoko, and the Downloads page.

Moving from another wapa-box: a settings backup (backup.sh's wapa-box-settings-*.tar.zst) on a USB
stick can be restored. Then the name is one of the old box's Jellyfin admins and the password is
that admin's old password, checked against the backup; first boot restores the backup before the
setup steps.
"""

import hashlib
import hmac
import shutil
import sqlite3

import json
import os
import urllib.error
import urllib.parse
import urllib.request
import re
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
WEB = HERE / 'web'
SHARED = REPO / 'web'
FAKE = os.environ.get('WAPA_FAKE') == '1'
PORT = int(os.environ.get('WAPA_INSTALLER_PORT', '8090'))
WIFI = os.environ.get('WAPA_WIFI_BIN', str(REPO / 'wifi.sh'))
ARCH_INSTALL = os.environ.get('WAPA_ARCH_INSTALL', str(HERE / 'arch-install.sh'))
FB_RUN = Path(os.environ.get('WAPA_FIRSTBOOT_RUN', '/run/wapa-box-firstboot'))
FB_LOG = Path(os.environ.get('WAPA_FIRSTBOOT_LOG', '/var/log/wapa-box-firstboot.log'))
LOG = Path(os.environ.get('WAPA_INSTALL_LOG', '/tmp/wapa-box-install.log'))
CONF = Path(os.environ.get('WAPA_CONF', '/etc/wapa-box.conf'))

NAME_RE = re.compile(r'^[a-z_][a-z0-9_-]{0,31}$')
HOST_RE = re.compile(r'^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$')
TZ_RE = re.compile(r'^[A-Za-z0-9_+-]+(/[A-Za-z0-9_+-]+){0,2}$')
CTRL_RE = re.compile(r'[\x00-\x1f\x7f]')
# What the page can switch (setup-tui.sh's picks), and what this kind of box always has. Games and
# Minecraft start off on the page; Minecraft needs Mojang's EULA accepted.
CHOICES = ('seerr', 'transmission', 'shoko', 'games', 'minecraft')
ALWAYS = ('headless', 'lockdown', 'firewall', 'kiosk')
MIN_PW = 12
ACCOUNT_RE = re.compile(r'^[A-Za-z0-9_.@+-]{1,64}$')
LABEL = r'[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
DOMAIN_RE = re.compile(rf'^{LABEL}(\.{LABEL})+$')
TOKEN_RE = re.compile(r'^[A-Za-z0-9_-]{20,100}$')
EMAIL_RE = re.compile(r'^[^@\s]{1,64}@[^@\s]+\.[^@\s]+$')
CF_API = os.environ.get('WAPA_CF_API', 'https://api.cloudflare.com/client/v4').rstrip('/')
VPN_CHECK = os.environ.get('WAPA_VPN_CHECK', str(REPO / 'vpn.py'))
STEPS = 6
BACKUP_NAME_RE = re.compile(r'^wapa-box-settings-[0-9]{8}-[0-9]{6}\.tar\.zst$')
BACKUP_MAX = 2 * 1024**3
BACKUP_COPIES = Path(os.environ.get('WAPA_BACKUP_COPIES', '/tmp/wapa-backups'))
RESERVED = {'root', 'bin', 'daemon', 'mail', 'ftp', 'http', 'nobody', 'dbus', 'systemd-network', 'jellyfin',
            'wapa-tv', 'greeter', 'shoko', 'transmission', 'nginx'}


def password_problem(pw):
    """What's wrong with the one password, or ''. It guards everything, so it's long."""
    if not isinstance(pw, str) or len(pw) < MIN_PW:
        return f'The password must be at least {MIN_PW} characters.'
    if len(pw) > 128:
        return 'The password can be at most 128 characters.'
    if CTRL_RE.search(pw):
        return "The password can't have line breaks or control characters."
    if len(set(pw)) < 5:
        return 'That password repeats itself too much.'
    return ''


def check_answers(a, disks, zones):
    """The page's answers, checked. Returns (clean answers, '') or (None, what's wrong)."""
    if not isinstance(a, dict):
        return None, 'Nothing was sent.'
    disk = a.get('disk')
    if disk not in {d['path'] for d in disks}:
        return None, 'Pick the disk to install on.'
    if a.get('confirm') != 'erase':
        return None, 'Confirm that everything on the disk is erased.'
    restore = a.get('restore') or ''
    backup = None
    if restore:
        backup = BACKUPS.get(restore) if isinstance(restore, str) else None
        if not backup:
            return None, 'That backup is gone. Look on the USB sticks again.'
    admin = a.get('admin', '')
    if backup:
        # One of the old box's Jellyfin admins; the Linux account gets the same name in lowercase.
        if not isinstance(admin, str) or admin not in backup['admins']:
            return None, "Pick which of the old box's accounts you sign in with."
        user = admin.lower()
        if not NAME_RE.match(user) or user in RESERVED:
            return None, f'{admin} can\'t be a login on this server: pick another of the old box\'s accounts.'
    else:
        if not isinstance(admin, str) or not NAME_RE.match(admin) or admin in RESERVED:
            return None, 'Your name for signing in: lowercase letters and digits, starting with a letter (like "sam").'
        user = admin
    host = a.get('hostname', '')
    if not isinstance(host, str) or not HOST_RE.match(host):
        return None, "The server's name: letters, digits and dashes (like wapa-box)."
    tz = a.get('tz', '')
    if not isinstance(tz, str) or not TZ_RE.match(tz) or tz not in zones:
        return None, 'Pick your time zone.'
    pw = a.get('password', '')
    os_pw = a.get('osPassword') or ''
    if backup:
        # The old password, as it was: it has to be the one in the backup, strong or not.
        if not isinstance(pw, str) or not pw or len(pw) > 128 or CTRL_RE.search(pw) or not jf_password_is(pw, backup['admins'][admin]):
            return None, f"That isn't {admin}'s password on the old box."
        if len(pw) < 8 and not os_pw:
            return None, ('That password is too short for the server\'s own login (8 characters at least): '
                          'tick "Use a second password" and choose one for it.')
    else:
        problem = password_problem(pw)
        if problem:
            return None, problem
    if os_pw:
        problem = password_problem(os_pw)
        if problem:
            return None, 'The second password: ' + problem[0].lower() + problem[1:]
    picks = a.get('picks', [])
    if not isinstance(picks, list) or any(p not in CHOICES for p in picks):
        return None, "That isn't one of the choices."
    eula = a.get('mcEula') is True
    if 'minecraft' in picks and not eula:
        return None, "Minecraft needs Mojang's EULA accepted (minecraft.net/eula)."
    c = {'mcEula': eula and 'minecraft' in picks, 'disk': disk, 'admin': admin, 'user': user, 'hostname': host, 'tz': tz, 'password': pw, 'osPassword': os_pw,
         'picks': [p for p in CHOICES if p in picks],
         'restore': backup['path'] if backup else '', 'restoreName': backup['name'] if backup else ''}
    # The extras' accounts: each one may be left out.
    for user_key, pw_key, what, needs in (('anidbUser', 'anidbPassword', 'AniDB', 'shoko'), ('subsUser', 'subsPassword', 'OpenSubtitles.com', None)):
        user, apw = a.get(user_key) or '', a.get(pw_key) or ''
        if needs and needs not in c['picks']:
            user = apw = ''
        if not isinstance(user, str) or not isinstance(apw, str):
            return None, f'The {what} account is garbled.'
        if user and not ACCOUNT_RE.match(user):
            return None, f'The {what} username: letters, digits and . _ - @ (no spaces).'
        if user and not apw:
            return None, f'Type the {what} password too, or leave its username empty.'
        if len(apw) > 128 or CTRL_RE.search(apw):
            return None, f"The {what} password can't have line breaks."
        c[user_key], c[pw_key] = user, (apw if user else '')
    vpn = a.get('vpnConf') or ''
    if 'transmission' not in c['picks']:
        vpn = ''
    if vpn:
        problem = vpn_problem(vpn)
        if problem:
            return None, problem
    c['vpnConf'] = vpn
    out = a.get('outside') or None
    c['outside'] = None
    if out:
        if not isinstance(out, dict):
            return None, 'The away-from-home answers are garbled.'
        domain = str(out.get('domain') or '').strip().lower()
        name = str(out.get('name') or '').strip().lower()
        token = str(out.get('token') or '').strip()
        email = str(out.get('email') or '').strip()
        if not DOMAIN_RE.match(domain):
            return None, 'Your domain: like example.com, without https:// or www.'
        if name != domain and not (name.endswith('.' + domain) and re.match(rf'^{LABEL}$', name[:-len(domain) - 1])):
            return None, f"wapa-box's address: {domain}, or one word in front of it (like wapa.{domain})."
        if not TOKEN_RE.match(token):
            return None, "That doesn't look like a Cloudflare API token (about 40 letters and digits)."
        if email and not EMAIL_RE.match(email):
            return None, 'The email address looks wrong (or leave it empty).'
        c['outside'] = {'domain': domain, 'name': name, 'token': token, 'email': email}
    return c, ''


def vpn_problem(text):
    """What's wrong with Proton VPN's WireGuard file, or ''."""
    if not isinstance(text, str) or len(text) > 16384:
        return "That VPN file is too big: it's the small .conf file from Proton (WireGuard)."
    if '[Interface]' not in text or '[Peer]' not in text or 'PrivateKey' not in text:
        return "That isn't a WireGuard .conf file. Download it from account.protonvpn.com → Downloads → WireGuard."
    if FAKE or not Path(VPN_CHECK).is_file():
        return ''
    with tempfile.NamedTemporaryFile('w', suffix='.conf', delete=False) as f:
        f.write(text)
    try:
        rc, _, err = run([sys.executable, '-I', VPN_CHECK, 'check', f.name], timeout=20)
    finally:
        os.unlink(f.name)
    return '' if rc == 0 else (err.strip().splitlines() or ["That VPN file didn't pass the check."])[-1]


def cloudflare_check(domain, token):
    """Asks Cloudflare whether the token works and may see the domain. Returns '' or what's wrong."""
    if not DOMAIN_RE.match(domain or ''):
        return 'Your domain: like example.com, without https:// or www.'
    if not TOKEN_RE.match(token or ''):
        return "That doesn't look like a Cloudflare API token (about 40 letters and digits)."
    if FAKE:
        return 'Cloudflare says that token is wrong or expired.' if 'bad' in token.lower() else ''

    def get(path):
        req = urllib.request.Request(CF_API + path, headers={'Authorization': 'Bearer ' + token, 'User-Agent': 'wapa-box-installer'})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return json.loads(r.read() or b'{}')
        except urllib.error.HTTPError as e:
            try:
                return json.loads(e.read() or b'{}')
            except ValueError:
                return {'success': False}
    try:
        v = get('/user/tokens/verify')
        if not v.get('success') or (v.get('result') or {}).get('status') != 'active':
            return 'Cloudflare says that token is wrong or expired. Check it, or make a new one.'
        z = get('/zones?' + urllib.parse.urlencode({'name': domain}))
        zone = next((x for x in z.get('result') or [] if x.get('name') == domain), None)
        if not zone:
            return f"That token can't see {domain}. Make the token with Zone Resources set to {domain}, or check the domain is on this Cloudflare account."
        r = get(f"/zones/{zone['id']}/dns_records?per_page=1")
        if not r.get('success'):
            return f"That token can't read {domain}'s DNS. Make it from the \"Edit zone DNS\" template."
    except (OSError, ValueError) as e:
        return f"Couldn't reach Cloudflare ({e}). Check the internet."
    return ''


def answers_text(c):
    """The first-boot answers (setup-tui.sh --unattended): its saved keys, and the one password."""
    extra = []
    if c.get('vpnConf'):
        extra.append('vpn')
    if c.get('outside'):
        extra += ['https', 'ddns']
    picks = ' '.join(c['picks'] + extra + list(ALWAYS))
    out = c.get('outside') or {}
    lines = {
        'PICKS': picks, 'SERVER_NAME': c['hostname'], 'ADMIN': c['admin'], 'EMAIL': '',
        'MOVIES': '/srv/media/movies', 'SHOWS': '/srv/media/shows', 'ANIME': '/srv/media/anime',
        'DOWNLOADS': '/srv/downloads', 'TR_ACCESS': '1', 'PORT': '8080',
        'SHOKO_USER': c['admin'] if 'shoko' in c['picks'] else '',
        'MC_EULA': '1' if c.get('mcEula') else '2',
        'ANIDB_USER': c.get('anidbUser', ''), 'OS_USER': c.get('subsUser', ''),
        'DOMAIN': out.get('domain', ''), 'HTTPS_NAME': out.get('name', ''), 'LE_EMAIL': out.get('email', ''),
        'ADMIN_PW': c['password'], 'SHOKO_PW': c['password'] if 'shoko' in c['picks'] else '',
        'ANIDB_PW': c.get('anidbPassword', ''), 'OS_PW': c.get('subsPassword', ''), 'CF_TOKEN': out.get('token', ''),
        'RESTORE': c.get('restoreName', ''),
    }
    # VPN_FILE is added at first boot (installer/firstboot.sh), where the file is.
    return ''.join(f'{k}={v}\n' for k, v in lines.items())


# ---------- What the machine has ----------

def run(cmd, data=None, timeout=60):
    try:
        p = subprocess.run(cmd, input=data, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout, p.stderr
    except (OSError, subprocess.TimeoutExpired) as e:
        return 1, '', str(e)


def boot_disk():
    """The USB stick this runs from (never offered)."""
    rc, src, _ = run(['findmnt', '-no', 'SOURCE', '/run/archiso/bootmnt'])
    src = src.strip()
    if rc or not src:
        return ''
    rc, parent, _ = run(['lsblk', '-no', 'PKNAME', src])
    parent = parent.strip().splitlines()
    return '/dev/' + parent[0] if parent and parent[0] else src


def human(n):
    for unit in ('B', 'KB', 'MB', 'GB', 'TB'):
        if n < 1000 or unit == 'TB':
            return f'{n:.0f} {unit}' if unit in ('B', 'KB') else f'{n:.1f} {unit}'.replace('.0 ', ' ')
        n /= 1000
    return ''


def disks():
    if FAKE:
        return [{'path': '/dev/nvme0n1', 'size': human(1024e9), 'bytes': 1024 * 10**9, 'model': 'Internal SSD', 'kind': 'nvme', 'parts': 'Windows, 4 partitions'},
                {'path': '/dev/sda', 'size': human(64e9), 'bytes': 64 * 10**9, 'model': 'microSD card', 'kind': 'mmc', 'parts': 'empty'}]
    rc, out, _ = run(['lsblk', '-J', '-b', '-o', 'NAME,PATH,SIZE,TYPE,TRAN,RM,MODEL,FSTYPE,LABEL'])
    if rc:
        return []
    skip = boot_disk()
    found = []
    for d in json.loads(out).get('blockdevices', []):
        if d.get('type') != 'disk' or d.get('path') == skip or re.match(r'^(loop|zram|sr)', d.get('name', '')):
            continue
        size = int(d.get('size') or 0)
        if size < 16 * 10**9:   # too small for wapa-box
            continue
        kids = d.get('children') or []
        labels = [k.get('label') or k.get('fstype') for k in kids if k.get('label') or k.get('fstype')]
        windows = any(k.get('fstype') == 'ntfs' for k in kids)
        parts = ('Windows, ' if windows else '') + (f'{len(kids)} partition{"s" if len(kids) != 1 else ""}' if kids else 'empty')
        found.append({'path': d['path'], 'size': human(size), 'bytes': size, 'model': (d.get('model') or '').strip() or 'Disk',
                      'kind': d.get('tran') or ('nvme' if 'nvme' in d['name'] else ''), 'parts': parts, 'labels': labels[:4]})
    # The biggest internal disk first: that's the one picked to start with.
    found.sort(key=lambda x: (x['kind'] == 'usb', -x['bytes']))
    return found


def zones():
    if FAKE:
        return ['UTC', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'Europe/London', 'Europe/Berlin', 'Asia/Tokyo', 'Australia/Sydney']
    rc, out, _ = run(['timedatectl', 'list-timezones'])
    return [z for z in out.split() if TZ_RE.match(z)] if not rc else ['UTC']


FAKE_WIFI = {'installed': True, 'running': True, 'device': 'wlan0', 'radio': True, 'wired': False, 'current': None, 'saved': [],
             'networks': [{'ssid': 'Home-5G', 'signal': 82, 'secure': True, 'inUse': False, 'saved': False},
                          {'ssid': 'Neighbours', 'signal': 40, 'secure': True, 'inUse': False, 'saved': False},
                          {'ssid': 'Café Libre', 'signal': 25, 'secure': False, 'inUse': False, 'saved': False}]}


def wifi(*args, password=None):
    if FAKE:
        if args[0] == 'join':
            ssid = bytes.fromhex(args[1]).decode('utf-8', 'replace')
            if password == 'wrongpassword':
                return 1, {'error': f"Couldn't join {ssid}. Check the password."}
            for n in FAKE_WIFI['networks']:
                n['inUse'] = n['ssid'] == ssid
            FAKE_WIFI['current'] = next(n for n in FAKE_WIFI['networks'] if n['inUse'])
            return 0, {'ok': True}
        return 0, json.loads(json.dumps(FAKE_WIFI))
    rc, out, err = run(['bash', WIFI, *args], data=(password or '') + '\n', timeout=90)
    if args[0] in ('status', 'scan'):
        try:
            return rc, json.loads(out)
        except ValueError:
            return 1, {'error': err.strip() or "The Wi-Fi didn't answer."}
    return rc, ({'ok': True} if rc == 0 else {'error': err.strip() or "That didn't work."})


def online():
    if FAKE:
        return bool(FAKE_WIFI['current'])
    rc, out, _ = run(['nmcli', '-t', 'networking', 'connectivity', 'check'], timeout=15)
    return out.strip() == 'full'


FAKE_CONF = '''[Interface]
PrivateKey = fake
Address = 10.2.0.2/32
DNS = 10.2.0.1

[Peer]
PublicKey = fake
AllowedIPs = 0.0.0.0/0
Endpoint = 192.0.2.1:51820
'''
FS_OK = ('vfat', 'exfat', 'ntfs', 'ntfs3', 'ext4', 'ext3', 'ext2', 'btrfs', 'f2fs')


def on_stick(dev, mounted, fn, write=False):
    """Runs fn(folder) with a USB stick's partition mounted (read-only unless write), then lets it go."""
    if mounted:
        return fn(mounted)
    mnt = tempfile.mkdtemp(prefix='wapa-usb-')
    try:
        opts = ('rw' if write else 'ro') + ',nosuid,nodev,noexec'
        if run(['mount', '-o', opts, dev, mnt], timeout=30)[0] != 0:
            return None
        try:
            return fn(mnt)
        finally:
            run(['sync'], timeout=60)
            run(['umount', mnt], timeout=30)
    finally:
        try:
            os.rmdir(mnt)
        except OSError:
            pass


def sticks():
    """The USB sticks' partitions that can be read: (device, its mount point or '', 'USB stick (model)')."""
    rc, out, _ = run(['lsblk', '-J', '-o', 'NAME,PATH,TYPE,RM,TRAN,FSTYPE,MOUNTPOINTS,LABEL,MODEL'])
    if rc:
        return []
    skip = boot_disk()
    found = []
    for d in json.loads(out).get('blockdevices', []):
        if d.get('type') != 'disk' or d.get('path') == skip or not (d.get('rm') in (True, '1', 1) or d.get('tran') == 'usb'):
            continue
        where = f"USB stick ({(d.get('model') or '').strip() or d.get('name')})"
        for part in (d.get('children') or [d]):
            if part.get('fstype') in FS_OK:
                found.append((part['path'], next((m for m in (part.get('mountpoints') or []) if m), ''), where))
    return found


def stick_files(top):
    """The files on a mounted stick, three folders deep at most, hidden and Windows folders left out."""
    top = Path(top)
    for dirpath, dirs, files in os.walk(top):
        if len(Path(dirpath).relative_to(top).parts) >= 3:
            dirs[:] = []
        dirs[:] = [d for d in dirs if not d.startswith('.') and d not in ('System Volume Information', '$RECYCLE.BIN')]
        for fn in files:
            yield fn, Path(dirpath) / fn


def scan_sticks(suffix, max_size, pick):
    """Files ending in suffix on the USB sticks, each read and given to pick(text), which answers
    what to keep from it or None. Each stick is mounted read-only for the look, then let go."""
    found = []

    def look(top, dev, where):
        top = Path(top)
        for fn, f in stick_files(top):
            try:
                if fn.lower().endswith(suffix) and f.is_file() and f.stat().st_size <= max_size and len(found) < 20:
                    value = pick(f.read_text(errors='replace'))
                    if value is not None:
                        found.append({'name': fn, 'where': where, 'value': value, 'dev': dev, 'rel': str(f.relative_to(top))})
            except OSError:
                continue

    for dev, mounted, where in sticks():
        on_stick(dev, mounted, lambda top, dev=dev, where=where: look(top, dev, where))
    return found


def vpn_files():
    """WireGuard .conf files on the USB sticks (Proton VPN's file, copied there by hand)."""
    if FAKE:
        return [{'name': 'wapa-box-NL-FREE-1.conf', 'where': 'USB stick (SanDisk)', 'text': FAKE_CONF}]
    files = scan_sticks('.conf', 16384, lambda t: t if '[Interface]' in t and '[Peer]' in t else None)
    return [{'name': f['name'], 'where': f['where'], 'text': f['value']} for f in files]


def jf_password_is(pw, stored):
    """Whether pw is the password Jellyfin stored as $PBKDF2-SHA512$iterations=N$SALT$HASH (hex)."""
    parts = stored.split('$') if isinstance(stored, str) else []
    if len(parts) != 5 or parts[0]:
        return False
    algo = {'PBKDF2': 'sha1', 'PBKDF2-SHA1': 'sha1', 'PBKDF2-SHA256': 'sha256', 'PBKDF2-SHA512': 'sha512'}.get(parts[1])
    m = re.match(r'^iterations=([0-9]{1,7})$', parts[2])
    try:
        salt, want = bytes.fromhex(parts[3]), bytes.fromhex(parts[4])
    except ValueError:
        return False
    if not algo or not m or not want:
        return False
    return hmac.compare_digest(hashlib.pbkdf2_hmac(algo, pw.encode(), salt, int(m[1]), len(want)), want)


def backup_admins(path):
    """The Jellyfin admins in a backup: {name: stored password}, or {} when there are none to read."""
    fd, db = tempfile.mkstemp(prefix='wapa-jf-', suffix='.db')
    try:
        with os.fdopen(fd, 'wb') as out:
            p = subprocess.run(['tar', '--zstd', '--wildcards', '-xOf', str(path), '*var/lib/jellyfin/data/jellyfin.db'],
                               stdout=out, stderr=subprocess.DEVNULL, timeout=120)
        if p.returncode:
            return {}
        con = sqlite3.connect(f'file:{db}?mode=ro', uri=True)
        try:
            # Permission kind 0 is IsAdministrator.
            rows = con.execute('SELECT u.Username, u.Password FROM Users u JOIN Permissions p ON p.UserId = u.Id '
                               'WHERE p.Kind = 0 AND p.Value = 1 ORDER BY u.Username').fetchall()
        finally:
            con.close()
        return {n: h for n, h in rows if isinstance(n, str) and isinstance(h, str) and h}
    except (OSError, sqlite3.Error, subprocess.TimeoutExpired):
        return {}
    finally:
        os.unlink(db)


BACKUPS = {}   # id -> {'path', 'name', 'where', 'admins': {name: stored password}}


def fake_hash(pw):
    salt = b'wapa-box-fake-salt'
    return '$PBKDF2-SHA512$iterations=1000$' + salt.hex().upper() + '$' + hashlib.pbkdf2_hmac('sha512', pw.encode(), salt, 1000).hex().upper()


def backup_files():
    """wapa-box settings backups on the USB sticks, found by their name. Each is copied to this live
    system's memory (root's only), so the stick can come out, and read for its Jellyfin admins.
    For the page: names and dates, never the passwords."""
    BACKUPS.clear()
    if FAKE:
        BACKUPS['b0'] = {'path': '', 'name': 'wapa-box-settings-20261203-055753.tar.zst', 'where': 'USB stick (SanDisk)',
                         'admins': {'alex': fake_hash('old box password'), 'sam': fake_hash('sams old password')}}
    else:
        shutil.rmtree(BACKUP_COPIES, ignore_errors=True)
        BACKUP_COPIES.mkdir(mode=0o700, parents=True)

        def look(top, where):
            for fn, f in stick_files(top):
                if not BACKUP_NAME_RE.match(fn) or len(BACKUPS) >= 10:
                    continue
                try:
                    if f.is_symlink() or not f.is_file() or f.stat().st_size > BACKUP_MAX:
                        continue
                    bid = f'b{len(BACKUPS)}'
                    (BACKUP_COPIES / bid).mkdir(mode=0o700)
                    dest = BACKUP_COPIES / bid / fn
                    shutil.copyfile(f, dest)
                    dest.chmod(0o600)
                except OSError:
                    continue
                admins = backup_admins(dest)
                if admins:
                    BACKUPS[bid] = {'path': str(dest), 'name': fn, 'where': where, 'admins': admins}
                else:
                    shutil.rmtree(dest.parent, ignore_errors=True)

        for dev, mounted, where in sticks():
            on_stick(dev, mounted, lambda top, where=where: look(top, where))
    out = []
    for bid, b in BACKUPS.items():
        d = re.match(r'^wapa-box-settings-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})', b['name'])
        out.append({'id': bid, 'name': b['name'], 'where': b['where'], 'date': f'{d[1]}-{d[2]}-{d[3]} {d[4]}:{d[5]}',
                    'admins': list(b['admins'])})
    return out


TOKEN_IN_TEXT = re.compile(r'(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{30,100}(?![A-Za-z0-9_-])')
TOKEN_FILES = {}   # id -> (device, path on it): the files the page may ask to have erased


def token_in(text):
    """A Cloudflare API token in a text file: the one long run of letters and digits in it (a line
    like "token: ..." is fine too). None when there's none, or more than one to choose from."""
    found = {m for m in TOKEN_IN_TEXT.findall(text) if re.search(r'[0-9]', m) and re.search(r'[A-Za-z]', m)}
    return found.pop() if len(found) == 1 and TOKEN_RE.match(next(iter(found))) else None


def token_files():
    """Text files with a Cloudflare token on the USB sticks, for the page; each gets an id that
    /api/cloudflare can name, so the file is erased once Cloudflare accepts its token."""
    if FAKE:
        files = [{'name': 'cloudflare.txt', 'where': 'USB stick (SanDisk)', 'value': 'demoToken0123456789abcdefghijABCDEFGHIJ', 'dev': '', 'rel': ''}]
    else:
        files = scan_sticks('.txt', 4096, token_in)
    TOKEN_FILES.clear()
    out = []
    for n, f in enumerate(files):
        fid = f'f{n}'
        TOKEN_FILES[fid] = (f['dev'], f['rel'])
        out.append({'id': fid, 'name': f['name'], 'where': f['where'], 'token': f['value']})
    return out


def erase_token_file(fid):
    """Erases a token file the page found (its contents overwritten, then deleted). True when it's gone."""
    if fid not in TOKEN_FILES:
        return False
    dev, rel = TOKEN_FILES.pop(fid)
    if FAKE:
        return True
    mounted = next((m for d, m, _ in sticks() if d == dev), '')

    def erase(top):
        f = Path(top) / rel
        if Path(top).resolve() not in f.resolve().parents or not f.is_file():
            return False
        try:
            size = f.stat().st_size
            with open(f, 'r+b') as h:
                h.write(b'\0' * size)
                h.flush()
                os.fsync(h.fileno())
            f.unlink()
            return True
        except OSError:
            return False
    return bool(on_stick(dev, mounted, erase, write=True))


# ---------- The install ----------

JOB = {'running': False, 'step': 0, 'title': '', 'done': False, 'error': '', 'started': 0}
LOCK = threading.Lock()


def install_thread(c):
    LOG.write_text('')
    try:
        if FAKE:
            for n, title in enumerate(['Preparing the disk', 'Installing Arch Linux (the longest part)', 'Setting up the system',
                                       'Copying the Wi-Fi settings', 'Copying wapa-box', 'Getting first boot ready'], 1):
                with LOCK:
                    JOB.update(step=n, title=title)
                with LOG.open('a') as f:
                    f.write(f'>> [{n}/{STEPS}] {title}\n')
                time.sleep(float(os.environ.get('WAPA_FAKE_STEP', '1.2')))
            with LOCK:
                JOB.update(done=True, running=False)
            return
        # The answers for first boot: root's only, on the live system's memory disk, until copied.
        fd, path = tempfile.mkstemp(prefix='wapa-answers-')
        with os.fdopen(fd, 'w') as f:
            f.write(answers_text(c))
        vpn_path = ''
        if c.get('vpnConf'):
            fd, vpn_path = tempfile.mkstemp(prefix='wapa-vpn-', suffix='.conf')
            with os.fdopen(fd, 'w') as f:
                f.write(c['vpnConf'])
        env = dict(os.environ, WAPA_DISK=c['disk'], USERNAME=c.get('user') or c['admin'], WAPA_HOSTNAME=c['hostname'], TZ=c['tz'],
                   WAPA_FIRSTBOOT=path, WAPA_FIRSTBOOT_VPN=vpn_path, WAPA_SRC=str(REPO), WAPA_RESTORE=c.get('restore', ''))
        try:
            with LOG.open('a') as log:
                p = subprocess.Popen(['bash', ARCH_INSTALL], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, text=True, env=env)
                p.stdin.write((c['osPassword'] or c['password']) + '\n')
                p.stdin.close()
                for line in p.stdout:
                    log.write(line)
                    log.flush()
                    m = re.match(r'^>> \[(\d)/\d\] (.*)', line)
                    if m:
                        with LOCK:
                            JOB.update(step=int(m[1]), title=m[2].strip())
                    elif line.startswith('error: '):
                        with LOCK:
                            JOB['error'] = line[7:].strip()
                rc = p.wait()
        finally:
            os.unlink(path)
            if vpn_path:
                os.unlink(vpn_path)
        with LOCK:
            if rc == 0:
                JOB.update(done=True, running=False)
            else:
                JOB.update(running=False, error=JOB['error'] or f'The install stopped (status {rc}). The log is in {LOG}.')
    except Exception as e:   # the page must hear about it
        with LOCK:
            JOB.update(running=False, error=str(e))


def log_tail(path, n=12):
    try:
        lines = path.read_text(errors='replace').splitlines()
    except OSError:
        return []
    clean = [re.sub(r'\x1b\[[0-9;]*m', '', x) for x in lines]
    return clean[-n:]


def firstboot_state():
    """What first boot is doing: its state, and setup-tui.sh's parts (from the log)."""
    try:
        state = (FB_RUN / 'state').read_text().strip()
    except OSError:
        state = 'starting'
    parts = []
    for line in log_tail(FB_LOG, 5000):
        m = re.match(r'^(\.\.|\+|x|::) (.*)', line.strip())
        if not m:
            continue
        mark, title = m[1], m[2]
        if mark == 'x':
            title = title.replace(' stopped.', '').split(' The end of its log')[0]
        # setup-tui.sh announces the install step with ::, as install.sh does its own lines: only that one counts.
        if mark == '::' and not title.startswith(('Installing the apps', 'Install (')):
            continue
        status = {'..': 'working', '::': 'working', '+': 'done', 'x': 'failed'}[mark]
        for p in parts:
            if p['title'] == title:
                p['status'] = status
                break
        else:
            # Only a part setup-tui.sh announced (.. or ::) is listed: a + line by itself is output
            # from inside a step (install.sh's checks, a package build's "+ typescript 5.4.5").
            if mark in ('..', '::'):
                parts.append({'title': title, 'status': status})
    s = {'state': state, 'parts': parts, 'tail': log_tail(FB_LOG, 15) if state == 'failed' else []}
    if state == 'done':
        s['finish'] = finish_info()
    return s


def lan_ip():
    """This server's address at home (the one the internet goes out from)."""
    if FAKE:
        return '192.168.1.50'
    rc, out, _ = run(['ip', '-4', '-j', 'route', 'get', '1.1.1.1'], timeout=5)
    try:
        return json.loads(out)[0].get('prefsrc', '') if not rc else ''
    except (ValueError, IndexError, AttributeError):
        return ''


def finish_info():
    """What the done page tells: wapa-box's addresses, and the router's part for use away from home."""
    conf = {}
    try:
        for line in CONF.read_text().splitlines():
            k, _, v = line.partition('=')
            conf[k.strip()] = v.strip()
    except OSError:
        pass
    host = ''
    try:
        host = Path('/etc/hostname').read_text().strip()
    except OSError:
        pass
    return {'lan': lan_ip(), 'host': host or 'wapa-box', 'port': conf.get('PORT', '8080'),
            'https': conf.get('HTTPS') == 'on', 'name': conf.get('HTTPS_NAME', ''), 'outside': conf.get('DDNS') == 'on'}


# ---------- The server ----------

TYPES = {'.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml',
         '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.ico': 'image/x-icon'}


class Handler(BaseHTTPRequestHandler):
    server_version = 'wapa-box-installer'

    def log_message(self, *args):
        pass

    def ok_host(self):
        host = (self.headers.get('Host') or '').split(':')[0]
        return host in ('127.0.0.1', 'localhost')

    def send(self, code, body, ctype='application/json'):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        self.wfile.write(data)

    def file(self, base, rel):
        path = (base / rel).resolve()
        if base.resolve() not in path.parents or not path.is_file():
            return self.send(404, {'error': 'Not found'})
        self.send(200, path.read_bytes(), TYPES.get(path.suffix, 'application/octet-stream'))

    def body(self):
        n = int(self.headers.get('Content-Length') or 0)
        if n > 32768:
            return None
        try:
            return json.loads(self.rfile.read(n) or b'{}')
        except ValueError:
            return None

    def do_GET(self):
        if not self.ok_host():
            return self.send(403, {'error': 'Only from this computer'})
        path = self.path.split('?')[0]
        firstboot = self.server.firstboot
        if path == '/':
            return self.file(WEB, 'firstboot.html' if firstboot else 'index.html')
        if path.startswith('/installer/'):
            return self.file(WEB, path[len('/installer/'):])
        if path.startswith('/web/'):
            return self.file(SHARED, path[len('/web/'):])
        if path == '/api/firstboot':
            return self.send(200, firstboot_state())
        if firstboot:
            return self.send(404, {'error': 'Not found'})
        if path == '/api/state':
            rc, w = wifi('status')
            ds = disks()
            return self.send(200, {'fake': FAKE, 'online': online(), 'wifi': w, 'disks': ds, 'zones': zones(), 'minPassword': MIN_PW,
                                   'choices': list(CHOICES)})
        if path == '/api/progress':
            with LOCK:
                job = dict(JOB)
            job['total'] = STEPS
            job['tail'] = log_tail(LOG) if job['error'] else []
            return self.send(200, job)
        self.send(404, {'error': 'Not found'})

    def do_POST(self):
        if not self.ok_host():
            return self.send(403, {'error': 'Only from this computer'})
        origin = self.headers.get('Origin')
        if origin and not re.match(r'^http://(127\.0\.0\.1|localhost)(:\d+)?$', origin):
            return self.send(403, {'error': 'Only from this computer'})
        path = self.path.split('?')[0]
        if path == '/api/retry' and self.server.firstboot:
            FB_RUN.mkdir(parents=True, exist_ok=True)
            (FB_RUN / 'retry').touch()
            return self.send(200, {'ok': True})
        if path == '/api/continue' and self.server.firstboot:
            FB_RUN.mkdir(parents=True, exist_ok=True)
            (FB_RUN / 'continue').touch()
            return self.send(200, {'ok': True})
        if self.server.firstboot:
            return self.send(404, {'error': 'Not found'})
        data = self.body()
        if data is None:
            return self.send(400, {'error': 'That request is too big or garbled.'})
        if path == '/api/wifi/scan':
            rc, w = wifi('scan')
            return self.send(200 if rc == 0 else 500, w)
        if path == '/api/wifi/join':
            ssid, pw = data.get('ssid'), data.get('password') or ''
            if not isinstance(ssid, str) or not ssid or len(ssid.encode()) > 32:
                return self.send(400, {'error': "That isn't a network name."})
            if pw and (not isinstance(pw, str) or not 8 <= len(pw) <= 63 or CTRL_RE.search(pw)):
                return self.send(400, {'error': 'A Wi-Fi password is 8 to 63 characters.'})
            rc, r = wifi('join', ssid.encode().hex(), password=pw)
            return self.send(200 if rc == 0 else 400, r)
        if path == '/api/tokenfiles':
            return self.send(200, {'files': token_files()})
        if path == '/api/vpnfiles':
            return self.send(200, {'files': vpn_files()})
        if path == '/api/backupfiles':
            return self.send(200, {'files': backup_files()})
        if path == '/api/backupcheck':
            b, admin, pw = BACKUPS.get(str(data.get('id') or '')), data.get('admin'), data.get('password')
            if not b:
                return self.send(400, {'error': 'That backup is gone. Look on the USB sticks again.'})
            if not isinstance(admin, str) or admin not in b['admins']:
                return self.send(400, {'error': 'Pick which account is yours.'})
            if not isinstance(pw, str) or not pw or len(pw) > 128 or not jf_password_is(pw, b['admins'][admin]):
                return self.send(400, {'error': f"That isn't {admin}'s password on the old box."})
            return self.send(200, {'ok': True})
        if path == '/api/cloudflare':
            problem = cloudflare_check(str(data.get('domain') or '').strip().lower(), str(data.get('token') or '').strip())
            if problem:
                return self.send(400, {'error': problem})
            # The token came from a file on a USB stick: it's erased now that Cloudflare took it.
            fid = data.get('file')
            return self.send(200, {'ok': True, 'erased': erase_token_file(fid) if isinstance(fid, str) and fid else None})
        if path == '/api/install':
            with LOCK:
                if JOB['running'] or JOB['done']:
                    return self.send(409, {'error': 'The install has started already.'})
            clean, problem = check_answers(data, disks(), set(zones()))
            if problem:
                return self.send(400, {'error': problem})
            with LOCK:
                JOB.update(running=True, step=0, title='Starting', done=False, error='', started=time.time())
            threading.Thread(target=install_thread, args=(clean,), daemon=True).start()
            return self.send(200, {'ok': True})
        if path == '/api/reboot':
            with LOCK:
                if not JOB['done']:
                    return self.send(409, {'error': 'Not finished yet.'})
            if not FAKE:
                subprocess.Popen(['systemctl', 'reboot'])
            return self.send(200, {'ok': True})
        self.send(404, {'error': 'Not found'})


def main():
    srv = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    srv.firstboot = '--firstboot' in sys.argv
    srv.serve_forever()


if __name__ == '__main__':
    main()
