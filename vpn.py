#!/usr/bin/env python3
# The VPN for downloads (PLAN 2.16, decision D11): Transmission's traffic, and only Transmission's,
# goes through Proton VPN over WireGuard, with a port forwarded through NAT-PMP. Optional and off
# by default: install.sh --with-vpn sets it up (./setup.sh vpn, or Server tools' VPN tab, takes the
# config first), --without-vpn takes it away and keeps the config.
#
# How it works: Transmission runs in a network namespace of its own, wapa-vpn, which holds only
# its loopback and the WireGuard interface, wapa-wg. The interface is made in the server's own
# namespace and then moved in, so its encrypted packets leave through the server's normal
# connection while everything inside can only go through the tunnel. No tunnel, no route: when
# the interface is gone or Proton's server stops answering, Transmission can't reach anyone, by
# construction rather than by a rule that could be forgotten. Its remote control stays on
# 127.0.0.1:9091 for nginx, tr-filter.py, Sonarr and Radarr through a socket on the server's side
# (systemd-socket-proxyd, wapa-box-vpn-rpc.socket), so it still answers while the tunnel is down.
#
#   vpn check [FILE|-]   checks a WireGuard config from Proton (a file, or standard input) and
#                        says what's in it; exit 1 with what's wrong. Never prints a key.
#   vpn save [FILE|-]    checks it, then saves it root-only in /etc/wapa-box/vpn/proton.conf
#                        (--json with either: one line of JSON instead, for system-trigger.sh)
#   vpn info             the saved config's facts as JSON (server, exit country; no key, no address)
#   vpn forget           deletes the saved config
#   vpn netns           makes the namespace (wapa-box-vpn-netns.service), with Proton's DNS for it
#   vpn up | down        starts or stops the tunnel inside it (wapa-box-vpn.service)
#   vpn remove           the tunnel and the namespace both (when the VPN is turned off)
#   vpn watch [--once]   every 45 seconds, inside the namespace (wapa-box-vpn-watch.service):
#                        renews the forwarded port with Proton's NAT-PMP gateway, gives it to
#                        Transmission as its peer port, checks the tunnel's last handshake,
#                        restarts the tunnel when it's down, and writes the status files below
#
# Status: /var/lib/wapa-box/vpn.json (nginx serves it to admins at home: connected or not, the
# exit country, the forwarded port, the last handshake, what happened lately) and vpn-state.json
# (on, up, when; for anyone who may see downloads, so the Downloads page can say why it's paused).
# Neither holds an address or a key.
#
# Python's standard library only, run with python3 -I. The private key goes from the saved file to
# wg on its standard input, never on a command line, and nothing here prints or logs it.
import base64
import ipaddress
import json
import os
import re
import socket
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request

CONF_DIR = os.environ.get('WAPA_VPN_DIR', '/etc/wapa-box/vpn')
CONF = os.path.join(CONF_DIR, 'proton.conf')
NETNS = 'wapa-vpn'
IFACE = 'wapa-wg'
# What `ip netns exec` and Transmission's unit lay over /etc inside the namespace: Proton's name
# servers, and name lookups through them alone (see netns_files).
NETNS_ETC = os.environ.get('WAPA_VPN_NETNS_ETC', '/etc/netns/' + NETNS)
NSSWITCH = os.environ.get('WAPA_VPN_NSSWITCH', '/etc/nsswitch.conf')
STATE_DIR = os.environ.get('WAPA_STATE', '/var/lib/wapa-box')
STATUS = os.path.join(STATE_DIR, 'vpn.json')
PUBLIC = os.path.join(STATE_DIR, 'vpn-state.json')
# Proton's gateway inside the tunnel answers NAT-PMP (RFC 6886) on the usual port.
GATEWAY = os.environ.get('WAPA_VPN_GATEWAY', '10.2.0.1')
NATPMP_PORT = int(os.environ.get('WAPA_VPN_NATPMP_PORT', '5351'))
TR_RPC = os.environ.get('TR_RPC', 'http://127.0.0.1:9091/transmission/rpc')
EVERY = float(os.environ.get('WAPA_VPN_EVERY', '45'))   # Proton: renew every 45 s, for 60 s
LIFETIME = 60
STALE = 180          # WireGuard's keys last 3 minutes without a new handshake; after that, nothing flows
BAD_ROUNDS = 3       # this many bad rounds in a row (about 2 minutes) before the tunnel is restarted
RESTART_FIRST = 300  # then at most every 5 minutes, doubling to 30 while it stays down
RESTART_MAX = 1800
KEEPALIVE = 25       # keeps the home router's NAT open, so peers can reach the forwarded port
SECURE_CORE = {'CH', 'IS', 'SE'}   # Secure Core servers are named entry-exit, e.g. CH-NL#1
EVENTS_KEPT = 10
NATPMP_WAIT = 0.25   # the first wait for the gateway's answer, doubling after each try (RFC 6886)
NATPMP_TRIES = 4


class Bad(Exception):
    """A config that can't be used. problems: what's wrong, each a sentence with no value in it."""

    def __init__(self, problems):
        super().__init__(problems[0])
        self.problems = problems


class Failed(Exception):
    pass


# ---------- The config ----------

def is_key(v):
    """A WireGuard key: 32 bytes in base64 (44 characters, ending in =)."""
    if len(v) != 44 or not v.endswith('='):
        return False
    try:
        return len(base64.b64decode(v, validate=True)) == 32
    except ValueError:
        return False


def scrub(text, cfg=None):
    """Text from a command, with anything that looks like a key taken out."""
    text = re.sub(r'[A-Za-z0-9+/]{42,43}=', '(key hidden)', text or '')
    if cfg is not None:
        for k in (cfg.private_key, cfg.preshared_key):
            if k:
                text = text.replace(k, '(key hidden)')
    return text


def items(value):
    return [x.strip() for x in value.split(',') if x.strip()]


class Config:
    pass


INTERFACE_KEYS = {'privatekey', 'address', 'dns', 'mtu', 'listenport'}
PEER_KEYS = {'publickey', 'presharedkey', 'allowedips', 'endpoint', 'persistentkeepalive'}
# wg-quick's own settings: they run commands or change the server's routing, which this doesn't do.
REFUSED = {'preup', 'postup', 'predown', 'postdown', 'table', 'saveconfig', 'fwmark'}
NAMES = {'privatekey': 'PrivateKey', 'address': 'Address', 'dns': 'DNS', 'mtu': 'MTU', 'listenport': 'ListenPort',
         'publickey': 'PublicKey', 'presharedkey': 'PresharedKey', 'allowedips': 'AllowedIPs', 'endpoint': 'Endpoint',
         'persistentkeepalive': 'PersistentKeepalive', 'preup': 'PreUp', 'postup': 'PostUp', 'predown': 'PreDown',
         'postdown': 'PostDown', 'table': 'Table', 'saveconfig': 'SaveConfig', 'fwmark': 'FwMark'}


def parse(text):
    """The parts of a WireGuard config from Proton, checked. Raises Bad with every problem found.
    No message quotes a value from the file: a key must never end up on the screen or in a log."""
    if len(text) > 16384:
        raise Bad(['That is too long for a WireGuard config (16 KB at most). Is it the right file?'])
    text = text.lstrip('﻿').replace('\r\n', '\n').replace('\r', '\n')
    if '\0' in text:
        raise Bad(["That isn't a text file. The WireGuard config from Proton is a short .conf text file."])
    problems = []
    sections = []
    cur = None
    for n, raw in enumerate(text.split('\n'), 1):
        line = raw.strip()
        if not line:
            continue
        if line.startswith('#'):
            if cur is not None:
                cur['comments'].append(line[1:].strip())
            continue
        line = line.split('#', 1)[0].strip()   # as wg-quick: the rest of a line after # is a comment
        m = re.fullmatch(r'\[\s*([A-Za-z]{1,20})\s*\]', line)
        if m:
            name = m[1].lower()
            if name not in ('interface', 'peer'):
                problems.append(f"Line {n}: [{m[1]}] isn't a WireGuard section; there should be [Interface] and [Peer].")
            cur = {'name': name, 'line': n, 'keys': {}, 'names': {}, 'comments': []}
            sections.append(cur)
            continue
        m = re.fullmatch(r'([A-Za-z]{1,30})\s*=\s*(.*)', line)
        if not m:
            problems.append(f"Line {n} isn't a setting (Name = value) or a [section]. Was the file cut short, or two lines joined?")
            continue
        if cur is None:
            problems.append(f'Line {n}: a setting before [Interface].')
            continue
        cur['keys'].setdefault(m[1].lower(), []).append((n, m[2].strip()))
        cur['names'].setdefault(m[1].lower(), m[1])

    ifs = [s for s in sections if s['name'] == 'interface']
    peers = [s for s in sections if s['name'] == 'peer']
    if len(ifs) != 1:
        problems.append("There should be one [Interface] section." if ifs else "There's no [Interface] section. Is it the whole file?")
    if len(peers) != 1:
        problems.append("There should be one [Peer] section: a config for one Proton server." if peers
                        else "There's no [Peer] section. Is it the whole file?")
    if problems:
        raise Bad(problems)
    iface, peer = ifs[0], peers[0]
    cfg = Config()
    cfg.warnings = []

    def one(sec, key, required=True):
        got = sec['keys'].get(key, [])
        if not got:
            if required:
                problems.append(f"[{sec['name'].capitalize()}] has no {NAMES[key]}.")
            return None, None
        if len(got) > 1:
            problems.append(f"Line {got[1][0]}: {NAMES[key]} is there twice.")
        return got[0]

    def every(sec, key):
        return [(n, x) for n, v in sec['keys'].get(key, []) for x in items(v)]

    for sec, known in ((iface, INTERFACE_KEYS), (peer, PEER_KEYS)):
        for key, got in sec['keys'].items():
            n = got[0][0]
            if key in REFUSED:
                problems.append(f"Line {n}: {NAMES[key]} is one of wg-quick's own settings, which wapa-box doesn't use. "
                                "Use the file just as Proton made it.")
            elif key not in known:
                where = 'in [Peer]' if key in INTERFACE_KEYS else 'in [Interface]' if key in PEER_KEYS else ''
                label = NAMES.get(key) or (sec['names'][key] if len(key) <= 20 else 'that')
                problems.append(f"Line {n}: {label} isn't a setting wapa-box knows {where}.".replace('  ', ' ').replace(' .', '.'))

    n, v = one(iface, 'privatekey')
    cfg.private_key = v if v and is_key(v) else None
    if v is not None and not cfg.private_key:
        problems.append(f"Line {n}: the PrivateKey isn't a WireGuard key (44 characters of base64, ending in =). "
                        "Was part of it cut off?")
    cfg.addresses = []
    for n, x in every(iface, 'address'):
        try:
            cfg.addresses.append(ipaddress.ip_interface(x))
        except ValueError:
            problems.append(f"Line {n}: Address should be addresses like 10.2.0.2/32.")
    if not iface['keys'].get('address'):
        problems.append('[Interface] has no Address.')
    elif not any(a.version == 4 for a in cfg.addresses):
        problems.append('[Interface] has no IPv4 Address (like 10.2.0.2/32).')
    cfg.dns = []
    for n, x in every(iface, 'dns'):
        try:
            cfg.dns.append(ipaddress.ip_address(x))
        except ValueError:
            problems.append(f"Line {n}: DNS should be the addresses of name servers, like 10.2.0.1.")
    if not iface['keys'].get('dns'):
        problems.append("[Interface] has no DNS. Proton's files name its name server (10.2.0.1), which tracker "
                        "lookups need so they don't go out on the normal connection.")
    cfg.mtu = cfg.listen_port = None
    n, v = one(iface, 'mtu', required=False)
    if v is not None:
        if v.isdigit() and 1280 <= int(v) <= 9000:
            cfg.mtu = int(v)
        else:
            problems.append(f"Line {n}: MTU should be a number from 1280 to 9000.")
    n, v = one(iface, 'listenport', required=False)
    if v is not None:
        if v.isdigit() and 1 <= int(v) <= 65535:
            cfg.listen_port = int(v)
        else:
            problems.append(f"Line {n}: ListenPort should be a number from 1 to 65535.")

    n, v = one(peer, 'publickey')
    cfg.public_key = v if v and is_key(v) else None
    if v is not None and not cfg.public_key:
        problems.append(f"Line {n}: the PublicKey isn't a WireGuard key (44 characters of base64, ending in =).")
    n, v = one(peer, 'presharedkey', required=False)
    cfg.preshared_key = v if v and is_key(v) else None
    if v is not None and not cfg.preshared_key:
        problems.append(f"Line {n}: the PresharedKey isn't a WireGuard key (44 characters of base64, ending in =).")
    cfg.allowed = []
    for n, x in every(peer, 'allowedips'):
        try:
            cfg.allowed.append(ipaddress.ip_network(x, strict=False))
        except ValueError:
            problems.append(f"Line {n}: AllowedIPs should be networks like 0.0.0.0/0.")
    if not peer['keys'].get('allowedips'):
        problems.append('[Peer] has no AllowedIPs.')
    elif ipaddress.ip_network('0.0.0.0/0') not in cfg.allowed:
        problems.append("AllowedIPs should be 0.0.0.0/0 (everything), so all of Transmission's traffic goes through "
                        "the tunnel. Proton's files have that.")
    cfg.ipv6 = ipaddress.ip_network('::/0') in cfg.allowed and any(a.version == 6 for a in cfg.addresses)
    n, v = one(peer, 'endpoint')
    cfg.endpoint = None
    if v is not None:
        m = re.fullmatch(r'\[([0-9A-Fa-f:.]+)\]:(\d{1,5})|([0-9.]+):(\d{1,5})', v)
        try:
            host = m[1] or m[3]
            port = int(m[2] or m[4])
            ipaddress.ip_address(host)
            if not 1 <= port <= 65535:
                raise ValueError
            cfg.endpoint = v
        except (TypeError, ValueError):
            problems.append(f"Line {n}: Endpoint should be the server's IP address and port, as Proton's files have it "
                            "(a name would have to be looked up before the tunnel is there).")
    n, v = one(peer, 'persistentkeepalive', required=False)
    cfg.keepalive = KEEPALIVE
    if v is not None:
        if v.isdigit() and int(v) <= 65535:
            cfg.keepalive = int(v) or KEEPALIVE
        else:
            problems.append(f"Line {n}: PersistentKeepalive should be a number of seconds.")

    # What Proton writes in comments: the options picked when the file was made, and the server.
    cfg.forwarding = None
    for c in iface['comments']:
        m = re.fullmatch(r'NAT-PMP\s*\(Port Forwarding\)\s*=\s*(\w+)', c, re.I)
        if m:
            cfg.forwarding = m[1].lower() == 'on'
    cfg.server = cfg.country = None
    cfg.free = False
    for c in peer['comments']:
        m = re.fullmatch(r'([A-Z]{2}(?:-[A-Z0-9]{2,6})*)#(\d{1,6})(?:-[A-Z0-9]{1,8})?', c)
        if m:
            cfg.server = c
            parts = m[1].split('-')
            cfg.free = 'FREE' in parts
            exit_ = parts[1] if parts[0] in SECURE_CORE and len(parts) > 1 and re.fullmatch(r'[A-Z]{2}', parts[1]) else parts[0]
            cfg.country = exit_
    if cfg.forwarding is False:
        problems.append("Port forwarding is off in this config. On Proton's site, make a new one with "
                        "NAT-PMP (Port Forwarding) on, for a P2P server (the double-arrow icon).")
    if cfg.free:
        problems.append("This config is for one of Proton's free servers, which allow no P2P and no port forwarding. "
                        "Pick a P2P server (the double-arrow icon); they come with Proton VPN's paid plans.")
    if cfg.forwarding is None:
        cfg.warnings.append("The file doesn't say whether port forwarding (NAT-PMP) is on. The test once the tunnel "
                            "is up will tell.")
    if cfg.server is None:
        cfg.warnings.append("The file doesn't name its server (Proton puts it in a comment under [Peer], like # NL#123), "
                            "so the exit country will show as unknown.")
    if problems:
        raise Bad(problems)
    cfg.text = text if text.endswith('\n') else text + '\n'
    return cfg


def wg_text(cfg):
    """The config as wg setconf takes it: the keys and the peer, without wg-quick's own settings."""
    lines = ['[Interface]', f'PrivateKey = {cfg.private_key}']
    if cfg.listen_port:
        lines.append(f'ListenPort = {cfg.listen_port}')
    lines += ['', '[Peer]', f'PublicKey = {cfg.public_key}']
    if cfg.preshared_key:
        lines.append(f'PresharedKey = {cfg.preshared_key}')
    lines += [f"AllowedIPs = {', '.join(str(a) for a in cfg.allowed)}", f'Endpoint = {cfg.endpoint}',
              f'PersistentKeepalive = {cfg.keepalive}', '']
    return '\n'.join(lines)


def describe(cfg):
    """What's in the config, for the setup step: nothing secret, and not the server's address."""
    v6 = ' and IPv6' if cfg.ipv6 else ''
    out = [
        f"  Server            {cfg.server or 'not named in the file'}"
        + (f', exit country {cfg.country}' if cfg.country else ''),
        f"  Tunnel address    {', '.join(str(a) for a in cfg.addresses)} (IPv4{v6} through the tunnel)",
        f"  Name server       {', '.join(str(d) for d in cfg.dns)} (Proton's, inside the tunnel)",
        f"  Port forwarding   {'on (NAT-PMP)' if cfg.forwarding else 'not said in the file'}",
    ]
    return out + [f'  Note: {w}' for w in cfg.warnings]


def read_input(arg):
    if arg in (None, '-'):
        return sys.stdin.buffer.read(16385).decode('utf-8', 'replace')
    with open(arg, 'rb') as f:
        return f.read(16385).decode('utf-8', 'replace')


def load():
    with open(CONF, encoding='utf-8', errors='replace') as f:
        return parse(f.read())


# ---------- Commands ----------

def run(cmd, input=None, ok_fail=False, cfg=None):
    """Runs a command with an argument list (never a shell). Its output comes back with anything
    that looks like a key taken out."""
    try:
        p = subprocess.run(cmd, input=input, capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired) as e:
        if ok_fail:
            return None
        raise Failed(f"{cmd[0]} didn't run: {e}") from None
    if p.returncode != 0 and not ok_fail:
        said = scrub((p.stderr or p.stdout).strip(), cfg).splitlines()
        raise Failed(f"{' '.join(cmd[:4])}… failed: {said[-1] if said else f'exit {p.returncode}'}")
    return p


def netns_exists():
    p = run(['ip', 'netns', 'list'], ok_fail=True)
    return bool(p and p.returncode == 0 and re.search(rf'^{re.escape(NETNS)}(\s|$)', p.stdout, re.M))


def write_in_place(path, text):
    """Writes a file over the one there, keeping it the same file: Transmission's unit lays these
    over its /etc/resolv.conf and /etc/nsswitch.conf, and keeps the file it found at its start."""
    os.makedirs(os.path.dirname(path), mode=0o755, exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(text)
    os.chmod(path, 0o644)


def netns_files(cfg):
    """/etc/netns/wapa-vpn/: Proton's name servers, and name lookups through them alone. Without
    this, lookups inside the namespace would ask systemd-resolved, nscd or Avahi on the server
    (through their sockets, which namespaces don't separate), and go out on the normal connection."""
    if cfg is not None:
        resolv = '# wapa-box (vpn.py): the name servers from the WireGuard config, reached through the tunnel.\n'
        resolv += ''.join(f'nameserver {d}\n' for d in cfg.dns)
    else:
        resolv = '# wapa-box (vpn.py): no WireGuard config yet, so no name server either.\n'
    write_in_place(os.path.join(NETNS_ETC, 'resolv.conf'), resolv)
    try:
        with open(NSSWITCH, encoding='utf-8') as f:
            lines = f.read().splitlines()
    except OSError:
        lines = ['passwd: files', 'group: files', 'shadow: files']
    lines = [ln for ln in lines if not re.match(r'\s*hosts\s*:', ln)]
    head = '# wapa-box (vpn.py): the server\'s own, but names are looked up in /etc/hosts and through the tunnel only.'
    write_in_place(os.path.join(NETNS_ETC, 'nsswitch.conf'), '\n'.join([head] + lines + ['hosts: files dns', '']))


def cmd_netns():
    try:
        cfg = load()
    except (OSError, Bad):
        cfg = None
    netns_files(cfg)
    if not netns_exists():
        run(['ip', 'netns', 'add', NETNS])
    run(['ip', '-n', NETNS, 'link', 'set', 'dev', 'lo', 'up'])
    print(f'The {NETNS} namespace is ready')
    return 0


def cmd_up():
    try:
        cfg = load()
    except FileNotFoundError:
        print(f'No WireGuard config yet ({CONF}). ./setup.sh vpn asks for it. Until then Transmission has no way out.',
              file=sys.stderr)
        return 1
    except (OSError, Bad) as e:
        print(f'The WireGuard config in {CONF} can\'t be used: {e}', file=sys.stderr)
        return 1
    netns_files(cfg)
    if not netns_exists():
        run(['ip', 'netns', 'add', NETNS])
        run(['ip', '-n', NETNS, 'link', 'set', 'dev', 'lo', 'up'])
    # Whatever an earlier run left: inside the namespace, or here if it never got moved.
    run(['ip', '-n', NETNS, 'link', 'del', 'dev', IFACE], ok_fail=True)
    run(['ip', 'link', 'del', 'dev', IFACE], ok_fail=True)
    try:
        # Made here, so its socket (the encrypted packets) stays on the server's own connection.
        run(['ip', 'link', 'add', 'dev', IFACE, 'type', 'wireguard'])
        run(['ip', 'link', 'set', 'dev', IFACE, 'netns', NETNS])
        for a in cfg.addresses:
            run(['ip', '-n', NETNS, '-6' if a.version == 6 else '-4', 'address', 'add', str(a), 'dev', IFACE])
        if cfg.mtu:
            run(['ip', '-n', NETNS, 'link', 'set', 'dev', IFACE, 'mtu', str(cfg.mtu)])
        run(['ip', 'netns', 'exec', NETNS, 'wg', 'setconf', IFACE, '/dev/stdin'], input=wg_text(cfg), cfg=cfg)
        run(['ip', '-n', NETNS, 'link', 'set', 'dev', IFACE, 'up'])
        run(['ip', '-n', NETNS, '-4', 'route', 'add', 'default', 'dev', IFACE])
        if cfg.ipv6:
            run(['ip', '-n', NETNS, '-6', 'route', 'add', 'default', 'dev', IFACE])
    except Failed as e:
        run(['ip', '-n', NETNS, 'link', 'del', 'dev', IFACE], ok_fail=True)
        run(['ip', 'link', 'del', 'dev', IFACE], ok_fail=True)
        print(f'The tunnel didn\'t start: {e}', file=sys.stderr)
        return 1
    print(f"The tunnel is set up{f' to {cfg.server}' if cfg.server else ''}; Transmission's only way out goes through it")
    return 0


def cmd_down():
    run(['ip', '-n', NETNS, 'link', 'del', 'dev', IFACE], ok_fail=True)
    run(['ip', 'link', 'del', 'dev', IFACE], ok_fail=True)
    print("The tunnel is down; Transmission has no way out until it's back")
    return 0


def cmd_remove():
    cmd_down()
    if netns_exists():
        run(['ip', 'netns', 'del', NETNS], ok_fail=True)
    for name in ('resolv.conf', 'nsswitch.conf'):
        try:
            os.unlink(os.path.join(NETNS_ETC, name))
        except OSError:
            pass
    try:
        os.rmdir(NETNS_ETC)
    except OSError:
        pass
    print(f'The {NETNS} namespace is gone')
    return 0


def summary(cfg):
    """The config in a few facts for the Server tools page: nothing secret, and no address."""
    return {'server': cfg.server, 'country': cfg.country, 'forwarding': cfg.forwarding, 'ipv6': cfg.ipv6,
            'warnings': cfg.warnings}


def cmd_check(arg, save=False, as_json=False):
    """check and save. With --json (system-trigger.sh): one line of JSON on standard output,
    {ok, config} or {ok: false, problems}, and nothing else."""
    def said(ok, **more):
        if as_json:
            print(json.dumps({'ok': ok, **more}))
    try:
        cfg = parse(read_input(arg))
    except OSError as e:
        said(False, problems=["Couldn't read the file."])
        print(f"Couldn't read {arg}: {e.strerror}", file=sys.stderr)
        return 1
    except Bad as e:
        said(False, problems=e.problems)
        if not as_json:
            print("That WireGuard config can't be used:", file=sys.stderr)
            for p in e.problems:
                print(f'  - {p}', file=sys.stderr)
        return 1
    if not as_json:
        print('\n'.join(describe(cfg)))
    if not save:
        said(True, config=summary(cfg))
        return 0
    old = os.umask(0o077)
    try:
        os.makedirs(CONF_DIR, mode=0o700, exist_ok=True)
        os.chmod(CONF_DIR, 0o700)
        tmp = CONF + '.new'
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(cfg.text)
        os.replace(tmp, CONF)
        os.chmod(CONF, 0o600)
    finally:
        os.umask(old)
    said(True, config=summary(cfg))
    if not as_json:
        print(f'Saved in {CONF} (only root can read it)')
    return 0


def cmd_info():
    """The saved config's facts as JSON (system-trigger.sh's GET /tools/vpn), or {} when there's none."""
    try:
        cfg = load()
    except FileNotFoundError:
        print('{}')
        return 0
    except (OSError, Bad) as e:
        print(json.dumps({'problem': f"The saved config can't be used: {e}"}))
        return 0
    print(json.dumps(summary(cfg)))
    return 0


def cmd_forget():
    """Deletes the saved config (the Server tools page's Remove, once the VPN is off)."""
    for path in (CONF, CONF + '.new'):
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
    try:
        os.rmdir(CONF_DIR)
    except OSError:
        pass
    print('The WireGuard config is deleted')
    return 0


# ---------- NAT-PMP (RFC 6886), as Proton's natpmpc instructions do it ----------

class NatPmpError(Exception):
    pass


RESULTS = {1: 'it speaks another NAT-PMP version', 2: 'it refused (not authorized)', 3: 'its network failed',
           4: 'it is out of ports', 5: "it doesn't do that"}


def natpmp(op, payload):
    """One NAT-PMP request to Proton's gateway, retried a few times (0.25 s, then doubling)."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect((GATEWAY, NATPMP_PORT))
        wait = NATPMP_WAIT
        for _ in range(NATPMP_TRIES):
            s.send(struct.pack('!BB', 0, op) + payload)
            s.settimeout(wait)
            try:
                data = s.recv(64)
            except socket.timeout:
                wait *= 2
                continue
            except ConnectionRefusedError:
                raise NatPmpError("nothing answers port forwarding at Proton's gateway") from None
            if len(data) < 8 or data[0] != 0 or data[1] != 128 + op:
                continue
            result = struct.unpack('!H', data[2:4])[0]
            if result:
                raise NatPmpError(RESULTS.get(result, f'it answered with error {result}'))
            return data
        raise NatPmpError("Proton's gateway didn't answer")
    except OSError as e:
        raise NatPmpError(f"couldn't reach Proton's gateway ({e.strerror or e})") from None
    finally:
        s.close()


def map_port():
    """Asks for the forwarded port, UDP then TCP, for 60 seconds (as natpmpc -a 1 0 udp 60 and
    tcp 60). Proton gives the same port for both. The gateway also says the public address when
    asked; it's asked first, as natpmpc does, and thrown away."""
    natpmp(0, b'')
    ports = []
    for op in (1, 2):
        data = natpmp(op, struct.pack('!HHHI', 0, 0, 1, LIFETIME))
        if len(data) < 16:
            raise NatPmpError('its answer was too short')
        ports.append(struct.unpack('!H', data[10:12])[0])
    if not ports[1]:
        raise NatPmpError('it gave no port')
    return ports[1]   # TCP's: peers connect over TCP; Proton gives UDP the same one


# ---------- Transmission ----------

class TrError(Exception):
    pass


_sid = ''


def rpc(method, args):
    global _sid
    body = json.dumps({'method': method, 'arguments': args}).encode()
    for _ in range(2):
        req = urllib.request.Request(TR_RPC, data=body, headers={'Content-Type': 'application/json',
                                                                 'X-Transmission-Session-Id': _sid})
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                answer = json.load(r)
        except urllib.error.HTTPError as e:
            e.close()
            if e.code == 409:
                _sid = e.headers.get('X-Transmission-Session-Id', '')
                continue
            raise TrError(f'Transmission answered {e.code}') from None
        except (OSError, ValueError):
            raise TrError("Transmission isn't answering") from None
        if answer.get('result') != 'success':
            raise TrError(f"Transmission said: {str(answer.get('result'))[:80]}")
        return answer.get('arguments') or {}
    raise TrError("Transmission didn't take the session id")


def set_peer_port(port):
    """Transmission listens for peers on the forwarded port, and leaves port forwarding to this
    (its own UPnP and NAT-PMP would talk to the home router, which has nothing to do with it)."""
    s = rpc('session-get', {'fields': ['peer-port', 'port-forwarding-enabled']})
    if s.get('peer-port') != port or s.get('port-forwarding-enabled') is not False:
        rpc('session-set', {'peer-port': port, 'port-forwarding-enabled': False})
    return port


# ---------- The tunnel's health ----------

def handshake():
    """{handshake (Unix time, 0 for none yet), rx, tx}, or None when there's no interface. (Not
    `wg show dump`, whose first line is the private key.)"""
    p = run(['wg', 'show', IFACE, 'latest-handshakes'], ok_fail=True)
    if not p or p.returncode != 0:
        return None
    hs = [int(x) for x in re.findall(r'\s(\d+)\s*$', p.stdout, re.M)]
    rx = tx = 0
    t = run(['wg', 'show', IFACE, 'transfer'], ok_fail=True)
    if t and t.returncode == 0:
        for m in re.finditer(r'\s(\d+)\s+(\d+)\s*$', t.stdout, re.M):
            rx += int(m[1])
            tx += int(m[2])
    return {'handshake': max(hs, default=0), 'rx': rx, 'tx': tx}


def restart():
    run(['systemctl', 'restart', 'wapa-box-vpn.service'], ok_fail=True)


def iso(t):
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(t)) if t else None


def write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f'{path}.{os.getpid()}.new'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(data, f, indent=1)
        f.write('\n')
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def fresh_state():
    """What the watcher carries from round to round, picked up from its last report so a restart
    of the watcher doesn't forget the port and what happened."""
    st = {'bad': 0, 'next_restart': 0, 'backoff': RESTART_FIRST, 'port': None, 'port_since': 0,
          'connected': None, 'since': 0, 'events': []}
    try:
        with open(STATUS, encoding='utf-8') as f:
            old = json.load(f)
        st['port'] = old.get('port') if isinstance(old.get('port'), int) else None
        st['events'] = [e for e in old.get('events', []) if isinstance(e, dict)][:EVENTS_KEPT]
    except (OSError, ValueError, AttributeError):
        pass
    return st


def event(st, now, text):
    st['events'] = [{'at': iso(now), 'text': text}] + st['events'][:EVENTS_KEPT - 1]


def tick(st, now=None):
    """One round: the port, Transmission's port, the handshake, a restart if it's been down a
    while, and the reports. Returns the report."""
    now = time.time() if now is None else now
    cfg, problem = None, None
    try:
        cfg = load()
    except FileNotFoundError:
        problem = 'No WireGuard config yet: run ./setup.sh vpn on the server.'
    except (OSError, Bad) as e:
        problem = f"The saved WireGuard config can't be used: {e}"
    hs = handshake()
    port = port_error = None
    if hs is not None:
        try:
            port = map_port()
        except NatPmpError as e:
            port_error = f"Port forwarding didn't work: {e}. It needs a P2P server, with NAT-PMP on in the config."
        hs = handshake() or hs   # the NAT-PMP packets just now made a handshake, if one was due
    age = now - hs['handshake'] if hs and hs['handshake'] else None
    connected = age is not None and age < STALE
    tr_port = tr_error = None
    if port:
        try:
            tr_port = set_peer_port(port)
        except TrError as e:
            tr_error = f"Couldn't give Transmission the port: {e}."
    if port and st['port'] and port != st['port']:
        event(st, now, f"The forwarded port changed from {st['port']} to {port}; Transmission listens on the new one.")
    if port and port != st['port']:
        st['port'], st['port_since'] = port, now
    elif port and not st['port_since']:
        st['port_since'] = now

    if problem:
        message = problem
    elif hs is None:
        message = "The tunnel isn't up (its WireGuard interface is missing)."
    elif age is None:
        message = "No handshake with Proton's server yet."
    elif not connected:
        message = f"No handshake with Proton's server for {int(age // 60)} minutes."
    elif port_error:
        message = port_error
    elif tr_error:
        message = tr_error
    else:
        message = f"Connected; port {port} is forwarded to Transmission."
    if connected != st['connected']:
        if st['connected'] is not None:
            event(st, now, 'The tunnel is up again.' if connected else f'The tunnel went down: {message}')
        st['connected'], st['since'] = connected, now

    # Restart when it's been bad for a few rounds; then less and less often while it stays bad.
    healthy = connected and port is not None
    if healthy:
        st['bad'], st['backoff'] = 0, RESTART_FIRST
    else:
        st['bad'] += 1
        if cfg is not None and st['bad'] >= BAD_ROUNDS and now >= st['next_restart']:
            restart()
            event(st, now, f'Restarted the tunnel. {message}')
            st['bad'] = 0
            st['next_restart'] = now + st['backoff']
            st['backoff'] = min(st['backoff'] * 2, RESTART_MAX)

    report = {
        'checked': iso(now), 'on': True, 'connected': connected, 'since': iso(st['since']), 'message': message,
        'server': cfg.server if cfg else None, 'country': cfg.country if cfg else None,
        'handshake': iso(hs['handshake']) if hs and hs['handshake'] else None,
        'rx': hs['rx'] if hs else 0, 'tx': hs['tx'] if hs else 0,
        'port': port, 'portSince': iso(st['port_since']) if port else None, 'portError': port_error,
        'transmissionPort': tr_port, 'transmissionError': tr_error,
        'nextRestart': iso(st['next_restart']) if not healthy and st['next_restart'] > now else None,
        'events': st['events'],
    }
    write_json(STATUS, report)
    write_json(PUBLIC, {'on': True, 'up': connected, 'checked': iso(now)})
    return report


def cmd_watch(once=False):
    st = fresh_state()
    while True:
        started = time.time()
        try:
            tick(st)
        except Exception as e:   # one bad round mustn't end the watching; the next one tries again
            print(f'That round failed: {scrub(str(e))}', file=sys.stderr)
        if once:
            return 0
        time.sleep(max(1.0, EVERY - (time.time() - started)) if EVERY else 0)


def main(argv):
    as_json = '--json' in argv
    argv = [a for a in argv if a != '--json']
    cmd = argv[0] if argv else ''
    arg = argv[1] if len(argv) > 1 else None
    try:
        if cmd == 'check':
            return cmd_check(arg, as_json=as_json)
        if cmd == 'save':
            return cmd_check(arg, save=True, as_json=as_json)
        if cmd == 'info':
            return cmd_info()
        if cmd == 'forget':
            return cmd_forget()
        if cmd == 'netns':
            return cmd_netns()
        if cmd == 'up':
            return cmd_up()
        if cmd == 'down':
            return cmd_down()
        if cmd == 'remove':
            return cmd_remove()
        if cmd == 'watch':
            return cmd_watch(once=arg == '--once')
    except Failed as e:
        print(scrub(str(e)), file=sys.stderr)
        return 1
    print('Usage: vpn check|save [FILE|-] [--json] | info | forget | netns | up | down | remove | watch [--once]', file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
