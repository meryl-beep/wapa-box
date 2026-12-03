#!/usr/bin/env python3
# Tests for minecraft-rcon.py (the Minecraft add-on's RCON client and server.properties settings)
# against a stand-in Minecraft server (tests/mc_standin.py) that speaks RCON the way Minecraft does:
# the login, long answers in pieces, a wrong password, no server at all, Paper's tps and vanilla's
# tick query, stopping and waiting, and server.properties read and written the way Java does.
#   python3 -I tests/mcrcon_test.py
import importlib.util
import json
import os
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
import unittest

sys.dont_write_bytecode = True
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
RCON = os.path.join(ROOT, 'minecraft-rcon.py')
STANDIN = os.path.join(ROOT, 'tests', 'mc_standin.py')
spec = importlib.util.spec_from_file_location('mcrcon', RCON)
M = importlib.util.module_from_spec(spec)
spec.loader.exec_module(M)
PW = 'f00dfeed' * 4


def free_port():
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    p = s.getsockname()[1]
    s.close()
    return p


class Folder(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix='wapa-mc-')
        self.addCleanup(shutil.rmtree, self.d, True)

    def props(self, text):
        with open(os.path.join(self.d, 'server.properties'), 'w') as f:
            f.write(text)

    def read(self, name='server.properties'):
        with open(os.path.join(self.d, name)) as f:
            return f.read()

    def cli(self, *args, stdin=''):
        return subprocess.run([sys.executable, '-I', RCON, '--dir', self.d, *args], input=stdin, capture_output=True, text=True,
                              env={**os.environ, 'WAPA_MC_STOP_WAIT': '5'}, timeout=30)


class Server(Folder):
    """A stand-in server on a port of its own, with server.properties pointing RCON at it."""
    flavor = 'paper'

    def setUp(self):
        super().setUp()
        self.port = free_port()
        self.props('enable-rcon=true\nrcon.port=%d\nrcon.password=%s\nmotd=Hello\n' % (self.port, PW))
        self.proc = subprocess.Popen([sys.executable, '-I', STANDIN, '--dir', self.d, '--port', str(self.port), '--password', PW, '--flavor', self.flavor],
                                     stdout=subprocess.PIPE, text=True)
        self.addCleanup(self.stop)
        self.assertEqual(self.proc.stdout.readline().strip(), 'ready')

    def stop(self):
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc.wait()
        self.proc.stdout.close()

    def sent(self):
        try:
            return self.read('rcon-commands.log').splitlines()
        except FileNotFoundError:
            return []


class Properties(Folder):
    def test_reads_java_properties_escapes_comments_and_continued_lines(self):
        self.props('#Minecraft server properties\n! another comment\nmotd=A \\u00e9t\\u00e9 server \\: with \\= signs\n'
                   'level-name = my world\nlong=one \\\n    two\nwhite-list:true\nempty=\n')
        p = M.read_props(self.d)
        self.assertEqual(p['motd'], 'A été server : with = signs')
        self.assertEqual(p['level-name'], 'my world')
        self.assertEqual(p['long'], 'one two')
        self.assertEqual(p['white-list'], 'true')
        self.assertEqual(p['empty'], '')
        self.assertNotIn('#Minecraft server properties', p)

    def test_writes_only_what_changed_keeps_the_rest_and_round_trips(self):
        self.props('#Minecraft server properties\nlevel-name=world\nmotd=old\nlong=one \\\n    two\nspawn-protection=16\n')
        os.chmod(os.path.join(self.d, 'server.properties'), 0o640)
        weird = ' Leading space, #hash, !bang, a\\b, ünïcödé ★ and 🎮'
        M.write_props(self.d, {'motd': weird, 'max-players': '8'})
        text = self.read()
        self.assertTrue(text.startswith('#Minecraft server properties\nlevel-name=world\nmotd='), text)
        self.assertIn('long=one \\\n    two\n', text, 'a continued line stays as it was')
        self.assertTrue(text.endswith('spawn-protection=16\nmax-players=8\n'))
        text.encode('ascii')   # all ASCII: \uXXXX for the rest, as Java reads it
        self.assertEqual(M.read_props(self.d)['motd'], weird)
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.d, 'server.properties')).st_mode), 0o640, 'the mode stays')
        self.assertEqual([f for f in os.listdir(self.d) if f.startswith('.server')], [], 'no temporary file left')

    def test_never_reads_through_a_link(self):
        secret = os.path.join(self.d, 'secret')
        with open(secret, 'w') as f:
            f.write('motd=from somewhere else\n')
        os.symlink(secret, os.path.join(self.d, 'server.properties'))
        with self.assertRaises(M.Refused):
            M.read_props(self.d)

    def test_setup_turns_rcon_on_with_a_random_password_and_keeps_it(self):
        self.props('rcon.port=1234\nenable-rcon=false\nserver-port=25570\nmanagement-server-enabled=true\nwhite-list=false\nmotd=Ours\n')
        M.setup_props(self.d)
        p = M.read_props(self.d)
        self.assertEqual((p['enable-rcon'], p['rcon.port'], p['server-port'], p['enable-query'], p['management-server-enabled']),
                         ('true', '25575', '25565', 'false', 'false'))
        self.assertEqual(p['broadcast-rcon-to-ops'], 'false')
        self.assertRegex(p['rcon.password'], r'^[0-9a-f]{32}$')
        self.assertEqual(p['white-list'], 'false', "the owner's own choice stays")
        self.assertEqual(p['motd'], 'Ours')
        self.assertEqual(p['enforce-whitelist'], 'true')
        first = p['rcon.password']
        M.setup_props(self.d)
        self.assertEqual(M.read_props(self.d)['rcon.password'], first, 'the password is kept on the next run')
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.d, 'server.properties')).st_mode) & 0o007, 0, 'nobody else can read it')

    def test_setup_on_a_new_server_turns_the_whitelist_on(self):
        self.assertEqual(self.cli('setup-props').returncode, 0)
        p = M.read_props(self.d)
        self.assertEqual((p['white-list'], p['enforce-whitelist'], p['online-mode']), ('true', 'true', 'true'))
        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(self.d, 'server.properties')).st_mode), 0o600)

    def test_shown_settings_and_their_checks(self):
        self.props('motd=Hi\ndifficulty=hard\ngamemode=creative\nmax-players=12\nview-distance=8\nwhite-list=true\n')
        self.assertEqual(M.shown_props(self.d), {'motd': 'Hi', 'difficulty': 'hard', 'gamemode': 'creative', 'maxPlayers': 12, 'viewDistance': 8, 'whitelist': True})
        self.assertEqual(M.check_props({'motd': 'New', 'maxPlayers': 5, 'whitelist': False}), ({'motd': 'New', 'max-players': '5', 'white-list': 'false'}, None))
        for bad in [{'motd': 'two\nlines'}, {'motd': 'x' * 121}, {'motd': 3}, {'difficulty': 'nightmare'}, {'gamemode': 'god'},
                    {'maxPlayers': 0}, {'maxPlayers': 1001}, {'maxPlayers': '5'}, {'maxPlayers': True}, {'viewDistance': 33},
                    {'whitelist': 'yes'}, {'pvp': 1}, {'level-name': 'x'}, {'rcon.password': 'x'}, ['motd'], None]:
            with self.assertRaises(M.Refused, msg=repr(bad)):
                M.check_props(bad)

    def test_set_props_with_the_server_stopped_saves_them_for_its_start(self):
        self.props('motd=Hi\nrcon.port=%d\nenable-rcon=true\nrcon.password=%s\n' % (free_port(), PW))
        r = self.cli('set-props', stdin=json.dumps({'motd': 'Welcome', 'difficulty': 'hard'}))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('the server uses them when it starts', r.stdout)
        self.assertEqual((M.read_props(self.d)['motd'], M.read_props(self.d)['difficulty']), ('Welcome', 'hard'))
        r = self.cli('set-props', stdin=json.dumps({'pvp': False}))
        self.assertEqual(r.returncode, 1)
        self.assertIn('start the server to change it', r.stderr)
        r = self.cli('set-props', stdin='{"motd": "a\\u0000b"}')
        self.assertEqual(r.returncode, 1)
        self.assertEqual(M.read_props(self.d)['motd'], 'Welcome', 'nothing written after a refusal')
        self.assertEqual(self.cli('set-props', stdin='not json').returncode, 1)


class Talking(Server):
    def test_a_command_and_its_answer(self):
        r = self.cli('run', 'say', 'hello there')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('say hello there', self.sent())
        self.assertIn('[Server] hello there', self.read('logs/latest.log'))
        r = self.cli('run', '/whitelist add Notch')
        self.assertEqual(r.stdout.strip(), 'Added Notch to the whitelist')
        self.assertIn('whitelist add Notch', self.sent(), 'a leading / is dropped, as in the game')

    def test_a_long_answer_in_pieces_comes_back_whole(self):
        r = self.cli('run', 'help')
        self.assertEqual(r.returncode, 0, r.stderr)
        lines = r.stdout.strip().split('\n')
        self.assertEqual(len(lines), 150)
        self.assertEqual(lines[-1], '/command0149 <a long argument list to make the answer long>')
        self.assertGreater(len(r.stdout), 4096 * 2)

    def test_color_codes_are_taken_out(self):
        self.assertEqual(M.rcon_run(self.d, 'list'), 'There are 2 of a max of 20 players online: Alex, Steve')

    def test_a_wrong_password_and_no_server_say_so(self):
        p = M.read_props(self.d)
        M.write_props(self.d, {'rcon.password': '0' * 32})
        r = self.cli('run', 'list')
        self.assertEqual(r.returncode, 3)
        self.assertIn('refused the password', r.stderr)
        self.assertIn('<login refused>', self.sent())
        M.write_props(self.d, {'rcon.password': p['rcon.password'], 'rcon.port': str(free_port())})
        r = self.cli('run', 'list')
        self.assertEqual(r.returncode, 2)
        self.assertIn("isn't answering", r.stderr)

    def test_bad_commands_are_refused_before_sending(self):
        for bad in ['two\nlines', 'x' * 257, '/']:
            self.assertEqual(self.cli('run', bad).returncode, 1, repr(bad))
        self.assertNotIn('two', '\n'.join(self.sent()))

    def test_status_on_paper(self):
        st = json.loads(self.cli('status').stdout)
        self.assertEqual(st['players'], ['Alex', 'Steve'])
        self.assertEqual((st['count'], st['max']), (2, 20))
        self.assertEqual(st['tps'], [20.0, 19.98, 20.0])
        self.assertIsNone(st['mspt'])
        self.assertIs(st['pvp'], True)

    def test_settings_change_live_where_minecraft_can(self):
        r = self.cli('set-props', stdin=json.dumps({'difficulty': 'hard', 'gamemode': 'creative', 'whitelist': False, 'pvp': False, 'maxPlayers': 6}))
        self.assertEqual(r.returncode, 0, r.stderr)
        sent = self.sent()
        for cmd in ['difficulty hard', 'defaultgamemode creative', 'whitelist off',
                    'execute in minecraft:overworld run gamerule pvp false', 'execute in minecraft:the_nether run gamerule pvp false',
                    'execute in minecraft:the_end run gamerule pvp false']:
            self.assertIn(cmd, sent)
        self.assertIn('Max players changes at the next restart', r.stdout)
        self.assertIn('PvP off', r.stdout)
        p = M.read_props(self.d)
        self.assertEqual((p['difficulty'], p['gamemode'], p['white-list'], p['max-players']), ('hard', 'creative', 'false', '6'))
        self.assertIs(json.loads(self.cli('status').stdout)['pvp'], False)

    def test_stop_asks_then_waits_for_the_process(self):
        r = self.cli('stop', str(self.proc.pid))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), 'The server stopped.')
        self.assertEqual(self.proc.wait(timeout=5), 0)
        self.assertIn('stop', self.sent())
        r = self.cli('stop')
        self.assertEqual(r.returncode, 1, 'nothing to stop: systemd takes over')
        self.assertIn('systemd stops it instead', r.stderr)


class TalkingVanilla(Server):
    flavor = 'vanilla'

    def test_status_on_vanilla_has_the_time_per_tick(self):
        st = json.loads(self.cli('status').stdout)
        self.assertIsNone(st['tps'])
        self.assertEqual(st['mspt'], 3.2)
        self.assertIn('tick query', self.sent())


if __name__ == '__main__':
    unittest.main(verbosity=1)
