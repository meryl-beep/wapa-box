#!/usr/bin/env python3
# Tests for airing.py: the Airing page's week (from a stand-in for AniList: kept, served stale,
# polite to AniList), auto-download's rules, its reading of release names (the same as
# web/js/nyaa.js, checked against nyaa.js itself when node is installed), picking a release,
# and whole runs of the timer against stand-ins for AniList, nginx's Nyaa search and
# Transmission: when it searches, how often, when it gives up, and that nothing is sent twice.
# Then the service as nginx asks it, as a small server and on standard input.
#   python3 tests/airing_test.py
import email.utils
import importlib.util
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

sys.dont_write_bytecode = True
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
AIRING = os.path.join(ROOT, 'airing.py')
spec = importlib.util.spec_from_file_location('airing', AIRING)
A = importlib.util.module_from_spec(spec)
spec.loader.exec_module(A)

DAY = 86400
T0 = 1800000000             # a Friday in January 2027, 08:00 UTC: episode 5 of the test show airs
FRIEREN = 5114
HASH_A = 'a1' * 20


def cover(mid):
    return 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx%d-Ab_C9.jpg' % mid


def entry(mid, episode, at, romaji='Sousou no Frieren', english="Frieren: Beyond Journey's End", adult=False, **more):
    """One of AniList's airing schedule entries."""
    media = {'id': mid, 'idMal': 52991, 'format': 'TV', 'episodes': 28, 'countryOfOrigin': 'JP', 'isAdult': adult,
             'title': {'romaji': romaji, 'english': english, 'native': '葬送のフリーレン'},
             'coverImage': {'medium': cover(mid), 'color': '#e4a15d'}}
    media.update(more)
    return {'id': mid * 1000 + episode, 'airingAt': at, 'episode': episode, 'media': media}


def media(romaji='Sousou no Frieren', english="Frieren: Beyond Journey's End", episodes=28, status='RELEASING', synonyms=()):
    """A show's details, as AniList's Media gives them."""
    return {'episodes': episodes, 'status': status, 'format': 'TV', 'synonyms': list(synonyms),
            'startDate': {'year': 2026, 'month': 12, 'day': 4},
            'title': {'romaji': romaji, 'english': english, 'native': '葬送のフリーレン'}}


class Server:
    """A small threaded HTTP server for a stand-in."""

    def __init__(self, handler):
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
        self.server.daemon_threads = True
        self.url = 'http://127.0.0.1:%d' % self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def handler_base():
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def send(self, status, body=b'', headers=(), kind='application/json'):
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            try:
                self.send_response(status)
                self.send_header('Content-Type', kind)
                self.send_header('Content-Length', str(len(data)))
                for k, v in headers:
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(data)
            except OSError:
                pass
    return Handler


class FakeAniList(Server):
    """AniList's GraphQL endpoint, for the three questions airing.py asks: a week's schedule, some
    shows' details, and when their episodes aired. Keeps every call (headers, query, variables)."""

    def __init__(self):
        self.schedule = []          # entry(...) dicts
        self.media = {}             # AniList id -> media(...)
        self.calls = []
        self.mode = 'ok'            # or 'down' (500), 'busy' (429), 'junk'
        self.retry = '60'
        self.now = time.time        # when "now" is, for the next episode
        fake = self

        class Handler(handler_base()):
            def page(self, rows, number):
                return rows[(number - 1) * 50:number * 50], len(rows) > number * 50

            def do_POST(self):
                sent = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)))
                fake.calls.append(({k.lower(): v for k, v in self.headers.items()}, sent['query'], sent['variables']))
                if fake.mode == 'down':
                    return self.send(500, {'errors': [{'message': 'Internal Server Error'}]})
                if fake.mode == 'busy':
                    return self.send(429, {'errors': [{'message': 'Too Many Requests.'}]}, [('Retry-After', fake.retry)])
                if fake.mode == 'junk':
                    return self.send(200, b'<html>Cloudflare</html>', kind='text/html')
                q, v = sent['query'], sent['variables']
                if 'mediaId_in' in q:
                    rows = sorted((s for s in fake.schedule if s['media']['id'] in v['ids'] and v['since'] < s['airingAt'] < v['until']),
                                  key=lambda s: -s['airingAt'])
                    rows, more = self.page(rows, v['page'])
                    return self.send(200, {'data': {'Page': {'pageInfo': {'hasNextPage': more}, 'airingSchedules': [
                        {'mediaId': s['media']['id'], 'episode': s['episode'], 'airingAt': s['airingAt']} for s in rows]}}})
                if 'media(id_in' in q:
                    out = []
                    for i in v['ids']:
                        if i not in fake.media:
                            continue
                        ahead = [s for s in fake.schedule if s['media']['id'] == i and s['airingAt'] > fake.now()]
                        nxt = min(ahead, key=lambda s: s['airingAt']) if ahead else None
                        out.append({'id': i, **fake.media[i],
                                    'nextAiringEpisode': {'episode': nxt['episode'], 'airingAt': nxt['airingAt']} if nxt else None})
                    return self.send(200, {'data': {'Page': {'media': out}}})
                if 'airingSchedules(airingAt_greater' in q:
                    rows = sorted((s for s in fake.schedule if v['from'] < s['airingAt'] < v['to']), key=lambda s: s['airingAt'])
                    rows, more = self.page(rows, v['page'])
                    return self.send(200, {'data': {'Page': {'pageInfo': {'hasNextPage': more}, 'airingSchedules': rows}}})
                return self.send(400, {'errors': [{'message': 'Unknown question'}]})

        super().__init__(Handler)

    def queries(self):
        return [q for _, q, _ in self.calls]


def feed(items):
    rows = []
    for k, r in enumerate(items):
        rows.append('''
    <item>
      <title>%s</title>
      <link>https://nyaa.si/download/%d.torrent</link>
      <guid isPermaLink="true">https://nyaa.si/view/%d</guid>
      <pubDate>%s</pubDate>
      <nyaa:seeders>%d</nyaa:seeders>
      <nyaa:leechers>3</nyaa:leechers>
      <nyaa:downloads>40</nyaa:downloads>
      <nyaa:infoHash>%s</nyaa:infoHash>
      <nyaa:categoryId>%s</nyaa:categoryId>
      <nyaa:category>Anime - English-translated</nyaa:category>
      <nyaa:size>1.4 GiB</nyaa:size>
      <nyaa:trusted>%s</nyaa:trusted>
      <nyaa:remake>%s</nyaa:remake>
    </item>''' % (r['title'].replace('&', '&amp;').replace('<', '&lt;'), 1900000 + k, 1900000 + k,
                  email.utils.formatdate(r['date']), r.get('seeders', 10), r['hash'], r.get('cat', '1_2'),
                  'Yes' if r.get('trusted') else 'No', 'Yes' if r.get('remake') else 'No'))
    return ('<?xml version="1.0" encoding="UTF-8"?>\n<rss xmlns:atom="http://www.w3.org/2005/Atom" '
            'xmlns:nyaa="https://nyaa.si/xmlns/nyaa" version="2.0"><channel><title>Nyaa</title>%s\n</channel></rss>'
            % ''.join(rows)).encode()


class FakeNyaa(Server):
    """nginx's /nyaa/rss on the auto-downloader's socket: Nyaa's search feed for the releases
    whose names have every word searched for, in the category asked for."""

    def __init__(self):
        self.releases = []          # {"title", "hash", "date", "seeders", "trusted", "remake", "cat"}
        self.asked = []             # (the query string as sent, the words, the category)
        self.status = 200
        self.body = None            # bytes sent instead of a feed
        fake = self

        class Handler(handler_base()):
            def do_GET(self):
                u = urllib.parse.urlsplit(self.path)
                if u.path != '/nyaa/rss':
                    return self.send(404)
                q = urllib.parse.parse_qs(u.query)
                fake.asked.append((u.query, q['q'][0], q['c'][0]))
                if fake.status != 200:
                    return self.send(fake.status)
                if fake.body is not None:
                    return self.send(200, fake.body, kind='application/xml')
                words = q['q'][0].lower().split()
                found = [r for r in fake.releases if all(w in r['title'].lower() for w in words) and r.get('cat', '1_2') == q['c'][0]]
                return self.send(200, feed(found), kind='application/xml')

        super().__init__(Handler)


class FakeTransmission(Server):
    """Transmission's RPC: the session id dance, the password, and torrent-add."""

    def __init__(self):
        self.session = 'Sess10n'
        self.auth = ''              # the Authorization it wants ('' for none)
        self.added = []             # magnet links added
        self.mode = 'ok'            # or 'fail' (Transmission says no), 'dup' (it has it), 'down' (500)
        fake = self

        class Handler(handler_base()):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)))
                if fake.auth and self.headers.get('Authorization') != fake.auth:
                    return self.send(401)
                if self.headers.get('X-Transmission-Session-Id') != fake.session:
                    return self.send(409, headers=[('X-Transmission-Session-Id', fake.session)])
                if fake.mode == 'down':
                    return self.send(500)
                if fake.mode == 'fail' or body.get('method') != 'torrent-add':
                    return self.send(200, {'result': 'invalid or corrupt torrent file', 'arguments': {}})
                magnet = body['arguments']['filename']
                fake.added.append(magnet)
                name = urllib.parse.parse_qs(urllib.parse.urlsplit(magnet).query)['dn'][0]
                h = re.search(r'btih:([0-9a-f]{40})', magnet).group(1)
                key = 'torrent-duplicate' if fake.mode == 'dup' else 'torrent-added'
                return self.send(200, {'result': 'success', 'arguments': {key: {'id': 1, 'name': name, 'hashString': h}}})

        super().__init__(Handler)


class Case(unittest.TestCase):
    """airing.py itself, with its state in a new folder, its clock at self.t, and the stand-ins."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.t = T0
        self.anilist = FakeAniList()
        self.anilist.now = lambda: self.t
        self.nyaa = FakeNyaa()
        self.tr = FakeTransmission()
        self.auth_file = os.path.join(self.tmp.name, 'tr.auth')
        with open(self.auth_file, 'w') as f:
            f.write('wapa:tr-secret\n')
        self.tr.auth = 'Basic d2FwYTp0ci1zZWNyZXQ='
        for name, value in (('STATE_DIR', self.tmp.name), ('ANILIST', self.anilist.url), ('NYAA', self.nyaa.url),
                            ('TR_RPC', self.tr.url + '/transmission/rpc'), ('TR_AUTH_FILE', self.auth_file),
                            ('PAUSE', 0), ('ANILIST_PER_MINUTE', 30)):
            p = mock.patch.object(A, name, value)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch.object(A, 'now', lambda: self.t)
        p.start()
        self.addCleanup(p.stop)
        self.logged = []
        p = mock.patch.object(A, 'log', self.logged.append)
        p.start()
        self.addCleanup(p.stop)

    def tearDown(self):
        for s in (self.anilist, self.nyaa, self.tr):
            s.close()
        self.tmp.cleanup()

    def state(self):
        with open(os.path.join(self.tmp.name, 'autograb.json')) as f:
            return json.load(f)

    def rule(self, mid=FRIEREN, **more):
        rule = {'on': True, 'query': 'Sousou no Frieren', 'groups': ['SubsPlease'], 'resolution': '1080p', 'subs': 'en',
                'from': 5, 'title': 'Frieren'}
        rule.update(more)
        A.save_rule(mid, rule)

    def show_airs(self, mid=FRIEREN, first=1, last=8, fifth=T0, **names):
        """A weekly show: episode 5 airs at `fifth`, the others a week apart."""
        self.anilist.schedule += [entry(mid, ep, fifth + (ep - 5) * 7 * DAY, **names) for ep in range(first, last + 1)]
        self.anilist.media[mid] = media(**{k: v for k, v in names.items() if k in ('romaji', 'english')})


# ---------- The week ----------

class Week(Case):
    def start(self):
        return T0 - T0 % 900 - 2 * DAY

    def week(self, start=None):
        return A.week('from=%d' % (self.start() if start is None else start))

    def test_from_must_be_a_quarter_hour_near_now(self):
        for query in ('', 'from=', 'from=abc', 'from=12.5', 'from=-900', 'from=%2B900', 'from= 900', 'from=0x10',
                      'from=1234567890123', 'from=%d' % (self.start() + 1), 'from=%d' % (self.start() + 600),
                      'from=%d' % (T0 - T0 % 900 - 16 * DAY), 'from=%d' % (T0 - T0 % 900 + 9 * DAY)):
            with self.assertRaises(A.Answer) as e:
                A.week(query)
            self.assertEqual(e.exception.status, 400, query)
        self.assertEqual(self.anilist.calls, [])
        A.week('from=%d' % (T0 - T0 % 900 - 15 * DAY + 900))
        A.week('from=%d' % (T0 - T0 % 900 + 8 * DAY))

    def test_the_week_from_anilist_cleaned_up(self):
        s = self.start()
        self.anilist.schedule = [
            entry(FRIEREN, 5, s + 3600),
            entry(21, 1100, s + 2 * DAY, romaji='One Piece', english=None),
            entry(99, 3, s + DAY, adult=True),                                       # left out
            entry(98, 2, s + DAY, coverImage={'medium': 'https://evil.example/x.jpg', 'color': 'red;x'}),
            entry(97, 1, s + 3 * DAY, title={'romaji': None, 'english': ' ', 'native': None}),   # no name: left out
            entry(96, 4, s - 60),                                                    # before the week
            entry(95, 4, s + A.WEEK_SPAN + 60),                                     # after it
        ]
        odd = entry(94, 1, s + DAY)
        odd['episode'] = 'x'                                                         # not an episode number
        self.anilist.schedule.append(odd)
        got = self.week()
        self.assertEqual((got['from'], got['to'], got['stale'], got['at']), (s, s + A.WEEK_SPAN, False, T0))
        self.assertEqual([(e['media']['id'], e['episode']) for e in got['entries']], [(FRIEREN, 5), (98, 2), (21, 1100)])
        first = got['entries'][0]
        self.assertEqual(first, {'id': FRIEREN * 1000 + 5, 'at': s + 3600, 'episode': 5, 'auto': False, 'grabbed': False, 'media': {
            'id': FRIEREN, 'mal': 52991, 'romaji': 'Sousou no Frieren', 'english': "Frieren: Beyond Journey's End",
            'native': '葬送のフリーレン', 'cover': '/airing/cover/medium/bx5114-Ab_C9.jpg', 'color': '#e4a15d',
            'episodes': 28, 'format': 'TV', 'country': 'JP'}})
        self.assertEqual((got['entries'][1]['media']['cover'], got['entries'][1]['media']['color']), ('', ''))
        self.assertEqual(got['entries'][2]['media']['english'], '')

    def test_only_the_fixed_question_without_any_account(self):
        self.week()
        self.assertEqual(len(self.anilist.calls), 1)
        headers, query, variables = self.anilist.calls[0]
        self.assertEqual(query, A.WEEK)
        self.assertEqual(variables, {'from': self.start() - 1, 'to': self.start() + A.WEEK_SPAN, 'page': 1})
        self.assertNotIn('authorization', headers)
        self.assertNotIn('cookie', headers)
        self.assertEqual(headers['user-agent'], 'wapa-box')
        for q in (A.WEEK, A.MEDIA, A.AIRED):
            self.assertTrue(q.startswith('query '), q)      # reads only
            self.assertNotIn('mutation', q)

    def test_a_busy_week_takes_several_pages(self):
        s = self.start()
        self.anilist.schedule = [entry(1000 + n, 1, s + 60 * n) for n in range(120)]
        self.assertEqual(len(self.week()['entries']), 120)
        self.assertEqual([v['page'] for _, _, v in self.anilist.calls], [1, 2, 3])

    def test_kept_half_an_hour_then_asked_again(self):
        self.anilist.schedule = [entry(FRIEREN, 5, self.start() + 3600)]
        self.week()
        self.t += 29 * 60
        self.anilist.schedule.append(entry(21, 1100, self.start() + 7200))
        self.assertEqual(len(self.week()['entries']), 1)
        self.assertEqual(len(self.anilist.calls), 1)
        self.t += 2 * 60
        got = self.week()
        self.assertEqual(len(got['entries']), 2)
        self.assertEqual((got['at'], got['stale']), (self.t, False))
        self.assertEqual(len(self.anilist.calls), 2)

    def test_when_anilist_is_in_trouble_the_last_copy_is_served_as_stale(self):
        # Nothing kept yet: the page says what went wrong.
        for mode, status in (('down', 502), ('junk', 502), ('busy', 503)):
            self.anilist.mode = mode
            self.t += 61
            with mock.patch.object(A, 'anilist_wait', lambda seconds: None):
                with self.assertRaises(A.Answer) as e:
                    self.week()
            self.assertEqual(e.exception.status, status, mode)
        self.anilist.mode = 'ok'
        self.anilist.schedule = [entry(FRIEREN, 5, self.start() + 3600)]
        self.t += 61
        kept_at = self.t
        self.week()
        self.t += 3600
        self.anilist.mode = 'down'
        got = self.week()
        self.assertEqual((got['stale'], got['at'], len(got['entries'])), (True, kept_at, 1))

    def test_marks_auto_download_and_what_it_grabbed(self):
        self.anilist.schedule = [entry(FRIEREN, 5, self.start() + 3600), entry(FRIEREN, 6, self.start() + 3600 + 7 * DAY),
                                 entry(21, 1100, self.start() + 7200)]
        self.rule()
        st = A.load_state()
        st['grabs'].append({'media': FRIEREN, 'episode': 5, 'hash': HASH_A, 'name': 'x', 'at': T0})
        A.save_state(st)
        got = {(e['media']['id'], e['episode']): (e['auto'], e['grabbed']) for e in self.week()['entries']}
        self.assertEqual(got, {(FRIEREN, 5): (True, True), (21, 1100): (False, False)})
        A.save_rule(FRIEREN, {**self.state()['rules'][str(FRIEREN)], 'on': False})
        self.assertEqual(self.week()['entries'][0]['auto'], False)

    def test_old_weeks_are_cleared_away(self):
        for n in range(20):
            open(os.path.join(self.tmp.name, 'week-%d.json' % (T0 - T0 % 900 - n * 7 * DAY)), 'w').close()
        open(os.path.join(self.tmp.name, 'week-old.json'), 'w').close()
        self.week()
        weeks = [n for n in os.listdir(self.tmp.name) if re.fullmatch(r'week-\d+\.json', n)]
        self.assertLessEqual(len(weeks), 12)
        self.assertIn('week-%d.json' % self.start(), weeks)
        self.assertTrue(all(int(n[5:-5]) + A.WEEK_SPAN >= T0 - 15 * DAY for n in weeks), weeks)
        self.assertTrue(os.path.exists(os.path.join(self.tmp.name, 'week-old.json')))     # not one of its own


class Politeness(Case):
    def test_at_most_so_many_calls_a_minute_counted_on_disk(self):
        with mock.patch.object(A, 'ANILIST_PER_MINUTE', 3):
            results = [A.anilist(A.WEEK, {'from': 1, 'to': 2, 'page': 1})[1] for _ in range(5)]
            self.assertEqual(results, ['', '', '', 'busy', 'busy'])
            self.assertEqual(len(self.anilist.calls), 3)
            self.t += 61
            self.assertEqual(A.anilist(A.WEEK, {'from': 1, 'to': 2, 'page': 1})[1], '')
        with open(os.path.join(self.tmp.name, 'anilist.json')) as f:
            self.assertEqual(json.load(f)['calls'], [self.t])

    def test_a_429_stops_every_call_until_its_retry_after_is_over(self):
        self.anilist.mode = 'busy'
        self.anilist.retry = '120'
        self.assertEqual(A.anilist(A.WEEK, {'from': 1, 'to': 2, 'page': 1}), (None, 'busy'))
        self.anilist.mode = 'ok'
        self.t += 100
        self.assertEqual(A.anilist(A.WEEK, {'from': 1, 'to': 2, 'page': 1}), (None, 'busy'))
        self.assertEqual(len(self.anilist.calls), 1)
        self.t += 21
        self.assertEqual(A.anilist(A.WEEK, {'from': 1, 'to': 2, 'page': 1})[1], '')
        # A silly Retry-After is held to 10 seconds .. 10 minutes.
        for said, wait in (('0', 10), ('999999', 600), ('soon', 60)):
            self.anilist.mode = 'busy'
            self.anilist.retry = said
            self.t += 700
            A.anilist(A.WEEK, {'from': 1, 'to': 2, 'page': 1})
            with open(os.path.join(self.tmp.name, 'anilist.json')) as f:
                self.assertEqual(json.load(f)['until'], self.t + wait, said)

    def test_unreachable_and_refused(self):
        with mock.patch.object(A, 'ANILIST', 'http://127.0.0.1:9'):
            self.assertEqual(A.anilist(A.WEEK, {}), (None, 'unreachable'))
        self.anilist.mode = 'junk'
        self.assertEqual(A.anilist(A.WEEK, {}), (None, 'refused'))
        self.anilist.mode = 'down'
        self.assertEqual(A.anilist(A.WEEK, {}), (None, 'refused'))


# ---------- Release names: the same as nyaa.js ----------

TITLES = [
    '[SubsPlease] Sousou no Frieren - 05 (1080p) [ABCD1234].mkv',
    '[SubsPlease] Sousou no Frieren S2 - 03 (720p) [ABCD1234].mkv',
    '[Erai-raws] Kusuriya no Hitorigoto 2nd Season - 07v2 [1080p][Multiple Subtitle].mkv',
    'Lowlight.S01E03.1080p.WEB.H264-GRP',
    '[NightOwl] Lowlight S01 01-12 [1080p HEVC 10bit] (Batch)',
    '[Kumo] Lowlight - 04v2 [1080p][Dual Audio]',
    '[Kaze-Raws] Lowlight - 05 (BS11 1920x1080 x264 AAC).mp4',
    '[Group] Show - Episode 12 [4K]', '[Group] Show EP07 (UHD HDR)', 'Show E01 ~ E12 complete',
    '[A] Title (2024) - 01 (1080p).mkv', ' 　[Spaced] Show - 09　(480p)', '[Grp]Show-05',
    '[Grp] Show - 1080 (1080p)', '[Grp] 86 - Eighty Six - 11 (1080i)', '[Grp] Show Season 2 - 05', '[Grp] Show Season 2 Batch',
    '[Grp] Show S03E1024v3 [720p]', '[Grp] Show (01-26) [BD 1080p]', '[Grp] Show (BDRip 1920x1080 HEVC FLAC)',
    '[Grp] Show - 05 [WEB-DL 1080p 10-bit]', 'Show - 05 (WEBDL 720p)', '[] Empty group - 01', '[  Spaces  ] Show - 02',
    'Show 2 - 03', '[Grp] Show - 03 - 04', '[Grp] Show 03-01', '[Grp] Show - 0005 [720p]', '[Grp] Show - 12345',
    'ショー - 05 [1080p]', '[Grp] Show - 05', '[Grp] Show\n- 05', '[Grp] Show — 05', '[Grp] Show #05', '',
    '[Grp] Show - 05.mkv', '[Grp] Show - 05(1080p)', '[Grp] Show - 05[1080p]', '[Grp] Show - 05end', '[Grp] Show EP 5',
    '[Grp] Show Episode 5', '[Grp] Show Episode5', '[Grp] Show E5', '[Grp] S2E5 Show', '[Grp] Show s1',
    '[Grp] Show Season 10 Part 2', '[Grp] Show 10bit 1080P', '[Grp] Show 1080px', '[Grp] Show 4k', '[Grp] Show [4K]',
    '[Grp] Show 3840x2160', '[Grp] Show 1280x720p', '[Grp] Show S01-S02', '[Grp] Show Batch', '[Grp] Show Complete Series',
    '[Grp] Show Completed', '[Grp] Show 01~12', '[Grp] Show 01 ~ 12 [1080p]', '[Grp] Show (EP01-EP12)', '[Grp] Show [01-12]',
    'S01E01', '[Grp] Show - 05v', '[Grp] Show - 05v2.5', '[Grp] Show - 05', '[Grp] Show​-​05',
    '[Grp] Show᠎-᠎05', '[Grp] Show\u0085-\u008505', '[Grp] Show﻿-﻿05', '[Grp] Show　-　05',
    '[Grp] Show (10 bit)', '[Grp] Show (10\u0085bit) - 05', '[Grp] Show (10-bit HEVC) - 05', '[Grp] Show S1E2E3',
    '[Grp] Show S100E01', '[Grp] Show Season2', '[Grp] Show Season 02 - 05', '[Grp] Show 2160I', '[Grp] Show 720P 480p',
    '[Grp] SHOW - 05V3', '[Grp] Show - 05 v2', '[Grp]  Show  -  05', '[Grp] Show -05', '[Grp] Show- 05',
    '[Grp] Show (E01 - E03)', '[Grp] Show E01-E03', '[Grp] Show EP01~EP03', '[Grp] Show 1-2-3', '[Grp][Show] - 05',
    '[Grp] Show S2 - 05 (1080p) [Batch]',
]
SIZES = ['1.4 GiB', '702.3 MiB', '12 KiB', '1 TiB', '3 Bytes', ' 2 b ', '1.2.3 GiB', '. GiB', '.5 GiB', '5. MiB', '5 XB',
         '', '1,4 GiB', '1.4GiB', ' 1.4 GiB　', '1e3 MiB', '0 B', '1023.9 TiB', '1.4 gib', '..5 GiB', '1.4 GB',
         '1.4 G i B', '7 KiB', None]
MAGNETS = [['0123456789ABCDEF0123456789ABCDEF01234567', '[Grp] Show - 05 (1080p).mkv'], ['0' * 40, 'ショー & co/?#[]'],
           ['xyz', 'bad'], ['0' * 39, 'short'], ['a' * 40, ''], ['a' * 40, "it's (fine)! ~*"], ['a' * 41, 'long'],
           [None, 'x'], ['A' * 40, '100% 😀'], ['a' * 40, None], ['g' * 40, 'not hex']]
WORDS = ['SubsPlease Sousou no Frieren 1080p', 'Kusuriya no Hitorigoto 2nd Season', "Frieren: it's & more!?+",
         'ショー', '100% (x) ~*']

NODE_SCRIPT = r'''
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = process.argv[2];
const ctx = vm.createContext({ console, URLSearchParams, URL, crypto: globalThis.crypto, location: { hash: '#/' } });
for (const file of ['core.js', 'accounts.js', 'downloads.js', 'nyaa.js']) {
  vm.runInContext(fs.readFileSync(path.join(root, 'web', 'js', file), 'utf8'), ctx, { filename: file });
}
const h = vm.runInContext('({ nyaaTitle, nyaaSize, nyaaMagnet, NYAA_TRACKERS })', ctx);
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify({
  titles: input.titles.map(t => h.nyaaTitle(t)),
  sizes: input.sizes.map(s => { const n = h.nyaaSize(s); return Number.isNaN(n) ? 'NaN' : n; }),
  magnets: input.magnets.map(([a, b]) => h.nyaaMagnet(a, b)),
  words: input.words.map(w => encodeURIComponent(w)),
  trackers: [...h.NYAA_TRACKERS],
}));
'''


@unittest.skipUnless(shutil.which('node'), 'node is not installed')
class SameAsNyaaJs(unittest.TestCase):
    """The Python copy of nyaa.js's rules, run on the same names as nyaa.js itself."""

    @classmethod
    def setUpClass(cls):
        with tempfile.NamedTemporaryFile('w', suffix='.js', delete=False) as f:
            f.write(NODE_SCRIPT)
        try:
            out = subprocess.run(['node', f.name, ROOT], input=json.dumps(
                {'titles': TITLES, 'sizes': SIZES, 'magnets': MAGNETS, 'words': WORDS}),
                capture_output=True, text=True, timeout=60, encoding='utf-8')
        finally:
            os.unlink(f.name)
        if out.returncode:
            raise AssertionError(out.stderr)
        cls.js = json.loads(out.stdout)

    def test_release_names(self):
        self.assertEqual(len(self.js['titles']), len(TITLES))
        for title, want in zip(TITLES, self.js['titles']):
            self.assertEqual(A.nyaa_title(title), want, repr(title))

    def test_sizes(self):
        for size, want in zip(SIZES, self.js['sizes']):
            got = A.nyaa_size(size)
            self.assertEqual('NaN' if got is None else got, want, repr(size))

    def test_magnet_links_and_trackers(self):
        self.assertEqual(self.js['trackers'], list(A.NYAA_TRACKERS))
        for (h, title), want in zip(MAGNETS, self.js['magnets']):
            self.assertEqual(A.nyaa_magnet(h, title), want, repr((h, title)))

    def test_search_words_are_written_as_the_nyaa_page_writes_them(self):
        # The same address, so the Nyaa page's searches and auto-download's share nginx's cache.
        for words, want in zip(WORDS, self.js['words']):
            self.assertEqual(A.uri_component(words), want, words)


class Covers(unittest.TestCase):
    def test_every_size_anilist_sends(self):
        # AniList hands out small/ covers where medium was asked for (seen December 2026).
        base = 'https://s4.anilist.co/file/anilistcdn/media/anime/cover/'
        for size in ('small', 'medium', 'large'):
            self.assertEqual(A.cover_path(base + size + '/b8687-bBnJMGnih4PT.jpg'), '/airing/cover/%s/b8687-bBnJMGnih4PT.jpg' % size)
        for bad in (base + 'tiny/bx1.jpg', base + 'medium/bx1.svg', 'https://example.com/cover/medium/bx1.jpg', None, ''):
            self.assertEqual(A.cover_path(bad), '')


class Names(unittest.TestCase):
    def test_a_few_names_read_as_expected(self):
        self.assertEqual(A.nyaa_title('[SubsPlease] Sousou no Frieren - 05 (1080p) [ABCD1234].mkv'),
                         {'group': 'SubsPlease', 'resolution': '1080p', 'season': None, 'episode': 5, 'episodes': None, 'batch': False})
        self.assertEqual(A.nyaa_title('[NightOwl] Lowlight S01 01-12 [1080p HEVC 10bit] (Batch)'),
                         {'group': 'NightOwl', 'resolution': '1080p', 'season': 1, 'episode': None, 'episodes': [1, 12], 'batch': True})
        self.assertEqual(A.nyaa_title('Lowlight.S01E03.1080p.WEB.H264-GRP')['episode'], 3)
        self.assertEqual(A.nyaa_size('1.4 GiB'), 1503238554)
        self.assertEqual(A.nyaa_size('5 XB'), 0)
        self.assertEqual(A.js_int(' 42 seeds'), 42)
        self.assertEqual(A.js_int('-3'), 0)
        self.assertEqual(A.js_int(None), 0)

    def test_a_show_name_compared_loosely(self):
        for a, b in (('Sousou no Frieren', 'sousou no frieren'), ('Kusuriya no Hitorigoto 2nd Season', 'Kusuriya no Hitorigoto S2'),
                     ('Kusuriya no Hitorigoto Season 2', 'kusuriya-no-hitorigoto s02'), ('Show (2024)', 'Show'),
                     ('Show Season 1', 'Show'), ('Ｓｈｏｗ！', 'show'), ("Frieren: Beyond Journey's End", 'Frieren Beyond Journeys End')):
            self.assertEqual(A.norm(a), A.norm(b), (a, b))
        for a, b in (('Show', 'Show 2'), ('Show S2', 'Show S3'), ('Show', 'Show Zero'), ('Show 2nd Season', 'Show')):
            self.assertNotEqual(A.norm(a), A.norm(b), (a, b))

    def test_the_show_in_a_release_name(self):
        def show(title):
            return [A.norm(p) for p in A.release_show(title, A.nyaa_title(title))]
        self.assertEqual(show('[SubsPlease] Sousou no Frieren - 05 (1080p) [ABCD1234].mkv'), ['sousounofrieren'])
        self.assertEqual(show('Lowlight.S02E03.1080p.WEB.H264-GRP'), ['lowlights2'])
        self.assertEqual(show('[Grp] Sousou no Frieren | Frieren Beyond Journey End - 05'), ['sousounofrieren', 'frierenbeyondjourneyend'])
        self.assertEqual(show('[Grp] Show Episode 7'), ['show'])


def release(title, h, date, **more):
    return {'title': title, 'hash': h, 'date': date, 'seeders': 10, **more}


def parsed(*releases):
    return A.parse_rss(feed(releases))


class Choosing(unittest.TestCase):
    INFO = {'title': 'Sousou no Frieren', 'titles': ['Sousou no Frieren', "Frieren: Beyond Journey's End"], 'synonyms': ['Frieren'],
            'episodes': 28, 'status': 'RELEASING', 'format': 'TV', 'start': T0 - 30 * DAY, 'next': None,
            'aired': [[4, T0 - 7 * DAY], [5, T0]]}
    RULE = {'on': True, 'query': 'Sousou no Frieren', 'groups': ['SubsPlease', 'Erai-raws'], 'resolution': '1080p', 'subs': 'en', 'from': 1}

    def choose(self, items, eps=(5,), hashes=(), rule=None):
        return {ep: it['title'] for ep, it in A.choose(items, rule or self.RULE, self.INFO, list(eps), set(hashes)).items()}

    def test_the_right_episode_group_and_size_of_the_right_show(self):
        items = parsed(
            release('[SubsPlease] Sousou no Frieren - 05 (720p) [A].mkv', '01' * 20, T0 + 600, seeders=900),
            release('[Judas] Sousou no Frieren - 05 (1080p) [A].mkv', '02' * 20, T0 + 600, seeders=900),
            release('[SubsPlease] Sousou no Frieren - 06 (1080p) [A].mkv', '03' * 20, T0 + 600, seeders=900),
            release('[SubsPlease] Sousou no Frieren (01-05) (1080p) [Batch]', '04' * 20, T0 + 600, seeders=900),
            release('[SubsPlease] Sousou no Frieren Movie - 05 (1080p) [A].mkv', '05' * 20, T0 + 600, seeders=900),
            release('[SubsPlease] Sousou no Frieren - 05 (1080p) [OLD].mkv', '06' * 20, T0 - 3 * DAY, seeders=900),
            release('[SubsPlease] Sousou no Frieren - 05 (1080p) [B].mkv', 'zz', T0 + 600, seeders=900),   # no magnet
            release('[Erai-raws] Sousou no Frieren - 05 [1080p][Multiple Subtitle].mkv', '07' * 20, T0 + 900, seeders=500),
            release('[SubsPlease] Sousou no Frieren - 05 (1080p) [A].mkv', '08' * 20, T0 + 600, seeders=40),
        )
        self.assertEqual(self.choose(items), {5: '[SubsPlease] Sousou no Frieren - 05 (1080p) [A].mkv'})
        # The first group first, even with fewer seeders; a hash grabbed before never again.
        self.assertEqual(self.choose(items, hashes=['08' * 20]), {5: '[Erai-raws] Sousou no Frieren - 05 [1080p][Multiple Subtitle].mkv'})

    def test_any_group_and_size_trusted_first_then_seeders(self):
        rule = {**self.RULE, 'groups': [], 'resolution': ''}
        items = parsed(
            release('[Nobody] Sousou no Frieren - 05 (1080p).mkv', '01' * 20, T0 + 600, seeders=900),
            release('[Somebody] Frieren - 05 (720p).mkv', '02' * 20, T0 + 600, seeders=100, trusted=True),
            release('[Other] Sousou no Frieren - 05 (480p).mkv', '03' * 20, T0 + 600, seeders=200, trusted=True, remake=True),
            release("Frieren.Beyond.Journey's.End.S01E04.1080p.WEB", '04' * 20, T0 - 7 * DAY + 3600, seeders=5),
        )
        self.assertEqual(self.choose(items, eps=(4, 5), rule=rule), {
            4: "Frieren.Beyond.Journey's.End.S01E04.1080p.WEB", 5: '[Somebody] Frieren - 05 (720p).mkv'})

    def test_another_season_is_another_show(self):
        rule = {**self.RULE, 'groups': [], 'query': 'Sousou no Frieren Season 2'}
        info = {**self.INFO, 'titles': ['Sousou no Frieren 2nd Season'], 'synonyms': []}
        items = parsed(release('[SubsPlease] Sousou no Frieren - 05 (1080p).mkv', '01' * 20, T0 + 600),
                       release('[SubsPlease] Sousou no Frieren S2 - 05 (1080p).mkv', '02' * 20, T0 + 600),
                       release('Sousou.no.Frieren.S02E05.1080p.WEB', '03' * 20, T0 + 600, seeders=1))
        got = {ep: it['title'] for ep, it in A.choose(items, rule, info, [5], set()).items()}
        self.assertEqual(got, {5: '[SubsPlease] Sousou no Frieren S2 - 05 (1080p).mkv'})

    def test_released_well_before_the_episode_aired_is_another_release(self):
        items = parsed(release('[SubsPlease] Sousou no Frieren - 05 (1080p).mkv', '01' * 20, T0 - A.EARLY - 60))
        self.assertEqual(self.choose(items), {})
        items = parsed(release('[SubsPlease] Sousou no Frieren - 05 (1080p).mkv', '01' * 20, T0 - A.EARLY + 60))
        self.assertEqual(len(self.choose(items)), 1)


class Feed(unittest.TestCase):
    def test_the_feed_read_as_nyaa_js_reads_it(self):
        items = parsed(release('[SubsPlease] Sousou no Frieren - 05 (1080p) [A&B].mkv', 'AB' * 20, T0, seeders=812, trusted=True))
        self.assertEqual(len(items), 1)
        it = items[0]
        self.assertEqual(it['title'], '[SubsPlease] Sousou no Frieren - 05 (1080p) [A&B].mkv')
        self.assertEqual(it['date'], T0)                # Nyaa's -0000 is UTC
        self.assertEqual((it['seeders'], it['leechers'], it['downloads'], it['size']), (812, 3, 40, 1503238554))
        self.assertEqual((it['hash'], it['trusted'], it['remake'], it['episode'], it['group']), ('ab' * 20, True, False, 5, 'SubsPlease'))
        self.assertEqual((it['page'], it['torrent']), ('https://nyaa.si/view/1900000', 'https://nyaa.si/download/1900000.torrent'))
        self.assertTrue(it['magnet'].startswith('magnet:?xt=urn:btih:' + 'ab' * 20 + '&dn=%5BSubsPlease%5D'))

    def test_anything_else_is_refused(self):
        for body in (b'', b'<html>Cloudflare</html>', b'not xml', b'<rss><item><title>x</title></item></rss>',
                     b'<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY x "y">]><rss><channel>&x;</channel></rss>',
                     b'<rss><channel>' + b'x' * (4 * 1024 * 1024) + b'</channel></rss>'):
            with self.assertRaises(ValueError, msg=body[:40]):
                A.parse_rss(body)
        self.assertEqual(A.parse_rss(b'<rss><channel><item><title></title></item></channel></rss>'), [])
        odd = A.parse_rss(b'<rss><channel><item><title>x</title><guid>https://evil.example/view/1</guid><link>javascript:x</link>'
                          b'<pubDate>someday</pubDate></item></channel></rss>')[0]
        self.assertEqual((odd['page'], odd['torrent'], odd['date'], odd['magnet']), ('', '', 0, ''))


# ---------- Rules ----------

class Rules(Case):
    GOOD = {'on': True, 'query': 'Sousou no Frieren', 'groups': ['SubsPlease', 'Erai-raws'], 'seadex': False,
            'resolution': '1080p', 'subs': 'en', 'from': 5, 'title': 'Frieren', 'item': 'ab' * 16}

    def test_good_rules(self):
        self.assertEqual(A.clean_rule(self.GOOD, None), {**self.GOOD, 'since': T0})
        for change in ({'query': '  Sōsō   no Furīren  '}, {'query': 'ショー'}, {'query': "86: Eighty-Six, it's (not)"[:15]},
                       {'groups': []}, {'groups': ['Oshi (Raws)', 'Erai-raws']}, {'resolution': ''}, {'subs': 'raw'},
                       {'from': 9999}, {'item': ''}, {'seadex': True}, {'title': None}):
            A.clean_rule({**self.GOOD, **change}, None)
        self.assertEqual(A.clean_rule({**self.GOOD, 'query': '  Sōsō   no Furīren  '}, None)['query'], 'Sōsō no Furīren')
        self.assertEqual(A.clean_rule({**self.GOOD, 'query': 'a\nb\tc'}, None)['query'], 'a b c', 'any space is one space')
        # What the page leaves out keeps what was there, and the day it was first set.
        old = A.clean_rule(self.GOOD, None)
        self.t += DAY
        again = A.clean_rule({**self.GOOD, 'title': '', 'item': ''}, old)
        self.assertEqual((again['title'], again['item'], again['since']), ('Frieren', 'ab' * 16, T0))

    def test_anything_else_is_refused(self):
        for change in ({'on': None}, {'on': 'yes'}, {'on': 1}, {'query': ''}, {'query': '   '}, {'query': 'x; rm -rf /'},
                       {'query': 'a' * 101}, {'query': 'a\x00b'}, {'query': '-x'}, {'query': 'a"b'}, {'query': ['x']},
                       {'groups': 'SubsPlease'}, {'groups': ['a', 'b', 'c', 'd', 'e', 'f']}, {'groups': ['Sub', 'sub']},
                       {'groups': ['a/b']}, {'groups': ['']}, {'groups': [5]}, {'groups': ['a' * 41]},
                       {'resolution': '1440p'}, {'resolution': None}, {'subs': 'de'}, {'from': 0}, {'from': 10000},
                       {'from': '5'}, {'from': True}, {'from': 2.5}, {'item': 'xyz'}, {'item': 'AB' * 16}, {'item': 5}):
            with self.assertRaises(A.Answer, msg=change) as e:
                A.clean_rule({**self.GOOD, **change}, None)
            self.assertEqual(e.exception.status, 400)
        for data in (None, [], 'x', 5):
            with self.assertRaises(A.Answer):
                A.clean_rule(data, None)

    def test_saved_shown_and_removed(self):
        self.show_airs()
        A.save_rule(FRIEREN, self.GOOD)
        got = A.show(FRIEREN)
        self.assertEqual(got['rule'], {**self.GOOD, 'since': T0})
        self.assertEqual(got['media'], {'title': 'Sousou no Frieren', 'episodes': 28, 'status': 'RELEASING', 'latest': 5,
                                        'next': {'episode': 6, 'at': T0 + 7 * DAY}})
        self.assertEqual([w['episode'] for w in got['waiting']], [5])
        self.assertEqual(got['waiting'][0]['aired'], T0)
        self.assertEqual(got['next'], T0)
        self.assertEqual(A.all_rules()['rules'], [{'id': FRIEREN, **self.GOOD, 'since': T0}])
        A.drop_rule(FRIEREN)
        self.assertIsNone(A.show(FRIEREN)['rule'])
        self.assertEqual(A.all_rules()['rules'], [])

    def test_a_show_without_rules_still_says_where_it_is(self):
        self.show_airs()
        got = A.show(FRIEREN)
        self.assertEqual((got['rule'], got['media']['latest'], got['waiting'], got['grabs']), (None, 5, [], []))

    def test_at_most_so_many_shows(self):
        with mock.patch.object(A, 'MAX_RULES', 2):
            A.save_rule(1, self.GOOD)
            A.save_rule(2, self.GOOD)
            A.save_rule(2, {**self.GOOD, 'on': False})     # changing one is fine
            with self.assertRaises(A.Answer):
                A.save_rule(3, self.GOOD)

    def test_a_damaged_file_starts_again_and_is_kept(self):
        with open(os.path.join(self.tmp.name, 'autograb.json'), 'w') as f:
            f.write('{"rules": {"5114": ')
        self.assertEqual(A.all_rules(), {'rules': [], 'grabs': [], 'last': None})
        self.assertTrue(os.path.exists(os.path.join(self.tmp.name, 'autograb.json.damaged')))
        # A rule edited by hand into something it can't be is left alone by the timer.
        A.save_rule(FRIEREN, self.GOOD)
        st = self.state()
        st['rules'][str(FRIEREN)]['query'] = 'x; reboot'
        with open(os.path.join(self.tmp.name, 'autograb.json'), 'w') as f:
            json.dump(st, f)
        self.show_airs()
        self.t += 600
        A.grab()
        self.assertEqual(self.nyaa.asked, [])


# ---------- The timer ----------

class Grab(Case):
    def setUp(self):
        super().setUp()
        self.show_airs()
        self.rule()

    def frieren(self, ep, h, at, **more):
        return release('[SubsPlease] Sousou no Frieren - %02d (1080p) [ABCD1234].mkv' % ep, h, at, trusted=True, seeders=500, **more)

    def run_at(self, t):
        self.t = t
        self.assertEqual(A.grab(), 0)
        return self.state()

    def test_nothing_is_searched_before_the_episode_airs(self):
        st = self.run_at(T0 - 3600)
        self.assertEqual(self.nyaa.asked, [])
        self.assertEqual(st['last']['text'], 'Nothing to look for just now.')
        self.assertTrue(st['last']['ok'])

    def test_after_it_airs_the_best_release_goes_to_transmission_once(self):
        self.nyaa.releases = [
            self.frieren(5, HASH_A, T0 + 300),
            release('[SubsPlease] Sousou no Frieren - 05 (720p) [ABCD1234].mkv', '02' * 20, T0 + 300, seeders=900),
            release('[Erai-raws] Sousou no Frieren - 05 [1080p].mkv', '03' * 20, T0 + 300, seeders=900),
            self.frieren(4, '04' * 20, T0 - 7 * DAY + 300),
            release('[SubsPlease] Sousou no Frieren (01-05) (1080p) [Batch]', '05' * 20, T0 + 300),
        ]
        st = self.run_at(T0 + 600)
        self.assertEqual(len(self.nyaa.asked), 1)
        raw, words, category = self.nyaa.asked[0]
        self.assertEqual((words, category), ('SubsPlease Sousou no Frieren 1080p', '1_2'))
        self.assertEqual(raw, 'q=SubsPlease%20Sousou%20no%20Frieren%201080p&c=1_2&f=0')    # as nyaa.js writes it
        self.assertEqual(len(self.tr.added), 1)
        self.assertEqual(self.tr.added[0], A.nyaa_magnet(HASH_A, '[SubsPlease] Sousou no Frieren - 05 (1080p) [ABCD1234].mkv'))
        self.assertEqual(st['grabs'], [{'media': FRIEREN, 'episode': 5, 'name': '[SubsPlease] Sousou no Frieren - 05 (1080p) [ABCD1234].mkv',
                                        'hash': HASH_A, 'group': 'SubsPlease', 'resolution': '1080p', 'at': T0 + 600,
                                        'title': 'Frieren', 'size': 1503238554}])
        self.assertEqual(st['notes'][str(FRIEREN)]['text'], 'Searched Nyaa: 3 results. Grabbed episode 5.')
        self.assertEqual(st['last'], {'at': T0 + 600, 'ok': True, 'text': 'Searched 1 show, grabbed 1 episode.', 'searched': 1,
                                      'grabbed': 1, 'errors': []})
        self.assertEqual(st['looks'][str(FRIEREN)], {})
        # Done: no more searching for it, and it is never sent again.
        for t in (T0 + 1200, T0 + 3 * 3600, T0 + 2 * DAY):
            self.run_at(t)
        self.assertEqual(len(self.nyaa.asked), 1)
        self.assertEqual(len(self.tr.added), 1)
        shown = A.show(FRIEREN)
        self.assertEqual((shown['waiting'], shown['grabs'][0]['episode']), ([], 5))
        self.assertEqual(shown['media']['next'], {'episode': 6, 'at': T0 + 7 * DAY})
        # The next week's episode, once it airs.
        self.nyaa.releases.append(self.frieren(6, '06' * 20, T0 + 7 * DAY + 300))
        st = self.run_at(T0 + 7 * DAY + 600)
        self.assertEqual([g['episode'] for g in st['grabs']], [5, 6])
        self.assertEqual(len(self.tr.added), 2)

    def test_transmission_s_password_and_session(self):
        self.nyaa.releases = [self.frieren(5, HASH_A, T0 + 300)]
        with mock.patch.object(A, 'TR_AUTH_FILE', ''):
            st = self.run_at(T0 + 600)
        self.assertEqual(self.tr.added, [])
        self.assertEqual(st['last']['errors'], ['Frieren episode 5: Transmission answered 401.'])
        self.assertFalse(st['last']['ok'])
        self.assertEqual(st['grabs'], [])
        with open(self.auth_file, 'w') as f:
            f.write('Basic d2FwYTp0ci1zZWNyZXQ=\n')     # install.sh's file, as it is
        st = self.run_at(T0 + 600 + A.SEARCH_EVERY)
        self.assertEqual(len(st['grabs']), 1)

    def test_transmission_trouble_is_tried_again_later_and_a_duplicate_counts(self):
        self.nyaa.releases = [self.frieren(5, HASH_A, T0 + 300)]
        for mode, why in (('fail', 'Transmission said: invalid or corrupt torrent file'), ('down', 'Transmission answered 500')):
            self.tr.mode = mode
            st = self.run_at(self.t + A.SEARCH_EVERY)
            self.assertEqual(st['grabs'], [])
            self.assertEqual(st['last']['errors'], ['Frieren episode 5: %s.' % why])
        with mock.patch.object(A, 'TR_RPC', 'http://127.0.0.1:9/transmission/rpc'):
            st = self.run_at(self.t + A.SEARCH_EVERY)
        self.assertEqual(st['last']['errors'], ["Frieren episode 5: Transmission didn't answer."])
        self.tr.mode = 'dup'
        st = self.run_at(self.t + A.SEARCH_EVERY)
        self.assertEqual([g['episode'] for g in st['grabs']], [5])
        self.assertTrue(st['last']['ok'])

    def test_not_found_politely_searched_then_given_up_on_after_a_day(self):
        searches = []
        first = T0 + 600
        t = first
        while t < first + DAY + 3 * 3600:
            before = len(self.nyaa.asked)
            self.run_at(t)
            if len(self.nyaa.asked) > before:
                searches.append(t)
            t += 600                            # the timer: every 10 minutes
        gaps = [b - a for a, b in zip(searches, searches[1:])]
        self.assertEqual(searches[0], first)
        self.assertTrue(all(g >= A.SEARCH_EVERY for g in gaps), gaps)
        slow = [b - a for a, b in zip(searches, searches[1:]) if a - first >= A.SLOWER_AFTER]
        self.assertTrue(slow and all(g >= A.SEARCH_SLOWER for g in slow), slow)
        self.assertTrue(all(s < first + A.GIVE_UP for s in searches), searches)
        self.assertLessEqual(len(searches), A.SLOWER_AFTER // A.SEARCH_EVERY + A.GIVE_UP // A.SEARCH_SLOWER + 2)
        st = self.state()
        self.assertEqual(st['missed'][str(FRIEREN)], [5])
        self.assertIn('Gave up on episode 5', st['notes'][str(FRIEREN)]['text'])
        self.assertEqual(self.tr.added, [])
        shown = A.show(FRIEREN)
        self.assertEqual((shown['missed'], shown['waiting']), ([5], []))
        # Saving the rules again gives it another chance.
        self.nyaa.releases = [self.frieren(5, HASH_A, T0 + 2 * DAY)]
        self.rule()
        st = self.run_at(self.t + 600)
        self.assertEqual([g['episode'] for g in st['grabs']], [5])
        self.assertNotIn(str(FRIEREN), st['missed'])

    def test_one_search_covers_every_missing_episode(self):
        self.rule(**{'from': 2})
        self.nyaa.releases = [self.frieren(ep, '%02d' % ep * 20, T0 + (ep - 5) * 7 * DAY + 300) for ep in (2, 3, 5)]
        st = self.run_at(T0 + 600)
        self.assertEqual(len(self.nyaa.asked), 1)
        self.assertEqual(sorted(g['episode'] for g in st['grabs']), [2, 3, 5])
        self.assertEqual(st['notes'][str(FRIEREN)]['text'], 'Searched Nyaa: 3 results. Grabbed episode 2, 3, 5. Episode 4 not found yet.')
        self.assertEqual(A.show(FRIEREN)['waiting'][0]['episode'], 4)

    def test_a_few_shows_a_run_the_rest_next_time(self):
        for mid in range(1, 6):
            self.show_airs(mid=mid, romaji='Show %d' % mid, english=None)
            self.rule(mid=mid, query='Show %d' % mid, groups=[])
        st = self.run_at(T0 + 600)
        self.assertEqual(len(self.nyaa.asked), A.SHOWS_PER_RUN)
        self.assertEqual(st['last']['text'], 'Searched 3 shows, grabbed 0 episodes. 3 shows left for the next run.')
        st = self.run_at(T0 + 1200)
        self.assertEqual(len(self.nyaa.asked), 6)
        self.assertEqual(len({w for _, w, _ in self.nyaa.asked}), 6)      # each show once
        self.run_at(T0 + 1800)
        self.assertEqual(len(self.nyaa.asked), 6)                          # none due yet
        self.run_at(T0 + 600 + A.SEARCH_EVERY)
        self.assertEqual(len(self.nyaa.asked), 9)                          # the longest waiting first

    def test_raw_episodes_and_any_group(self):
        self.rule(subs='raw', groups=[], resolution='')
        self.nyaa.releases = [release('[Kaze-Raws] Sousou no Frieren - 05 (BS11 1920x1080 x264 AAC).mp4', HASH_A, T0 + 300, cat='1_4')]
        st = self.run_at(T0 + 600)
        self.assertEqual(self.nyaa.asked[0][1:], ('Sousou no Frieren', '1_4'))
        self.assertEqual(st['grabs'][0]['resolution'], '1080p')

    def test_a_show_switched_off_is_left_alone(self):
        self.rule(on=False)
        st = self.run_at(T0 + 600)
        self.assertEqual(self.nyaa.asked, [])
        self.assertEqual(st['last']['text'], 'No show has auto-download on.')

    def test_nyaa_trouble_is_noted(self):
        for status, why in ((429, 'too many searches just now'), (502, "Nyaa didn't answer"), (403, 'the search answered 403')):
            self.nyaa.status = status
            st = self.run_at(self.t + A.SEARCH_EVERY)
            self.assertEqual(st['last']['errors'], ['Frieren: %s.' % why])
            self.assertEqual(st['notes'][str(FRIEREN)]['text'], 'Searched Nyaa: %s.' % why)
        self.nyaa.status = 200
        self.nyaa.body = b'<html>Cloudflare</html>'
        st = self.run_at(self.t + A.SEARCH_EVERY)
        self.assertEqual(st['last']['errors'], ["Frieren: Nyaa sent something that isn't a list of results."])
        with mock.patch.object(A, 'NYAA', 'unix:' + os.path.join(self.tmp.name, 'no.sock')):
            st = self.run_at(self.t + A.SEARCH_EVERY)
        self.assertEqual(st['last']['errors'], ["Frieren: nginx didn't answer."])

    def test_anilist_trouble_leaves_shows_for_the_next_run(self):
        self.anilist.mode = 'down'
        st = self.run_at(T0 + 600)
        self.assertEqual(self.nyaa.asked, [])
        self.assertFalse(st['last']['ok'])
        self.assertEqual(st['last']['errors'], ['AniList turned the question down, so some shows were left for the next run.'])
        # What AniList said before is used while it's kept.
        self.anilist.mode = 'ok'
        self.run_at(T0 + 1200)
        self.assertEqual(len(self.nyaa.asked), 1)
        self.anilist.mode = 'down'
        self.run_at(T0 + 1200 + A.SEARCH_EVERY)
        self.assertEqual(len(self.nyaa.asked), 2)

    def test_details_are_kept_half_an_hour(self):
        self.run_at(T0 + 600)
        asked = len(self.anilist.calls)
        self.assertEqual([q for q in self.anilist.queries()], [A.MEDIA, A.AIRED])
        self.run_at(T0 + 1200)
        self.assertEqual(len(self.anilist.calls), asked)
        self.run_at(T0 + 600 + A.MEDIA_KEEP + 60)
        self.assertEqual(len(self.anilist.calls), asked + 2)

    def test_one_run_at_a_time(self):
        with A.Locked('grab.lock'):
            self.assertEqual(A.grab(), 0)
        self.assertEqual(self.nyaa.asked, [])
        self.assertIn('another run is still going', self.logged)

    def test_the_log_has_what_was_sent_but_nothing_secret(self):
        self.nyaa.releases = [self.frieren(5, HASH_A, T0 + 300)]
        self.run_at(T0 + 600)
        logged = '\n'.join(self.logged)
        self.assertIn('sent [SubsPlease] Sousou no Frieren - 05 (1080p) [ABCD1234].mkv to Transmission', logged)
        self.assertNotIn('tr-secret', logged)
        self.assertNotIn('d2FwYTp0ci1zZWNyZXQ', logged)


# ---------- As nginx asks it ----------

def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


class Service(unittest.TestCase):
    """python3 -I airing.py --listen PORT, as nginx would ask it, and one request on standard input."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.anilist = FakeAniList()
        t = time.time()
        # The week from a day ago: episode 5 aired an hour ago, episode 6 airs in six days.
        self.monday = int(t - t % 900) - DAY
        self.anilist.schedule = [entry(FRIEREN, 5, int(t) - 3600), entry(FRIEREN, 6, int(t) + 6 * DAY)]
        self.anilist.media[FRIEREN] = media()
        self.env = {**os.environ, 'WAPA_AIRING_DIR': self.tmp.name, 'WAPA_ANILIST': self.anilist.url,
                    'WAPA_GRAB_NYAA': 'http://127.0.0.1:9', 'TR_RPC': 'http://127.0.0.1:9/transmission/rpc'}
        self.env.pop('CREDENTIALS_DIRECTORY', None)
        self.port = free_port()
        self.proc = subprocess.Popen([sys.executable, '-I', AIRING, '--listen', str(self.port)], env=self.env,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.assertEqual(self.proc.stdout.readline().strip(), 'listening')

    def tearDown(self):
        self.proc.terminate()
        _, err = self.proc.communicate(timeout=10)
        # Nothing of what was asked is logged.
        for word in ('Sousou', 'Frieren', 'SubsPlease'):
            self.assertNotIn(word, err)
        self.anilist.close()
        self.tmp.cleanup()

    def call(self, method, path, body=None, level='manage', headers=(), raw=None):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else b'')
        lines = ['%s %s HTTP/1.0' % (method, path), 'Host: wapa']
        if level:
            lines.append('X-Wapa-Downloads: ' + level)
        if method == 'PUT' and not any(h.lower().startswith('content-length') for h in headers):
            lines.append('Content-Length: %d' % len(data))
        lines.extend(headers)
        with socket.create_connection(('127.0.0.1', self.port), timeout=30) as s:
            s.sendall(('\r\n'.join(lines) + '\r\n\r\n').encode() + data)
            got = b''
            while True:
                chunk = s.recv(65536)
                if not chunk:
                    break
                got += chunk
        head, _, body = got.partition(b'\r\n\r\n')
        status = int(head.split(b' ')[1])
        heads = dict(line.split(': ', 1) for line in head.decode().split('\r\n')[1:])
        return status, json.loads(body) if body else None, heads

    def test_the_week(self):
        status, got, heads = self.call('GET', '/airing/week?from=%d' % self.monday, level='')
        self.assertEqual(status, 200)
        self.assertEqual([e['episode'] for e in got['entries']], [5, 6])
        self.assertEqual(heads['Cache-Control'], 'no-store')
        self.assertEqual(heads['X-Content-Type-Options'], 'nosniff')
        self.assertEqual(heads['Content-Type'], 'application/json')
        self.assertEqual(self.call('GET', '/airing/week?from=12', level='')[0], 400)
        self.assertEqual(self.call('GET', '/airing/week', level='')[0], 400)
        self.assertEqual(self.call('PUT', '/airing/week?from=%d' % self.monday, {})[0], 405)
        status, _, heads = self.call('HEAD', '/airing/week?from=%d' % self.monday, level='')
        self.assertEqual(status, 200)
        self.assertEqual(len(self.anilist.calls), 1)      # the second was kept

    def test_rules_for_accounts_that_may_add_downloads_only(self):
        for level in ('', 'none', 'view', 'add', 'manage, admin', 'ADMIN'):
            self.assertEqual(self.call('GET', '/airing/rules', level=level)[0], 403, level)
            self.assertEqual(self.call('PUT', '/airing/rules/5114', {'on': True, 'query': 'x'}, level=level)[0], 403, level)
        self.assertEqual(self.call('GET', '/airing/rules', headers=['X-Wapa-Downloads: manage'], level='view')[0], 403)
        for level in ('manage', 'admin'):
            self.assertEqual(self.call('GET', '/airing/rules', level=level)[:2], (200, {'rules': [], 'grabs': [], 'last': None}))

    def test_rules_saved_shown_and_removed(self):
        rule = {'on': True, 'query': 'Sousou no Frieren', 'groups': ['SubsPlease'], 'resolution': '1080p', 'subs': 'en', 'from': 6,
                'title': 'Frieren', 'item': 'ab' * 16}
        status, got, _ = self.call('PUT', '/airing/rules/5114', rule)
        self.assertEqual(status, 200, got)
        self.assertEqual({k: got['rule'][k] for k in rule}, rule)
        self.assertEqual((got['id'], got['media']['latest'], got['media']['next']['episode']), (FRIEREN, 5, 6))
        self.assertEqual(self.call('GET', '/airing/rules/5114')[1]['rule']['query'], 'Sousou no Frieren')
        self.assertEqual([r['id'] for r in self.call('GET', '/airing/rules')[1]['rules']], [FRIEREN])
        status, got, _ = self.call('PUT', '/airing/rules/5114', {**rule, 'resolution': '1440p'})
        self.assertEqual((status, got), (400, {'error': 'resolution: "", 2160p, 1080p, 720p or 480p'}))
        self.assertEqual(self.call('DELETE', '/airing/rules/5114')[:2], (204, None))
        self.assertIsNone(self.call('GET', '/airing/rules/5114')[1]['rule'])

    def test_odd_requests(self):
        self.assertEqual(self.call('PUT', '/airing/rules/5114', raw=b'{"on": tru')[0], 400)
        self.assertEqual(self.call('PUT', '/airing/rules/5114', raw=b'x' * 5000)[0], 413)
        self.assertEqual(self.call('PUT', '/airing/rules/5114', raw=b'{}', headers=['Content-Length: 2', 'Content-Length: 2'])[0], 411)
        self.assertEqual(self.call('PUT', '/airing/rules/5114', raw=b'{}', headers=['Content-Length: x'])[0], 411)
        self.assertEqual(self.call('PUT', '/airing/rules/5114', raw=b'{}', headers=['Content-Length: 2', 'Transfer-Encoding: chunked'])[0], 411)
        for path in ('/airing/rules/0', '/airing/rules/abc', '/airing/rules/1234567890', '/airing/rules/', '/airing/other',
                     '/airing/rules/5/x', '/airing/rules/../week'):
            self.assertEqual(self.call('GET', path)[0], 404, path)
        self.assertEqual(self.call('POST', '/airing/rules/5114')[0], 405)
        self.assertEqual(self.call('PUT', '/airing/rules', {})[0], 405)
        self.assertEqual(self.call('POST', '/airing/week?from=%d' % self.monday)[0], 405)

    def test_one_request_on_standard_input_as_systemd_runs_it(self):
        out = subprocess.run([sys.executable, '-I', AIRING], env=self.env, timeout=30, capture_output=True,
                             input=b'GET /airing/rules HTTP/1.0\r\nX-Wapa-Downloads: manage\r\n\r\n')
        self.assertTrue(out.stdout.startswith(b'HTTP/1.0 200 OK\r\n'), out.stdout[:80])
        self.assertTrue(out.stdout.endswith(b'{"rules": [], "grabs": [], "last": null}'))
        out = subprocess.run([sys.executable, '-I', AIRING], env=self.env, timeout=30, capture_output=True, input=b'nonsense\r\n\r\n')
        self.assertTrue(out.stdout.startswith(b'HTTP/1.0 400 Bad Request\r\n'), out.stdout[:80])


if __name__ == '__main__':
    unittest.main()
