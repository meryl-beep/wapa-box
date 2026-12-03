#!/usr/bin/env python3
"""A stand-in Minecraft server for the tests: it speaks RCON the way Minecraft does, and keeps the
files the real one keeps (whitelist.json, ops.json, logs/latest.log) in its folder.

    python3 tests/mc_standin.py --dir DIR --port PORT --password PW [--flavor paper|vanilla]

It answers list, whitelist add/remove/on/off, op, deop, kick, save-off, save-on, save-all,
difficulty, defaultgamemode, gamerule pvp (also through "execute in <dimension> run"), tps (Paper
only), tick query, say, help (an answer longer than one RCON packet), and stop (it answers, then
ends). A packet of a type it doesn't know gets "Unknown request <type>", as Minecraft's does.
Every command it was sent goes in DIR/rcon-commands.log, one per line, for the tests to read; it
prints "ready" once it listens. Online players: STANDIN_PLAYERS (comma-separated).
"""

import argparse
import json
import os
import socket
import struct
import sys
import threading
import time

ap = argparse.ArgumentParser()
ap.add_argument('--dir', required=True)
ap.add_argument('--port', type=int, required=True)
ap.add_argument('--password', required=True)
ap.add_argument('--flavor', default='paper')
args = ap.parse_args()

D = args.dir
online = [p for p in os.environ.get('STANDIN_PLAYERS', 'Alex,Steve').split(',') if p]
state = {'saving': True, 'pvp': {'minecraft:overworld': True, 'minecraft:the_nether': True, 'minecraft:the_end': True},
         'difficulty': 'easy', 'gamemode': 'survival', 'whitelist': True}
lock = threading.Lock()
os.makedirs(os.path.join(D, 'logs'), exist_ok=True)


def note(line):
    with open(os.path.join(D, 'rcon-commands.log'), 'a') as f:
        f.write(line + '\n')


def log(line):
    with open(os.path.join(D, 'logs', 'latest.log'), 'a') as f:
        f.write('[12:00:00] [Server thread/INFO]: %s\n' % line)


def load(name):
    try:
        with open(os.path.join(D, name)) as f:
            return json.load(f)
    except (OSError, ValueError):
        return []


def save(name, data):
    with open(os.path.join(D, name), 'w') as f:
        json.dump(data, f)


def answer(cmd):
    words = cmd.split()
    if not words:
        return ''
    if words[0] == 'execute' and len(words) >= 5 and words[1] == 'in' and words[3] == 'run':
        dim, words = words[2], words[4:]
        if words[:2] == ['gamerule', 'pvp'] and len(words) == 3:
            state['pvp'][dim] = words[2] == 'true'
            return 'Gamerule pvp is now set to: %s' % words[2]
        return 'Unknown or incomplete command'
    w = words[0]
    if w == 'list':
        return '§6There are %d of a max of 20 players online: §r%s' % (len(online), ', '.join(online))
    if w == 'whitelist' and len(words) == 3 and words[1] in ('add', 'remove'):
        wl = load('whitelist.json')
        names = [e['name'] for e in wl]
        if words[1] == 'add':
            if words[2] == 'NoSuchPlayer':
                return 'That player does not exist'
            if words[2] in names:
                return 'Player is already whitelisted'
            wl.append({'uuid': '00000000-0000-0000-0000-%012d' % len(wl), 'name': words[2]})
            save('whitelist.json', wl)
            return 'Added %s to the whitelist' % words[2]
        if words[2] not in names:
            return 'Player is not whitelisted'
        save('whitelist.json', [e for e in wl if e['name'] != words[2]])
        return 'Removed %s from the whitelist' % words[2]
    if w == 'whitelist' and len(words) == 2 and words[1] in ('on', 'off'):
        state['whitelist'] = words[1] == 'on'
        return 'Whitelist is now turned %s' % words[1]
    if w in ('op', 'deop') and len(words) == 2:
        ops = load('ops.json')
        if w == 'op':
            ops.append({'uuid': 'x', 'name': words[1], 'level': 4, 'bypassesPlayerLimit': False})
            save('ops.json', ops)
            return 'Made %s a server operator' % words[1]
        save('ops.json', [o for o in ops if o['name'] != words[1]])
        return 'Made %s no longer a server operator' % words[1]
    if w == 'kick' and len(words) >= 2:
        if words[1] not in online:
            return 'No player was found'
        online.remove(words[1])
        return 'Kicked %s: %s' % (words[1], ' '.join(words[2:]) or 'Kicked by an operator')
    if w == 'save-off':
        state['saving'] = False
        return 'Automatic saving is now disabled'
    if w == 'save-on':
        state['saving'] = True
        return 'Automatic saving is now enabled'
    if w == 'save-all':
        return 'Saving the game (this may take a moment!)Saved the game'
    if w == 'difficulty' and len(words) == 2:
        state['difficulty'] = words[1]
        return 'The difficulty has been set to %s' % words[1].capitalize()
    if w == 'defaultgamemode' and len(words) == 2:
        state['gamemode'] = words[1]
        return 'The default game mode is now %s Mode' % words[1].capitalize()
    if w == 'gamerule' and words[1:2] == ['pvp']:
        if len(words) == 3:
            for dim in state['pvp']:
                state['pvp'][dim] = words[2] == 'true'
            return 'Gamerule pvp is now set to: %s' % words[2]
        return 'Gamerule pvp is currently set to: %s' % ('true' if state['pvp']['minecraft:overworld'] else 'false')
    if w == 'tps' and args.flavor == 'paper':
        return '§6TPS from last 1m, 5m, 15m: §a20.0, §a19.98, §a*20.0'
    if words[:2] == ['tick', 'query']:
        return ('The game is running normally\nTarget tick rate: 20.0 per second.\n'
                'Average time per tick: 3.2ms (Target: 50.0ms)\nPercentiles: P50: 3.1ms P95: 4.0ms P99: 6.2ms, sample: 100')
    if w == 'say':
        log('[Server] ' + ' '.join(words[1:]))
        return ''
    if w == 'help':
        return '\n'.join('/command%04d <a long argument list to make the answer long>' % i for i in range(150))
    if w == 'stop':
        return 'Stopping the server'
    return 'Unknown or incomplete command, see below for error%s<--[HERE]' % cmd


def packet(rid, ptype, body):
    data = struct.pack('<ii', rid, ptype) + body.encode('utf-8') + b'\x00\x00'
    return struct.pack('<i', len(data)) + data


def exact(conn, n):
    buf = b''
    while len(buf) < n:
        chunk = conn.recv(n - len(buf))
        if not chunk:
            raise EOFError
        buf += chunk
    return buf


def client(conn):
    authed = False
    try:
        while True:
            (length,) = struct.unpack('<i', exact(conn, 4))
            data = exact(conn, length)
            rid, ptype = struct.unpack('<ii', data[:8])
            body = data[8:-2].decode('utf-8')
            if ptype == 3:
                authed = body == args.password
                conn.sendall(packet(rid if authed else -1, 2, ''))
                note('<login %s>' % ('ok' if authed else 'refused'))
                if not authed:
                    return
            elif not authed:
                return
            elif ptype == 2:
                note(body)
                with lock:
                    out = answer(body)
                raw = out.encode('utf-8')
                # Minecraft splits long answers into pieces of 4096 bytes, each a packet of its own.
                pieces = [raw[i:i + 4096] for i in range(0, len(raw), 4096)] or [b'']
                for p in pieces:
                    conn.sendall(packet(rid, 0, p.decode('utf-8', 'ignore')))
                if body.split()[:1] == ['stop']:
                    log('Stopping the server')
                    time.sleep(0.2)
                    os._exit(0)
            else:
                conn.sendall(packet(rid, 0, 'Unknown request %x' % ptype))
    except (EOFError, OSError, struct.error):
        pass
    finally:
        conn.close()


srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(('127.0.0.1', args.port))
srv.listen(8)
log('Done (1.234s)! For help, type "help"')
print('ready', flush=True)
while True:
    c, _ = srv.accept()
    threading.Thread(target=client, args=(c,), daemon=True).start()
