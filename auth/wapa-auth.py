#!/usr/bin/env python3
# wapa-box's sign-in service: adds a second step (an authenticator app's six-digit code, or a
# recovery code) to Jellyfin's password sign-in. nginx passes /auth/ to it on a unix socket.
#   POST /auth/login {"Username","Pw","Code"?}   Jellyfin's sign-in answer, unchanged, or
#        401 bad_login | 401 code_required | 401 bad_code | 429 slow_down (with retryAfter) |
#        403 https_required (WAPA_REQUIRE_HTTPS=1 and nginx says it came over plain HTTP) |
#        403 twofactor_required {"error", "message"}: the password was right, but the address
#        isn't one of WAPA_HOME_NETS and the account has no two-factor (nor an admin's
#        exemption; an admin account never has one)
#   GET  /auth/2fa                  {"enabled": bool, "recoveryLeft": n, "admin": bool} for the
#        signed-in account; Settings warns an admin who doesn't have it on
#   POST /auth/2fa/setup            {"secret", "uri"}: a new secret, waiting until it's confirmed.
#        An account that has it on already sends {"Code"} (its current code or a recovery
#        code) to get one: 403 code_required | 403 bad_code
#   POST /auth/2fa/enable {"Code"}  {"recoveryCodes": [10]}: confirms it; 403 bad_code, 409 no_setup
#   POST /auth/2fa/disable {"Code"} 204; needs a code or a recovery code, else 403 bad_code
#   POST /auth/2fa/reset/<account id>   204, admins only (for someone who lost their phone);
#        not for the admin's own account, which is switched off with a code like anyone's
#   GET  /auth/2fa/users            admins only: {"users": [ids with it on], "exempt": [ids allowed
#        to sign in without it], "setupLinks": {id: expires (Unix time)}, "setupAvailable": bool}
#   POST /auth/2fa/exempt/<account id> {"Exempt": true|false}   admins only: {"exempt": bool};
#        409 admin_account (an admin account can never be exempt), 404 not_found
# One-time setup links, for someone who has to set a password and two-factor from outside:
#   POST /auth/setup/new/<account id>      admins only: {"token", "expires"}; the token is shown
#        this once (only its hash is kept), lasts SETUP_FOR, and replaces that account's older
#        link. 503 setup_unavailable when WAPA_JF_KEY_FILE has no usable Jellyfin API key
#   POST /auth/setup/cancel/<account id>   admins only: 204
#   POST /auth/setup/start {"Token"}       {"name", "secret", "uri"}: the account's name and a new
#        secret to scan, waiting until finish confirms it
#   POST /auth/setup/finish {"Token", "Pw", "Code"}   {"name", "recoveryCodes": [10]}: sets the
#        password in Jellyfin, switches two-factor on, and uses the link up. 400 weak_password
#        (with minLength), 403 bad_code, 409 no_setup (start first, or it took too long)
#   Both: 404 bad_link (wrong, expired, or used: the same answer for each), 403 https_required,
#        429 slow_down, 503 setup_unavailable. Neither needs a sign-in.
# For nginx, in front of the server tools (auth_request), which are for admins at home, and some
# of them for super admins from outside too:
#   GET  /auth/admin-tools          at home, 204 for a Jellyfin admin with two-factor on, with
#        headers X-Wapa-User-Id and X-Wapa-User for the tools' log; 401 no sign-in; 403
#        not_admin or twofactor_off. Who a token is, is kept a few seconds per token.
#   GET  /auth/admin-gate           the same for the System page and its reports, where at home
#        any Jellyfin admin is enough (two-factor or not), as it always was.
#        From outside, both: 204 only for a super admin with two-factor on whose sign-in has
#        signed in again (below) in the last REMOTE_FOR seconds; else 403 not_super or
#        remote_locked. nginx sends only the tools that work from outside here at all.
# Super admins (access.json), and the server tools from outside:
#   GET  /auth/remote               {"home", "admin", "super", "twofactor", "anySuper", "left"}
#        for the signed-in account; left: seconds its remote tools stay open for this sign-in
#   POST /auth/remote/unlock {"Pw", "Code"}   {"left"}: a super admin signs in again, password
#        and code, which opens them for this sign-in alone; 401 bad_login, 403 not_super |
#        twofactor_off | bad_code, 429 slow_down. Kept in memory: a restart asks again.
#   POST /auth/remote/lock          204: closes them again for this sign-in
#   POST /auth/super/<account id> {"On"}   {"super"}: makes an admin a super admin, or not. At
#        home only, by a super admin (by any admin while there is none yet); 403 home_only |
#        not_super, 409 not_admin. GET /auth/2fa/users lists them as "super".
# For nginx, in front of /seerr/ from outside (auth_request):
#   GET  /auth/session              204 when the request's Jellyfin token is good and its account
#        has two-factor on (or is exempt), else 401. Answers are kept SESSION_FOR seconds per
#        token, so most requests don't reach Jellyfin.
# It also keeps each account's link to AniList, and updates their AniList list when they finish
# an episode. The token AniList gave is kept here and never sent back to the browser.
#   GET  /auth/anilist              {"clientId", "linked", "name", "on", "last": {"at", "ok", "text"} | null}
#   POST /auth/anilist/link {"Token"}   the same, once AniList has accepted the token;
#        400 bad_token, 502 anilist (AniList didn't answer)
#   POST /auth/anilist/unlink       204
#   POST /auth/anilist/enable {"On": true|false}   the same as GET; 409 not_linked
#   POST /auth/anilist/watched {"ItemId"}   {"result"}: saved, failed, skipped, off, or not_linked.
#        Only episodes whose season or show has an AniList id (from Jellyfin's AniList plugin)
#        are sent; anything else is skipped without asking AniList.
#   GET  /auth/anilist/following    {"linked": false}, or {"linked": true, "current": [ids],
#        "planning": [ids]}: the AniList ids of the shows on the linked account's Watching and
#        Planning lists, for the Airing page (web/js/airing.js). Read-only; kept 10 minutes per
#        account. 502 anilist when AniList didn't answer.
# Cast links (web/js/cast.js), so a TV can play one item without the account's token in any
# address. A link is a random id kept in memory here (a restart forgets them all), good for
# one item, for CAST_FOR seconds plus the item's running time, and only while not revoked:
#   GET  /auth/cast                 {"home": bool, "base"}: whether this request comes from the
#        home network, and the HTTPS address a TV loads links from (WAPA_CAST_BASE, '' while
#        HTTPS is off). No sign-in needed; nothing in it is secret.
#   POST /auth/cast/new {"ItemId"}  {"id", "expires" (Unix time), "base", "home"}: a new link
#        for an item the signed-in account can see (404 not_found otherwise). base is where the
#        TV loads it from: https://<HTTPS_NAME>, or '' while HTTPS is off.
#   POST /auth/cast/revoke {"Id"?}  204: ends that link, or with no Id every link this sign-in
#        made (the app does this on Stop and on sign-out). Only the token's own links.
# For nginx, in front of /cast/<id>/... (auth_request), at an address outside /auth/ so nginx
# never passes a request from outside to it:
#   GET  /cast/check                204 with X-Wapa-Cast-Auth (the Authorization header nginx
#        sends to Jellyfin) and X-Wapa-Cast-Token (which nginx takes out of playlists and
#        subtitles), when X-Original-URI is a cast address of a link that is still good, for
#        that link's item, in one of the shapes the TV needs and with no option that would make
#        Jellyfin write the token into its answer. 403 for anything else.
# Other answers: 400 bad_request, 401 unauthorized, 403 forbidden, 404 not_found, 413 too_large,
# 500 server (the state couldn't be written), 502 server (Jellyfin didn't answer), 503 busy.
#
# The password is always checked by Jellyfin itself. When the account has two-step sign-in and
# the code is missing or wrong, the sign-in Jellyfin just issued is signed out again before
# answering, so a password alone never leaves a usable token behind. QR sign-in doesn't come
# through here; it is Jellyfin's Quick Connect, and the device that approves is already signed in.
#
# install.sh installs this as /usr/lib/wapa-box/auth, run by wapa-box-auth.service as the
# user wapa-auth, which owns nothing but its state directory. Python's standard library only.
#
# From the command line, with the service stopped (./setup.sh unlock NAME does all of this):
#   sudo -u wapa-auth python3 /usr/lib/wapa-box/auth --unlock <account id>
# switches two-factor off for one account, for when its phone and recovery codes are gone and
# no other admin can do it from wapa-box.
# Nothing secret is logged: no names, passwords, codes, secrets, or tokens, nor what was watched.
import base64
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import signal
import socket
import socketserver
import struct
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler

SOCK = os.environ.get('WAPA_AUTH_SOCK', '/run/wapa-box-auth/auth.sock')
STATE = os.environ.get('WAPA_AUTH_STATE', '/var/lib/wapa-box-auth')
JF = os.environ.get('WAPA_JF', 'http://127.0.0.1:8096').rstrip('/')
JF_TIMEOUT = float(os.environ.get('WAPA_AUTH_TIMEOUT', '8'))    # seconds, each call to Jellyfin
# Failed tries allowed inside the window. TRIES: wrong passwords for one name from one address,
# and wrong codes for one account from anywhere. ADDR_TRIES: both kinds from one address,
# whatever the name; a household behind one address shares it, so it is the looser one.
TRIES = int(os.environ.get('WAPA_AUTH_TRIES', '5'))
ADDR_TRIES = int(os.environ.get('WAPA_AUTH_ADDR_TRIES', '20'))
WINDOW = float(os.environ.get('WAPA_AUTH_WINDOW', '300'))       # seconds
# How often new failed tries are written to fails.json, at most (seconds). Stopping the service
# writes them too, so only a crash can lose the last few.
SAVE_EVERY = float(os.environ.get('WAPA_AUTH_SAVE_EVERY', '2'))
# AniList: where its API is, how long to wait for it, and the settings file setup.sh saves the
# household's AniList client id in (ANILIST_CLIENT_ID=...).
ANILIST = os.environ.get('WAPA_ANILIST', 'https://graphql.anilist.co').rstrip('/')
ANILIST_TIMEOUT = float(os.environ.get('WAPA_ANILIST_TIMEOUT', '10'))
CONF = os.environ.get('WAPA_CONF', '/etc/wapa-box.conf')
# Where people count as at home: there, a password alone still signs in an account without
# two-factor. Everywhere else (and a request without a usable X-Real-IP) needs two-factor.
HOME_NETS_DEFAULT = '127.0.0.0/8 ::1/128 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 fc00::/7 fe80::/10'
HOME_NETS_TEXT = os.environ.get('WAPA_HOME_NETS', '').strip() or HOME_NETS_DEFAULT
# "1": signing in (and setup links) only over HTTPS, as nginx's X-Forwarded-Proto says. Off
# until the server has a certificate, since at home it runs on plain HTTP until then.
REQUIRE_HTTPS = os.environ.get('WAPA_REQUIRE_HTTPS', '0').strip() == '1'
# A file holding a Jellyfin API key, which setup links need to set a password. Read each time,
# so one added while the service runs is used without restarting it.
JF_KEY_FILE = os.environ.get('WAPA_JF_KEY_FILE', '')
SESSION_FOR = float(os.environ.get('WAPA_AUTH_SESSION_FOR', '60'))     # seconds
# Away from home, a super admin's second sign-in (password and code again) opens the server tools
# that work from outside, for this long (seconds), for that one sign-in only.
REMOTE_FOR = float(os.environ.get('WAPA_AUTH_REMOTE_FOR', str(20 * 60)))
# Cast links: how long one lasts beyond the item's own running time (seconds), and the HTTPS
# address a TV loads them from (install.sh sets https://<HTTPS_NAME> when HTTPS is on). A
# Chromecast plays only from HTTPS with a real certificate, so without it there is no address.
CAST_FOR = float(os.environ.get('WAPA_AUTH_CAST_FOR', str(4 * 3600)))
CAST_BASE = os.environ.get('WAPA_CAST_BASE', '').strip().rstrip('/')
if not re.fullmatch(r'https://[A-Za-z0-9.-]{1,253}(?::[0-9]{1,5})?', CAST_BASE):
    CAST_BASE = ''

MAX_BODY = 64 * 1024
MAX_NAME = 256          # characters in a typed user name
MAX_THREADS = 32        # requests answered at once; more than that get 503
CLIENT_TIMEOUT = 15     # seconds a client may take to send its request
PENDING_FOR = 15 * 60   # seconds a new secret waits to be confirmed
STEP, DIGITS = 30, 6    # RFC 6238 defaults, which every authenticator app uses
RECOVERY_CODES = 10
RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'   # no 0/o, 1/i/l
SETUP_FOR = 48 * 3600   # seconds a setup link lasts
MIN_PASSWORD = 10       # characters in a password set through a setup link
MAX_PASSWORD = 256
SESSIONS_KEPT = 1000    # tokens whose /auth/session answer is remembered
SETUP_TOKEN = r'[A-Za-z0-9_-]{43}'      # secrets.token_urlsafe(32)
JF_KEY = r'[A-Za-z0-9]{16,128}'         # Jellyfin's API keys are 32 hex digits
TWOFACTOR_MESSAGE = ('Signing in from outside the home network needs two-factor. Turn it on in '
                     'Settings while at home, or use the setup link you were sent.')

FILE = os.path.join(STATE, 'auth.json')
LINKS_FILE = os.path.join(STATE, 'anilist.json')
FAILS_FILE = os.path.join(STATE, 'fails.json')
ACCESS_FILE = os.path.join(STATE, 'access.json')
ANILIST_TOKEN = r'[A-Za-z0-9._-]{20,4096}'     # AniList's tokens are JWTs, about a thousand characters
CAST_ID = r'[0-9a-f]{32}'       # secrets.token_hex(16)
CAST_PER_TOKEN = 20             # links one sign-in can have at once; a new one ends the oldest
CAST_KEPT = 2000                # links kept in all
CAST_LONGEST_ITEM = 8 * 3600    # seconds of running time a link is lengthened by, at most
# The addresses a TV asks for under /cast/<link id>/: Jellyfin's HLS playlists and their pieces
# (master.m3u8 names main.m3u8 and the pieces relative to itself, so they land here too), the
# file itself, a subtitle as WebVTT, and a picture for the TV's screen. Lowercase ids, no %-codes,
# no "..", no doubled slashes: the same text nginx matches after cleaning up the address.
CAST_PATH = re.compile(
    r'/cast/(?P<link>[0-9a-f]{32})/(?:'
    r'Videos/(?P<video>[0-9a-f]{32})/(?:master\.m3u8|main\.m3u8|stream(?:\.[a-z0-9]{1,8})?'
    r'|hls1/[A-Za-z0-9_-]{1,64}/-?[0-9]{1,9}\.(?:ts|mp4|m4s|aac)'
    r'|[0-9a-f]{32}/Subtitles/[0-9]{1,4}/(?:[0-9]{1,12}/)?Stream\.vtt)'
    r'|Items/(?P<image>[0-9a-f]{32})/Images/(?:Primary|Backdrop|Thumb)(?:/[0-9]{1,3})?)')
CAST_KEY = re.compile(r'[A-Za-z][A-Za-z0-9-]{0,63}')
CAST_VALUE = re.compile(r'[\x21-\x7e]{0,1024}')
# Options a cast address may not carry, in any letter case: a sign-in of its own, and the two
# that make Jellyfin write the account's token into master.m3u8 (subtitle and preview-picture
# playlists). SubtitleMethod may only be Encode (burned in), for the same reason.
CAST_REFUSED = {'apikey', 'api_key', 'enabletrickplay', 'enablesubtitlesinmanifest'}


def log(*words):
    print(*words, file=sys.stderr, flush=True)


# ---------- codes ----------

def totp(secret, step):
    """The six-digit code for one 30-second step (RFC 6238, SHA1)."""
    key = base64.b32decode(secret + '=' * (-len(secret) % 8))
    mac = hmac.new(key, struct.pack('>Q', step), hashlib.sha1).digest()
    at = mac[-1] & 15
    number = struct.unpack('>I', mac[at:at + 4])[0] & 0x7fffffff
    return str(number % 10 ** DIGITS).zfill(DIGITS)


def totp_step(secret, code, after):
    """The step a code belongs to (now, or one step either side), or None. Steps up to and
    including `after` were used already and are never accepted again."""
    now = int(time.time()) // STEP
    found = None
    for step in (now - 1, now, now + 1):    # every step is compared, so timing says nothing
        if hmac.compare_digest(totp(secret, step), code) and step > after and found is None:
            found = step
    return found


def new_recovery_code():
    chars = ''.join(secrets.choice(RECOVERY_ALPHABET) for _ in range(16))
    return '-'.join(chars[i:i + 4] for i in range(0, 16, 4))


def recovery_hash(salt, code):
    return hashlib.sha256((salt + ':' + code).encode()).hexdigest()


def clean_code(code):
    """A typed code without its spaces and dashes, lowercase; '' when it can't be one. Digits
    from other scripts (a phone keyboard set to Arabic or Hindi) become 0-9; whatever else
    isn't plain a-z or 0-9 makes it no code at all."""
    if not isinstance(code, str) or len(code) > 64:
        return ''
    out = ''
    for c in code:
        if c.isspace() or c == '-':
            continue
        out += str(unicodedata.decimal(c)) if c.isdecimal() else c.lower()
    return out if re.fullmatch(r'[0-9a-z]+', out) else ''


# ---------- state ----------

def write_state(path, users, field='users'):
    """Writes {"version": 1, field: users} to a file in the state directory, readable by this
    user only. The file is replaced whole, so a crash leaves the old one."""
    tmp = path + '.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        json.dump({'version': 1, field: users}, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    fd = os.open(STATE, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class Store:
    """Who has two-step sign-in, in auth.json:
    {"users": {id: {"secret", "last", "recovery": [{"salt", "hash"}], "pending": {"secret", "at"}}}}
    "secret" is there once it's switched on; "last" is the newest step a code was accepted for."""

    def __init__(self):
        self.lock = threading.Lock()
        os.makedirs(STATE, mode=0o700, exist_ok=True)
        os.chmod(STATE, 0o700)
        self.users = {}
        try:
            with open(FILE, encoding='utf-8') as f:
                self.users = json.load(f)['users']
            if not isinstance(self.users, dict):
                raise ValueError('users is not an object')
        except FileNotFoundError:
            pass
        # Anything else (unreadable, damaged) stops the service: starting empty would quietly
        # switch two-step sign-in off for everyone.

    def save(self, users):
        """Call with the lock held. Writes `users` and only then takes it into use, so a write
        that fails changes nothing: a code isn't used up, nothing is switched on or off."""
        write_state(FILE, users)
        self.users = users

    def put(self, uid, user):
        """Call with the lock held. Saves one account's record, or removes it (None). Records
        are never changed in place: a new one is built and put here."""
        users = dict(self.users)
        if user is None:
            users.pop(uid, None)
        else:
            users[uid] = user
        self.save(users)

    def status(self, uid):
        with self.lock:
            user = self.users.get(uid, {})
            return {'enabled': 'secret' in user, 'recoveryLeft': len(user.get('recovery', []))}

    def enabled(self, uid):
        with self.lock:
            return 'secret' in self.users.get(uid, {})

    def enabled_ids(self):
        with self.lock:
            return sorted(uid for uid, user in self.users.items() if 'secret' in user)

    def setup(self, uid):
        secret = base64.b32encode(secrets.token_bytes(20)).decode()
        with self.lock:
            user = dict(self.users.get(uid, {}))
            user['pending'] = {'secret': secret, 'at': int(time.time())}
            self.put(uid, user)
        return secret

    def enable(self, uid, code):
        """Confirms the waiting secret. Returns the recovery codes, 'no_setup', or 'bad_code'."""
        with self.lock:
            user = self.users.get(uid, {})
            pending = user.get('pending')
            if not pending or time.time() - pending['at'] > PENDING_FOR:
                return 'no_setup'
            if not re.fullmatch(r'[0-9]{%d}' % DIGITS, code):
                return 'bad_code'
            step = totp_step(pending['secret'], code, 0)
            if step is None:
                return 'bad_code'
            return self.switch_on(uid, pending['secret'], step)

    def turn_on(self, uid, secret, step):
        """Switches two-step sign-in on with a secret confirmed elsewhere (a setup link).
        Returns the recovery codes."""
        with self.lock:
            return self.switch_on(uid, secret, step)

    def switch_on(self, uid, secret, step):
        """Call with the lock held. Saves the secret with a fresh set of recovery codes."""
        codes = [new_recovery_code() for _ in range(RECOVERY_CODES)]
        recovery = []
        for one in codes:
            salt = secrets.token_hex(8)
            recovery.append({'salt': salt, 'hash': recovery_hash(salt, clean_code(one))})
        # The step is remembered, so the code that confirmed can't also sign in.
        self.put(uid, {'secret': secret, 'last': step, 'recovery': recovery})
        return codes

    def check(self, uid, code, switch_off=False):
        """True when the code is the account's current code or an unused recovery code. Either
        is used up by this: the step is remembered, the recovery code is removed. With
        switch_off, a right code removes the account's two-step sign-in instead."""
        code = clean_code(code)
        with self.lock:
            user = self.users.get(uid, {})
            if 'secret' not in user or not code:
                return False
            if re.fullmatch(r'[0-9]{%d}' % DIGITS, code):
                step = totp_step(user['secret'], code, user.get('last', 0))
                if step is None:
                    return False
                self.put(uid, None if switch_off else {**user, 'last': step})
                return True
            hit = None
            for i, one in enumerate(user.get('recovery', [])):
                if hmac.compare_digest(recovery_hash(one['salt'], code), one['hash']):
                    hit = i
            if hit is None:
                return False
            left = user['recovery'][:hit] + user['recovery'][hit + 1:]
            self.put(uid, None if switch_off else {**user, 'recovery': left})
            return True

    def reset(self, uid):
        """Removes the account's two-step sign-in. True when there was something to remove."""
        with self.lock:
            if uid not in self.users:
                return False
            self.put(uid, None)
            return True


class Links:
    """Linked AniList accounts, in anilist.json:
    {"users": {id: {"token", "anilistId", "name", "on", "last": {"at", "ok", "text"} | null}}}
    Kept apart from auth.json, so switching two-factor off (or an admin's reset) leaves the link
    alone, and a damaged link file can't stop anyone signing in."""

    def __init__(self):
        self.lock = threading.Lock()
        self.users = {}
        try:
            with open(LINKS_FILE, encoding='utf-8') as f:
                self.users = json.load(f)['users']
            if not isinstance(self.users, dict):
                raise ValueError('users is not an object')
        except FileNotFoundError:
            pass
        except (OSError, ValueError, KeyError, TypeError) as err:
            # Starting with nobody linked only means linking again; the old file is kept.
            log('anilist.json is damaged (%s); kept as anilist.json.damaged' % type(err).__name__)
            self.users = {}
            try:
                os.replace(LINKS_FILE, LINKS_FILE + '.damaged')
            except OSError:
                pass

    def put(self, uid, user):
        """Call with the lock held. Saves one account's link, or removes it (None). As with
        two-factor, a write that fails changes nothing."""
        users = dict(self.users)
        if user is None:
            users.pop(uid, None)
        else:
            users[uid] = user
        write_state(LINKS_FILE, users)
        self.users = users

    def get(self, uid):
        with self.lock:
            user = self.users.get(uid)
            return dict(user) if user else None

    def status(self, uid):
        """What the browser may see: everything but the token."""
        user = self.get(uid) or {}
        return {'clientId': anilist_client(), 'linked': bool(user), 'name': user.get('name', ''),
                'on': user.get('on', False), 'last': user.get('last')}

    def link(self, uid, token, anilist_id, name):
        with self.lock:
            self.put(uid, {'token': token, 'anilistId': anilist_id, 'name': name, 'on': True, 'last': None})

    def unlink(self, uid):
        with self.lock:
            if uid in self.users:
                self.put(uid, None)

    def switch(self, uid, on):
        """Turns updates on or off. False when the account isn't linked."""
        with self.lock:
            user = self.users.get(uid)
            if not user:
                return False
            self.put(uid, {**user, 'on': on})
            return True

    def note(self, uid, token, ok, text):
        """Remembers how the last update went, for Settings, unless the link changed meanwhile."""
        with self.lock:
            user = self.users.get(uid)
            if user and user['token'] == token:
                self.put(uid, {**user, 'last': {'at': int(time.time()), 'ok': ok, 'text': text}})


def link_hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


class Access:
    """What admins decided per account, in access.json:
    {"users": {id: {"exempt": true, "super": true, "setup": {"hash", "expires", "pending": {"secret", "at"}}}}}
    "exempt": may sign in from outside without two-factor (never honored for an admin).
    "super": a super admin, who may use some server tools from outside after signing in again
    (honored only while the account is an admin with two-factor on).
    "setup": a one-time setup link; only the token's hash is kept, so the file can't be used to
    redeem it. Kept apart from auth.json, so resetting or switching off two-factor leaves these
    alone. A damaged file is set aside and the service starts with no exemptions and no links,
    which only ever asks for more, never less."""

    def __init__(self):
        self.lock = threading.Lock()
        self.users = {}
        try:
            with open(ACCESS_FILE, encoding='utf-8') as f:
                self.users = json.load(f)['users']
            if not isinstance(self.users, dict):
                raise ValueError('users is not an object')
        except FileNotFoundError:
            pass
        except (OSError, ValueError, KeyError, TypeError) as err:
            log('access.json is damaged (%s); kept as access.json.damaged' % type(err).__name__)
            self.users = {}
            try:
                os.replace(ACCESS_FILE, ACCESS_FILE + '.damaged')
            except OSError:
                pass

    def put(self, uid, user):
        """Call with the lock held. Saves one account's record (dropping a link that ran out,
        and the record when nothing is left); a write that fails changes nothing."""
        user = dict(user)
        setup = user.get('setup')
        if not isinstance(setup, dict) or setup.get('expires', 0) <= time.time():
            user.pop('setup', None)
        if not user.get('exempt'):
            user.pop('exempt', None)
        if not user.get('super'):
            user.pop('super', None)
        users = dict(self.users)
        if user:
            users[uid] = user
        else:
            users.pop(uid, None)
        write_state(ACCESS_FILE, users)
        self.users = users

    def exempt(self, uid):
        with self.lock:
            return self.users.get(uid, {}).get('exempt') is True

    def exempt_ids(self):
        with self.lock:
            return sorted(uid for uid, user in self.users.items() if user.get('exempt') is True)

    def set_exempt(self, uid, on):
        with self.lock:
            user = self.users.get(uid, {})
            if (user.get('exempt') is True) != on:
                self.put(uid, {**user, 'exempt': on})

    def is_super(self, uid):
        with self.lock:
            return self.users.get(uid, {}).get('super') is True

    def super_ids(self):
        with self.lock:
            return sorted(uid for uid, user in self.users.items() if user.get('super') is True)

    def set_super(self, uid, on):
        with self.lock:
            user = self.users.get(uid, {})
            if (user.get('super') is True) != on:
                self.put(uid, {**user, 'super': on})

    def setup_links(self):
        """{id: expires} for the links that still work."""
        now = time.time()
        with self.lock:
            return {uid: user['setup']['expires'] for uid, user in self.users.items()
                    if isinstance(user.get('setup'), dict) and user['setup'].get('expires', 0) > now}

    def new_link(self, uid):
        """A new setup link for the account, replacing its old one. Returns (token, expires)."""
        token = secrets.token_urlsafe(32)
        expires = int(time.time()) + SETUP_FOR
        with self.lock:
            self.put(uid, {**self.users.get(uid, {}), 'setup': {'hash': link_hash(token), 'expires': expires}})
        return token, expires

    def cancel_link(self, uid):
        with self.lock:
            user = self.users.get(uid, {})
            if 'setup' in user:
                self.put(uid, {k: v for k, v in user.items() if k != 'setup'})

    def find_link(self, token):
        """The account a setup token is for, or '' when it's wrong, ran out, or was used."""
        if not isinstance(token, str) or not re.fullmatch(SETUP_TOKEN, token):
            return ''
        wanted, now, found = link_hash(token), time.time(), ''
        with self.lock:
            for uid, user in self.users.items():   # every link is compared, so timing says nothing
                setup = user.get('setup')
                if isinstance(setup, dict) and hmac.compare_digest(setup.get('hash', ''), wanted) \
                        and setup.get('expires', 0) > now and not found:
                    found = uid
        return found

    def link_secret(self, uid, token):
        """A new secret for the link's account to scan, kept with the link until finish (or
        PENDING_FOR). '' when the link changed meanwhile."""
        secret = base64.b32encode(secrets.token_bytes(20)).decode()
        with self.lock:
            user = self.users.get(uid, {})
            setup = user.get('setup')
            if not isinstance(setup, dict) or setup.get('hash') != link_hash(token):
                return ''
            self.put(uid, {**user, 'setup': {**setup, 'pending': {'secret': secret, 'at': int(time.time())}}})
        return secret

    def pending(self, uid, token):
        """The secret start handed out for this link, or '' when there's none (or it waited too long)."""
        with self.lock:
            setup = self.users.get(uid, {}).get('setup')
            if not isinstance(setup, dict) or setup.get('hash') != link_hash(token):
                return ''
            pending = setup.get('pending') or {}
            if time.time() - pending.get('at', 0) > PENDING_FOR:
                return ''
            return pending.get('secret', '')

    def take_link(self, uid, token):
        """Uses the link up. Returns its record (for give_back), or None when it was replaced
        or used meanwhile: two redemptions side by side can't both get through."""
        with self.lock:
            user = self.users.get(uid, {})
            setup = user.get('setup')
            if not isinstance(setup, dict) or setup.get('hash') != link_hash(token):
                return None
            self.put(uid, {k: v for k, v in user.items() if k != 'setup'})
            return setup

    def give_back(self, uid, setup):
        """Puts a link back after the step that followed take_link failed, unless an admin made
        a new one meanwhile."""
        with self.lock:
            user = self.users.get(uid, {})
            if 'setup' not in user:
                self.put(uid, {**user, 'setup': setup})


class Sessions:
    """/auth/session's answers, kept SESSION_FOR seconds per token (by its hash, so the tokens
    themselves aren't held), for at most SESSIONS_KEPT tokens."""

    def __init__(self, keep=None):
        self.lock = threading.Lock()
        self.kept = {}      # hash -> (until, good), oldest first
        self.keep = keep

    def get(self, key):
        with self.lock:
            hit = self.kept.get(key)
            if hit and time.monotonic() < hit[0]:
                return hit[1]
            return None

    def put(self, key, good):
        now = time.monotonic()
        with self.lock:
            self.kept.pop(key, None)
            if len(self.kept) >= SESSIONS_KEPT:
                self.kept = {k: v for k, v in self.kept.items() if now < v[0]}
            while len(self.kept) >= SESSIONS_KEPT:
                self.kept.pop(next(iter(self.kept)))
            self.kept[key] = (now + (SESSION_FOR if self.keep is None else self.keep), good)


class RemoteUnlocks:
    """Second sign-ins from outside, in memory only (a restart asks again): a sign-in's token
    hash -> (account id, until). One opens the remote server tools for that sign-in alone, for
    REMOTE_FOR seconds; another sign-in of the same account has to sign in again itself."""

    def __init__(self):
        self.lock = threading.Lock()
        self.open = {}

    def unlock(self, key, uid):
        until = time.monotonic() + REMOTE_FOR
        with self.lock:
            now = time.monotonic()
            self.open = {k: v for k, v in self.open.items() if v[1] > now}
            while len(self.open) >= SESSIONS_KEPT:
                self.open.pop(next(iter(self.open)))
            self.open[key] = (uid, until)
        return int(REMOTE_FOR)

    def left(self, key, uid):
        """Seconds this sign-in has left, for this account; 0 when it isn't open."""
        with self.lock:
            hit = self.open.get(key)
        if not hit or hit[0] != uid:
            return 0
        return max(0, int(hit[1] - time.monotonic()))

    def close(self, key):
        with self.lock:
            self.open.pop(key, None)


class CastLinks:
    """Cast links, in memory only: id -> the item, the sign-in that made it, and when it ends.
    The token is what nginx sends to Jellyfin for the TV, so it never goes in an address."""

    def __init__(self):
        self.lock = threading.Lock()
        self.links = {}     # id -> {'item', 'token', 'until' (monotonic)}, oldest first

    def new(self, item, token, life):
        now = time.monotonic()
        with self.lock:
            self.links = {k: v for k, v in self.links.items() if now < v['until']}
            mine = [k for k, v in self.links.items() if hmac.compare_digest(v['token'].encode(), token.encode())]
            for k in mine[:max(0, len(mine) - CAST_PER_TOKEN + 1)]:
                del self.links[k]
            while len(self.links) >= CAST_KEPT:
                self.links.pop(next(iter(self.links)))
            link = secrets.token_hex(16)
            self.links[link] = {'item': item, 'token': token, 'until': now + life}
            return link

    def get(self, link):
        with self.lock:
            hit = self.links.get(link)
            if hit and time.monotonic() >= hit['until']:
                del self.links[link]
                hit = None
            return hit

    def revoke(self, token, link=None):
        """Ends one of this token's links, or all of them. Returns how many ended."""
        with self.lock:
            gone = [k for k, v in self.links.items()
                    if hmac.compare_digest(v['token'].encode(), token.encode()) and (link is None or k == link)]
            for k in gone:
                del self.links[k]
            return len(gone)


def cast_request(uri):
    """(link id, item id) from a cast address as the TV sent it (nginx's X-Original-URI, the
    address before any cleaning up), or why it's refused (a few words, never the address)."""
    if len(uri) > 4096:
        return 'too long'
    path, _, query = uri.partition('?')
    found = CAST_PATH.fullmatch(path)
    if not found:
        return 'not a cast address'
    for part in query.split('&') if query else ():
        key, _, value = part.partition('=')
        if not CAST_KEY.fullmatch(key) or not CAST_VALUE.fullmatch(value):
            return 'odd option'
        if key.lower() in CAST_REFUSED or (key.lower() == 'subtitlemethod' and value.lower() not in ('', 'encode')):
            return 'refused option'
    return found.group('link'), found.group('video') or found.group('image')


class Limiter:
    """Counts failed tries per key inside a sliding window. Keys are short (hashes, ids,
    addresses), and one is only kept while it has a try in the window, so what a stranger can
    make this hold is bounded.

    The counts are kept in fails.json too, so restarting the service doesn't wipe them:
    {"version": 1, "fails": {key: [times]}}, times as Unix time. In memory they are on the
    monotonic clock, which a change of the system clock can't move; they are turned into Unix
    time only for the file. save() writes them when something changed; main() calls it every
    SAVE_EVERY seconds and when the service stops."""

    def __init__(self, path=None):
        self.lock = threading.Lock()
        self.save_lock = threading.Lock()   # one write at a time
        self.fails = {}     # key -> [times]
        self.path = path
        self.changed = False

    def load(self):
        """Reads fails.json, keeping the tries still inside the window. A damaged file is set
        aside and the counts start empty: sign-in must keep working."""
        if not self.path:
            return
        try:
            with open(self.path, encoding='utf-8') as f:
                saved = json.load(f)['fails']
            if not isinstance(saved, dict):
                raise ValueError('fails is not an object')
            wall, mono = time.time(), time.monotonic()
            fails = {}
            for key, times in saved.items():
                if not isinstance(key, str) or len(key) > 200 or not isinstance(times, list):
                    raise ValueError('not a list of tries')
                if not all(isinstance(t, (int, float)) and not isinstance(t, bool) for t in times):
                    raise ValueError('not a time')
                # A time ahead of the clock (it was set back) counts as now, not as later.
                kept = sorted(mono - (wall - min(t, wall)) for t in times if wall - t < WINDOW)
                if kept:
                    fails[key] = kept
            with self.lock:
                self.fails = dict(list(fails.items())[:10000])
        except FileNotFoundError:
            pass
        except (OSError, ValueError, KeyError, TypeError) as err:
            log('fails.json is damaged (%s); kept as fails.json.damaged' % type(err).__name__)
            try:
                os.replace(self.path, self.path + '.damaged')
            except OSError:
                pass

    def save(self):
        """Writes the counts if they changed since the last time. A write that fails is tried
        again next time; signing in carries on meanwhile."""
        if not self.path:
            return
        with self.save_lock:
            with self.lock:
                if not self.changed:
                    return
                self.changed = False
                wall, mono = time.time(), time.monotonic()
                fails = {key: [round(wall - (mono - t), 3) for t in times if mono - t < WINDOW]
                         for key, times in self.fails.items()}
            fails = {key: times for key, times in fails.items() if times}
            try:
                if fails:
                    write_state(self.path, fails, 'fails')
                elif os.path.exists(self.path):
                    os.unlink(self.path)    # nothing left to remember
            except OSError as err:
                with self.lock:
                    self.changed = True
                log('could not keep the failed tries:', type(err).__name__)

    def start(self, limits):
        """limits: {key: allowed}. Returns (seconds to wait, None) when any key is used up.
        Otherwise books a try against each key and returns (0, its stamp); the try counts as
        failed until forgiven, so tries sent side by side can't get past the limit."""
        now = time.monotonic()
        with self.lock:
            if len(self.fails) > 10000:     # drop keys with nothing left in the window
                self.fails = {k: v for k, v in self.fails.items() if v and now - v[-1] < WINDOW}
            wait = 0
            kept = {}
            for key, allowed in limits.items():
                kept[key] = [t for t in self.fails.get(key, ()) if now - t < WINDOW]
                if len(kept[key]) >= allowed:
                    wait = max(wait, kept[key][len(kept[key]) - allowed] + WINDOW - now)
            if wait:
                return max(1, int(wait + 0.999)), None
            for key, times in kept.items():
                times.append(now)
                self.fails[key] = times
            self.changed = True
            return 0, now

    def forgive(self, keys, stamp):
        """Takes back the try booked at `stamp`: it didn't fail."""
        with self.lock:
            for key in keys:
                times = self.fails.get(key, [])
                if stamp in times:
                    times.remove(stamp)
                    self.changed = True
                if not times:
                    self.fails.pop(key, None)

    def clear(self, key):
        with self.lock:
            if self.fails.pop(key, None) is not None:
                self.changed = True


def addr_key(ip):
    """What tries from an address are counted under: the address, or for IPv6 its /64, since
    one device or household has all of that to pick from."""
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return 'local'
    if addr.version == 6 and addr.ipv4_mapped:
        addr = addr.ipv4_mapped
    if addr.version == 6:
        return '%s/64' % ipaddress.ip_address(int(addr) >> 64 << 64)
    return str(addr)


def name_key(name, addr):
    """What wrong passwords for a typed name from one address are counted under. Letter case
    and look-alike spellings count as one name, the way Jellyfin finds accounts; hashed, so
    the limiter never holds what was typed."""
    name = unicodedata.normalize('NFKC', name.strip()).casefold()
    return 'name:' + hashlib.sha256((name + '\n' + addr).encode('utf-8', 'replace')).hexdigest()


def home_nets(text):
    """The networks in WAPA_HOME_NETS. One that can't be read is left out (and logged): that
    makes home smaller, which asks for two-factor more often, never less."""
    nets = []
    for word in text.split():
        try:
            nets.append(ipaddress.ip_network(word, strict=False))
        except ValueError:
            log('WAPA_HOME_NETS: %r is not a network; left out' % word[:60])
    return nets


HOME_NETS = home_nets(HOME_NETS_TEXT)


def at_home(ip):
    """True when the address is in one of the home networks. An IPv4 address written as IPv6
    (::ffff:192.168.1.5) counts as itself; no address, or one that can't be read, is outside."""
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return False
    if addr.version == 6 and addr.ipv4_mapped:
        addr = addr.ipv4_mapped
    return any(addr in net for net in HOME_NETS)


# ---------- Jellyfin ----------

# No proxy from the environment, and no following redirects: Jellyfin is asked directly.
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)


class JellyfinDown(Exception):
    """Jellyfin didn't answer, or answered with something that isn't JSON."""


def jellyfin(method, path, auth, body=None):
    """Returns (status, body bytes). Status 0 means Jellyfin didn't answer."""
    headers = {'Authorization': auth, 'Accept': 'application/json'}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers['Content-Type'] = 'application/json'
    req = urllib.request.Request(JF + path, data=data, method=method, headers=headers)
    try:
        with opener.open(req, timeout=JF_TIMEOUT) as res:
            return res.status, res.read(4 * 1024 * 1024)
    except urllib.error.HTTPError as err:
        return err.code, b''
    except (OSError, ValueError):   # refused, timed out, cut off
        return 0, b''


TOKEN = r'[A-Za-z0-9._~+/=-]{1,512}'


def sign_out(client, token):
    """Signs out the token Jellyfin just issued. Returns whether Jellyfin confirmed it."""
    if not isinstance(token, str) or not re.fullmatch(TOKEN, token):
        return False
    status, _ = jellyfin('POST', '/Sessions/Logout', '%s, Token="%s"' % (client, token))
    return 200 <= status < 300


def clean_id(value):
    """An account id as 32 lowercase hex digits, or ''."""
    uid = value.replace('-', '').lower() if isinstance(value, str) else ''
    return uid if re.fullmatch(r'[0-9a-f]{32}', uid) else ''


def is_admin(user):
    """Whether a Jellyfin user (from /Users/Me, /Users/{id}, or a sign-in) is an administrator.
    One without a readable Policy counts as one, so it can never be exempt from two-factor."""
    policy = user.get('Policy') if isinstance(user, dict) else None
    return not isinstance(policy, dict) or policy.get('IsAdministrator') is not False


def jf_key():
    """The Jellyfin API key from WAPA_JF_KEY_FILE, or '' when there isn't a usable one."""
    if not JF_KEY_FILE:
        return ''
    try:
        with open(JF_KEY_FILE, encoding='utf-8') as f:
            key = f.read(4096).strip()
    except (OSError, ValueError):
        return ''
    return key if re.fullmatch(JF_KEY, key) else ''


def key_auth(key):
    """The sign-in header for calls made with the API key, as this service itself."""
    return 'MediaBrowser Client="wapa-box", Device="wapa-auth", DeviceId="wapa-auth", Version="1", Token="%s"' % key


def jf_user(key, uid):
    """(status, the account as Jellyfin has it, or None) asked with the API key."""
    status, raw = jellyfin('GET', '/Users/%s' % uid, key_auth(key))
    try:
        user = json.loads(raw) if status == 200 else None
    except ValueError:
        return 502, None
    if status == 200 and not isinstance(user, dict):
        return 502, None
    return status, user


def set_password(key, uid, password):
    """Sets an account's Jellyfin password with the API key; True when Jellyfin took it.
    Jellyfin 10.9 and newer take POST /Users/Password?userId=; older ones only the
    /Users/{id}/Password spelling, which newer ones mark as going away."""
    body = {'NewPw': password, 'ResetPassword': False}
    status, _ = jellyfin('POST', '/Users/Password?userId=%s' % uid, key_auth(key), body)
    if status in (404, 405):
        status, _ = jellyfin('POST', '/Users/%s/Password' % uid, key_auth(key), body)
    return 200 <= status < 300


# ---------- AniList ----------

def anilist_client():
    """The household's AniList client id as setup.sh saved it, or ''. Read each time, so one
    saved while the service runs is used without restarting it."""
    try:
        with open(CONF, encoding='utf-8') as f:
            found = re.findall(r'^ANILIST_CLIENT_ID=([0-9]{1,10})[ \t]*$', f.read(), re.M)
    except (OSError, ValueError):
        return ''
    return found[-1] if found else ''


def anilist(token, query, variables):
    """One GraphQL call to AniList as the linked account. Returns (data, '') or (None, what went
    wrong): token (AniList doesn't take it any more), busy (asked to slow down), unreachable,
    or refused (any other answer)."""
    body = json.dumps({'query': query, 'variables': variables}).encode()
    req = urllib.request.Request(ANILIST, data=body, method='POST', headers={
        'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json',
        'Accept': 'application/json', 'User-Agent': 'wapa-box'})
    try:
        with opener.open(req, timeout=ANILIST_TIMEOUT) as res:
            raw = res.read(1024 * 1024)
    except urllib.error.HTTPError as err:
        if err.code == 429:
            return None, 'busy'
        try:
            said = err.read(64 * 1024).decode('utf-8', 'replace').lower()
        except OSError:
            said = ''
        # A token that ran out (they last a year) or was revoked: 401, or 400 "Invalid token".
        return None, 'token' if err.code == 401 or (err.code == 400 and 'token' in said) else 'refused'
    except (OSError, ValueError):   # refused, timed out, cut off
        return None, 'unreachable'
    try:
        result = json.loads(raw)
        data = result.get('data')
    except (ValueError, AttributeError):
        return None, 'refused'
    if result.get('errors') or not isinstance(data, dict):
        return None, 'refused'
    return data, ''


VIEWER = 'query { Viewer { id name } }'
# The show, and the linked account's own entry for it (null when it isn't on their list).
MEDIA = ('query ($id: Int) { Media(id: $id, type: ANIME) { id episodes title { userPreferred } '
         'mediaListEntry { status progress } } }')
SAVE = ('mutation ($mediaId: Int, $progress: Int, $status: MediaListStatus) { '
        'SaveMediaListEntry(mediaId: $mediaId, progress: $progress, status: $status) { id status progress } }')
# The shows on an account's Watching and Planning lists: their ids only, nothing else.
FOLLOWING = ('query ($id: Int) { MediaListCollection(userId: $id, type: ANIME, status_in: [CURRENT, PLANNING]) '
             '{ lists { status entries { mediaId } } } }')
FOLLOWING_FOR = 600     # seconds an account's list is kept before AniList is asked again

ANILIST_TROUBLE = {
    'token': "AniList didn't accept the link any more. Unlink, then link again.",
    'busy': 'AniList asked to slow down, so this episode was not sent.',
    'unreachable': "AniList didn't answer, so this episode was not sent.",
    'refused': 'AniList turned the update down.',
}
STATUS_WORDS = {'CURRENT': 'watching', 'REPEATING': 'rewatching', 'COMPLETED': 'completed'}


def list_update(entry, episode, episodes):
    """(status, progress) to save after watching `episode`, or None to leave the list alone.
    entry: the account's entry for the show ({"status", "progress"}) or None; episodes: how many
    the show has (None while it's airing). Progress never goes back, and a show marked completed
    stays so: watching it again is the person's to note on AniList."""
    status = (entry or {}).get('status')
    progress = (entry or {}).get('progress') or 0
    if status == 'COMPLETED' or (status not in (None, 'PLANNING') and progress >= episode):
        return None
    if episodes and episode >= episodes:
        return 'COMPLETED', episode
    return ('REPEATING' if status == 'REPEATING' else 'CURRENT'), episode


def anilist_id(item):
    """The AniList id in a Jellyfin item's ProviderIds (Jellyfin's AniList plugin sets it), or
    None. Other ids (AniDB, Shoko's) aren't used."""
    ids = (item or {}).get('ProviderIds')
    if not isinstance(ids, dict):
        return None
    for key, value in ids.items():
        if isinstance(key, str) and key.lower() == 'anilist' and isinstance(value, str) \
                and re.fullmatch(r'[0-9]{1,9}', value.strip()):
            return int(value) or None
    return None


def following(token, anilist_user):
    """({"current": [ids], "planning": [ids]}, '') for a linked account, or (None, what went
    wrong). Only the two lists are asked for, so paused, dropped and finished shows are left out."""
    data, trouble = anilist(token, FOLLOWING, {'id': anilist_user})
    lists = ((data or {}).get('MediaListCollection') or {}).get('lists')
    if trouble or not isinstance(lists, list):
        return None, trouble or 'refused'
    found = {'CURRENT': set(), 'PLANNING': set()}
    for one in lists:
        if not isinstance(one, dict) or one.get('status') not in found:
            continue
        for entry in one.get('entries') or []:
            media = entry.get('mediaId') if isinstance(entry, dict) else None
            if isinstance(media, int) and not isinstance(media, bool) and 0 < media < 10 ** 9:
                found[one['status']].add(media)
    return {'current': sorted(found['CURRENT'])[:5000], 'planning': sorted(found['PLANNING'])[:5000]}, ''


class Following:
    """Each account's following list, kept FOLLOWING_FOR seconds so the Airing page (opened
    often, from several devices) doesn't ask AniList every time. Kept with the token it was read
    with, so linking again (or another AniList account) is seen at once."""

    def __init__(self):
        self.lock = threading.Lock()
        self.kept = {}

    def get(self, uid, token):
        with self.lock:
            hit = self.kept.get(uid)
            if hit and hit[0] == token and time.time() - hit[1] < FOLLOWING_FOR:
                return hit[2]
        return None

    def put(self, uid, token, lists):
        with self.lock:
            now = time.time()
            self.kept = {k: v for k, v in self.kept.items() if now - v[1] < FOLLOWING_FOR}
            self.kept[uid] = (token, now, lists)


def update_list(token, media_id, episode):
    """Moves the account's AniList entry for a show up to `episode`: two calls, one to read the
    entry and one to save it. Returns (saved, failed, or skipped; the text for Settings, or ''
    when there's nothing to tell; a note for the log, which gets no titles or ids)."""
    data, trouble = anilist(token, MEDIA, {'id': media_id})
    media = (data or {}).get('Media')
    if trouble or not isinstance(media, dict):
        trouble = trouble or 'refused'
        return 'failed', ANILIST_TROUBLE[trouble], 'failed: ' + trouble
    title = (media.get('title') or {}).get('userPreferred')
    title = title[:200] if isinstance(title, str) and title else 'AniList show %d' % media_id
    episodes = media.get('episodes') if isinstance(media.get('episodes'), int) else None
    if episodes and episode > episodes:
        return 'skipped', '%s: episode %d is past its last (%d), so it was not sent. The show may be matched ' \
                      'to the wrong season on AniList.' % (title, episode, episodes), 'skipped: past the last episode'
    change = list_update(media.get('mediaListEntry'), episode, episodes)
    if not change:
        return 'skipped', '', 'skipped: list is ahead'
    status, progress = change
    data, trouble = anilist(token, SAVE, {'mediaId': media_id, 'progress': progress, 'status': status})
    if trouble or not isinstance((data or {}).get('SaveMediaListEntry'), dict):
        trouble = trouble or 'refused'
        return 'failed', ANILIST_TROUBLE[trouble], 'failed: ' + trouble
    return 'saved', '%s: episode %d, %s' % (title, progress, STATUS_WORDS[status]), 'saved'


# ---------- requests ----------

store = None
links = None
access = None
sessions = Sessions()
# /auth/admin-tools' answers: kept only a few seconds, so switching two-factor off (or losing
# admin rights) closes the server tools almost at once.
tool_sessions = Sessions(min(SESSION_FOR, 10))
ANILIST_PATHS = (('GET', '/auth/anilist'), ('POST', '/auth/anilist/link'), ('POST', '/auth/anilist/unlink'),
                 ('POST', '/auth/anilist/enable'), ('POST', '/auth/anilist/watched'),
                 ('GET', '/auth/anilist/following'))
followed = Following()
cast_links = CastLinks()
remote = RemoteUnlocks()
limiter = Limiter(FAILS_FILE)


class Handler(BaseHTTPRequestHandler):
    server_version = 'wapa-auth'
    sys_version = ''
    timeout = CLIENT_TIMEOUT

    def address_string(self):   # a unix socket has no client address
        return '-'

    def log_message(self, *args):   # the default log line could carry more than we want
        pass

    def answer(self, status, body=None, note='', quiet=False, headers=()):
        """body: a dict (sent as JSON), bytes (sent as they are), or None. quiet: not logged
        (/auth/session answers from memory, which nginx asks for on every request). headers:
        more (name, value) pairs to send."""
        data = json.dumps(body).encode() if isinstance(body, dict) else (body or b'')
        try:
            self.send_response(status)
            if data or status != 204:
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
            if isinstance(body, dict) and 'retryAfter' in body:
                self.send_header('Retry-After', str(body['retryAfter']))
            for name, value in headers:
                self.send_header(name, value)
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Connection', 'close')
            self.end_headers()
            self.wfile.write(data)
        except OSError:
            pass    # the client went away
        self.close_connection = True
        # Only the path, never the query string; the address is nginx's X-Real-IP.
        if not quiet:
            log(self.command, self.path.split('?')[0][:80], status, self.addr(), note)

    def fail(self, status, error, note='', quiet=False, **more):
        self.answer(status, {'error': error, **more}, note or error, quiet)

    def addr(self):
        ip = self.headers.get('X-Real-IP', '') if self.headers else ''
        return ip if re.fullmatch(r'[0-9A-Fa-f:.]{2,45}', ip) else 'local'

    def auth_header(self):
        """The client's sign-in header as (who the client is, its token or ''); ('', '') when
        it isn't one. The header isn't handed to Jellyfin as it came: it must be a plain list
        of key="value" and is written again from its parts, so nothing odd in it (an open
        quote, a second Token) can change what a token added to it means to Jellyfin.
        The browser app sends Authorization: MediaBrowser ...; the older X-Emby-Authorization
        is still read when that's missing. Either way Jellyfin is asked with Authorization."""
        parts = self.auth_parts()
        client = ', '.join('%s="%s"' % (key, parts[key]) for key in ('Client', 'Device', 'DeviceId', 'Version')
                           if key in parts)
        token = parts.get('Token', '')
        if not client:
            return '', ''
        return 'MediaBrowser ' + client, token if re.fullmatch(TOKEN, token) else ''

    def auth_parts(self):
        """The sign-in header's key="value" parts, or {} when it isn't a plain list of them."""
        auth = self.headers.get('Authorization') or self.headers.get('X-Emby-Authorization') or ''
        part = r'\s*\w+="[^"]*"\s*'
        if len(auth) > 2048 or not re.fullmatch(r'(?:MediaBrowser|Emby) %s(?:,%s)*' % (part, part), auth, re.ASCII):
            return {}
        if not re.fullmatch(r'[\x20-\x7e]+', auth):
            return {}
        return dict(re.findall(r'(\w+)="([^"]*)"', auth, re.ASCII))

    def body(self):
        """The request's JSON object, or None after answering with the error."""
        length = self.headers.get('Content-Length', '')
        if not length.isdigit():
            return self.fail(400, 'bad_request')
        if int(length) > MAX_BODY:
            return self.fail(413, 'too_large')
        try:
            data = json.loads(self.rfile.read(int(length)).decode('utf-8'))
        except (ValueError, OSError):
            return self.fail(400, 'bad_request')
        if not isinstance(data, dict):
            return self.fail(400, 'bad_request')
        return data

    def me(self):
        """(account id, name, is admin) for the request's sign-in, or None after answering."""
        client, token = self.auth_header()
        if not token:
            return self.fail(401, 'unauthorized')
        status, raw = jellyfin('GET', '/Users/Me', '%s, Token="%s"' % (client, token))
        if status in (401, 403):
            return self.fail(401, 'unauthorized')
        try:
            user = json.loads(raw) if status == 200 else None
            uid = clean_id(user['Id'])
            name = user.get('Name') if isinstance(user.get('Name'), str) else ''
            admin = (user.get('Policy') or {}).get('IsAdministrator') is True
        except (ValueError, TypeError, KeyError, AttributeError):
            return self.fail(502, 'server')
        if not uid:
            return self.fail(502, 'server')
        return uid, name, admin

    def do_GET(self):
        self.route()

    def do_POST(self):
        self.route()

    def route(self):
        try:
            path = self.path.split('?')[0]
            what = (self.command, path)
            if what == ('POST', '/auth/login'):
                return self.login()
            if what == ('GET', '/auth/session'):
                return self.session()
            if what == ('GET', '/auth/admin-tools'):
                return self.admin_tools()
            if what == ('GET', '/auth/admin-gate'):
                return self.admin_tools(home_needs_code=False)
            if what == ('POST', '/auth/remote/unlock'):
                return self.remote_unlock()
            if what in (('POST', '/auth/setup/start'), ('POST', '/auth/setup/finish')):
                return self.redeem(path.endswith('finish'))
            if what == ('GET', '/cast/check'):
                return self.cast_check()
            if what == ('GET', '/auth/cast'):
                return self.answer(200, {'home': at_home(self.addr()), 'base': CAST_BASE})
            if what == ('POST', '/auth/cast/revoke'):
                return self.cast_revoke()
            # Admin pages that name an account: /auth/<what>/<account id>.
            named = re.fullmatch(r'/auth/(2fa/reset|2fa/exempt|setup/new|setup/cancel|super)/([0-9A-Fa-f-]{32,36})', path)
            reset = named and named.group(1) == '2fa/reset'
            if what not in (('GET', '/auth/2fa'), ('POST', '/auth/2fa/setup'),
                            ('POST', '/auth/2fa/enable'), ('POST', '/auth/2fa/disable'),
                            ('GET', '/auth/2fa/users'), ('POST', '/auth/cast/new'),
                            ('GET', '/auth/remote'), ('POST', '/auth/remote/lock')) + ANILIST_PATHS \
                    and not (named and self.command == 'POST'):
                return self.fail(404, 'not_found')
            length = self.headers.get('Content-Length') or '0'
            if not length.isdigit():
                return self.fail(400, 'bad_request')
            if int(length) > MAX_BODY:
                return self.fail(413, 'too_large')
            me = self.me()
            if not me:
                return
            uid, name, admin = me
            if what == ('GET', '/auth/2fa'):
                return self.answer(200, {**store.status(uid), 'admin': admin})
            if what == ('POST', '/auth/2fa/setup'):
                return self.new_secret(uid, name)
            if what in (('POST', '/auth/2fa/enable'), ('POST', '/auth/2fa/disable')):
                return self.confirm(uid, path.endswith('enable'))
            if what in ANILIST_PATHS:
                return self.anilist(uid, path)
            if what == ('POST', '/auth/cast/new'):
                return self.cast_new(uid)
            if what == ('GET', '/auth/remote'):
                return self.remote_state(uid, admin)
            if what == ('POST', '/auth/remote/lock'):
                remote.close(self.token_key())
                return self.answer(204, note='remote tools closed for ' + uid)
            if not admin:
                return self.fail(403, 'forbidden')
            if not named:
                return self.answer(200, {'users': store.enabled_ids(), 'exempt': access.exempt_ids(), 'super': access.super_ids(),
                                         'setupLinks': access.setup_links(), 'setupAvailable': bool(jf_key())})
            target = clean_id(named.group(2))
            if not target:
                return self.fail(404, 'not_found')
            if reset:
                if target == uid:   # an admin's own is switched off with a code, like anyone's
                    return self.fail(403, 'forbidden', 'own account: needs a code')
                store.reset(target)
                limiter.clear('id:' + target)   # a fresh start for whoever was locked out
                return self.answer(204, note='reset by ' + uid)
            if named.group(1) == '2fa/exempt':
                return self.exempt(uid, target)
            if named.group(1) == 'super':
                return self.set_super(uid, target)
            if named.group(1) == 'setup/cancel':
                access.cancel_link(target)
                return self.answer(204, note='setup link cancelled by ' + uid)
            return self.new_link(uid, target)
        except OSError as err:      # auth.json couldn't be written (disk full?); nothing changed
            log('could not save:', type(err).__name__)
            self.fail(500, 'server')
        except Exception as err:    # a bug answers 500 instead of hanging nginx; no details
            log('error:', type(err).__name__)
            self.fail(500, 'server')

    def checked(self, uid, check):
        """Runs check() (true when the code was right) as one counted try for the account.
        Returns the error to answer with, or None. Wrong codes count the same wherever they
        are typed (signing in, or these settings from a session that's signed in already), so
        there is one small number of guesses per account, whoever is guessing from wherever."""
        key = 'id:' + uid
        wait, stamp = limiter.start({key: TRIES})
        if wait:
            return {'status': 429, 'error': 'slow_down', 'retryAfter': wait}
        try:
            good = check()
        except Exception:
            limiter.forgive([key], stamp)   # our trouble, not a wrong guess
            raise
        if good is None:
            limiter.forgive([key], stamp)
        elif good:
            limiter.clear(key)
        else:
            return {'status': 403, 'error': 'bad_code'}
        return None

    def typed_code(self):
        """The request's "Code" as typed, '' when there is none, or None after answering."""
        data = self.body()
        if data is None:
            return None
        code = data.get('Code')
        if code is None:
            return ''
        if not isinstance(code, str) or len(code) > 64:
            self.fail(400, 'bad_request')
            return None
        return code.strip()

    def refuse(self, error):
        self.fail(error.pop('status'), error.pop('error'), **error)

    def new_secret(self, uid, name):
        """A new secret to scan. An account that has two-step sign-in on must give its current
        code (or a recovery code) first: otherwise whoever holds a signed-in session could
        move the second step to their own phone."""
        if store.enabled(uid):
            if not int(self.headers.get('Content-Length') or 0):
                return self.fail(403, 'code_required')
            code = self.typed_code()
            if code is None:
                return
            if not code:
                return self.fail(403, 'code_required')
            error = self.checked(uid, lambda: store.check(uid, code))
            if error:
                return self.refuse(error)
        secret = store.setup(uid)
        label = urllib.parse.quote('wapa-box:' + (name or 'account'), safe=':')
        uri = 'otpauth://totp/%s?secret=%s&issuer=wapa-box' % (label, secret)
        self.answer(200, {'secret': secret, 'uri': uri}, 'new secret')

    def confirm(self, uid, enable):
        """Switches two-step sign-in on or off for the signed-in account; both need a code."""
        code = self.typed_code()
        if code is None:
            return
        if not code:
            return self.fail(400, 'bad_request')
        if enable:
            codes = []

            def check():
                codes.append(store.enable(uid, clean_code(code)))
                return None if codes[0] == 'no_setup' else codes[0] != 'bad_code'
            error = self.checked(uid, check)
            if error:
                return self.refuse(error)
            if codes[0] == 'no_setup':
                return self.fail(409, 'no_setup')
            return self.answer(200, {'recoveryCodes': codes[0]}, 'switched on for ' + uid)
        error = self.checked(uid, lambda: store.check(uid, code, switch_off=True))
        if error:
            return self.refuse(error)
        self.answer(204, note='switched off for ' + uid)

    def https_refused(self):
        """True after answering, when only HTTPS may sign in and nginx says this came over
        plain HTTP (or doesn't say). Checked before anything is read, so nothing typed counts."""
        if REQUIRE_HTTPS and (self.headers.get('X-Forwarded-Proto') or '').strip().lower() != 'https':
            self.fail(403, 'https_required')
            return True
        return False

    def login(self):
        if self.https_refused():
            return
        data = self.body()
        if data is None:
            return
        name, password, code = data.get('Username'), data.get('Pw'), data.get('Code')
        client, _ = self.auth_header()  # a new sign-in carries no old token
        if (not isinstance(name, str) or not name.strip() or len(name) > MAX_NAME
                or not isinstance(password, str) or not (code is None or isinstance(code, str)) or not client):
            return self.fail(400, 'bad_request')

        # Wrong passwords count per name and address together, and per address. Not per name
        # alone: then anyone who knows a name could keep its owner locked out from afar.
        addr = 'addr:' + addr_key(self.addr())
        pair = name_key(name, addr)
        wait, stamp = limiter.start({pair: TRIES, addr: ADDR_TRIES})
        if wait:
            return self.fail(429, 'slow_down', retryAfter=wait)

        status, raw = jellyfin('POST', '/Users/AuthenticateByName', client, {'Username': name, 'Pw': password})
        if status in (401, 403):    # wrong name or password, or the account is switched off
            return self.fail(401, 'bad_login')
        try:
            result = json.loads(raw) if status == 200 else None
            token = result['AccessToken']
            uid = clean_id(result['User']['Id'])
            admin = is_admin(result['User'])
        except (ValueError, TypeError, KeyError):
            result = None
        if not result or not uid or not token:
            limiter.forgive([pair, addr], stamp)    # Jellyfin's trouble, not a wrong guess
            return self.fail(502, 'server')
        limiter.clear(pair)     # the password was right

        # From here the token must not survive a missing or wrong code, whatever else happens.
        on = store.enabled(uid)
        try:
            error = self.second_step(uid, code) if on else self.without_code(uid, admin)
        except Exception:
            limiter.forgive([addr], stamp)
            sign_out(client, token)
            raise
        if error is None:
            limiter.forgive([addr], stamp)
            return self.answer(200, raw, 'signed in with a code' if on else 'signed in')
        revoked = sign_out(client, token)
        if error['error'] != 'bad_code':    # being asked for the code, or told to wait: no guess
            limiter.forgive([addr], stamp)
        note = error['error'] + ('' if revoked else ' (Jellyfin did not confirm the sign-out)')
        self.fail(error.pop('status'), error.pop('error'), note, **error)

    def second_step(self, uid, code):
        """The error to answer a sign-in with when its password was right and the account has
        two-step sign-in, or None."""
        if code is None or not code.strip():
            return {'status': 401, 'error': 'code_required'}
        error = self.checked(uid, lambda: store.check(uid, code))
        if error and error['error'] == 'bad_code':
            error['status'] = 401
        return error

    def without_code(self, uid, admin):
        """The error to answer a sign-in with when its password was right and the account has
        no two-step sign-in, or None. At home that's fine, as it always was. From outside it
        takes an admin's exemption, which an admin account never has: one that became an admin
        after it was exempted loses the exemption here."""
        if at_home(self.addr()):
            return None
        if access.exempt(uid):
            if not admin:
                return None
            access.set_exempt(uid, False)
            log('exemption dropped for', uid, '(now an admin)')
        return {'status': 403, 'error': 'twofactor_required', 'message': TWOFACTOR_MESSAGE}

    # ---------- for nginx ----------

    def session(self):
        """GET /auth/session: 204 when the request carries a Jellyfin token that's good and its
        account may be here from outside (two-factor on, or exempt and not an admin), else 401.
        Both answers are kept a while per token; Jellyfin's trouble is not kept, and is a 502,
        which nginx turns away too."""
        token, auth = self.nginx_auth()
        if not token:
            return self.fail(401, 'unauthorized', quiet=True)
        key = hashlib.sha256(token.encode()).hexdigest()
        good = sessions.get(key)
        if good is None:
            good = self.session_good(auth)
            if good is None:
                return self.fail(502, 'server')
            sessions.put(key, good)
            note = 'session ' + ('good' if good else 'refused')
            return self.answer(204, note=note) if good else self.fail(401, 'unauthorized', note)
        return self.answer(204, quiet=True) if good else self.fail(401, 'unauthorized', quiet=True)

    def nginx_auth(self):
        """(token, the header to ask Jellyfin with) from a request nginx passed on, or ('', '')."""
        token = self.headers.get('X-Emby-Token', '').strip()
        client, from_header = self.auth_header()
        if from_header:
            return from_header, '%s, Token="%s"' % (client, from_header)
        if not token:
            token = self.auth_parts().get('Token', '')
        if not re.fullmatch(TOKEN, token):
            return '', ''
        # No client parts to send along: Jellyfin then keeps the token's own device as it is.
        return token, 'MediaBrowser Token="%s"' % token

    def admin_tools(self, home_needs_code=True):
        """GET /auth/admin-tools and /auth/admin-gate, for nginx in front of the server tools.
        At home, admin-tools: 204 for a Jellyfin admin with two-factor on; admin-gate (the System
        page and its reports): 204 for any Jellyfin admin. From outside (nginx sends only the
        tools that work from there): both need a super admin with two-factor on whose sign-in
        signed in again from outside in the last REMOTE_FOR seconds (POST /auth/remote/unlock).
        A 204 carries X-Wapa-User-Id and X-Wapa-User (the name, in plain letters) for the tools'
        log. 401 without a good sign-in, 403 for anyone else; the page asks /auth/2fa and
        /auth/remote to say why. Who the token is, is kept a few seconds per token."""
        token, auth = self.nginx_auth()
        if not token:
            return self.fail(401, 'unauthorized', quiet=True)
        key = hashlib.sha256(token.encode()).hexdigest()
        who = tool_sessions.get(key)
        fresh = who is None
        if fresh:
            status, raw = jellyfin('GET', '/Users/Me', auth)
            if status in (401, 403):
                who = 'unauthorized'
            else:
                try:
                    user = json.loads(raw) if status == 200 else None
                    uid = clean_id(user['Id'])
                    name = user.get('Name') if isinstance(user.get('Name'), str) else ''
                except (ValueError, TypeError, KeyError, AttributeError):
                    return self.fail(502, 'server')
                if not uid:
                    return self.fail(502, 'server')
                admin = (user.get('Policy') or {}).get('IsAdministrator') is True
                who = (uid, re.sub(r'[^A-Za-z0-9 ._@-]', '_', name)[:64].strip() or uid) if admin else 'not_admin'
            tool_sessions.put(key, who)
        if who == 'unauthorized':
            return self.fail(401, 'unauthorized', quiet=not fresh)
        if isinstance(who, str):
            return self.fail(403, who, quiet=not fresh)
        uid = who[0]
        home = at_home(self.addr())
        if home and not home_needs_code:
            why = ''
        elif not store.enabled(uid):
            why = 'twofactor_off'
        elif home:
            why = ''
        elif not access.is_super(uid):
            why = 'not_super'
        elif not remote.left(key, uid):
            why = 'remote_locked'
        else:
            why = ''
        if why:
            return self.fail(403, why, quiet=not fresh)
        return self.answer(204, quiet=not fresh, note=('admin tools for ' if home else 'remote admin tools for ') + uid,
                           headers=(('X-Wapa-User-Id', uid), ('X-Wapa-User', who[1])))

    # ---------- super admins, and the server tools from outside ----------

    def token_key(self):
        """The hash remote unlocks are kept under: the request's own sign-in token, or ''."""
        _, token = self.auth_header()
        return hashlib.sha256(token.encode()).hexdigest() if token else ''

    def remote_state(self, uid, admin):
        """GET /auth/remote: {"home", "admin", "super", "twofactor", "left" (seconds the remote
        tools stay open for this sign-in), "anySuper" (whether there is a super admin yet)}."""
        sup = admin and access.is_super(uid)
        self.answer(200, {'home': at_home(self.addr()), 'admin': admin, 'super': sup,
                          'twofactor': store.enabled(uid), 'anySuper': bool(access.super_ids()),
                          'left': remote.left(self.token_key(), uid) if sup else 0}, quiet=True)

    def remote_unlock(self):
        """POST /auth/remote/unlock {"Pw", "Code"}: a super admin signs in again, password and
        code, which opens the server tools that work from outside for this sign-in, for
        REMOTE_FOR seconds: {"left"}. 403 not_super | twofactor_off | bad_code, 401 bad_login,
        429 slow_down. Wrong passwords count like signing in; wrong codes like any code."""
        if self.https_refused():
            return
        data = self.body()
        if data is None:
            return
        password, code = data.get('Pw'), data.get('Code')
        if not isinstance(password, str) or not isinstance(code, str) or len(code) > 64 or len(password) > MAX_PASSWORD:
            return self.fail(400, 'bad_request')
        me = self.me()
        if not me:
            return
        uid, name, admin = me
        if not admin or not access.is_super(uid):
            return self.fail(403, 'not_super')
        if not store.enabled(uid):
            return self.fail(403, 'twofactor_off')
        # The password is checked as a device of its own: Jellyfin ends a device's other sign-ins
        # when it signs in again, so asking as this browser would sign the page itself out.
        parts = self.auth_parts()
        parts['DeviceId'] = 'wapa-recheck-' + secrets.token_hex(8)
        client = 'MediaBrowser ' + ', '.join('%s="%s"' % (key, parts[key])
                                             for key in ('Client', 'Device', 'DeviceId', 'Version') if key in parts)
        addr = 'addr:' + addr_key(self.addr())
        pair = name_key(name, addr)
        wait, stamp = limiter.start({pair: TRIES, addr: ADDR_TRIES})
        if wait:
            return self.fail(429, 'slow_down', retryAfter=wait)
        status, raw = jellyfin('POST', '/Users/AuthenticateByName', client, {'Username': name, 'Pw': password})
        if status in (401, 403):
            return self.fail(401, 'bad_login')
        try:
            result = json.loads(raw) if status == 200 else None
            check_token = result['AccessToken']
            same = clean_id(result['User']['Id']) == uid
        except (ValueError, TypeError, KeyError):
            result = None
        if not result:
            limiter.forgive([pair, addr], stamp)
            return self.fail(502, 'server')
        sign_out(client, check_token)    # only the password was being checked
        if not same:
            limiter.forgive([pair, addr], stamp)
            return self.fail(401, 'bad_login')
        limiter.clear(pair)
        limiter.forgive([addr], stamp)
        error = self.checked(uid, lambda: store.check(uid, code))
        if error:
            return self.refuse(error)
        left = remote.unlock(self.token_key(), uid)
        self.answer(200, {'left': left}, 'remote tools opened for ' + uid)

    def set_super(self, uid, target):
        """POST /auth/super/<account id> {"On": bool}: makes an admin a super admin, or not.
        Only at home, and only by a super admin; while there is none, any admin at home may make
        the first. {"super": bool}; 403 home_only | not_super, 409 not_admin."""
        data = self.body()
        if data is None:
            return
        on = data.get('On')
        if not isinstance(on, bool):
            return self.fail(400, 'bad_request')
        if not at_home(self.addr()):
            return self.fail(403, 'home_only')
        if access.super_ids() and not access.is_super(uid):
            return self.fail(403, 'not_super')
        if on:
            client, token = self.auth_header()
            status, raw = jellyfin('GET', '/Users/%s' % target, '%s, Token="%s"' % (client, token))
            if status in (400, 404):
                return self.fail(404, 'not_found')
            try:
                user = json.loads(raw) if status == 200 else None
                found = clean_id(user['Id'])
            except (ValueError, TypeError, KeyError):
                return self.fail(502, 'server')
            if found != target:
                return self.fail(502, 'server')
            if not is_admin(user):
                return self.fail(409, 'not_admin')
        access.set_super(target, on)
        self.answer(200, {'super': on}, ('made super admin' if on else 'super admin removed') + ' by ' + uid)

    def session_good(self, auth):
        """Whether the sign-in in `auth` may use what's behind /auth/session; None when Jellyfin
        didn't answer properly."""
        status, raw = jellyfin('GET', '/Users/Me', auth)
        if status in (401, 403):
            return False
        try:
            user = json.loads(raw) if status == 200 else None
            uid = clean_id(user['Id'])
        except (ValueError, TypeError, KeyError):
            return None
        if not uid:
            return None
        return store.enabled(uid) or (access.exempt(uid) and not is_admin(user))

    # ---------- exemptions and setup links (admins) ----------

    def exempt(self, uid, target):
        """Allows (or stops allowing) an account to sign in from outside without two-factor.
        Asks Jellyfin, with the admin's own sign-in, whether the account is an admin first:
        those are never exempt."""
        data = self.body()
        if data is None:
            return
        on = data.get('Exempt')
        if not isinstance(on, bool):
            return self.fail(400, 'bad_request')
        if on:
            client, token = self.auth_header()
            status, raw = jellyfin('GET', '/Users/%s' % target, '%s, Token="%s"' % (client, token))
            if status in (400, 404):
                return self.fail(404, 'not_found')
            try:
                user = json.loads(raw) if status == 200 else None
                found = clean_id(user['Id'])
            except (ValueError, TypeError, KeyError):
                return self.fail(502, 'server')
            if found != target:
                return self.fail(502, 'server')
            if is_admin(user):
                return self.fail(409, 'admin_account')
        access.set_exempt(target, on)
        self.answer(200, {'exempt': on}, ('exempted' if on else 'exemption removed') + ' by ' + uid)

    def new_link(self, uid, target):
        """A one-time setup link for an account. Only made when it could be redeemed: with an
        API key that Jellyfin takes, for an account Jellyfin has."""
        key = jf_key()
        if not key:
            return self.fail(503, 'setup_unavailable')
        status, _ = jf_user(key, target)
        if status in (400, 404):
            return self.fail(404, 'not_found')
        if status in (401, 403):
            return self.fail(503, 'setup_unavailable', 'Jellyfin refused the API key')
        if status != 200:
            return self.fail(502, 'server')
        token, expires = access.new_link(target)
        self.answer(200, {'token': token, 'expires': expires}, 'setup link for %s by %s' % (target, uid))

    # ---------- setup links (whoever holds one) ----------

    def redeem(self, finish):
        """POST /auth/setup/start and /auth/setup/finish. A token that's wrong, ran out, or was
        used gets the same answer, and each counts as a failed try for the address, like a
        wrong password."""
        if self.https_refused():
            return
        data = self.body()
        if data is None:
            return
        token, password, code = data.get('Token'), data.get('Pw'), data.get('Code')
        if not isinstance(token, str) or (finish and (not isinstance(password, str) or not isinstance(code, str))):
            return self.fail(400, 'bad_request')
        key = jf_key()
        if not key:
            return self.fail(503, 'setup_unavailable')
        addr = 'addr:' + addr_key(self.addr())
        wait, stamp = limiter.start({addr: ADDR_TRIES})
        if wait:
            return self.fail(429, 'slow_down', retryAfter=wait)
        uid = access.find_link(token)
        if not uid:
            return self.fail(404, 'bad_link')
        limiter.forgive([addr], stamp)
        status, user = jf_user(key, uid)
        if status in (400, 404):    # the account was removed since
            return self.fail(404, 'bad_link', 'account gone')
        if status in (401, 403):
            return self.fail(503, 'setup_unavailable', 'Jellyfin refused the API key')
        if status != 200:
            return self.fail(502, 'server')
        name = user.get('Name') if isinstance(user.get('Name'), str) else ''
        if finish:
            return self.finish_setup(key, uid, name, token, password, code)
        secret = access.link_secret(uid, token)
        if not secret:
            return self.fail(404, 'bad_link')
        label = urllib.parse.quote('wapa-box:' + (name or 'account'), safe=':')
        uri = 'otpauth://totp/%s?secret=%s&issuer=wapa-box' % (label, secret)
        self.answer(200, {'name': name, 'secret': secret, 'uri': uri}, 'setup started for ' + uid)

    def finish_setup(self, key, uid, name, token, password, code):
        """Checks the new password and the code, then sets the password in Jellyfin, uses the
        link up, and switches two-factor on, in that order. The link is taken before Jellyfin
        is asked, so two tries side by side can't both use it, and given back if Jellyfin
        fails, so its trouble doesn't cost the person their link."""
        if len(password) < MIN_PASSWORD or len(password) > MAX_PASSWORD:
            return self.fail(400, 'weak_password', minLength=MIN_PASSWORD)
        secret = access.pending(uid, token)
        if not secret:
            return self.fail(409, 'no_setup')
        steps = []

        def check():
            typed = clean_code(code)
            steps.append(totp_step(secret, typed, 0) if re.fullmatch(r'[0-9]{%d}' % DIGITS, typed) else None)
            return steps[0] is not None
        error = self.checked(uid, check)
        if error:
            return self.refuse(error)
        taken = access.take_link(uid, token)
        if taken is None:
            return self.fail(404, 'bad_link', 'used meanwhile')
        try:
            ok = set_password(key, uid, password)
        except Exception:
            access.give_back(uid, taken)
            raise
        if not ok:
            access.give_back(uid, taken)
            return self.fail(502, 'server', 'Jellyfin did not take the password')
        codes = store.turn_on(uid, secret, steps[0])
        self.answer(200, {'name': name, 'recoveryCodes': codes}, 'set up by link for ' + uid)

    # ---------- AniList ----------

    def anilist(self, uid, path):
        """The /auth/anilist pages, for the signed-in account only: there is no way to name
        another account, so nobody can see or change someone else's link."""
        if path == '/auth/anilist':
            return self.answer(200, links.status(uid))
        if path == '/auth/anilist/following':
            return self.following(uid)
        if path == '/auth/anilist/unlink':
            links.unlink(uid)
            return self.answer(204, note='unlinked for ' + uid)
        data = self.body()
        if data is None:
            return
        if path == '/auth/anilist/link':
            return self.link_anilist(uid, data.get('Token'))
        if path == '/auth/anilist/enable':
            if not isinstance(data.get('On'), bool):
                return self.fail(400, 'bad_request')
            if not links.switch(uid, data['On']):
                return self.fail(409, 'not_linked')
            return self.answer(200, links.status(uid), ('on' if data['On'] else 'off') + ' for ' + uid)
        return self.watched(uid, data.get('ItemId'))

    def following(self, uid):
        """The AniList ids on the account's Watching and Planning lists. Whether list updates
        are switched on doesn't matter: this only reads. The token stays here; only ids go back,
        and the log gets neither."""
        link = links.get(uid)
        if not link or not isinstance(link.get('anilistId'), int):
            return self.answer(200, {'linked': False}, quiet=True)
        lists = followed.get(uid, link['token'])
        if lists is None:
            lists, trouble = following(link['token'], link['anilistId'])
            if trouble:
                return self.fail(502, 'anilist', 'following: ' + trouble)
            followed.put(uid, link['token'], lists)
        return self.answer(200, {'linked': True, **lists}, quiet=True)

    def link_anilist(self, uid, token):
        """Saves the token AniList showed the person, once AniList says whose it is."""
        token = token.strip() if isinstance(token, str) else ''
        if not re.fullmatch(ANILIST_TOKEN, token):
            return self.fail(400, 'bad_token')
        data, trouble = anilist(token, VIEWER, {})
        viewer = (data or {}).get('Viewer') or {}
        if trouble == 'token' or (not trouble and not isinstance(viewer.get('id'), int)):
            return self.fail(400, 'bad_token')
        if trouble:
            return self.fail(502, 'anilist', 'link: ' + trouble)
        name = viewer.get('name') if isinstance(viewer.get('name'), str) else ''
        links.link(uid, token, viewer['id'], name[:100])
        self.answer(200, links.status(uid), 'linked for ' + uid)

    def watched(self, uid, item_id):
        """An episode was finished: moves the account's AniList entry for the show up to it."""
        item_id = clean_id(item_id)
        if not item_id:
            return self.fail(400, 'bad_request')
        link = links.get(uid)
        if not link or not link['on']:
            result = 'off' if link else 'not_linked'
            return self.answer(200, {'result': result}, result)
        found = self.anime_episode(uid, item_id)
        if found is None:
            return
        if isinstance(found, str):
            return self.answer(200, {'result': 'skipped'}, 'skipped: ' + found)
        media_id, episode = found
        result, text, note = update_list(link['token'], media_id, episode)
        if text:
            links.note(uid, link['token'], result == 'saved', text)
        self.answer(200, {'result': result}, note)

    def anime_episode(self, uid, item_id):
        """(AniList id, episode number) for a Jellyfin item, why it's skipped, or None after
        answering. Asks Jellyfin with the person's own sign-in, so it only sees what they may.
        The season's AniList id comes first (a show whose seasons are separate entries on
        AniList); the show's is used for its first season only, since a second season's
        episode 3 is not episode 3 of the entry the show is matched to."""
        client, token = self.auth_header()
        auth = '%s, Token="%s"' % (client, token)

        def item(one):
            one = clean_id(one)
            if not one:
                return {}
            status, raw = jellyfin('GET', '/Users/%s/Items/%s' % (uid, one), auth)
            if status == 0 or status >= 500:
                raise JellyfinDown
            try:
                found = json.loads(raw) if status == 200 else {}
            except ValueError:
                raise JellyfinDown
            return found if isinstance(found, dict) else {}

        try:
            episode = item(item_id)
            if episode.get('Type') != 'Episode':
                return 'not an episode'
            number, season = episode.get('IndexNumber'), episode.get('ParentIndexNumber')
            if not isinstance(number, int) or number < 1:
                return 'no episode number'
            if season == 0:
                return 'a special'
            media = anilist_id(item(episode.get('SeasonId')))
            if not media:
                media = anilist_id(item(episode.get('SeriesId')))
                if media and isinstance(season, int) and season > 1:
                    return 'a later season of a show matched as one'
        except JellyfinDown:
            return self.fail(502, 'server')
        return (media, number) if media else 'no AniList id'

    # ---------- Cast links ----------

    def cast_new(self, uid):
        """POST /auth/cast/new: a link for one item, after Jellyfin says this account can see
        it (asked with the account's own sign-in). The link lasts CAST_FOR seconds plus the
        item's running time, so a long film doesn't stop part way."""
        data = self.body()
        if data is None:
            return
        item = clean_id(data.get('ItemId'))
        if not item:
            return self.fail(400, 'bad_request')
        client, token = self.auth_header()
        status, raw = jellyfin('GET', '/Users/%s/Items/%s' % (uid, item), '%s, Token="%s"' % (client, token))
        if status in (400, 404):
            return self.fail(404, 'not_found')
        if status in (401, 403):
            return self.fail(401, 'unauthorized')
        try:
            found = json.loads(raw) if status == 200 else None
            ticks = found.get('RunTimeTicks')
        except (ValueError, TypeError, AttributeError):
            return self.fail(502, 'server')
        runtime = ticks / 1e7 if isinstance(ticks, (int, float)) and ticks > 0 else 0
        life = CAST_FOR + min(runtime, CAST_LONGEST_ITEM)
        link = cast_links.new(item, token, life)
        return self.answer(200, {'id': link, 'expires': int(time.time() + life), 'base': CAST_BASE,
                                 'home': at_home(self.addr())}, 'cast link for ' + uid)

    def cast_revoke(self):
        """POST /auth/cast/revoke: ends links of the request's own sign-in. Jellyfin isn't
        asked: a sign-in that has just ended (sign-out after a 401) can still end its links."""
        _, token = self.auth_header()
        if not token:
            return self.fail(401, 'unauthorized')
        data = self.body()
        if data is None:
            return
        link = data.get('Id')
        if link is not None and not (isinstance(link, str) and re.fullmatch(CAST_ID, link)):
            return self.fail(400, 'bad_request')
        gone = cast_links.revoke(token, link)
        return self.answer(204, note='%d cast link%s ended' % (gone, '' if gone == 1 else 's'))

    def cast_check(self):
        """GET /cast/check, for nginx's auth_request in front of /cast/. Not logged when it says
        yes (a TV asks for a piece every few seconds); a refusal is logged with the reason only."""
        found = cast_request(self.headers.get('X-Original-URI', ''))
        if isinstance(found, str):
            return self.fail(403, 'forbidden', 'cast: ' + found)
        link, item = found
        hit = cast_links.get(link)
        if not hit:
            return self.fail(403, 'forbidden', 'cast: unknown or ended link')
        if hit['item'] != item:
            return self.fail(403, 'forbidden', 'cast: another item')
        return self.answer(204, quiet=True, headers=(('X-Wapa-Cast-Auth', 'MediaBrowser Token="%s"' % hit['token']),
                                                     ('X-Wapa-Cast-Token', hit['token'])))


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = False      # so stopping waits for the requests being answered
    request_queue_size = 64

    def __init__(self, path):
        self.slots = threading.BoundedSemaphore(MAX_THREADS)
        try:
            os.unlink(path)     # left behind by a run that was killed
        except FileNotFoundError:
            pass
        old = os.umask(0o117)   # the socket is created 660: this user and its group (nginx's)
        try:
            super().__init__(path, Handler)
        finally:
            os.umask(old)
        os.chmod(path, 0o660)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            try:
                request.sendall(b'HTTP/1.0 503 Service Unavailable\r\nContent-Type: application/json\r\n'
                                b'Content-Length: 16\r\nRetry-After: 2\r\n\r\n{"error":"busy"}')
            except OSError:
                pass
            return self.shutdown_request(request)
        super().process_request(request, client_address)

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()

    def handle_error(self, request, client_address):    # a client that hung up or went quiet
        pass


def service_running():
    """True when something answers on the service's socket."""
    with socket.socket(socket.AF_UNIX) as probe:
        try:
            probe.connect(SOCK)
            return True
        except OSError:
            return False


def unlock(who):
    """--unlock: switches two-factor off for one account in auth.json, and forgets its wrong
    codes. Only with the service stopped, since the running service keeps auth.json in memory
    and would write its own copy back over the change. Returns the exit status."""
    uid = clean_id(who)
    if not uid:
        print('wapa-auth: %r is not an account id (32 hex digits). ./setup.sh unlock NAME '
              'looks the id up from a name.' % who, file=sys.stderr)
        return 2
    try:
        owner = os.stat(STATE).st_uid
    except OSError:
        owner = os.geteuid()
    if owner != os.geteuid():   # as root, it would leave files the service can't read
        print('wapa-auth: run this as the user who owns %s: sudo -u wapa-auth python3 %s --unlock ID'
              % (STATE, os.path.abspath(__file__)), file=sys.stderr)
        return 1
    if service_running():
        print('wapa-auth: the sign-in service is running. Stop it first '
              '(sudo systemctl stop wapa-box-auth), or use ./setup.sh unlock NAME.', file=sys.stderr)
        return 1
    try:
        found = Store().reset(uid)
    except (OSError, ValueError, KeyError, TypeError) as err:
        print('wapa-auth: cannot change %s (%s); nothing was changed.' % (FILE, type(err).__name__),
              file=sys.stderr)
        return 1
    fails = Limiter(FAILS_FILE)     # a fresh start for the codes they got wrong
    fails.load()
    fails.clear('id:' + uid)
    fails.save()
    if found:
        print('Two-factor is off for account %s. They sign in with their password alone and can '
              'turn it on again in Settings.' % uid)
    else:
        print('Account %s did not have two-factor on; nothing to change.' % uid)
    return 0


def main():
    global store, links, access
    args = sys.argv[1:]
    if args[:1] == ['--unlock'] and len(args) == 2:
        sys.exit(unlock(args[1]))
    if args:
        sys.exit('usage: wapa-auth.py             run the sign-in service\n'
                 '       wapa-auth.py --unlock ID switch two-factor off for one account (service stopped)')
    if not re.match(r'https?://', JF):
        sys.exit('wapa-auth: WAPA_JF must be an http:// or https:// address')
    if not re.match(r'https?://', ANILIST):
        sys.exit('wapa-auth: WAPA_ANILIST must be an http:// or https:// address')
    try:
        store = Store()
    except (OSError, ValueError, KeyError, TypeError) as err:
        sys.exit('wapa-auth: cannot use %s (%s). Not starting, because starting empty would '
                 'switch two-step sign-in off for everyone.' % (STATE, type(err).__name__))
    links = Links()
    access = Access()
    limiter.load()
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    server = Server(SOCK)
    # serve_forever runs in its own thread: shutdown() must be called from another one.
    threading.Thread(target=server.serve_forever, args=(0.1,), daemon=True).start()
    log('wapa-auth: listening on', SOCK)
    # Python only runs a signal's handler in this thread, between two steps of it. Waiting
    # with no end here would sleep through a signal the system handed to another thread.
    saved = time.monotonic()
    while not stop.wait(0.2):
        if time.monotonic() - saved >= SAVE_EVERY:
            limiter.save()
            saved = time.monotonic()
    server.shutdown()
    server.server_close()
    limiter.save()      # after the last request, so a restart right after a burst keeps it
    try:
        os.unlink(SOCK)
    except OSError:
        pass
    log('wapa-auth: stopped')


if __name__ == '__main__':
    main()
