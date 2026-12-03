#!/usr/bin/env python3
# The Airing page and auto-download of new episodes (PLAN 2.9c, 2.9e). One small service for both:
# the calendar asks it for the week's airing schedule, the anime title pages read and set each
# show's auto-download rules, and a timer runs it with --grab to look on Nyaa for new episodes.
#
# What nginx passes here (nginx.conf, /airing/), one HTTP request on standard input:
#   GET /airing/week?from=<unix time>   what airs from then for a week (and an hour, for a change
#        to or from summer time), from AniList's airing schedule:
#        {"from", "to", "at", "stale", "entries": [{"id", "at", "episode", "auto", "grabbed",
#          "media": {"id", "mal", "romaji", "english", "native", "cover", "color", "episodes",
#                    "format", "country"}}]}
#        from: the start of the viewer's week in their own time zone, on a quarter hour, at most
#        15 days back and 8 days ahead. at: when AniList was asked; stale: AniList didn't answer
#        just now, so this is the last answer kept. auto: the show has auto-download on;
#        grabbed: auto-download already sent this episode to Transmission. cover: where nginx
#        fetches the cover from AniList's image server (/airing/cover/...), or "". Adult entries
#        are left out. Any signed-in account (nginx checks).
#   GET    /airing/rules                every show's rules, the last grabs, and the last run
#   GET    /airing/rules/<AniList id>   one show: its rules, what it waits for, its last grabs
#   PUT    /airing/rules/<AniList id>   saves a show's rules (JSON, below), answered like GET
#   DELETE /airing/rules/<AniList id>   no more auto-download for it (204); its grabs are kept,
#        so nothing is downloaded twice if it's switched on again
#   The rules pages are for accounts that may add downloads: nginx asks access.sh, and says the
#   account's level in X-Wapa-Downloads (admin or manage); anything else is 403.
# A show's rules: {"on": true, "query": "Sousou no Frieren", "groups": ["SubsPlease"],
#   "seadex": false, "resolution": "1080p", "subs": "en", "from": 1, "title": "...", "item": "<id>"}
#   query: the words Nyaa is searched with (letters, digits, spaces and a little punctuation);
#   groups: up to 5 release groups, best first (none: any group); seadex: the groups are SeaDex's
#   best (for the title page to show); resolution: "" (any), 2160p, 1080p, 720p or 480p; subs: en
#   (Nyaa's English-translated category, 1_2) or raw (1_4); from: the first episode wanted;
#   title and item: the show's name and its Jellyfin id, for the pages.
#
# airing.py --grab (the wapa-box-autograb timer, every 10 minutes): for each show with
# auto-download on, the episodes that have aired (AniList's schedule) and aren't grabbed yet are
# looked for on Nyaa, through nginx (its own socket, the same search and the same 10-minute cache
# as the Nyaa page). Politely: one search covers all of a show's missing episodes; a show is
# searched at most every 30 minutes (every 2 hours once it has been waiting 6 hours), at most 3
# shows a run, 2 seconds apart; an episode not found within a day is given up on. The best match
# (nyaa.js's reading of release names, ported below) goes to Transmission as a magnet link, and
# autoimport.sh brings it into the library like any Nyaa grab. Each grab is remembered (show,
# episode and torrent hash), so nothing is sent twice.
#
# AniList allows about 90 calls a minute; this service makes at most 30 a minute, counted on disk
# across the calendar and the timer, and waits as long as AniList asks after a 429. The week is
# kept 30 minutes, a show's details 30 minutes. Everything is kept in WAPA_AIRING_DIR
# (/var/lib/wapa-box/airing): autograb.json (rules, grabs, the last run), week-*.json,
# media.json and anilist.json.
#
# install.sh installs this as /usr/lib/wapa-box/airing: wapa-box-airing.socket starts it for each
# request, and wapa-box-autograb.timer runs --grab (with downloads only). Both as the wapa-airing
# user, who may reach AniList and, for --grab, Transmission, and nothing else on the network.
# For tests: airing.py --listen PORT serves the same on 127.0.0.1:PORT. Environment:
#   WAPA_AIRING_DIR  WAPA_ANILIST  WAPA_ANILIST_PER_MINUTE  WAPA_GRAB_NYAA (unix:/path or
#   http://host:port)  TR_RPC  WAPA_TR_AUTH_FILE (Transmission's password: "Basic ..." or
#   user:password; by default tr.auth in systemd's $CREDENTIALS_DIRECTORY, when it's there)
#   WAPA_GRAB_PAUSE (seconds between searches)
# Python's standard library only. Nothing from the requests is logged.
import base64
import datetime
import email.utils
import errno
import fcntl
import http.client
import json
import math
import os
import re
import socket
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

STATE_DIR = os.environ.get('WAPA_AIRING_DIR', '/var/lib/wapa-box/airing')
ANILIST = os.environ.get('WAPA_ANILIST', 'https://graphql.anilist.co').rstrip('/')
ANILIST_TIMEOUT = 10
WEEK_TIME = 40                  # seconds asking AniList for a week may take in all
ANILIST_PER_MINUTE = int(os.environ.get('WAPA_ANILIST_PER_MINUTE', '30'))
NYAA = os.environ.get('WAPA_GRAB_NYAA', 'unix:/run/wapa-box-grab/nyaa.sock')
TR_RPC = os.environ.get('TR_RPC', 'http://127.0.0.1:9091/transmission/rpc')
TR_AUTH_FILE = os.environ.get('WAPA_TR_AUTH_FILE') or (
    os.path.join(os.environ['CREDENTIALS_DIRECTORY'], 'tr.auth') if os.environ.get('CREDENTIALS_DIRECTORY') else '')
PAUSE = float(os.environ.get('WAPA_GRAB_PAUSE', '2'))

DAY = 86400
WEEK_SPAN = 7 * DAY + 3600      # a week, and the hour a change of summer time can add
WEEK_KEEP = 30 * 60             # seconds the week's schedule is kept before AniList is asked again
WEEK_PAGES = 10                 # 50 entries a page; a busy week has about 150
MEDIA_KEEP = 30 * 60            # and a show's details
SEARCH_EVERY = 30 * 60          # one Nyaa search a show, at most this often
SEARCH_SLOWER = 2 * 3600        # once every missing episode has been looked for SLOWER_AFTER
SLOWER_AFTER = 6 * 3600
GIVE_UP = DAY                   # an episode not found in this long is left out
SHOWS_PER_RUN = 3
WANT_BACK = 50                  # only the latest 50 episodes of a show are looked for
EARLY = 2 * 3600                # a release from before the episode aired (less this) is another one
MAX_RULES = 100
MAX_GRABS = 500
MAX_BODY = 4096
MAX_HEAD = 16 * 1024
RESOLUTIONS = ('2160p', '1080p', '720p', '480p')
SUBS = {'en': '1_2', 'raw': '1_4'}
# The trackers Nyaa's own magnet links carry (as NYAA_TRACKERS in web/js/nyaa.js).
NYAA_TRACKERS = (
    'http://nyaa.tracker.wf:7777/announce',
    'udp://open.stealth.si:80/announce',
    'udp://tracker.opentrackr.org:1337/announce',
    'udp://exodus.desync.com:6969/announce',
    'udp://tracker.torrent.eu.org:451/announce',
)
COVER = re.compile(r'https://s4\.anilist\.co/file/anilistcdn/media/anime/cover/(small|medium|large)/([A-Za-z0-9_-]{1,100}\.(?:jpg|jpeg|png|webp|gif))')


def now():
    return time.time()


def log(text):
    print(text, file=sys.stderr, flush=True)


class Answer(Exception):
    def __init__(self, status, why=''):
        super().__init__(why)
        self.status = status
        self.why = why


class Busy(Exception):
    """A lock another process holds didn't come free in time."""


# ---------- Files ----------

def where(name):
    return os.path.join(STATE_DIR, name)


def read_json(name, default):
    try:
        with open(where(name), encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(name, data):
    """Written whole or not at all: a new file, then renamed over the old one."""
    tmp = where('%s.%d.tmp' % (name, os.getpid()))
    try:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(data, f, separators=(',', ':'))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, where(name))
    finally:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass


class Locked:
    """One process at a time, across the calendar's requests and the timer: an flock on a file
    in the state folder. wait: seconds to wait for it (0: don't), then Busy."""

    def __init__(self, name, wait=20):
        self.name = name
        self.wait = wait
        self.fd = None

    def __enter__(self):
        self.fd = os.open(where(self.name), os.O_RDWR | os.O_CREAT, 0o600)
        give_up = time.monotonic() + self.wait
        while True:
            try:
                fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return self
            except OSError as e:
                if e.errno not in (errno.EAGAIN, errno.EACCES) or time.monotonic() >= give_up:
                    os.close(self.fd)
                    raise Busy() from None
                time.sleep(0.1)

    def __exit__(self, *exc):
        os.close(self.fd)


def blank_state():
    return {'rules': {}, 'grabs': [], 'looks': {}, 'searched': {}, 'missed': {}, 'notes': {}, 'last': None}


def load_state():
    """autograb.json. A damaged one is kept as autograb.json.damaged and starts again empty: the
    rules are lost, but a bad file can't stop the calendar."""
    try:
        with open(where('autograb.json'), encoding='utf-8') as f:
            st = json.load(f)
        if not isinstance(st, dict) or not isinstance(st.get('rules'), dict):
            raise ValueError('not autograb.json')
    except FileNotFoundError:
        return blank_state()
    except (OSError, ValueError):
        log('autograb.json is damaged; kept as autograb.json.damaged')
        try:
            os.replace(where('autograb.json'), where('autograb.json.damaged'))
        except OSError:
            pass
        return blank_state()
    for k, v in blank_state().items():
        if not isinstance(st.get(k), type(v)) and v is not None:
            st[k] = v
    return st


def save_state(st):
    st['grabs'] = st['grabs'][-MAX_GRABS:]
    write_json('autograb.json', st)


# ---------- AniList ----------

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)


def anilist_slot():
    """True when one more call to AniList may go now: fewer than ANILIST_PER_MINUTE in the last
    minute (the calendar and the timer count together), and no wait that AniList asked for."""
    with Locked('anilist.lock'):
        st = read_json('anilist.json', {})
        t = now()
        calls = [c for c in st.get('calls', []) if isinstance(c, (int, float)) and t - 60 < c <= t]
        until = st.get('until') if isinstance(st.get('until'), (int, float)) else 0
        if t < until or len(calls) >= ANILIST_PER_MINUTE:
            return False
        write_json('anilist.json', {'calls': calls + [t], 'until': until})
        return True


def anilist_wait(seconds):
    """AniList said 429: nothing more is asked until its Retry-After has passed (10 s to 10 min)."""
    with Locked('anilist.lock'):
        st = read_json('anilist.json', {})
        until = st.get('until') if isinstance(st.get('until'), (int, float)) else 0
        st['until'] = max(until, now() + min(max(seconds, 10), 600))
        write_json('anilist.json', st)


def anilist(query, variables):
    """One GraphQL call, without any account. (data, '') or (None, busy, unreachable or refused).
    Only the fixed queries below are ever sent."""
    try:
        if not anilist_slot():
            return None, 'busy'
    except Busy:
        return None, 'busy'
    body = json.dumps({'query': query, 'variables': variables}).encode()
    req = urllib.request.Request(ANILIST, data=body, method='POST', headers={
        'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': 'wapa-box'})
    try:
        with OPENER.open(req, timeout=ANILIST_TIMEOUT) as res:
            raw = res.read(4 * 1024 * 1024)
    except urllib.error.HTTPError as err:
        err.close()
        if err.code == 429:
            try:
                wait = int(err.headers.get('Retry-After', '60'))
            except (TypeError, ValueError):
                wait = 60
            try:
                anilist_wait(wait)
            except Busy:
                pass
            return None, 'busy'
        return None, 'refused'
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


TROUBLE = {'busy': 'AniList asked to slow down', 'unreachable': "AniList didn't answer",
           'refused': 'AniList turned the question down'}

WEEK = ('query ($from: Int, $to: Int, $page: Int) { Page(page: $page, perPage: 50) { pageInfo { hasNextPage } '
        'airingSchedules(airingAt_greater: $from, airingAt_lesser: $to, sort: TIME) { id airingAt episode '
        'media { id idMal format episodes countryOfOrigin isAdult title { romaji english native } '
        'coverImage { medium color } } } } }')
MEDIA = ('query ($ids: [Int]) { Page(perPage: 50) { media(id_in: $ids, type: ANIME) { id episodes status format '
         'synonyms startDate { year month day } title { romaji english native } '
         'nextAiringEpisode { episode airingAt } } } }')
AIRED = ('query ($ids: [Int], $since: Int, $until: Int, $page: Int) { Page(page: $page, perPage: 50) { '
         'pageInfo { hasNextPage } airingSchedules(mediaId_in: $ids, airingAt_greater: $since, '
         'airingAt_lesser: $until, sort: TIME_DESC) { mediaId episode airingAt } } }')


def text(v, most=300):
    return v.strip()[:most] if isinstance(v, str) else ''


def number(v, low=0, high=10 ** 10):
    return v if isinstance(v, int) and not isinstance(v, bool) and low <= v <= high else None


def cover_path(url):
    """AniList's cover address -> the address nginx fetches it from for the browser, or ''."""
    m = COVER.fullmatch(url) if isinstance(url, str) else None
    return '/airing/cover/%s/%s' % (m.group(1), m.group(2)) if m else ''


def clean_entry(s):
    """One entry of the schedule, as the page gets it; None for one to leave out."""
    media = s.get('media') if isinstance(s, dict) else None
    if not isinstance(media, dict) or media.get('isAdult') is not False:
        return None
    mid, at, ep = number(media.get('id'), 1, 10 ** 9), number(s.get('airingAt'), 1), number(s.get('episode'), 0, 99999)
    if mid is None or at is None or ep is None:
        return None
    title = media.get('title') if isinstance(media.get('title'), dict) else {}
    cover = media.get('coverImage') if isinstance(media.get('coverImage'), dict) else {}
    color = cover.get('color') if isinstance(cover.get('color'), str) and re.fullmatch(r'#[0-9a-fA-F]{6}', cover.get('color')) else ''
    names = {k: text(title.get(k), 200) for k in ('romaji', 'english', 'native')}
    if not any(names.values()):
        return None
    return {'id': number(s.get('id'), 1, 10 ** 10), 'at': at, 'episode': ep, 'media': {
        'id': mid, 'mal': number(media.get('idMal'), 1, 10 ** 9), **names, 'cover': cover_path(cover.get('medium')),
        'color': color, 'episodes': number(media.get('episodes'), 1, 99999),
        'format': text(media.get('format'), 20), 'country': text(media.get('countryOfOrigin'), 2)}}


def fetch_week(start, end):
    """(entries, '') from AniList for [start, end), or (None, what went wrong)."""
    entries = []
    give_up = time.monotonic() + WEEK_TIME
    for page in range(1, WEEK_PAGES + 1):
        if time.monotonic() > give_up:
            return None, 'unreachable'
        data, trouble = anilist(WEEK, {'from': start - 1, 'to': end, 'page': page})
        found = ((data or {}).get('Page') or {})
        if trouble or not isinstance(found.get('airingSchedules'), list):
            return None, trouble or 'refused'
        entries += [e for e in map(clean_entry, found['airingSchedules']) if e and start <= e['at'] < end]
        if not (found.get('pageInfo') or {}).get('hasNextPage'):
            break
    return entries, ''


def tidy_weeks(keep):
    """At most 12 weeks kept, none that ended more than 15 days ago."""
    try:
        names = [n for n in os.listdir(STATE_DIR) if re.fullmatch(r'week-[0-9]{1,12}\.json', n)]
    except OSError:
        return
    names.sort(key=lambda n: -int(n[5:-5]))
    for i, n in enumerate(names):
        if n != keep and (i >= 12 or int(n[5:-5]) + WEEK_SPAN < now() - 15 * DAY):
            try:
                os.unlink(where(n))
            except OSError:
                pass


def marks(entries):
    """Adds auto (auto-download is on for the show) and grabbed (this episode was sent)."""
    st = load_state()
    on = {int(k) for k, r in st['rules'].items() if isinstance(r, dict) and r.get('on')}
    got = {(g.get('media'), g.get('episode')) for g in st['grabs'] if isinstance(g, dict)}
    return [{**e, 'auto': e['media']['id'] in on, 'grabbed': (e['media']['id'], e['episode']) in got} for e in entries]


def week(query):
    raw = (urllib.parse.parse_qs(query).get('from') or [''])[0]
    if not re.fullmatch(r'[0-9]{1,12}', raw):
        raise Answer(400, 'from: the start of the week, in seconds since 1970')
    start = int(raw)
    t = now()
    if start % 900 or not t - 15 * DAY <= start <= t + 8 * DAY:
        raise Answer(400, 'from: a quarter hour, at most 15 days back or 8 ahead')
    name = 'week-%d.json' % start

    def answer(data, stale):
        return {'from': start, 'to': start + WEEK_SPAN, 'at': data['at'], 'stale': stale, 'entries': marks(data['entries'])}

    def good(data):
        return isinstance(data, dict) and isinstance(data.get('entries'), list) and isinstance(data.get('at'), (int, float))

    kept = read_json(name, None)
    if good(kept) and 0 <= t - kept['at'] < WEEK_KEEP:
        return answer(kept, False)
    try:
        # One request asks AniList; the others wait for its answer and read it.
        with Locked('week.lock', wait=WEEK_TIME + 5):
            kept = read_json(name, None)
            if good(kept) and 0 <= now() - kept['at'] < WEEK_KEEP:
                return answer(kept, False)
            entries, trouble = fetch_week(start, start + WEEK_SPAN)
            if trouble:
                if good(kept):
                    return answer(kept, True)
                raise Answer(503 if trouble == 'busy' else 502, TROUBLE[trouble])
            data = {'at': int(now()), 'entries': entries}
            write_json(name, data)
            tidy_weeks(name)
            return answer(data, False)
    except Busy:
        if good(kept):
            return answer(kept, True)
        raise Answer(503, 'busy') from None


def start_time(date):
    """AniList's startDate -> seconds since 1970 (UTC midnight), or None."""
    if not isinstance(date, dict) or not number(date.get('year'), 1900, 2200):
        return None
    try:
        return int(datetime.datetime(date['year'], number(date.get('month'), 1, 12) or 1, number(date.get('day'), 1, 31) or 1,
                                     tzinfo=datetime.timezone.utc).timestamp())
    except ValueError:
        return None


def media_info(ids, ask=True):
    """({AniList id: details}, trouble) for the shows with rules. Details are kept MEDIA_KEEP
    seconds; when AniList doesn't answer, older ones are used. ask=False: only what is kept.
    details: {"title", "titles", "synonyms", "episodes", "status", "format", "start",
    "next": {"episode", "at"} | None, "aired": [[episode, at], ...] (the last 100 days)}"""
    ids = sorted({i for i in ids if number(i, 1, 10 ** 9)})
    kept = read_json('media.json', {})
    kept = kept if isinstance(kept, dict) else {}
    t = now()
    stale = [i for i in ids if not (isinstance(kept.get(str(i)), dict) and 0 <= t - kept[str(i)].get('at', 0) < MEDIA_KEEP)]
    trouble = ''
    fetched = False
    if not ask:
        stale = []
    for chunk in (stale[i:i + 50] for i in range(0, len(stale), 50)):
        data, trouble = anilist(MEDIA, {'ids': chunk})
        media = ((data or {}).get('Page') or {}).get('media')
        if trouble or not isinstance(media, list):
            trouble = trouble or 'refused'
            break
        aired = {}
        for page in range(1, 5):
            data, trouble = anilist(AIRED, {'ids': chunk, 'since': int(t) - 100 * DAY, 'until': int(t) + 1, 'page': page})
            found = (data or {}).get('Page') or {}
            if trouble or not isinstance(found.get('airingSchedules'), list):
                trouble = trouble or 'refused'
                break
            for s in found['airingSchedules']:
                mid, ep, at = (number((s or {}).get(k), 0) for k in ('mediaId', 'episode', 'airingAt'))
                if mid and ep is not None and at:
                    aired.setdefault(mid, {})[ep] = at
            if not (found.get('pageInfo') or {}).get('hasNextPage'):
                break
        if trouble:
            break
        for m in media:
            mid = number((m or {}).get('id'), 1, 10 ** 9)
            if not mid:
                continue
            title = m.get('title') if isinstance(m.get('title'), dict) else {}
            titles = [text(title.get(k), 200) for k in ('romaji', 'english', 'native') if text(title.get(k))]
            nxt = m.get('nextAiringEpisode') if isinstance(m.get('nextAiringEpisode'), dict) else None
            nxt = {'episode': number(nxt.get('episode'), 0), 'at': number(nxt.get('airingAt'), 1)} if nxt else None
            fetched = True
            kept[str(mid)] = {'at': int(t), 'info': {
                'title': titles[0] if titles else 'AniList %d' % mid, 'titles': titles,
                'synonyms': [text(s, 200) for s in (m.get('synonyms') or [])[:20] if text(s)],
                'episodes': number(m.get('episodes'), 1, 99999), 'status': text(m.get('status'), 20),
                'format': text(m.get('format'), 20), 'start': start_time(m.get('startDate')),
                'next': nxt if nxt and nxt['episode'] is not None and nxt['at'] else None,
                'aired': sorted([ep, at] for ep, at in aired.get(mid, {}).items())}}
    if fetched:
        kept = {k: v for k, v in kept.items() if isinstance(v, dict) and t - v.get('at', 0) < DAY}
        try:
            write_json('media.json', kept)
        except OSError:
            pass
    return {i: kept[str(i)]['info'] for i in ids if isinstance((kept.get(str(i)) or {}).get('info'), dict)}, trouble


# ---------- Which episodes are wanted ----------

def latest(info, t):
    """The last episode that has aired, by AniList's schedule (0: none yet)."""
    last = 0
    nxt = info.get('next')
    if nxt and nxt.get('episode'):
        last = nxt['episode'] - 1
    for ep, at in info.get('aired') or []:
        if at <= t:
            last = max(last, ep)
    if not nxt and info.get('status') == 'FINISHED' and info.get('episodes'):
        last = max(last, info['episodes'])
    return last


def aired_at(info, ep):
    for e, at in info.get('aired') or []:
        if e == ep:
            return at
    return None


def grabbed(st, mid):
    return {g.get('episode') for g in st['grabs'] if isinstance(g, dict) and g.get('media') == mid}


def wanted(st, mid, rule, info, t):
    """The episodes to look for: aired, from the rule's first one on (the latest WANT_BACK at
    most), and not grabbed or given up on yet."""
    last = latest(info, t)
    got = grabbed(st, mid)
    missed = set(st['missed'].get(str(mid)) or [])
    return [ep for ep in range(max(rule['from'], last - WANT_BACK + 1, 1), last + 1) if ep not in got and ep not in missed]


def next_search(st, mid, eps, t):
    """When a show may be searched again: SEARCH_EVERY after the last search, or SEARCH_SLOWER
    once every episode it waits for has been looked for SLOWER_AFTER. (The timer's next run
    after that does it.)"""
    last = st['searched'].get(str(mid))
    if not isinstance(last, (int, float)):
        return int(t)
    looks = st['looks'].get(str(mid)) or {}
    slow = all(t - looks.get(str(ep), t) >= SLOWER_AFTER for ep in eps)
    return int(max(t, last + (SEARCH_SLOWER if slow else SEARCH_EVERY)))


def due(st, mid, eps, t):
    return next_search(st, mid, eps, t) <= t


# ---------- Release names (as web/js/nyaa.js reads them) ----------
# The same rules as nyaaTitle, nyaaSize and nyaaMagnet, written for Python's re. JavaScript's
# \s is Unicode's spaces, its \b and \d are ASCII, and its $ is only the end; so re.ASCII, \Z, and
# JavaScript's spaces spelled out. tests/airing_test.py runs both on the same names.

_S = '\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff'
S = '[' + _S + ']'
DOT = '[^\\n\\r\\u2028\\u2029]'
WS = ''.join(map(chr, [9, 10, 11, 12, 13, 32, 0xa0, 0x1680, *range(0x2000, 0x200b), 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff]))
A = re.ASCII
GROUP_RE = re.compile('^' + S + r'*\[([^\]]+)\]', A)
RES_P = re.compile(r'\b(2160|1080|720|480)[pi]\b', A | re.I)
RES_X = re.compile(r'\b\d{3,4}x(2160|1080|720|480)\b', A)
RES_4K = re.compile(r'\b(?:4K|UHD)\b', A)
BRACKETS = re.compile(r'\[[^\]]*\]', A)
TECH = re.compile(r'\([^()]*\b(?:\d{3,4}p|x26[45]|HEVC|AVC|AAC|FLAC|BD|BDRip|WEB|WEB-?DL|10' + DOT + r'?bit)\b[^()]*\)', A | re.I)
SE = re.compile(r'\bS(\d{1,2})E(\d{1,4})(?:v\d+)?\b', A | re.I)
RANGE = re.compile('(?:^|[' + _S + r'(])(?:E|EP)?(\d{1,4})(?:-|' + S + '*~' + S + r'*)(?:E|EP)?(\d{1,4})(?=[' + _S + r')\]]|\Z)', A | re.I)
DASH = re.compile(S + '-' + S + r'(\d{1,4})(?:v\d+)?(?=[' + _S + r'.\[(]|\Z)', A)
WORD = re.compile(r'\b(?:EP?|Episode' + S + r'*)(\d{1,4})\b', A | re.I)
SEASON = re.compile(r'\b(?:S|Season' + S + r'*)(\d{1,2})\b(?!' + S + r'*E\d)', A | re.I)
BATCH = re.compile(r'\b(?:batch|complete)\b', A | re.I)
SIZE = re.compile('^' + S + r'*([\d.]+)' + S + '*([a-z]+)' + S + r'*\Z', A | re.I)
UNITS = {'b': 0, 'bytes': 0, 'kib': 1, 'mib': 2, 'gib': 3, 'tib': 4}


def bare_name(title):
    return TECH.sub(' ', BRACKETS.sub(' ', title))


def nyaa_title(title):
    """nyaaTitle: {"group", "resolution", "season", "episode", "episodes", "batch"}."""
    t = str(title or '')
    m = GROUP_RE.search(t)
    group = m.group(1).strip(WS) if m else ''
    res = ''
    for rx in (RES_P, RES_X):
        m = rx.search(t)
        if m:
            res = m.group(1)
            break
    if not res and RES_4K.search(t):
        res = '2160'
    bare = bare_name(t)
    out = {'group': group, 'resolution': res + 'p' if res else '', 'season': None, 'episode': None, 'episodes': None, 'batch': False}
    se, rng, dash, word, season = (rx.search(bare) for rx in (SE, RANGE, DASH, WORD, SEASON))
    if se:
        out['season'], out['episode'] = int(se.group(1)), int(se.group(2))
    elif rng and int(rng.group(1)) < int(rng.group(2)):
        out['episodes'] = [int(rng.group(1)), int(rng.group(2))]
        out['batch'] = True
    elif dash:
        out['episode'] = int(dash.group(1))
    elif word:
        out['episode'] = int(word.group(1))
    if not se and season:
        out['season'] = int(season.group(1))
    if BATCH.search(t) or (out['season'] is not None and out['episode'] is None and not out['episodes']):
        out['batch'] = True
    return out


def nyaa_size(value):
    """nyaaSize: "1.4 GiB" -> bytes (0 when it can't be read; None where JavaScript gets NaN)."""
    m = SIZE.search(value or '')
    k = UNITS.get(m.group(2).lower()) if m else None
    if k is None:
        return 0
    lead = re.match(r'\d*\.?\d*', m.group(1)).group(0)   # what parseFloat reads
    if not re.search(r'\d', lead):
        return None
    return math.floor(float(lead) * 1024 ** k + 0.5)


def uri_component(value):
    """encodeURIComponent."""
    return urllib.parse.quote(value, safe="-_.!~*'()")


def nyaa_magnet(hash_, title):
    if not re.fullmatch(r'[0-9a-fA-F]{40}', hash_ or ''):
        return ''
    return 'magnet:?xt=urn:btih:%s&dn=%s' % (hash_.lower(), uri_component(title or '')) \
        + ''.join('&tr=' + uri_component(t) for t in NYAA_TRACKERS)


def js_int(v):
    """Math.max(0, parseInt(v, 10) || 0)."""
    m = re.match('[' + _S + r']*([+-]?[0-9]+)', v or '')
    return max(0, int(m.group(1))) if m else 0


def parse_rss(body):
    """parseNyaaRss: the feed's bytes -> releases. ValueError when it isn't Nyaa's feed. A date
    is in seconds here (milliseconds in nyaa.js)."""
    if len(body) > 4 * 1024 * 1024 or re.search(rb'<!(?:DOCTYPE|ENTITY)', body, re.I):
        raise ValueError('not a feed')
    try:
        root = ET.fromstring(body)
    except ET.ParseError:
        raise ValueError('not a feed') from None
    if root.find('channel') is None and root.tag != 'channel':
        raise ValueError('not a feed')
    out = []
    for item in root.iter('item'):
        f = {}
        for child in item:
            f[child.tag.rsplit('}', 1)[-1]] = ''.join(child.itertext()).strip(WS)
        if not f.get('title'):
            continue
        try:
            when = email.utils.parsedate_to_datetime(f.get('pubDate', ''))
            # Nyaa writes -0000, which Python reads as "no time zone"; it is UTC.
            date = int((when if when.tzinfo else when.replace(tzinfo=datetime.timezone.utc)).timestamp())
        except (TypeError, ValueError, IndexError, OverflowError, AttributeError):
            date = 0
        out.append({
            'title': f['title'],
            'page': f.get('guid', '') if re.fullmatch(r'https://nyaa\.si/view/[0-9]+', f.get('guid', '')) else '',
            'torrent': f.get('link', '') if re.fullmatch(r'https://nyaa\.si/download/[0-9]+\.torrent', f.get('link', '')) else '',
            'date': date, 'seeders': js_int(f.get('seeders')), 'leechers': js_int(f.get('leechers')),
            'downloads': js_int(f.get('downloads')), 'size': nyaa_size(f.get('size')),
            'hash': f.get('infoHash', '').lower(), 'category': f.get('category', ''),
            'trusted': f.get('trusted', '').lower() == 'yes', 'remake': f.get('remake', '').lower() == 'yes',
            'magnet': nyaa_magnet(f.get('infoHash', ''), f['title']), **nyaa_title(f['title'])})
    return out


# ---------- Is it the right show? ----------

def norm(name):
    """A show's name, compared loosely: lower case, "2nd Season", "Season 2" and "S2" all as s2
    (a first season as nothing), a year in brackets left out, then letters and digits only."""
    s = unicodedata.normalize('NFKC', name).casefold()
    s = re.sub(r'\(\s*(?:19|20)\d\d\s*\)', ' ', s)
    s = re.sub(r'\b0*(\d{1,2})(?:st|nd|rd|th)\s+season\b', lambda m: ' s%d ' % int(m.group(1)), s)
    s = re.sub(r'\bseason\s*0*(\d{1,2})\b', lambda m: ' s%d ' % int(m.group(1)), s)
    s = re.sub(r'\bs0*(\d{1,2})\b', lambda m: ' s%d ' % int(m.group(1)), s)
    s = re.sub(r'\bs1\b', ' ', s)
    return ''.join(c for c in s if c.isalnum())


def release_show(title, parsed):
    """The show's name in a release's name: what comes before its episode number. A season from
    S02E07 goes with it."""
    bare = bare_name(title)
    m = SE.search(bare) or DASH.search(bare) or WORD.search(bare)
    name = bare[:m.start()] if m else bare
    if SE.search(bare) and (parsed.get('season') or 1) > 1:
        name += ' s%d' % parsed['season']
    return [p for p in re.split(r'\s+[|/]\s+', name) if p.strip()]


def show_names(rule, info):
    return {n for n in map(norm, [rule.get('query', '')] + (info.get('titles') or []) + (info.get('synonyms') or [])) if n}


def choose(items, rule, info, eps, hashes):
    """{episode: the release to grab} among Nyaa's results: one episode, not a batch, a wanted
    episode of this show, the rule's group and resolution, a magnet link, not out before the
    episode aired, and not grabbed before. The best is the rule's first group, then a trusted
    uploader, then not a remake, then the most seeders, then the newest."""
    names = show_names(rule, info)
    groups = [g.casefold() for g in rule.get('groups') or []]
    best = {}
    for it in items:
        ep = it.get('episode')
        if it.get('batch') or it.get('episodes') or ep not in eps or not it.get('magnet') or it.get('hash') in hashes:
            continue
        group = it.get('group', '').casefold()
        if groups and group not in groups:
            continue
        if rule.get('resolution') and it.get('resolution') != rule['resolution']:
            continue
        aired = aired_at(info, ep)
        floor = aired - EARLY if aired else (info['start'] - 2 * DAY if info.get('start') else None)
        if floor and it.get('date', 0) < floor:
            continue
        if not any(norm(p) in names for p in release_show(it['title'], it)):
            continue
        key = (groups.index(group) if groups else 0, not it.get('trusted'), bool(it.get('remake')),
               -it.get('seeders', 0), -it.get('date', 0))
        if ep not in best or key < best[ep][0]:
            best[ep] = (key, it)
    return {ep: it for ep, (_, it) in best.items()}


# ---------- Nyaa and Transmission ----------

class UnixHTTP(http.client.HTTPConnection):
    def __init__(self, path, timeout):
        super().__init__('localhost', timeout=timeout)
        self.unix_path = path

    def connect(self):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            sock.settimeout(self.timeout)
            sock.connect(self.unix_path)
        except OSError:
            sock.close()
            raise
        self.sock = sock


def nyaa_rss(words, category):
    """(status, body) of nginx's Nyaa search (0 when nginx didn't answer)."""
    # Written as nyaa.js writes it (encodeURIComponent), so the Nyaa page's searches and these
    # share nginx's cache.
    target = '/nyaa/rss?q=%s&c=%s&f=0' % (uri_component(words), category)
    if NYAA.startswith('unix:'):
        conn = UnixHTTP(NYAA[5:], 40)
    else:
        u = urllib.parse.urlsplit(NYAA)
        conn = http.client.HTTPConnection(u.hostname, u.port or 80, timeout=40)
    try:
        conn.request('GET', target, headers={'Accept': 'application/rss+xml'})
        res = conn.getresponse()
        return res.status, res.read(4 * 1024 * 1024 + 1)
    except (OSError, http.client.HTTPException):
        return 0, b''
    finally:
        conn.close()


def tr_auth():
    """Transmission's Authorization header from WAPA_TR_AUTH_FILE (install.sh's file holds
    "Basic ..."; user:password works too), or ''."""
    if not TR_AUTH_FILE:
        return ''
    try:
        with open(TR_AUTH_FILE, encoding='utf-8') as f:
            secret = f.readline().strip()
    except (OSError, ValueError):
        return ''
    if not secret or re.search(r'[\r\n]', secret):
        return ''
    return secret if secret.startswith('Basic ') else 'Basic ' + base64.b64encode(secret.encode()).decode()


def tr_add(magnet):
    """Sends a magnet link to Transmission. ({"name", "hash", "duplicate"}, '') or (None, why)."""
    body = json.dumps({'method': 'torrent-add', 'arguments': {'filename': magnet}}).encode()
    session = ''
    for _ in range(2):
        headers = {'Content-Type': 'application/json'}
        if session:
            headers['X-Transmission-Session-Id'] = session
        auth = tr_auth()
        if auth:
            headers['Authorization'] = auth
        req = urllib.request.Request(TR_RPC, data=body, headers=headers, method='POST')
        try:
            with OPENER.open(req, timeout=60) as res:
                raw = res.read(1024 * 1024)
        except urllib.error.HTTPError as err:
            err.close()
            sid = err.headers.get('X-Transmission-Session-Id', '') if err.headers else ''
            if err.code == 409 and re.fullmatch(r'[A-Za-z0-9]{1,128}', sid):
                session = sid
                continue
            return None, 'Transmission answered %d' % err.code
        except (OSError, ValueError):
            return None, "Transmission didn't answer"
        try:
            result = json.loads(raw)
        except ValueError:
            return None, 'Transmission sent something unreadable'
        if not isinstance(result, dict) or result.get('result') != 'success':
            said = result.get('result') if isinstance(result, dict) else ''
            return None, 'Transmission said: %s' % text(said, 100)
        args = result.get('arguments') if isinstance(result.get('arguments'), dict) else {}
        torrent = args.get('torrent-added') or args.get('torrent-duplicate')
        if not isinstance(torrent, dict):
            return None, 'Transmission added nothing'
        return {'name': text(torrent.get('name'), 300), 'hash': text(torrent.get('hashString'), 40).lower(),
                'duplicate': 'torrent-duplicate' in args}, ''
    return None, 'Transmission kept asking for a new session'


# ---------- The timer: look for new episodes ----------

def search_words(rule):
    """What Nyaa is searched for: the group (when the rule names just one), the show's words, and
    the resolution, as they appear in release names."""
    group = rule['groups'][0] if len(rule['groups']) == 1 else ''
    return ' '.join(w for w in (group, rule['query'], rule['resolution']) if w)


def set_last(ok, words, searched=0, got=0, errors=()):
    with Locked('state.lock'):
        st = load_state()
        st['last'] = {'at': int(now()), 'ok': ok, 'text': words, 'searched': searched, 'grabbed': got,
                      'errors': [text(e, 300) for e in errors][:10]}
        save_state(st)


def plural(n, one, many=None):
    return '%d %s' % (n, one if n == 1 else many or one + 's')


def grab():
    """One run of the timer. Returns the exit status."""
    os.makedirs(STATE_DIR, exist_ok=True)
    try:
        run = Locked('grab.lock', wait=0).__enter__()
    except Busy:
        log('another run is still going')
        return 0
    try:
        return grab_locked()
    finally:
        run.__exit__()


def grab_locked():
    t = now()
    st = load_state()
    ids = [int(k) for k, r in st['rules'].items() if isinstance(r, dict) and r.get('on') and k.isdigit()]
    if not ids:
        set_last(True, 'No show has auto-download on.')
        return 0
    infos, trouble = media_info(ids)
    errors = ['%s, so some shows were left for the next run.' % TROUBLE[trouble]] if trouble else []
    plan = []
    with Locked('state.lock'):
        st = load_state()
        for mid in ids:
            info, rule = infos.get(mid), checked(st['rules'].get(str(mid)))
            if not info or not rule:
                continue
            eps = wanted(st, mid, rule, info, t)
            looks = st['looks'].get(str(mid)) or {}
            lost = [ep for ep in eps if isinstance(looks.get(str(ep)), (int, float)) and t - looks[str(ep)] >= GIVE_UP]
            if lost:
                st['missed'][str(mid)] = sorted(set(st['missed'].get(str(mid)) or []) | set(lost))[-WANT_BACK:]
                for ep in lost:
                    looks.pop(str(ep), None)
                st['notes'][str(mid)] = {'at': int(t), 'text': 'Gave up on episode %s: not on Nyaa a day after it aired.'
                                         % ', '.join(map(str, lost))}
                log('gave up on %d episode(s) of AniList %d' % (len(lost), mid))
            # Looks that no longer matter (grabbed, or before the rule's first episode) go.
            st['looks'][str(mid)] = {k: v for k, v in looks.items() if k.isdigit() and int(k) in eps}
            eps = [ep for ep in eps if ep not in lost]
            if eps and due(st, mid, eps, t):
                plan.append((st['searched'].get(str(mid)) or 0, mid, eps))
        save_state(st)
    plan.sort()
    searched = got = 0
    for n, (_, mid, eps) in enumerate(plan[:SHOWS_PER_RUN]):
        if n:
            time.sleep(PAUSE)
        with Locked('state.lock'):
            st = load_state()
            rule = checked(st['rules'].get(str(mid)))
            if not rule or not rule['on']:
                continue
            looks = st['looks'].setdefault(str(mid), {})
            for ep in eps:
                looks.setdefault(str(ep), int(t))
            st['searched'][str(mid)] = int(t)
            save_state(st)
        info = infos[mid]
        title = rule.get('title') or info['title']
        status, body = nyaa_rss(search_words(rule), SUBS[rule['subs']])
        searched += 1
        if status != 200:
            why = {0: "nginx didn't answer", 429: 'too many searches just now', 502: "Nyaa didn't answer",
                   504: "Nyaa didn't answer"}.get(status, 'the search answered %d' % status)
            errors.append('%s: %s.' % (title, why))
            note(mid, 'Searched Nyaa: %s.' % why)
            continue
        try:
            items = parse_rss(body)
        except ValueError:
            errors.append("%s: Nyaa sent something that isn't a list of results." % title)
            note(mid, "Searched Nyaa: it sent something that isn't a list of results.")
            continue
        st = load_state()
        hashes = {g.get('hash') for g in st['grabs'] if isinstance(g, dict)}
        picks = choose(items, rule, info, eps, hashes)
        sent = []
        for ep, it in sorted(picks.items()):
            added, why = tr_add(it['magnet'])
            if not added:
                errors.append('%s episode %d: %s.' % (title, ep, why))
                continue
            with Locked('state.lock'):
                st = load_state()
                st['grabs'].append({'media': mid, 'episode': ep, 'name': it['title'][:300], 'hash': it['hash'],
                                    'group': it['group'][:60], 'resolution': it['resolution'], 'at': int(now()),
                                    'title': title[:200], 'size': it['size'] or 0})
                (st['looks'].get(str(mid)) or {}).pop(str(ep), None)
                save_state(st)
            got += 1
            sent.append(ep)
            log('sent %s to Transmission' % it['title'][:300])
        left = [ep for ep in eps if ep not in sent]
        said = 'Searched Nyaa: %s.' % plural(len(items), 'result')
        if sent:
            said += ' Grabbed episode %s.' % ', '.join(map(str, sent))
        if left:
            said += ' Episode %s not found yet.' % ', '.join(map(str, left[-5:]))
        note(mid, said)
    if not plan:
        summary = 'Nothing to look for just now.'
    else:
        summary = 'Searched %s, grabbed %s.' % (plural(searched, 'show'), plural(got, 'episode'))
        if len(plan) > SHOWS_PER_RUN:
            summary += ' %s left for the next run.' % plural(len(plan) - SHOWS_PER_RUN, 'show')
    set_last(not errors, summary, searched, got, errors)
    log(summary + (' ' + ' '.join(errors) if errors else ''))
    return 0


def note(mid, words):
    with Locked('state.lock'):
        st = load_state()
        st['notes'][str(mid)] = {'at': int(now()), 'text': words[:400]}
        save_state(st)


# ---------- The rules ----------

QUERY = re.compile(r"[\w][\w .,'!?&:+-]{0,99}")
GROUP = re.compile(r"[\w][\w .&+!'()-]{0,39}")


def clean_rule(data, old):
    """A show's rules from the page, checked; Answer(400) for anything that isn't right."""
    if not isinstance(data, dict):
        raise Answer(400, 'rules: a JSON object')

    def bad(why):
        raise Answer(400, why)

    on = data.get('on')
    if not isinstance(on, bool):
        bad('on: true or false')
    query = ' '.join(data.get('query').split()) if isinstance(data.get('query'), str) else ''
    if not QUERY.fullmatch(query):
        bad('query: the words to search Nyaa for (letters, digits and spaces, 100 at most)')
    groups = data.get('groups', [])
    if not isinstance(groups, list) or len(groups) > 5:
        bad('groups: a list of up to 5 release groups')
    groups = [' '.join(g.split()) if isinstance(g, str) else '' for g in groups]
    if not all(GROUP.fullmatch(g) for g in groups) or len({g.casefold() for g in groups}) != len(groups):
        bad("groups: release groups' names, each once")
    resolution = data.get('resolution', '')
    if resolution not in ('',) + RESOLUTIONS:
        bad('resolution: "", 2160p, 1080p, 720p or 480p')
    subs = data.get('subs', 'en')
    if subs not in SUBS:
        bad('subs: en or raw')
    first = data.get('from', 1)
    if not number(first, 1, 9999):
        bad('from: an episode number, 1 to 9999')
    item = data.get('item', '')
    if not isinstance(item, str) or (item and not re.fullmatch(r'[0-9a-f]{32}', item)):
        bad('item: a Jellyfin id')
    return {'on': on, 'query': query, 'groups': groups, 'seadex': data.get('seadex') is True, 'resolution': resolution,
            'subs': subs, 'from': first, 'title': text(data.get('title'), 200) or (old or {}).get('title', ''),
            'item': item or (old or {}).get('item', ''), 'since': (old or {}).get('since') or int(now())}


def checked(rule):
    """A rule as kept, checked again (the file may have been edited by hand); None when it isn't one."""
    try:
        return clean_rule(rule, rule)
    except Answer:
        return None


def show(mid, fetch=True):
    """What the title page shows for one show."""
    st = load_state()
    rule = checked(st['rules'].get(str(mid)))
    # What AniList says of it (kept 30 minutes): the latest episode, for the first one a new rule wants.
    info, trouble = media_info([mid], ask=fetch)
    info = info.get(mid)
    t = now()
    out = {'id': mid, 'rule': rule, 'media': None, 'waiting': [],
           'next': None, 'searched': st['searched'].get(str(mid)), 'note': st['notes'].get(str(mid)),
           'missed': st['missed'].get(str(mid)) or [], 'anilist': TROUBLE[trouble] if trouble else '',
           'grabs': [g for g in st['grabs'] if isinstance(g, dict) and g.get('media') == mid][-10:][::-1],
           'last': st['last']}
    if info:
        out['media'] = {'title': info['title'], 'episodes': info['episodes'], 'status': info['status'],
                        'latest': latest(info, t), 'next': info['next']}
        if rule and rule.get('on'):
            looks = st['looks'].get(str(mid)) or {}
            eps = wanted(st, mid, rule, info, t)
            out['waiting'] = [{'episode': ep, 'aired': aired_at(info, ep), 'since': looks.get(str(ep))} for ep in eps][-10:]
            if eps:
                out['next'] = next_search(st, mid, eps, t)
    return out


def save_rule(mid, data):
    with Locked('state.lock'):
        st = load_state()
        old = st['rules'].get(str(mid))
        if old is None and len(st['rules']) >= MAX_RULES:
            raise Answer(400, 'auto-download is on for %d shows already, the most it keeps' % MAX_RULES)
        st['rules'][str(mid)] = clean_rule(data, old if isinstance(old, dict) else None)
        # New rules give the episodes given up on another chance.
        st['missed'].pop(str(mid), None)
        st['looks'].pop(str(mid), None)
        save_state(st)


def drop_rule(mid):
    with Locked('state.lock'):
        st = load_state()
        for k in ('rules', 'looks', 'missed', 'notes'):
            st[k].pop(str(mid), None)
        save_state(st)


def all_rules():
    st = load_state()
    rules = [{'id': int(k), **r} for k, r in st['rules'].items() if isinstance(r, dict) and k.isdigit()]
    rules.sort(key=lambda r: r.get('title', '').casefold())
    return {'rules': rules, 'grabs': st['grabs'][-20:][::-1], 'last': st['last']}


# ---------- HTTP ----------

REASONS = {200: 'OK', 204: 'No Content', 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found',
           405: 'Method Not Allowed', 411: 'Length Required', 413: 'Payload Too Large',
           500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable'}


def reply(out, status, body=b'', head_only=False):
    head = ['HTTP/1.0 %d %s' % (status, REASONS.get(status, 'Answer')), 'Cache-Control: no-store',
            'X-Content-Type-Options: nosniff']
    if status != 204:
        head += ['Content-Length: %d' % len(body), 'Content-Type: application/json']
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
    if n > MAX_BODY:
        raise Answer(413, 'too big')
    data = rfile.read(n)
    if len(data) != n:
        raise Answer(400, 'the request ended early')
    try:
        return json.loads(data.decode('utf-8'))
    except ValueError:
        raise Answer(400, 'rules: JSON') from None


def handle(rfile, out):
    method = ''
    try:
        method, target, headers = read_head(rfile)
        parsed = urllib.parse.urlsplit(target)
        data = read_body(rfile, headers) if method == 'PUT' else None
        if parsed.path == '/airing/week':
            if method not in ('GET', 'HEAD'):
                raise Answer(405, 'GET only')
            return reply(out, 200, json.dumps(week(parsed.query)).encode(), method == 'HEAD')
        m = re.fullmatch(r'/airing/rules(?:/([1-9][0-9]{0,8}))?', parsed.path)
        if not m:
            raise Answer(404, 'not found')
        # nginx says the account's download level (access.sh); without one, no rules.
        if headers.get('x-wapa-downloads') not in (['admin'], ['manage']):
            raise Answer(403, "this account can't add downloads")
        if m.group(1) is None:
            if method not in ('GET', 'HEAD'):
                raise Answer(405, 'GET only')
            return reply(out, 200, json.dumps(all_rules()).encode(), method == 'HEAD')
        mid = int(m.group(1))
        if method in ('GET', 'HEAD'):
            return reply(out, 200, json.dumps(show(mid)).encode(), method == 'HEAD')
        if method == 'PUT':
            save_rule(mid, data)
            return reply(out, 200, json.dumps(show(mid)).encode())
        if method == 'DELETE':
            drop_rule(mid)
            return reply(out, 204)
        raise Answer(405, 'GET, PUT and DELETE only')
    except Answer as a:
        return reply(out, a.status, json.dumps({'error': a.why}).encode(), method == 'HEAD')
    except Busy:
        return reply(out, 503, json.dumps({'error': 'busy; try again in a moment'}).encode(), method == 'HEAD')
    except OSError:
        return reply(out, 500, json.dumps({'error': "couldn't read or write the airing state"}).encode(), method == 'HEAD')


def main():
    if len(sys.argv) == 2 and sys.argv[1] == '--grab':
        sys.exit(grab())
    os.makedirs(STATE_DIR, exist_ok=True)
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
