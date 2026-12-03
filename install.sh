#!/usr/bin/env bash
# wapa-box installer for Arch Linux.
# Installs Jellyfin and nginx from the official repos, copies the front end to
# /usr/share/webapps/wapa-box, and serves it on port 8080 through nginx.
#
#   sudo ./install.sh                  install, or reinstall after a git pull
#   sudo ./install.sh --update         pull the latest wapa-box with git, then install it
#                                      (WAPA_NO_PULL=1: install the clone as it is, without pulling)
#   sudo ./install.sh --with-seerr     also install Jellyseerr from the AUR (its package is seerr), for requests
#   sudo SEERR_URL=http://nas:5055 ./install.sh    use a Jellyseerr you already run
#   sudo ./install.sh --with-shoko     also install Shoko Server and Jellyfin's Shoko plugin, for anime
#   sudo ./install.sh --with-transmission    also install Transmission, for the Downloads page
#   sudo TR_URL=http://nas:9091 ./install.sh    use a Transmission you already run (TR_USER, TR_PASS)
#   sudo ./install.sh --with-arr       also install Sonarr, Radarr, and Prowlarr from the AUR, for
#                                      automatic downloads (./setup.sh arr connects them); --with-recyclarr
#                                      adds Recyclarr, for TRaSH Guides' quality profiles
#   sudo ./install.sh --without-shoko  stop looking after Shoko (also --without-arr, --without-recyclarr):
#                                      its service is switched off, and it stays installed
#   sudo PORT=8090 ./install.sh        serve on another port
#   sudo ./install.sh --with-kiosk     also show wapa-box full-screen on a screen connected to this
#                                      computer, from boot (--without-kiosk turns it off again)
#   sudo ./install.sh --with-games     also install EmulatorJS (a pinned release and a few cores) for the
#                                      Games page, with each account's saves kept on the server; games go
#                                      in GAMES_DIR (/srv/media/games/<system>/). With the TV screen on
#                                      too: RetroArch and its cores, so games can also play on the TV
#                                      itself (Play on TV)
#   sudo ./install.sh --with-minecraft    also run a Minecraft server for friends (Paper; MC_SOFTWARE=vanilla for
#                                      Mojang's own), managed in Server tools. Port 25565 opens to the home
#                                      network only. It starts once you accept Mojang's EULA
#                                      (https://aka.ms/MinecraftEULA): --accept-minecraft-eula. --without-minecraft
#                                      stops it and closes the port; the world stays in MC_DIR (/srv/minecraft)
#   sudo ./install.sh --with-vpn       Transmission's traffic, and only its, goes through Proton VPN (WireGuard,
#                                      a P2P server with port forwarding); it stops when the tunnel is down.
#                                      Needs the config first: ./setup.sh vpn, or Server tools' VPN tab.
#                                      --without-vpn puts Transmission back as before and keeps the config
#   sudo ./install.sh --uninstall     remove wapa-box (Jellyfin and the other services stay)
#
# PORT, SEERR_URL, TR_URL, TR_ACCESS, DOWNLOAD_DIR, and KIOSK are saved in /etc/wapa-box.conf and reused
# by later runs. SEERR_URL= (empty) turns requests off again, and TR_URL= downloads.
# TR_ACCESS sets downloads for accounts with no level of their own (users: manage, admins: none);
# DOWNLOAD_DIR is where Transmission saves. ANILIST_CLIENT_ID (set by ./setup.sh plugins) is kept too,
# and so are DISK_WARN_PCT and DISK_WARN_GB (when the disk check calls space low; 10 and 20 if unset).
# --with-shoko, --with-arr, --with-recyclarr, and --with-games are saved too (WITH_SHOKO, WITH_ARR, WITH_RECYCLARR,
# WITH_GAMES, and GAMES_DIR), so
# later runs and the System page's updates keep looking after them without being told again.
# --with-shoko installs the newest Shoko release (SHOKO_VERSION=v5.3.3 pins one), and asks for a
# Jellyfin admin sign-in to add the plugin (JELLYFIN_API_KEY=... skips the question).
# SEERR_PKG, SONARR_PKG, RADARR_PKG, PROWLARR_PKG, and RECYCLARR_PKG name the AUR packages if they're renamed.
# Without paru or yay, AUR packages need paru first: it's built from the AUR as you (base-devel and git
# come from the repos for that).
# DDNS=on keeps the HTTPS name's address at Cloudflare up to date when the home's public address
# changes (ddns.sh; it needs HTTPS on, and DDNS=off turns it off again). FIREWALL=on leaves the
# firewall off when it would cut off the SSH session running this; FIREWALL_FORCE=1 turns it on anyway.
# --with-samba shares the media and download folders on the home network (Samba, read-only until an
# admin changes that in the server tools; --without-samba stops it). Saved as WITH_SAMBA. Settings
# backups go in BACKUP_DIR (default /srv/backups/wapa-box), the newest BACKUP_KEEP (default 7) kept.
# --with-minecraft is saved as WITH_MINECRAFT, and the server's settings with it: MC_SOFTWARE (paper or
# vanilla), MC_VERSION (the release pinned below, the first time; later runs keep the saved one, and
# MC_VERSION=... moves to a newer one after a world backup), MC_MEMORY (4G), MC_DIR (/srv/minecraft),
# MC_OUTSIDE (friends outside: off; the Minecraft tab turns it on), MC_BACKUP_DIR (/srv/backups/minecraft),
# MC_BACKUP_KEEP (7), and MC_EULA (yes once --accept-minecraft-eula was given).
# --with-vpn is saved as WITH_VPN (off unless asked for), so updates and reruns keep it as it was set.
set -euo pipefail
# What it writes is readable by all unless made private on purpose, whatever umask it was started
# with (first boot used to pass on 077, which left the settings and the TV's lockdown readable by
# root alone).
umask 022

WEBROOT=/usr/share/webapps/wapa-box
EJS_DIR=/usr/share/wapa-box/emulatorjs   # EmulatorJS, for the Games page (--with-games)
# The Minecraft server (--with-minecraft): the release a new server starts on (the newest stable
# Minecraft when this was written; Paper has builds for it), and where its jar goes.
MC_VERSION_PIN=26.3
MC_JAR_DIR=/usr/share/wapa-box/minecraft
SITE=/etc/nginx/conf.d/wapa-box.conf
CONF=${WAPA_CONF:-/etc/wapa-box.conf}   # WAPA_CONF: elsewhere, for the tests
POLICY=/etc/chromium/policies/managed/wapa-box.json   # the TV's Chromium lockdown (--with-kiosk)
# Names from before the rename to wapa-box. Their settings are carried over, then they're removed.
NGINX_CONF=/etc/nginx/nginx.conf
INCLUDE='include /etc/nginx/conf.d/*.conf;'
# pacman-contrib and fakeroot for the daily update check (checkupdates), jq for it and the setup,
# python for the sign-in service, smartmontools for the disk health check (smartctl; its own
# smartd service stays off). (The Drives tab installs rsync and btrfs-progs itself, when it first
# needs them.)
PACKAGES=(jellyfin-server jellyfin-web nginx pacman-contrib fakeroot jq python smartmontools sqlite zstd)
SRC=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
JF=http://127.0.0.1:8096
# Shoko Server: the program in /opt, its database and settings in /var/lib/shoko.
SHOKO_DIR=/opt/shoko-server
SHOKO_HOME=/var/lib/shoko
SHOKO_UNIT=/etc/systemd/system/shoko-server.service
SHOKO_RELEASES=https://github.com/ShokoAnime/ShokoServer/releases
SHOKO_ZIP=Shoko.CLI_Framework_any-x64.zip
# Jellyfin's Shoko plugin (Shokofin), from the Shoko team's own plugin repository.
SHOKOFIN_REPO=https://raw.githubusercontent.com/ShokoAnime/Shokofin/metadata/stable/manifest.json
SHOKOFIN_GUID=5216ccbf-d24a-4eb3-8a7e-7da4230b7052
# Transmission from transmission-cli runs as the transmission user, with its settings here.
TR_SETTINGS=/var/lib/transmission/.config/transmission-daemon/settings.json
TR_SECRET=/etc/wapa-box-transmission.auth   # password for a Transmission elsewhere, root only
# The VPN for downloads (vpn.py, --with-vpn): Proton's WireGuard config, root only (./setup.sh vpn
# or the Server tools page saves it), and what Transmission had before, to put back when it's off.
VPN_CONF=${WAPA_VPN_CONF:-/etc/wapa-box/vpn/proton.conf}
VPN_STATE=${WAPA_STATE:-/var/lib/wapa-box}
VPN_BEFORE=$VPN_STATE/vpn-before.json
VPN_UNITS=(wapa-box-vpn-watch.service wapa-box-vpn-rpc.socket wapa-box-vpn-rpc.service wapa-box-vpn.service wapa-box-vpn-netns.service)
# The AUR packages (--with-seerr, --with-arr, --with-recyclarr). The -bin ones are the upstream builds,
# so nothing has to compile; SONARR_PKG=sonarr and so on builds from source instead.
# Jellyseerr's package was called jellyseerr until it became seerr; one already installed under the
# old name is kept and used.
SEERR_PKG=${SEERR_PKG:-seerr}
SONARR_PKG=${SONARR_PKG:-sonarr-bin}
RADARR_PKG=${RADARR_PKG:-radarr-bin}
PROWLARR_PKG=${PROWLARR_PKG:-prowlarr-bin}
RECYCLARR_PKG=${RECYCLARR_PKG:-recyclarr-bin}

say() { printf '\033[1;31m::\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die() {
  printf '\033[1;31merror:\033[0m %s\n' "$*" >&2
  if [[ -n ${LOG:-} ]]; then printf 'The full log is in %s\n' "$LOG" >&2; fi
  exit 1
}

# Jellyseerr: whichever of its packages is installed (seerr, or jellyseerr from before the rename),
# or SEERR_PKG to install.
seerr_have() {
  local p
  for p in "$SEERR_PKG" seerr jellyseerr; do
    if pacman -Q "$p" >/dev/null 2>&1; then printf '%s\n' "$p"; return 0; fi
  done
  return 1
}
# Its service: seerr.service from the seerr package, jellyseerr.service from the old one.
seerr_unit() {
  local u
  for u in "$SEERR_PKG" seerr jellyseerr; do
    if systemctl cat "$u.service" >/dev/null 2>&1; then printf '%s\n' "$u.service"; return 0; fi
  done
  return 1
}

# ---------- The VPN for downloads (vpn.py, --with-vpn) ----------
# Transmission runs in a network namespace of its own, wapa-vpn, whose only way out is the
# WireGuard tunnel to Proton VPN: no tunnel, no connection, so it never falls back to the home's own
# address, and everything else on the server keeps the normal connection. Its remote control stays
# on 127.0.0.1:9091 (for nginx, tr-filter.py, Sonarr, Radarr) through wapa-box-vpn-rpc.socket, which
# hands each connection into the namespace, so the Downloads page still answers while the tunnel is
# down. The wiki (Downloads, "VPN for downloads") says why a namespace rather than policy routing.

# Writes a file from standard input when that says something new; true when it did.
vpn_put() {
  local new
  new=$(cat)
  if [[ -f $1 && $(cat -- "$1") == "$new" ]]; then return 1; fi
  install -d -m 755 -- "$(dirname -- "$1")"
  printf '%s\n' "$new" > "$1"
}
# Transmission's drop-in: into the namespace, with Proton's name server (through the tunnel) for
# its lookups, never systemd-resolved's, nscd's or Avahi's on the server, which would ask outside
# it. Sets tr_restart when it changed, since Transmission only moves when it starts again.
vpn_dropin() {   # Transmission's unit
  if vpn_put "/etc/systemd/system/$1.d/wapa-box-vpn.conf" <<'EOF'; then tr_restart=true; fi
# wapa-box (install.sh --with-vpn): Transmission in the wapa-vpn network namespace, whose only way
# out is the WireGuard tunnel to Proton VPN. --without-vpn removes this.
[Unit]
Requires=wapa-box-vpn-netns.service
After=wapa-box-vpn-netns.service wapa-box-vpn.service
Wants=wapa-box-vpn.service

[Service]
NetworkNamespacePath=/run/netns/wapa-vpn
BindReadOnlyPaths=/etc/netns/wapa-vpn/resolv.conf:/etc/resolv.conf /etc/netns/wapa-vpn/nsswitch.conf:/etc/nsswitch.conf
InaccessiblePaths=-/run/nscd
EOF
}
# The namespace, the tunnel, the way in for the remote control, and the watcher (vpn.py watch:
# the forwarded port every 45 seconds, the tunnel's health, the status for the pages).
vpn_units() {   # Transmission's unit, its RPC address
  local tr=$1 rpc=$2
  vpn_put /etc/systemd/system/wapa-box-vpn-netns.service <<EOF || true
[Unit]
Description=Network namespace for Transmission's VPN (wapa-box)
Before=$tr wapa-box-vpn.service wapa-box-vpn-rpc.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/python3 -I /usr/lib/wapa-box/vpn netns
ExecStop=/usr/bin/python3 -I /usr/lib/wapa-box/vpn remove

[Install]
WantedBy=multi-user.target
EOF
  vpn_put /etc/systemd/system/wapa-box-vpn.service <<EOF || true
[Unit]
Description=Transmission's VPN tunnel: Proton VPN over WireGuard (wapa-box)
Requires=wapa-box-vpn-netns.service
After=wapa-box-vpn-netns.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/python3 -I /usr/lib/wapa-box/vpn up
ExecStop=/usr/bin/python3 -I /usr/lib/wapa-box/vpn down

[Install]
WantedBy=multi-user.target
EOF
  vpn_put /etc/systemd/system/wapa-box-vpn-rpc.socket <<EOF || true
[Unit]
Description=Transmission's remote control on 127.0.0.1:9091, passed into its VPN namespace (wapa-box)

[Socket]
ListenStream=127.0.0.1:9091

[Install]
WantedBy=sockets.target
EOF
  vpn_put /etc/systemd/system/wapa-box-vpn-rpc.service <<EOF || true
[Unit]
Description=Pass Transmission's remote control into its VPN namespace (wapa-box)
Requires=wapa-box-vpn-netns.service wapa-box-vpn-rpc.socket
After=wapa-box-vpn-netns.service wapa-box-vpn-rpc.socket

[Service]
ExecStart=/usr/lib/systemd/systemd-socket-proxyd --exit-idle-time=5min 127.0.0.1:9091
NetworkNamespacePath=/run/netns/wapa-vpn
DynamicUser=yes
PrivateTmp=yes
ProtectHome=yes
NoNewPrivileges=yes
EOF
  vpn_put /etc/systemd/system/wapa-box-vpn-watch.service <<EOF || true
[Unit]
Description=Keep Transmission's VPN port forwarded and its tunnel up (wapa-box)
Requires=wapa-box-vpn-netns.service
Wants=wapa-box-vpn.service
After=wapa-box-vpn-netns.service wapa-box-vpn.service $tr

[Service]
ExecStart=/usr/bin/python3 -I /usr/lib/wapa-box/vpn watch
Environment=TR_RPC=$rpc
NetworkNamespacePath=/run/netns/wapa-vpn
Restart=always
RestartSec=10
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=$VPN_STATE
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
EOF
}
# Takes the VPN away (--without-vpn, --uninstall): its units, Transmission's drop-in, and the status
# files go, and Transmission's peer port and port forwarding are put back as they were before it
# (a setting it didn't have then goes again, so Transmission's own default applies).
# The WireGuard config stays. Transmission is stopped meanwhile; with "again", it starts again
# afterwards if it was running (otherwise the caller starts it).
vpn_takedown() {   # Transmission's unit, again (true or false)
  local tr=$1 again=$2 was=false u
  if systemctl is-active --quiet "$tr"; then was=true; fi
  say "Taking Transmission off the VPN: it goes back to the normal connection (the WireGuard config stays in $(dirname -- "$VPN_CONF"))"
  systemctl disable --now "${VPN_UNITS[@]}" 2>/dev/null || true
  systemctl stop "$tr" 2>/dev/null || true
  for u in "${VPN_UNITS[@]}"; do rm -f -- "/etc/systemd/system/$u"; done
  for u in transmission transmission-daemon; do
    rm -f -- "/etc/systemd/system/$u.service.d/wapa-box-vpn.conf"
    rmdir -- "/etc/systemd/system/$u.service.d" 2>/dev/null || true
  done
  rm -f -- "$VPN_STATE/vpn.json" "$VPN_STATE/vpn-state.json"
  systemctl daemon-reload
  if [[ -s $VPN_BEFORE && -s $TR_SETTINGS ]]; then
    jq --slurpfile b "$VPN_BEFORE" 'del(."peer-port", ."port-forwarding-enabled", ."peer-port-random-on-start")
        + ($b[0] | with_entries(select(.key | IN("peer-port", "port-forwarding-enabled", "peer-port-random-on-start"))))' \
      "$TR_SETTINGS" > "$TR_SETTINGS.new" && chown --reference="$TR_SETTINGS" -- "$TR_SETTINGS.new" && chmod 600 -- "$TR_SETTINGS.new" &&
      mv -f -- "$TR_SETTINGS.new" "$TR_SETTINGS"
  fi
  rm -f -- "$VPN_BEFORE" "$TR_SETTINGS.new"
  if $again && $was; then systemctl start "$tr" || warn "Transmission didn't start again: systemctl status $tr"; fi
}
vpn_on_here() {   # anything of the VPN's still installed
  [[ -e /etc/systemd/system/wapa-box-vpn.service || -e /etc/systemd/system/wapa-box-vpn-netns.service ||
     -e /etc/systemd/system/transmission.service.d/wapa-box-vpn.conf || -e /etc/systemd/system/transmission-daemon.service.d/wapa-box-vpn.conf ]]
}

update=false
uninstall=false
with_seerr=false
with_tr=false
# Shoko, automation, and Recyclarr: yes or no when this run's options say, empty for as saved
# (worked out under Settings, into with_shoko, with_arr, and with_recyclarr).
shoko_opt=
arr_opt=
recyclarr_opt=
games_opt=
samba_opt=
minecraft_opt=
mc_eula_opt=false
vpn_opt=
for arg in "$@"; do
  case $arg in
    --update) update=true ;;
    --uninstall) uninstall=true ;;
    --with-seerr) with_seerr=true ;;
    --with-shoko) shoko_opt=yes ;;
    --without-shoko) shoko_opt=no ;;
    --with-transmission) with_tr=true ;;
    --with-arr) arr_opt=yes ;;
    --without-arr) arr_opt=no ;;
    --with-recyclarr) recyclarr_opt=yes ;;
    --without-recyclarr) recyclarr_opt=no ;;
    --with-games) games_opt=yes ;;
    --without-games) games_opt=no ;;
    --with-samba) samba_opt=yes ;;
    --without-samba) samba_opt=no ;;
    --with-minecraft) minecraft_opt=yes ;;
    --without-minecraft) minecraft_opt=no ;;
    --accept-minecraft-eula) mc_eula_opt=true ;;
    --with-vpn) vpn_opt=yes ;;
    --without-vpn) vpn_opt=no ;;
    --with-kiosk) KIOSK=on ;;
    --without-kiosk) KIOSK=off ;;
    -h|--help) sed -n '2,/^set /s/^# \{0,1\}//p' "$0"; exit 0 ;;
    *) die "Unknown option: $arg (try --help)" ;;
  esac
done

command -v pacman >/dev/null || die "This installer is for Arch Linux; pacman was not found."
if (( EUID != 0 )) && ! command -v sudo >/dev/null; then
  die "sudo isn't installed. Run this as root (su -), or install sudo first: su -c 'pacman -S sudo'"
fi
# Re-run as root, passing on the settings given in the environment. Secrets go through the
# environment rather than the command line, which other users can see in the process list.
if (( EUID != 0 )); then
  secrets=()
  for v in JELLYFIN_API_KEY TR_PASS; do if [[ -v $v ]]; then secrets+=("$v"); fi; done
  keep=()
  if (( ${#secrets[@]} )); then keep=("--preserve-env=$(IFS=,; echo "${secrets[*]}")"); fi
  exec sudo "${keep[@]}" ${PORT+"PORT=$PORT"} ${SEERR_URL+"SEERR_URL=$SEERR_URL"} ${SEERR_PKG+"SEERR_PKG=$SEERR_PKG"} \
    ${SONARR_PKG+"SONARR_PKG=$SONARR_PKG"} ${RADARR_PKG+"RADARR_PKG=$RADARR_PKG"} ${PROWLARR_PKG+"PROWLARR_PKG=$PROWLARR_PKG"} ${RECYCLARR_PKG+"RECYCLARR_PKG=$RECYCLARR_PKG"} \
    ${SHOKO_VERSION+"SHOKO_VERSION=$SHOKO_VERSION"} ${TR_URL+"TR_URL=$TR_URL"} ${TR_USER+"TR_USER=$TR_USER"} \
    ${TR_ACCESS+"TR_ACCESS=$TR_ACCESS"} ${DOWNLOAD_DIR+"DOWNLOAD_DIR=$DOWNLOAD_DIR"} ${KIOSK_SCALE+"KIOSK_SCALE=$KIOSK_SCALE"} \
    ${WAPA_NO_PULL+"WAPA_NO_PULL=$WAPA_NO_PULL"} ${HOME_NETS+"HOME_NETS=$HOME_NETS"} ${FIREWALL+"FIREWALL=$FIREWALL"} \
    ${HTTPS+"HTTPS=$HTTPS"} ${HTTPS_NAME+"HTTPS_NAME=$HTTPS_NAME"} ${HTTPS_DOMAIN+"HTTPS_DOMAIN=$HTTPS_DOMAIN"} \
    ${TLS_CERT+"TLS_CERT=$TLS_CERT"} ${TLS_KEY+"TLS_KEY=$TLS_KEY"} \
    ${DDNS+"DDNS=$DDNS"} ${FIREWALL_FORCE+"FIREWALL_FORCE=$FIREWALL_FORCE"} ${GAMES_DIR+"GAMES_DIR=$GAMES_DIR"} ${BACKUP_DIR+"BACKUP_DIR=$BACKUP_DIR"} ${BACKUP_KEEP+"BACKUP_KEEP=$BACKUP_KEEP"} \
    ${MC_SOFTWARE+"MC_SOFTWARE=$MC_SOFTWARE"} ${MC_VERSION+"MC_VERSION=$MC_VERSION"} ${MC_MEMORY+"MC_MEMORY=$MC_MEMORY"} ${MC_DIR+"MC_DIR=$MC_DIR"} \
    ${MC_OUTSIDE+"MC_OUTSIDE=$MC_OUTSIDE"} ${MC_BACKUP_DIR+"MC_BACKUP_DIR=$MC_BACKUP_DIR"} ${MC_BACKUP_KEEP+"MC_BACKUP_KEEP=$MC_BACKUP_KEEP"} \
    bash "$0" "$@"
fi

# Everything from here on also goes to a log, for working out what went wrong later.
LOG_DIR=/var/log/wapa-box
LOG=$LOG_DIR/install.log
install -d -m 755 "$LOG_DIR"
exec > >(tee -a "$LOG") 2>&1
printf '\n==== %s  install.sh %s\n' "$(date -Is)" "$*"

# Repair what an earlier run wrote under a strict umask: the settings (read by setup.sh and the pages'
# helpers as the admin), the TV's Chromium lockdown, the units and tmpfiles. `cat >` keeps an existing
# file's mode, so writing them again alone wouldn't fix it. The keys stay private.
for f in "$CONF" "$POLICY" /etc/systemd/system/wapa-box-* /etc/tmpfiles.d/wapa-box-*; do
  if [[ -f $f && ! -L $f ]]; then chmod go+r -- "$f"; fi
done

if $uninstall; then
  # The Minecraft server goes with wapa-box (before its settings do); the world and its backups stay.
  if [[ -e /usr/lib/wapa-box/minecraft || -e /etc/systemd/system/wapa-box-minecraft.service ]]; then
    bash "$SRC/minecraft.sh" off || true
    rm -f -- /usr/lib/wapa-box/minecraft /usr/lib/wapa-box/minecraft-rcon
  fi
  say "Removing $WEBROOT, $SITE, and $CONF"
  rm -rf -- "$WEBROOT"
  rm -f -- "$SITE" "$CONF"
  rm -rf -- /var/cache/wapa-box   # Nyaa search's cache
  rm -rf -- "$EJS_DIR"            # EmulatorJS; the games folder stays
  if systemctl is-active --quiet nginx.service; then
    nginx -t -q && systemctl reload nginx.service
  fi
  say "Done. Jellyfin is still installed. To remove it too: pacman -Rns jellyfin-server jellyfin-web"
  say "Its settings and database stay in /var/lib/jellyfin until you delete them."
  # The TV screen goes with wapa-box: the display manager it replaced comes back.
  if [[ -e /usr/lib/wapa-box/kiosk ]]; then
    systemctl disable greetd.service >/dev/null 2>&1 || true
    if [[ -e /etc/greetd/config.toml.wapa-box.bak ]]; then mv -f -- /etc/greetd/config.toml.wapa-box.bak /etc/greetd/config.toml; fi
    rm -f -- /etc/chromium/policies/managed/wapa-box.json /usr/lib/wapa-box/kiosk
    if [[ -s /var/lib/wapa-box/kiosk-previous-dm ]]; then systemctl enable "$(cat /var/lib/wapa-box/kiosk-previous-dm).service" || true
    else systemctl set-default multi-user.target >/dev/null; fi
    rm -f -- /var/lib/wapa-box/kiosk-previous-dm
    say "The TV screen is off from the next boot. The wapa-tv user stays (userdel -r wapa-tv removes it)."
  fi
  # Play on TV goes with it. RetroArch stays installed, and the TV's saves and states stay in /var/lib/wapa-tv/games.
  rm -f -- /usr/lib/wapa-box/tv-launch /etc/tmpfiles.d/wapa-box-tv.conf /etc/wapa-box/retroarch.cfg
  rm -rf -- /run/wapa-box-tv
  # The VPN for downloads: Transmission goes back to the normal connection, as before it.
  if vpn_on_here; then
    tr_left=transmission.service
    if systemctl cat transmission-daemon.service >/dev/null 2>&1; then tr_left=transmission-daemon.service; fi
    vpn_takedown "$tr_left" true
  fi
  rm -f -- /usr/lib/wapa-box/vpn
  if [[ -e $VPN_CONF ]]; then
    say "The VPN's WireGuard config stays in $(dirname -- "$VPN_CONF") (only root can read it). To delete it: rm -r $(dirname -- "$VPN_CONF")"
  fi
  # The System updates page's way in goes with the page.
  systemctl disable --now wapa-box-trigger.socket wapa-box-access.socket wapa-box-trfilter.socket wapa-box-saves.socket wapa-box-gpu.service 2>/dev/null || true
  rm -f -- /etc/systemd/system/wapa-box-access.socket /etc/systemd/system/wapa-box-access@.service /usr/lib/wapa-box/access
  rm -f -- /etc/systemd/system/wapa-box-trfilter.socket /etc/systemd/system/wapa-box-trfilter@.service /usr/lib/wapa-box/tr-filter
  rm -f -- /etc/systemd/system/wapa-box-saves.socket /etc/systemd/system/wapa-box-saves@.service /usr/lib/wapa-box/saves
  rm -f -- /etc/systemd/system/wapa-box-trigger.socket /etc/systemd/system/wapa-box-trigger@.service \
    /etc/systemd/system/wapa-box-system-update.service /etc/systemd/system/wapa-box-gpu.service \
    /usr/lib/wapa-box/system-trigger /usr/lib/wapa-box/files /usr/lib/wapa-box/system-update /usr/lib/wapa-box/gpu \
    /etc/systemd/system/wapa-box-wapa-update.service /etc/systemd/system/wapa-box-repair.service /usr/lib/wapa-box/repair
  # Automatic updates would install wapa-box again, so they go too, with their setting and key.
  systemctl disable --now wapa-box-autoupdate.timer 2>/dev/null || true
  rm -f -- /etc/systemd/system/wapa-box-autoupdate.timer /etc/systemd/system/wapa-box-autoupdate.service \
    /usr/lib/wapa-box/autoupdate /var/lib/wapa-box/auto-update.json /var/lib/wapa-box/autoupdate.json /etc/wapa-box-jellyfin.key
  say "Automatic updates are off. Their Jellyfin key stays listed in Jellyfin (Dashboard → API Keys: wapa-box-autoupdate) until you delete it there."
  # The sign-in service goes too. Who has two-factor sign-in, and their secrets, stay.
  systemctl disable --now wapa-box-auth.service 2>/dev/null || true
  rm -f -- /etc/systemd/system/wapa-box-auth.service /usr/lib/wapa-box/auth /etc/wapa-box-auth.key
  # The Airing page's service and the auto-downloader. What it sent to Transmission stays there.
  systemctl disable --now wapa-box-airing.socket wapa-box-autograb.timer 2>/dev/null || true
  rm -f -- /etc/systemd/system/wapa-box-airing.socket /etc/systemd/system/wapa-box-airing@.service \
    /etc/systemd/system/wapa-box-autograb.service /etc/systemd/system/wapa-box-autograb.timer /usr/lib/wapa-box/airing \
    /etc/tmpfiles.d/wapa-box-grab.conf
  rm -rf -- /run/wapa-box-grab
  # The importer: what it already brought in stays in the library.
  systemctl disable --now wapa-box-autoimport.timer 2>/dev/null || true
  rm -f -- /etc/systemd/system/wapa-box-autoimport.service /etc/systemd/system/wapa-box-autoimport.timer /usr/lib/wapa-box/autoimport
  # The request watchdog: what it monitored and searched for stays as it is in Sonarr and Radarr.
  systemctl disable --now wapa-box-reqwatch.timer 2>/dev/null || true
  rm -f -- /etc/systemd/system/wapa-box-reqwatch.service /etc/systemd/system/wapa-box-reqwatch.timer /usr/lib/wapa-box/reqwatch \
    /var/lib/wapa-box/reqwatch.json /var/lib/wapa-box/reqwatch-state.json
  # The disk check, and its report.
  systemctl disable --now wapa-box-diskhealth.timer 2>/dev/null || true
  rm -f -- /etc/systemd/system/wapa-box-diskhealth.service /etc/systemd/system/wapa-box-diskhealth.timer \
    /usr/lib/wapa-box/diskhealth /var/lib/wapa-box/disks.json
  # The name's address at Cloudflare stays as it is; it just isn't kept up to date any more.
  systemctl disable --now wapa-box-ddns.timer 2>/dev/null || true
  rm -f -- /etc/systemd/system/wapa-box-ddns.service /etc/systemd/system/wapa-box-ddns.timer /usr/lib/wapa-box/ddns /var/lib/wapa-box/ddns.json
  # The server tools' NAS parts. Samba stays installed with its settings, and the backups stay.
  systemctl disable --now wapa-box-download.socket wapa-box-backup.timer 2>/dev/null || true
  rm -f -- /etc/systemd/system/wapa-box-download.socket /etc/systemd/system/wapa-box-download@.service \
    /etc/systemd/system/wapa-box-backup.service /etc/systemd/system/wapa-box-backup.timer /usr/lib/wapa-box/samba /usr/lib/wapa-box/backup
  # The Drives tab's helper and its check. The drives stay set up (in /etc/fstab), and so do their files.
  systemctl disable --now wapa-box-drivecheck.timer 2>/dev/null || true
  rm -f -- /etc/systemd/system/wapa-box-drivecheck.service /etc/systemd/system/wapa-box-drivecheck.timer
  rm -f -- /usr/lib/wapa-box/drives /usr/lib/wapa-box/bluetooth /usr/lib/wapa-box/wifi
  # And wapa-box's firewall table, if it was on.
  systemctl disable --now wapa-box-firewall.service 2>/dev/null || true
  rm -f -- /etc/systemd/system/wapa-box-firewall.service /etc/wapa-box/firewall.nft
  systemctl daemon-reload
  if [[ -d /var/lib/wapa-box-auth ]]; then
    say "Two-factor sign-in's secrets stay in /var/lib/wapa-box-auth, for a reinstall. To remove them and the service's user: rm -r /var/lib/wapa-box-auth; userdel wapa-auth; groupdel wapa-auth"
  fi
  if [[ -d /var/lib/wapa-box/saves ]]; then
    say "Game saves stay in /var/lib/wapa-box/saves, for a reinstall. To remove them and the service's user: rm -r /var/lib/wapa-box/saves; userdel wapa-saves; groupdel wapa-saves"
  fi
  if [[ -d /var/lib/wapa-box/airing ]]; then
    say "Auto-download's rules and grabs stay in /var/lib/wapa-box/airing, for a reinstall. To remove them and the service's user: rm -r /var/lib/wapa-box/airing; userdel wapa-airing"
  fi
  say "The daily update check stays: systemctl disable --now wapa-box-updates.timer; rm /etc/systemd/system/wapa-box-updates.* /usr/lib/wapa-box/check-updates"
  if [[ -e $TR_SETTINGS ]]; then
    say "Transmission is still installed. To remove it too: pacman -Rns transmission-cli (downloads stay where they are)"
    say "Its peer timer stays too: systemctl disable --now wapa-box-peers.timer; rm /etc/systemd/system/wapa-box-peers.* /usr/lib/wapa-box/ask-for-peers"
  fi
  rm -f -- "$TR_SECRET"
  if [[ -e $SHOKO_UNIT ]]; then
    say "Shoko Server is still installed. To remove it too: systemctl disable --now shoko-server; rm -r $SHOKO_DIR $SHOKO_UNIT"
    say "Its database stays in $SHOKO_HOME until you delete it."
  fi
  if seerr_left=$(seerr_have); then
    say "Jellyseerr ($seerr_left) is still installed. To remove it too: pacman -Rns $seerr_left"
    say "Its settings stay in /var/lib/${seerr_left} until you delete them."
  fi
  arr_left=()
  for p in "$SONARR_PKG" "$RADARR_PKG" "$PROWLARR_PKG" "$RECYCLARR_PKG"; do if pacman -Q "$p" >/dev/null 2>&1; then arr_left+=("$p"); fi; done
  if (( ${#arr_left[@]} )); then
    say "Sonarr, Radarr, and Prowlarr (automation) are still installed. To remove them too: pacman -Rns ${arr_left[*]}"
    say "Their settings stay in /var/lib/sonarr, /var/lib/radarr, and /var/lib/prowlarr (Recyclarr's in /etc/recyclarr) until you delete them."
  fi
  exit 0
fi

if $update; then
  # WAPA_NO_PULL=1 installs what the clone has now: the automatic update moves the clone itself,
  # and when it goes back to the version before, a pull would bring the new one again.
  if [[ -n ${WAPA_NO_PULL:-} ]]; then
    say "Installing the wapa-box in $SRC as it is (WAPA_NO_PULL)"
  else
    command -v git >/dev/null || die "git is not installed (pacman -S git)."
    owner=$(stat -c %U "$SRC")
    say "Pulling the latest wapa-box into $SRC (as $owner)"
    sudo -u "$owner" git -C "$SRC" pull --ff-only || die "git pull failed. Sort it out in $SRC, then run this again."
  fi
  # The pull may have changed this script, so run the new one with the same options.
  pass=()
  if $with_seerr; then pass+=(--with-seerr); fi
  if [[ $shoko_opt == yes ]]; then pass+=(--with-shoko); elif [[ $shoko_opt == no ]]; then pass+=(--without-shoko); fi
  if $with_tr; then pass+=(--with-transmission); fi
  if [[ $arr_opt == yes ]]; then pass+=(--with-arr); elif [[ $arr_opt == no ]]; then pass+=(--without-arr); fi
  if [[ $recyclarr_opt == yes ]]; then pass+=(--with-recyclarr); elif [[ $recyclarr_opt == no ]]; then pass+=(--without-recyclarr); fi
  if [[ $games_opt == yes ]]; then pass+=(--with-games); elif [[ $games_opt == no ]]; then pass+=(--without-games); fi
  if [[ $samba_opt == yes ]]; then pass+=(--with-samba); elif [[ $samba_opt == no ]]; then pass+=(--without-samba); fi
  if [[ $minecraft_opt == yes ]]; then pass+=(--with-minecraft); elif [[ $minecraft_opt == no ]]; then pass+=(--without-minecraft); fi
  if $mc_eula_opt; then pass+=(--accept-minecraft-eula); fi
  if [[ $vpn_opt == yes ]]; then pass+=(--with-vpn); elif [[ $vpn_opt == no ]]; then pass+=(--without-vpn); fi
  if [[ ${KIOSK:-} == on ]]; then pass+=(--with-kiosk); elif [[ ${KIOSK:-} == off ]]; then pass+=(--without-kiosk); fi
  exec bash "$SRC/install.sh" "${pass[@]}"
fi

# ---------- Settings ----------

# Saved settings from earlier runs. PORT and SEERR_URL in the environment win.
saved() {
  if [[ -r $CONF ]]; then sed -n "s/^$1=//p" "$CONF" | tail -n 1; fi
}
PORT=${PORT:-$(saved PORT)}
PORT=${PORT:-8080}
if [[ ! -v SEERR_URL ]]; then SEERR_URL=$(saved SEERR_URL); fi
if $with_seerr; then SEERR_URL=${SEERR_URL:-http://127.0.0.1:5055}; fi
SEERR_URL=${SEERR_URL%/}

if ! [[ $PORT =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  die "PORT must be a number from 1 to 65535."
fi
if [[ -n $SEERR_URL && ! $SEERR_URL =~ ^https?://([A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$ ]]; then
  die "SEERR_URL must look like http://host:5055 (got: $SEERR_URL)."
fi

# Transmission: installed here (--with-transmission), one elsewhere (TR_URL), or none.
if [[ ! -v TR_URL ]]; then TR_URL=$(saved TR_URL); fi
if $with_tr; then TR_URL=${TR_URL:-http://127.0.0.1:9091}; fi
TR_URL=${TR_URL%/}
tr_access_given=${TR_ACCESS:+yes}   # asked for on this run, rather than remembered
TR_ACCESS=${TR_ACCESS:-$(saved TR_ACCESS)}
TR_ACCESS=${TR_ACCESS:-users}
DOWNLOAD_DIR=${DOWNLOAD_DIR:-$(saved DOWNLOAD_DIR)}
DOWNLOAD_DIR=${DOWNLOAD_DIR:-/srv/downloads}
DOWNLOAD_DIR=${DOWNLOAD_DIR%/}
# The TV screen: on, off, or as saved. KIOSK_SCALE (how big to draw it) is kept if set.
KIOSK=${KIOSK:-$(saved KIOSK)}
KIOSK=${KIOSK:-off}
KIOSK_SCALE=${KIOSK_SCALE:-$(saved KIOSK_SCALE)}
[[ -z $KIOSK_SCALE || $KIOSK_SCALE =~ ^[0-9]+(\.[0-9]+)?$ ]] || die "KIOSK_SCALE must be a number such as 1.5 (got: $KIOSK_SCALE)."
# The home network: nginx and the sign-in service treat these addresses as "at home" (admin pages,
# download controls, Jellyseerr without a wapa-box sign-in, password sign-in without two-factor).
# HOME_NETS (subnets, space-separated) set here or saved wins; otherwise it's the subnets this
# machine is on, worked out again on every run, so a new router or address range just works.
home_subnets() {
  {
    ip -o -4 route show scope link 2>/dev/null |
      awk '$1 ~ /\// && $0 !~ / dev (lo|docker[0-9]*|br-[^ ]*|virbr[0-9]*|veth[^ ]*) / {print $1}'
    # IPv6: the unique-local prefixes (fc00::/7) the network hands out, and link-local, which only
    # ever comes from the same network. Public IPv6 prefixes change, so they're left to HOME_NETS.
    ip -o -6 route show 2>/dev/null |
      awk '$1 ~ /^f[cd][0-9a-f]*:[0-9a-f:]*\/[0-9]+$/ && $0 !~ / dev (lo|docker[0-9]*|br-[^ ]*|virbr[0-9]*|veth[^ ]*) / {print $1}'
    echo fe80::/10
  } | sort -u | tr '\n' ' ' | sed 's/ $//'
}
if [[ ! -v HOME_NETS ]]; then HOME_NETS=$(saved HOME_NETS); fi
home_nets=${HOME_NETS:-$(home_subnets)}
for n in $home_nets; do
  [[ $n =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}$ || $n =~ ^[0-9A-Fa-f:]+/[0-9]{1,3}$ ]] ||
    die "HOME_NETS must be subnets like 192.168.1.0/24, separated by spaces (got: $n)."
done
# The firewall (nftables, a table of its own): on, off, or as saved. setup.sh's headless step asks.
FIREWALL=${FIREWALL:-$(saved FIREWALL)}
FIREWALL=${FIREWALL:-off}
[[ $FIREWALL == on || $FIREWALL == off ]] || die "FIREWALL must be on or off (got: $FIREWALL)."
# HTTPS with a real certificate (setup.sh's https step gets it, then sets these): on or off, the
# name wapa-box answers to, and the certificate's files.
HTTPS=${HTTPS:-$(saved HTTPS)}
HTTPS=${HTTPS:-off}
[[ $HTTPS == on || $HTTPS == off ]] || die "HTTPS must be on or off (got: $HTTPS)."
HTTPS_NAME=${HTTPS_NAME:-$(saved HTTPS_NAME)}
HTTPS_DOMAIN=${HTTPS_DOMAIN:-$(saved HTTPS_DOMAIN)}
TLS_CERT=${TLS_CERT:-$(saved TLS_CERT)}
TLS_KEY=${TLS_KEY:-$(saved TLS_KEY)}
if [[ $HTTPS == on ]]; then
  [[ $HTTPS_NAME =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]] ||
    die "HTTPS_NAME must be a name like wapa.example.com (got: ${HTTPS_NAME:-nothing})."
  [[ -r $TLS_CERT && -r $TLS_KEY ]] ||
    die "HTTPS is on, but the certificate files aren't there (${TLS_CERT:-no TLS_CERT}, ${TLS_KEY:-no TLS_KEY}). Run: ./setup.sh https"
fi
# Dynamic DNS (ddns.sh): on, off, or as saved. On, the name's A record at Cloudflare follows the
# home's public address, with the token certbot already uses.
CF_INI=/etc/letsencrypt/cloudflare.ini
DDNS=${DDNS:-$(saved DDNS)}
DDNS=${DDNS:-off}
[[ $DDNS == on || $DDNS == off ]] || die "DDNS must be on or off (got: $DDNS)."
# The household's AniList client, for AniList tracking: setup.sh's plugins step asks for it.
ANILIST_CLIENT_ID=$(saved ANILIST_CLIENT_ID)
[[ $ANILIST_CLIENT_ID =~ ^[0-9]{0,10}$ ]] || ANILIST_CLIENT_ID=
# When the disk check (diskhealth.sh) warns about low space: under DISK_WARN_PCT percent free, or
# under DISK_WARN_GB gigabytes. Kept only when set, here or by hand in the settings file.
DISK_WARN_PCT=${DISK_WARN_PCT:-$(saved DISK_WARN_PCT)}
DISK_WARN_GB=${DISK_WARN_GB:-$(saved DISK_WARN_GB)}
[[ $DISK_WARN_PCT =~ ^[0-9]{0,2}$ ]] || die "DISK_WARN_PCT must be a whole number of percent, such as 10 (got: $DISK_WARN_PCT)."
[[ $DISK_WARN_GB =~ ^[0-9]{0,6}$ ]] || die "DISK_WARN_GB must be a whole number of gigabytes, such as 20 (got: $DISK_WARN_GB)."
if [[ -n $TR_URL && ! $TR_URL =~ ^https?://([A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$ ]]; then
  die "TR_URL must look like http://host:9091 (got: $TR_URL)."
fi
[[ $TR_ACCESS == users || $TR_ACCESS == admins ]] || die "TR_ACCESS must be users or admins (got: $TR_ACCESS)."
[[ $DOWNLOAD_DIR == /?* && $DOWNLOAD_DIR != *[\|\&]* ]] ||
  die "DOWNLOAD_DIR must be a full path, such as /srv/downloads (got: $DOWNLOAD_DIR)."
# Transmission's RPC lives at /transmission/rpc unless TR_URL names the path itself.
if [[ $TR_URL == */rpc ]]; then TR_RPC=$TR_URL; else TR_RPC=$TR_URL/transmission/rpc; fi

# Shoko, automation (Sonarr, Radarr, Prowlarr), and Recyclarr: --with-X or --without-X on this run,
# or else as saved (WITH_SHOKO, WITH_ARR, WITH_RECYCLARR). The System page's updates run this with
# fewer options, and without these saved, a change to Shoko's or Sonarr's service would never reach
# them. A machine set up before they were saved has none yet: then it's what's installed, so its
# first update doesn't drop them. Something remembered that's been removed since is left off (and
# saved as off) rather than installed again: an update runs as root, which can't build from the AUR.
shoko_there() { [[ -e $SHOKO_DIR/Shoko.CLI.dll ]] && systemctl cat shoko-server.service >/dev/null 2>&1; }
arr_there() {
  local s
  for s in sonarr radarr prowlarr; do systemctl cat "$s.service" >/dev/null 2>&1 || return 1; done
}
recyclarr_there() { pacman -Q "$RECYCLARR_PKG" >/dev/null 2>&1 || systemctl cat recyclarr.timer >/dev/null 2>&1; }
opt_said=()
# option <saved name> <what it's called> <option name> <this run's yes/no, or empty> <is it installed?>
option() {
  local name=$1 label=$2 flag=$3 given=$4 there=$5 was value why
  was=$(saved "$name")
  if [[ $given == yes ]]; then value=yes why="--with-$flag"
  elif [[ $given == no ]]; then value=no why="--without-$flag"
  elif [[ $was == yes ]] && ! "$there"; then value=no why="saved, but not installed any more; --with-$flag installs it again"
  elif [[ $was == yes || $was == no ]]; then value=$was why=saved
  elif "$there"; then value=yes why="found installed"
  else value=no why="not installed"; fi
  printf -v "$name" '%s' "$value"
  opt_said+=("$label: $value ($why)")
}
option WITH_SHOKO "Shoko Server" shoko "$shoko_opt" shoko_there
option WITH_ARR "Automation" arr "$arr_opt" arr_there
option WITH_RECYCLARR "Recyclarr" recyclarr "$recyclarr_opt" recyclarr_there
games_there() { [[ -e $EJS_DIR/data/loader.js ]]; }
option WITH_GAMES "Games" games "$games_opt" games_there
say "$(printf '%s; ' "${opt_said[@]}" | sed 's/; $//')"
with_shoko=false with_arr=false with_recyclarr=false with_games=false
# option() sets WITH_SHOKO, WITH_ARR, WITH_RECYCLARR, and WITH_GAMES by name (printf -v), out of shellcheck's sight.
# shellcheck disable=SC2153
if [[ $WITH_SHOKO == yes ]]; then with_shoko=true; fi
# shellcheck disable=SC2153
if [[ $WITH_ARR == yes ]]; then with_arr=true; fi
# shellcheck disable=SC2153
if [[ $WITH_RECYCLARR == yes ]]; then with_recyclarr=true; fi
# shellcheck disable=SC2153
if [[ $WITH_GAMES == yes ]]; then with_games=true; fi
# Where the games are (one folder per system): the Games page lists it, nginx serves it.
GAMES_DIR=${GAMES_DIR:-$(saved GAMES_DIR)}
GAMES_DIR=${GAMES_DIR:-/srv/media/games}
GAMES_DIR=${GAMES_DIR%/}
[[ $GAMES_DIR =~ ^/[A-Za-z0-9._/-]+$ && $GAMES_DIR != *..* ]] ||
  die "GAMES_DIR must be a full path of letters, digits, . _ - and /, such as /srv/media/games (got: $GAMES_DIR)."
# Play on TV (tv-launch.py, RetroArch): with the TV screen and games both on.
with_tv=false
if [[ $KIOSK == on ]] && $with_games; then with_tv=true; fi
# Samba shares (samba.sh): only with --with-samba, or as saved; off by default. A smb.conf of
# someone's own (without samba.sh's first line) doesn't count as wapa-box's.
samba_there() { pacman -Q samba >/dev/null 2>&1 && head -n 1 /etc/samba/smb.conf 2>/dev/null | grep -q '^# wapa-box: '; }
option WITH_SAMBA "Samba shares" samba "$samba_opt" samba_there
with_samba=false
# shellcheck disable=SC2153
if [[ $WITH_SAMBA == yes ]]; then with_samba=true; fi
# The Minecraft server (minecraft.sh): only with --with-minecraft, or as saved; off by default, and
# then nothing of it is installed or opened (no Java, no user, no service, no port, no download).
minecraft_there() { [[ -e $MC_JAR_DIR/release.json ]] && systemctl cat wapa-box-minecraft.service >/dev/null 2>&1; }
option WITH_MINECRAFT "Minecraft server" minecraft "$minecraft_opt" minecraft_there
with_minecraft=false
# shellcheck disable=SC2153
if [[ $WITH_MINECRAFT == yes ]]; then with_minecraft=true; fi
# Its settings: given now, or saved. None are written for a machine that never had Minecraft. The
# version is the one pinned above the first time, then the saved one, so updating wapa-box never
# moves a world to another Minecraft by itself (MC_VERSION=... does, after a world backup).
if $mc_eula_opt; then MC_EULA=yes; fi
for v in MC_SOFTWARE MC_VERSION MC_MEMORY MC_DIR MC_OUTSIDE MC_BACKUP_DIR MC_BACKUP_KEEP MC_EULA; do
  if [[ -z ${!v:-} ]]; then printf -v "$v" '%s' "$(saved "$v")"; fi
done
if $with_minecraft; then
  MC_SOFTWARE=${MC_SOFTWARE:-paper} MC_VERSION=${MC_VERSION:-$MC_VERSION_PIN} MC_MEMORY=${MC_MEMORY:-4G}
  MC_DIR=${MC_DIR:-/srv/minecraft} MC_OUTSIDE=${MC_OUTSIDE:-off}
fi
[[ -z $MC_SOFTWARE || $MC_SOFTWARE == paper || $MC_SOFTWARE == vanilla ]] || die "MC_SOFTWARE must be paper or vanilla (got: $MC_SOFTWARE)."
[[ -z $MC_VERSION || $MC_VERSION =~ ^[0-9]{1,3}(\.[0-9]{1,3}){1,2}$ ]] || die "MC_VERSION must be a Minecraft release such as $MC_VERSION_PIN (got: $MC_VERSION)."
[[ -z $MC_MEMORY || $MC_MEMORY =~ ^[1-9][0-9]{0,5}[MG]$ ]] || die "MC_MEMORY must be like 4G or 3072M (got: $MC_MEMORY)."
[[ -z $MC_OUTSIDE || $MC_OUTSIDE == on || $MC_OUTSIDE == off ]] || die "MC_OUTSIDE must be on or off (got: $MC_OUTSIDE)."
[[ -z $MC_EULA || $MC_EULA == yes || $MC_EULA == no ]] || die "MC_EULA must be yes or no (got: $MC_EULA); --accept-minecraft-eula sets it to yes."
for v in MC_DIR MC_BACKUP_DIR; do
  [[ -z ${!v} || ( ${!v} =~ ^/[A-Za-z0-9._/-]+$ && ${!v} != *..* && ${!v} != / ) ]] ||
    die "$v must be a full path of letters, digits, . _ - and /, such as /srv/minecraft (got: ${!v})."
done
[[ $MC_BACKUP_KEEP =~ ^([1-9][0-9]{0,2})?$ ]] || die "MC_BACKUP_KEEP must be a number from 1 to 999 (got: $MC_BACKUP_KEEP)."
mc_env=("MC_SOFTWARE=$MC_SOFTWARE" "MC_VERSION=$MC_VERSION" "MC_MEMORY=$MC_MEMORY" "MC_DIR=$MC_DIR" "MC_OUTSIDE=$MC_OUTSIDE"
  "MC_BACKUP_DIR=$MC_BACKUP_DIR" "MC_BACKUP_KEEP=$MC_BACKUP_KEEP" "MC_EULA=$MC_EULA" "WAPA_MC_JAR_DIR=$MC_JAR_DIR")
# Settings backups (backup.sh): where they go, and how many stay.
BACKUP_DIR=${BACKUP_DIR:-$(saved BACKUP_DIR)}
BACKUP_KEEP=${BACKUP_KEEP:-$(saved BACKUP_KEEP)}
[[ -z $BACKUP_DIR || ( $BACKUP_DIR == /?* && ! $BACKUP_DIR =~ [^A-Za-z0-9._/-] ) ]] ||
  die "BACKUP_DIR must be a full path of letters, digits, . _ - and /, such as /srv/backups/wapa-box (got: $BACKUP_DIR)."
[[ $BACKUP_KEEP =~ ^([1-9][0-9]{0,2})?$ ]] || die "BACKUP_KEEP must be a number from 1 to 999 (got: $BACKUP_KEEP)."
# Remembered rather than asked for, Shoko keeps the release it has: an update of wapa-box alone
# installs no new Shoko (which may need another .NET from the repos). --with-shoko, which the
# System page's "Run all updates" passes, moves it to the newest.
if $with_shoko && [[ -z $shoko_opt && -z ${SHOKO_VERSION:-} ]]; then
  shoko_has=$(cat "$SHOKO_DIR/.release" 2>/dev/null || true)
  if [[ $shoko_has =~ ^v[0-9][0-9A-Za-z.-]*$ ]]; then SHOKO_VERSION=$shoko_has; fi
fi
# Jellyseerr and Transmission are remembered by their addresses: the ones --with-seerr and
# --with-transmission set, with the package still installed, are looked after as if asked for.
if ! $with_seerr && [[ $SEERR_URL == http://127.0.0.1:5055 ]] && seerr_have >/dev/null && seerr_unit >/dev/null; then
  with_seerr=true
fi
if ! $with_tr && [[ $TR_URL == http://127.0.0.1:9091 ]] && pacman -Q transmission-cli >/dev/null 2>&1; then
  with_tr=true
fi
# Sign-in for a Transmission elsewhere that has a password: given now, or saved by an earlier run.
TR_AUTH=
if $with_tr; then
  :
elif [[ -n ${TR_USER:-} ]]; then
  TR_AUTH="Basic $(printf '%s:%s' "$TR_USER" "${TR_PASS-}" | base64 -w0)"
elif [[ -n $TR_URL && -r $TR_SECRET ]]; then
  TR_AUTH=$(cat "$TR_SECRET")
fi
# The VPN for downloads (vpn.py): only with --with-vpn, or as saved; off by default. It's for a
# Transmission on this server, and needs Proton's WireGuard config saved first (./setup.sh vpn, or
# the file picked in Server tools' VPN tab).
vpn_there() { [[ -e /etc/systemd/system/wapa-box-vpn.service ]]; }
option WITH_VPN "VPN for downloads" vpn "$vpn_opt" vpn_there
with_vpn=false
# shellcheck disable=SC2153
if [[ $WITH_VPN == yes ]]; then with_vpn=true; fi
if $with_vpn && ! $with_tr; then
  [[ $vpn_opt != yes ]] || die "The VPN for downloads is for a Transmission on this server: add --with-transmission."
  warn "WITH_VPN=yes is saved, but Transmission isn't on this server any more, so the VPN for downloads is off."
  WITH_VPN=no with_vpn=false
fi
if $with_vpn && [[ ! -s $VPN_CONF ]]; then
  [[ $vpn_opt != yes ]] || die "There's no WireGuard config from Proton yet ($VPN_CONF). ./setup.sh vpn asks for it, or pick the file in Server tools, VPN."
  warn "The VPN for downloads is on, but its WireGuard config ($VPN_CONF) is gone, so Transmission can't reach anyone until there's one again (./setup.sh vpn)."
fi
if $with_tr; then say "VPN for downloads: $WITH_VPN (${opt_said[-1]#*(}"; fi

# Jellyseerr, Sonarr, Radarr, Prowlarr, and Recyclarr come from the AUR, which builds as a normal user with
# an AUR helper.
aur_user=${SUDO_USER:-}
aur_helper=$(command -v paru || command -v yay || true)
aur_want=()
if $with_seerr; then aur_want+=("$(seerr_have || printf '%s' "$SEERR_PKG")"); fi
if $with_arr; then aur_want+=("$SONARR_PKG" "$RADARR_PKG" "$PROWLARR_PKG"); fi
if $with_recyclarr; then aur_want+=("$RECYCLARR_PKG"); fi
aur_missing=()
for p in "${aur_want[@]}"; do pacman -Q "$p" >/dev/null 2>&1 || aur_missing+=("$p"); done
aur_bootstrap=false
if (( ${#aur_missing[@]} )); then
  [[ -n $aur_user && $aur_user != root ]] ||
    die "${aur_missing[*]} come(s) from the AUR, which can't build as root. Run this with sudo from your own user (sudo ./install.sh ...), not as root."
  # Plain Arch has no AUR helper: paru comes first, built from the AUR with base-devel and git.
  if [[ -z $aur_helper ]]; then
    aur_bootstrap=true
    PACKAGES+=(base-devel git)
  fi
fi

# Another program on the port would stop nginx from starting; nginx itself is fine (we reload it).
if listener=$(ss -Hltnp "sport = :$PORT" 2>/dev/null) && [[ -n $listener && $listener != *'"nginx"'* ]]; then
  die "Port $PORT is already in use:
$listener
Pick another one, for example: sudo PORT=8090 ./install.sh"
fi

# ---------- Shoko download ----------

# Shoko's Linux build runs on Microsoft's ASP.NET Core runtime, and the version it needs changes
# between releases, so fetch the release first and read the version from it.
shoko_new=
if $with_shoko; then
  # Scratch space for the download and for Jellyfin's sign-in token (mktemp makes it private).
  shoko_tmp=$(mktemp -d)
  trap 'rm -rf -- "$shoko_tmp"' EXIT
  [[ $(uname -m) == x86_64 ]] || die "--with-shoko needs an x86_64 machine; Shoko's Linux release is built for x86_64 only."
  [[ -z ${SHOKO_VERSION:-} || $SHOKO_VERSION =~ ^v[0-9][0-9A-Za-z.-]*$ ]] ||
    die "SHOKO_VERSION must be a release tag such as v5.3.3 (got: $SHOKO_VERSION)."
  # GitHub redirects latest/download/<file> to that file in the newest release, which names its tag.
  shoko_tag=${SHOKO_VERSION:-$(curl -fsS -o /dev/null -w '%{redirect_url}' "$SHOKO_RELEASES/latest/download/$SHOKO_ZIP" |
    sed -n 's|.*/releases/download/\([^/]*\)/.*|\1|p' || true)}
  [[ $shoko_tag =~ ^v[0-9][0-9A-Za-z.-]*$ ]] ||
    die "Couldn't find the newest Shoko Server release on GitHub. Pin one with SHOKO_VERSION=v5.3.3 and try again."
  if [[ $(cat "$SHOKO_DIR/.release" 2>/dev/null) == "$shoko_tag" ]]; then
    say "Shoko Server $shoko_tag is already installed"
  else
    say "Downloading Shoko Server $shoko_tag"
    curl -fL --progress-bar -o "$shoko_tmp/shoko.zip" "$SHOKO_RELEASES/download/$shoko_tag/$SHOKO_ZIP" ||
      die "Couldn't download $SHOKO_ZIP for Shoko Server $shoko_tag."
    mkdir "$shoko_tmp/x"
    bsdtar -xf "$shoko_tmp/shoko.zip" -C "$shoko_tmp/x"
    dll=$(find "$shoko_tmp/x" -name Shoko.CLI.dll -print -quit)
    [[ -n $dll ]] || die "The Shoko Server download has no Shoko.CLI.dll. The release layout may have changed; see $SHOKO_RELEASES."
    shoko_new=$(dirname "$dll")
  fi
  runtimeconfig=${shoko_new:-$SHOKO_DIR}/Shoko.CLI.runtimeconfig.json
  dotnet=$(sed -n 's/.*"tfm": *"net\([0-9][0-9]*\)\..*/\1/p' "$runtimeconfig" | head -n 1)
  [[ -n $dotnet ]] || die "Couldn't tell which .NET version Shoko Server needs (from $runtimeconfig)."
  # Arch packages the current .NET as aspnet-runtime, and older ones as aspnet-runtime-<major>.0.
  aspnet=
  if command -v dotnet >/dev/null && dotnet --list-runtimes 2>/dev/null | grep -q "^Microsoft.AspNetCore.App $dotnet\."; then
    :
  elif pacman -T "aspnet-runtime-$dotnet.0" >/dev/null 2>&1 || pacman -Si "aspnet-runtime-$dotnet.0" >/dev/null 2>&1; then
    aspnet=aspnet-runtime-$dotnet.0
  elif [[ $(pacman -Si aspnet-runtime 2>/dev/null | sed -n 's/^Version *: *\([0-9]*:\)\{0,1\}\([0-9]*\)\..*/\2/p') == "$dotnet" ]]; then
    aspnet='aspnet-runtime'
  else
    die "Shoko Server $shoko_tag needs ASP.NET Core $dotnet, which isn't in your pacman repos. Install that runtime yourself (for example from the AUR), or pin an older Shoko with SHOKO_VERSION."
  fi
  # mediainfo reads the files' streams, and rhash provides the hashing library Shoko uses to
  # identify files.
  PACKAGES+=(${aspnet:+"$aspnet"} mediainfo rhash)
fi

if $with_tr; then PACKAGES+=(transmission-cli); fi
if $with_samba; then PACKAGES+=(samba); fi
# The Minecraft server's Java: Arch's package for the version its release needs (asked of PaperMC's
# API or Mojang's manifest, or read from what's installed), and nftables for its RCON guard.
if $with_minecraft; then
  mc_java=$(env "${mc_env[@]}" bash "$SRC/minecraft.sh" java) ||
    die "Couldn't tell which Java Minecraft $MC_VERSION needs (see above). Check the internet connection and run this again."
  PACKAGES+=("jre$mc_java-openjdk-headless" nftables)
fi
# The VPN for downloads: wg, to set up the tunnel and read its last handshake. (The NAT-PMP
# client is vpn.py's own; natpmpc, for looking by hand, comes with transmission-cli's libnatpmp.)
if $with_vpn; then PACKAGES+=(wireguard-tools); fi
# The TV screen: a display manager that signs in by itself (greetd), a compositor that shows one
# app full-screen (cage), the browser, sound, and fonts for Japanese titles.
if [[ $KIOSK == on ]]; then PACKAGES+=(greetd cage chromium pipewire pipewire-pulse wireplumber wlr-randr libpulse noto-fonts noto-fonts-cjk); fi
# Play on TV: RetroArch and a core per system, all from Arch's own repos (extra). tv-launch.py knows
# which core each system uses; Mesen comes first for the NES, Nestopia is there if it goes.
TV_PACKAGES=(retroarch libretro-core-info libretro-mesen libretro-nestopia libretro-snes9x libretro-gambatte libretro-mgba
  libretro-genesis-plus-gx libretro-mupen64plus-next libretro-beetle-psx-hw)
if $with_tv; then PACKAGES+=("${TV_PACKAGES[@]}"); fi
# Drivers for the graphics cards, for hardware transcoding (gpu.sh picks them).
mapfile -t gpu_pkgs < <(bash "$SRC/gpu.sh" packages)
PACKAGES+=("${gpu_pkgs[@]}")

# ---------- Packages ----------

mapfile -t missing < <(pacman -T "${PACKAGES[@]}" || true)
if (( ${#missing[@]} )); then
  say "Installing ${missing[*]}"
  # Arch doesn't support partial upgrades, so sync and upgrade the system with the install.
  # Run from the System updates page (WAPA_UNATTENDED), nobody is there to answer pacman.
  pacman -Syu --needed ${WAPA_UNATTENDED:+--noconfirm} "${missing[@]}"
else
  say "Jellyfin and nginx are already installed"
fi

# paru, an AUR helper, from the AUR: makepkg builds it as you (it refuses root), pacman installs it.
# paru-bin is paru as its authors built it, so nothing has to compile.
paru_bootstrap() {
  local build file home
  home=$(getent passwd "$aur_user" | cut -d: -f6)
  say "No AUR helper (paru or yay) yet. Adding paru from the AUR first, built as $aur_user"
  build=$(mktemp -d)
  chown "$aur_user" "$build"
  if runuser -u "$aur_user" -- env HOME="$home" GIT_TERMINAL_PROMPT=0 git clone -q --depth 1 https://aur.archlinux.org/paru-bin.git "$build/paru-bin" &&
     (cd "$build/paru-bin" && runuser -u "$aur_user" -- env HOME="$home" makepkg --noconfirm); then
    file=$(find "$build/paru-bin" -maxdepth 1 -name 'paru-bin-[0-9]*.pkg.tar.*' ! -name '*.sig' | sort | tail -n 1)
    if [[ -n $file ]] && pacman -U --needed --noconfirm "$file"; then
      rm -rf -- "$build"
      aur_helper=$(command -v paru) && return 0
    fi
  fi
  rm -rf -- "$build"
  die "Couldn't add paru. Install an AUR helper yourself (see https://github.com/Morganamilo/paru), then run this again."
}

# makepkg settings for the AUR builds: the package isn't compressed (seerr's is huge, and pacman
# installs it straight away), and the build runs in RAM when /tmp is a tmpfs with room for it
# (AUR_RAM_MB, 4 GB by default, free there and in memory; seerr's build takes 1.6 GB). Sets aur_env
# and aur_ram.
aur_env=() aur_ram=
aur_build_env() {
  local free mem need=$(( ${AUR_RAM_MB:-4096} * 1024 ))
  aur_env=(PKGEXT=.pkg.tar)
  [[ $(findmnt -n -o FSTYPE --target /tmp 2>/dev/null) == tmpfs ]] || return 0
  free=$(df --output=avail -k /tmp 2>/dev/null | tail -n 1) || free=0
  mem=$(sed -n 's/^MemAvailable: *\([0-9]*\) kB$/\1/p' /proc/meminfo 2>/dev/null) || mem=0
  (( ${free// /} + 0 >= need && ${mem:-0} >= need )) || return 0
  aur_ram=$(mktemp -d /tmp/wapa-aur.XXXXXX) && chown "$aur_user" "$aur_ram" || { aur_ram=; return 0; }
  aur_env+=("BUILDDIR=$aur_ram")
}

for p in "${aur_want[@]}"; do
  if pacman -Q "$p" >/dev/null 2>&1; then say "$p is already installed"; fi
done
if (( ${#aur_missing[@]} )); then
  if $aur_bootstrap; then paru_bootstrap; fi
  say "Installing ${aur_missing[*]} from the AUR as $aur_user with ${aur_helper##*/} (this can take a while; sudo may ask for your password again, for pacman)"
  # No questions from the AUR helper: the person already chose these, and this script's output goes
  # through tee for the log, so a question that doesn't end its line (paru's "Proceed? [Y/n]", its
  # review screen) stays in the pipe unseen while the helper waits for an answer. sudo's password
  # prompt still shows, because sudo writes it to the terminal itself.
  case ${aur_helper##*/} in
    paru) aur_flags=(--noconfirm --skipreview) ;;
    yay) aur_flags=(--noconfirm --answerclean None --answerdiff None --answeredit None) ;;
    *) aur_flags=(--noconfirm) ;;
  esac
  # A failed AUR build (a download that's down, a build error) leaves out what it was for, and
  # the rest of wapa-box still installs. Running this again tries the AUR again.
  aur_build_env
  if [[ -n $aur_ram ]]; then say "Building in memory ($aur_ram)"; fi
  aur_ok=true
  sudo -u "$aur_user" env "${aur_env[@]}" "$aur_helper" -S --needed "${aur_flags[@]}" "${aur_missing[@]}" || aur_ok=false
  if [[ -n $aur_ram ]]; then rm -rf -- "$aur_ram"; fi
  if ! $aur_ok; then
    warn "Couldn't install ${aur_missing[*]} from the AUR (the reason is above). Carrying on without it; run this again later to try again."
    if $with_seerr && ! seerr_have >/dev/null; then
      with_seerr=false
      if [[ $SEERR_URL == http://127.0.0.1:5055 ]]; then SEERR_URL=; fi
      warn "Requests are off until Jellyseerr is installed."
    fi
    # Saved as off too, so an update (as root, which can't build from the AUR) doesn't try again.
    if $with_arr && ! pacman -Q "$SONARR_PKG" "$RADARR_PKG" "$PROWLARR_PKG" >/dev/null 2>&1; then
      with_arr=false WITH_ARR=no
      warn "Sonarr, Radarr, and Prowlarr aren't all installed, so automation is left out."
    fi
    if $with_recyclarr && ! pacman -Q "$RECYCLARR_PKG" >/dev/null 2>&1; then with_recyclarr=false WITH_RECYCLARR=no; fi
  fi
fi
seerr_svc=
if $with_seerr; then
  seerr_svc=$(seerr_unit) ||
    die "$(seerr_have || echo "$SEERR_PKG") is installed but has no seerr.service. Start Jellyseerr yourself, then run: sudo SEERR_URL=http://127.0.0.1:5055 ./install.sh"
fi
# Sonarr, Radarr, and Prowlarr: whichever package, the services are sonarr, radarr, and prowlarr, with
# their settings in /var/lib/<name>. ./setup.sh arr connects them and keeps them to this machine;
# Recyclarr's daily timer starts once that step has written its config.
if $with_arr; then
  for s in sonarr radarr prowlarr; do
    systemctl cat "$s.service" >/dev/null 2>&1 ||
      die "${s^} is installed but has no $s.service. Check the package (${s^^}_PKG), then run this again."
  done
fi

# ---------- Shared media group ----------

# Sonarr and Radarr bring a finished download into the library as a hardlink (the same file in two
# folders, stored once, and still seeding) when they can, and as a full second copy when they can't.
# Arch turns on fs.protected_hardlinks, so the kernel only lets a user hardlink a file it owns or may
# both read and write. Transmission wrote its files as transmission:transmission 0644, which Sonarr
# can only read, so every import was a copy. So Transmission, Sonarr, and Radarr share a group, media
# (the one already there, if Sonarr's package made it), and write files that group may change:
# UMask=0002 in their services, and Transmission's own umask setting (it sets that itself, over the
# service's). Jellyfin stays out of it: its ACLs let it read, which is all it needs.
media_svcs=()
if $with_tr; then
  if systemctl cat transmission-daemon.service >/dev/null 2>&1; then media_svcs+=(transmission-daemon.service)
  else media_svcs+=(transmission.service); fi
fi
for s in sonarr radarr; do
  if systemctl cat "$s.service" >/dev/null 2>&1; then media_svcs+=("$s.service"); fi
done
media_restart=()
if (( ${#media_svcs[@]} )); then
  getent group media >/dev/null || groupadd --system media
  media_dropin=$'[Service]\n# wapa-box: what this writes stays changeable by the media group, so imports can hardlink it.\nSupplementaryGroups=media\nUMask=0002'
  for unit in "${media_svcs[@]}"; do
    who=${unit%.service}
    who=${who%-daemon}
    id -u "$who" >/dev/null 2>&1 || continue
    changed=false
    if ! id -nG "$who" | tr ' ' '\n' | grep -qx media; then usermod -aG media "$who" && changed=true; fi
    dropin=/etc/systemd/system/$unit.d/wapa-box-media.conf
    if [[ $(cat "$dropin" 2>/dev/null) != "$media_dropin" ]]; then
      install -d -m 755 -- "${dropin%/*}"
      printf '%s\n' "$media_dropin" > "$dropin"
      chmod 644 "$dropin"
      changed=true
    fi
    # A service only gets a new group or umask when it starts. Transmission is stopped and started
    # again below anyway, so only Sonarr and Radarr restart here, and only when something changed.
    if $changed && [[ $who != transmission ]]; then media_restart+=("$unit"); fi
    if $changed && [[ $who == transmission ]]; then tr_restart=true; fi
  done
  systemctl daemon-reload
  # The library folders Sonarr and Radarr save to, as their APIs list them (left for the next run
  # when they aren't running), and the download folder: group media, with setgid, so whatever is
  # added under them gets the group too. Only each folder itself and what's directly in it change
  # here, not a walk through a whole library: new files get the group from setgid and its write
  # permission from the UMask. Older downloads stay as they were (they were copied in already).
  # Group and setgid leave ACLs as they are, so the ones for jellyfin and sonarr keep working.
  media_dirs=()
  if $with_tr && [[ -d $DOWNLOAD_DIR ]]; then media_dirs+=("$DOWNLOAD_DIR"); fi
  for s in sonarr:8989 radarr:7878; do
    cfg=/var/lib/${s%%:*}/config.xml
    [[ -r $cfg ]] || continue
    key=$(sed -n 's|.*<ApiKey>\([^<]*\)</ApiKey>.*|\1|p' "$cfg" | head -n 1)
    port=$(sed -n 's|.*<Port>\([0-9]*\)</Port>.*|\1|p' "$cfg" | head -n 1)
    base=$(sed -n 's|.*<UrlBase>\([^<]*\)</UrlBase>.*|\1|p' "$cfg" | head -n 1)
    [[ -n $key ]] || continue
    # The key goes to curl on its input, which other users can't see, rather than on its command line.
    mapfile -t -O "${#media_dirs[@]}" media_dirs < <(printf 'X-Api-Key: %s\n' "$key" |
      curl -fsS --max-time 5 -H @- "http://127.0.0.1:${port:-${s#*:}}${base%/}/api/v3/rootfolder" 2>/dev/null |
      jq -r '.[].path // empty' 2>/dev/null || true)
  done
  for d in "${media_dirs[@]}"; do
    [[ $d == /?* && -d $d ]] || continue
    if chgrp media -- "$d" && chmod g+s -- "$d"; then
      find "$d" -mindepth 1 -maxdepth 1 ! -group media -exec chgrp media -- {} + 2>/dev/null || true
      find "$d" -mindepth 1 -maxdepth 1 -type d ! -perm -2000 -exec chmod g+s -- {} + 2>/dev/null || true
    else
      warn "Couldn't give $d to the media group, so imports from it may be copied rather than hardlinked."
    fi
  done
  if (( ${#media_restart[@]} )); then
    say "Restarting ${media_restart[*]} to join the media group"
    systemctl try-restart "${media_restart[@]}" || true
  fi
fi

# ---------- Transmission ----------

# Lets a service user pass through the folders above a path, where it couldn't yet.
pass_through() {
  local who=$1 up
  up=$(dirname -- "$2")
  while [[ $up != / ]]; do
    runuser -u "$who" -- test -x "$up" || setfacl -m "u:$who:x" -- "$up"
    up=$(dirname -- "$up")
  done
}

if $with_tr; then
  id -u transmission >/dev/null 2>&1 || die "transmission-cli is installed, but there's no transmission user."
  say "Setting up Transmission (downloads go to $DOWNLOAD_DIR)"
  # Jellyfin reads finished downloads, and you can tidy them up. Transmission writes each download
  # in .incomplete and then moves it out as it is, so that folder needs the same permissions.
  # The group is media (see Shared media group above), so Sonarr and Radarr may hardlink what's
  # downloaded. Those folders have default ACLs (jellyfin's), and under a default ACL the kernel
  # ignores the umask, so the group's write permission comes from an ACL entry of its own too.
  if ! { install -d -m 2775 -o transmission -g media -- "$DOWNLOAD_DIR" "$DOWNLOAD_DIR/.incomplete" &&
         setfacl -m u:jellyfin:rX -m d:u:jellyfin:rX -- "$DOWNLOAD_DIR" "$DOWNLOAD_DIR/.incomplete" &&
         setfacl -m g:media:rwX -m d:g:media:rwX -- "$DOWNLOAD_DIR" "$DOWNLOAD_DIR/.incomplete"; }; then
    die "Couldn't set up $DOWNLOAD_DIR for Transmission. Downloads need a drive that keeps Linux permissions (ext4, btrfs, xfs); exFAT and NTFS drives don't."
  fi
  if [[ -n ${SUDO_USER:-} && $SUDO_USER != root ]]; then
    setfacl -m "u:$SUDO_USER:rwX" -m "d:u:$SUDO_USER:rwX" -- "$DOWNLOAD_DIR" "$DOWNLOAD_DIR/.incomplete"
  fi
  pass_through transmission "$DOWNLOAD_DIR"
  pass_through jellyfin "$DOWNLOAD_DIR"

  # Transmission writes its settings back when it stops, so stop it before changing them, and
  # only then: an update runs this too, and stopping it cuts off every download for a while.
  # RPC only on 127.0.0.1: nginx is the way in, and it checks the Jellyfin sign-in. Quiet mode
  # (alt speed) gets 2 MB/s instead of Transmission's 50 KB/s, unless it was already changed. Its
  # umask is 002, so the media group may change what it downloads (see Shared media group).
  # Arch's transmission-cli names its service transmission-daemon.service (older packages:
  # transmission.service).
  tr_unit=transmission.service
  if systemctl cat transmission-daemon.service >/dev/null 2>&1; then tr_unit=transmission-daemon.service; fi
  # The VPN for downloads (see its functions above). vpn.py is always here, so Server tools can
  # check a config before it's on; nothing else of it is, unless it's on. Off: everything of it
  # goes before Transmission starts again on the normal connection.
  install -D -m 755 -- "$SRC/vpn.py" /usr/lib/wapa-box/vpn
  if $with_vpn; then
    vpn_dropin "$tr_unit"
  elif vpn_on_here; then
    vpn_takedown "$tr_unit" false
    tr_restart=true
  fi
  # With the VPN, the watcher sets Transmission's peer port to the forwarded one, and its own port
  # forwarding (UPnP and NAT-PMP at the home router) is off. What it had is kept, for --without-vpn.
  tr_vpn='{}'
  if $with_vpn; then tr_vpn='{"port-forwarding-enabled": false, "peer-port-random-on-start": false}'; fi
  tr_settings() {
    jq --arg dir "$DOWNLOAD_DIR" --argjson vpn "$tr_vpn" '. + {
        "download-dir": $dir, "incomplete-dir": ($dir + "/.incomplete"), "incomplete-dir-enabled": true,
        "rpc-enabled": true, "rpc-bind-address": "127.0.0.1", "rpc-port": 9091,
        "rpc-whitelist-enabled": true, "rpc-whitelist": "127.0.0.1,::1", "rpc-authentication-required": false
      } | if (."alt-speed-down" // 50) == 50 then . + {"alt-speed-down": 2000, "alt-speed-up": 200} else . end
        | .umask = (if (.umask | type) == "string" then "002" else 2 end) | . + $vpn'
  }
  install -d -o transmission -g transmission -- "$(dirname "$TR_SETTINGS")"
  tr_current='{}'
  if [[ -s $TR_SETTINGS ]]; then tr_current=$(cat "$TR_SETTINGS"); fi
  if $with_vpn && [[ ! -s $VPN_BEFORE ]]; then
    install -d -m 755 -- "$VPN_STATE"
    jq 'with_entries(select(.key | IN("peer-port", "port-forwarding-enabled", "peer-port-random-on-start")))' \
      <<<"$tr_current" > "$VPN_BEFORE" || die "Couldn't read $TR_SETTINGS; fix or remove it, then run this again."
  fi
  tr_want=$(tr_settings <<<"$tr_current") || die "Couldn't read $TR_SETTINGS; fix or remove it, then run this again."
  if ${tr_restart:-false} || [[ ! -s $TR_SETTINGS ]] || [[ $(jq -cS . <<<"$tr_current") != $(jq -cS . <<<"$tr_want") ]]; then
    systemctl stop "$tr_unit" 2>/dev/null || true
    # Stopping wrote its settings back, so start again from what it wrote.
    if [[ -s $TR_SETTINGS ]]; then tr_current=$(cat "$TR_SETTINGS"); fi
    tr_settings <<<"$tr_current" > "$TR_SETTINGS.new" || die "Couldn't read $TR_SETTINGS; fix or remove it, then run this again."
    chown transmission:transmission "$TR_SETTINGS.new"
    chmod 600 "$TR_SETTINGS.new"
    mv -f -- "$TR_SETTINGS.new" "$TR_SETTINGS"
  fi
  TR_RPC="http://127.0.0.1:9091$(jq -r '."rpc-url" // "/transmission/"' "$TR_SETTINGS")rpc"
  if $with_vpn; then vpn_units "$tr_unit" "$TR_RPC"; fi

  # Every 30 minutes, downloads that are stuck ask their trackers for more peers.
  install -D -m 755 -- "$SRC/ask-for-peers.sh" /usr/lib/wapa-box/ask-for-peers
  cat > /etc/systemd/system/wapa-box-peers.service <<EOF
[Unit]
Description=Ask for more peers for stuck downloads (wapa-box)
After=$tr_unit

[Service]
Type=oneshot
DynamicUser=yes
Environment=TR_RPC=$TR_RPC
ExecStart=/usr/lib/wapa-box/ask-for-peers
EOF
  cat > /etc/systemd/system/wapa-box-peers.timer <<EOF
[Unit]
Description=Ask for more peers for stuck downloads every 30 minutes (wapa-box)

[Timer]
OnBootSec=10min
OnUnitActiveSec=30min

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
fi

# ---------- Shoko Server ----------

if $with_shoko; then
  id -u shoko >/dev/null 2>&1 || useradd --system --user-group --home-dir "$SHOKO_HOME" --shell /usr/bin/nologin shoko
  # Restart (always) also covers the restart button in Shoko's web UI, which exits the process.
  shoko_unit=$(cat <<EOF
[Unit]
Description=Shoko Server (anime metadata for Jellyfin)
Wants=network-online.target
After=network-online.target

[Service]
User=shoko
Group=shoko
Environment=SHOKO_HOME=$SHOKO_HOME
WorkingDirectory=$SHOKO_DIR
ExecStart=$(command -v dotnet || echo /usr/bin/dotnet) $SHOKO_DIR/Shoko.CLI.dll
StateDirectory=${SHOKO_HOME#/var/lib/}
StateDirectoryMode=0750
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
EOF
)
  if [[ -n $shoko_new || $(cat "$SHOKO_UNIT" 2>/dev/null) != "$shoko_unit" ]]; then
    systemctl stop shoko-server.service 2>/dev/null || true
    if [[ -n $shoko_new ]]; then
      say "Installing Shoko Server $shoko_tag to $SHOKO_DIR"
      rm -rf -- "$SHOKO_DIR.new"
      cp -r -- "$shoko_new" "$SHOKO_DIR.new"
      printf '%s\n' "$shoko_tag" > "$SHOKO_DIR.new/.release"
      chown -R root:root "$SHOKO_DIR.new"
      chmod -R u=rwX,go=rX "$SHOKO_DIR.new"
      rm -rf -- "$SHOKO_DIR"
      mv -- "$SHOKO_DIR.new" "$SHOKO_DIR"
    fi
    printf '%s\n' "$shoko_unit" > "$SHOKO_UNIT"
    chmod 644 "$SHOKO_UNIT"
    systemctl daemon-reload
  fi
fi

# ---------- Front end ----------

say "Copying the front end to $WEBROOT"
rm -rf -- "$WEBROOT"
install -d -m 755 "$WEBROOT"
cp -r -- "$SRC/web/." "$WEBROOT/"
chown -R root:root "$WEBROOT"
find "$WEBROOT" -type d -exec chmod 755 {} +
find "$WEBROOT" -type f -exec chmod 644 {} +

# ---------- Games (EmulatorJS) ----------

# --with-games: EmulatorJS (GPL-3) and one libretro core per system, from npm, where EmulatorJS
# publishes each release (the GitHub release is a 300 MB .7z of every core). Pinned: the version
# and each file's SHA-256; a file that doesn't match stops the install. Fetched once per version;
# nginx serves them from $EJS_DIR, so browsers never load EmulatorJS from its CDN. Each core's own
# license comes inside it (snes9x and genesis_plus_gx are for non-commercial use: see the wiki, Games).
# Games and BIOS files are never fetched: admins put them in $GAMES_DIR.
EJS_VERSION=4.2.3
EJS_PKGS=(
  "emulatorjs 8033a18a3398cae5efd7a4c12a633b10672435977290959633d671365b589639"
  "core-fceumm 72d7ec8a1cace14448b9f2e177e64a37120543e117d274072b02b67576d54025"
  "core-snes9x 0b8481c27fb929693e3c8fa3aa8773c173fa9e220c5a5b84bec234cf451a765b"
  "core-gambatte 2edc2ed30fb18da28f67e95209a25f18307913a7eaba693d0d8481986c2fdd32"
  "core-mgba 9ea664b4f998f6304a49c31a427206e2c12a3c1aa3652765ec5aa6db42cad529"
  "core-genesis_plus_gx 3f4ac27829f3a86734cb1b27f62078a1f1413f08cb0bb7e421b95aec31a0dfa3"
  "core-mupen64plus_next 2b8952aabbe32dc620cbde31b4456a16d7ff96116f471283699dc9ae09724417"
  "core-pcsx_rearmed d641b90c4d4bea0a29e55803a5bc7bd02eb9980e7b4684be6e64618ff165d923"
)
GAME_SYSTEMS=(nes snes gb gbc gba megadrive n64 psx)   # the folders web/js/games.js knows
if $with_games && [[ $(cat "$EJS_DIR/.version" 2>/dev/null) != "$EJS_VERSION" ]]; then
  say "Fetching EmulatorJS $EJS_VERSION and its cores (about 35 MB)"
  ejs_tmp=$(mktemp -d)
  install -d "$ejs_tmp/out/data/cores"
  for p in "${EJS_PKGS[@]}"; do
    name=${p% *}
    curl -fsSL --retry 3 --max-time 300 -o "$ejs_tmp/$name.tgz" "https://registry.npmjs.org/@emulatorjs/$name/-/$name-$EJS_VERSION.tgz" ||
      { rm -rf -- "$ejs_tmp"; die "Couldn't download EmulatorJS's $name. Check the internet connection and run this again."; }
    printf '%s  %s\n' "${p#* }" "$ejs_tmp/$name.tgz" | sha256sum -c --quiet - ||
      { rm -rf -- "$ejs_tmp"; die "EmulatorJS's $name isn't the file wapa-box expects (SHA-256 differs), so it wasn't installed."; }
    if [[ $name == emulatorjs ]]; then
      tar -xzf "$ejs_tmp/$name.tgz" -C "$ejs_tmp/out" --strip-components=1 --no-same-owner package/data package/LICENSE
    else
      # The cores without threads (those need headers that would isolate the whole page).
      tar -xzf "$ejs_tmp/$name.tgz" -C "$ejs_tmp/out/data/cores" --strip-components=1 --no-same-owner \
        --exclude='*-thread-*' --exclude=package/package.json --exclude=package/README.md
    fi
  done
  # npm has EmulatorJS's scripts one by one; its loader asks for them bundled first, as
  # emulator.min.js. Joined here in the loader's own order, so it doesn't try and fail first.
  (cd "$ejs_tmp/out/data/src" && for f in emulator nipplejs shaders storage gamepad GameManager socket.io.min compression; do
    cat "$f.js"; printf '\n;\n'; done) > "$ejs_tmp/out/data/emulator.min.js"
  cp -- "$ejs_tmp/out/data/emulator.css" "$ejs_tmp/out/data/emulator.min.css"
  echo "$EJS_VERSION" > "$ejs_tmp/out/.version"
  chown -R root:root "$ejs_tmp/out"
  find "$ejs_tmp/out" -type d -exec chmod 755 {} +
  find "$ejs_tmp/out" -type f -exec chmod 644 {} +
  install -d -m 755 "${EJS_DIR%/*}"
  rm -rf -- "$EJS_DIR"
  mv -- "$ejs_tmp/out" "$EJS_DIR"
  rm -rf -- "$ejs_tmp"
elif ! $with_games && [[ -e $EJS_DIR ]]; then
  say "Removing EmulatorJS (--without-games); the games in $GAMES_DIR stay"
  rm -rf -- "$EJS_DIR"
fi
if $with_games; then
  # The games folder, with an empty folder per system the first time; nginx only reads it.
  if [[ ! -e $GAMES_DIR ]]; then
    install -d -m 755 "$GAMES_DIR"
    for s in "${GAME_SYSTEMS[@]}"; do install -d -m 755 "$GAMES_DIR/$s"; done
    say "Made $GAMES_DIR, with a folder per system (${GAME_SYSTEMS[*]}). Put games in them; see https://github.com/meryl-beep/wapa-box/wiki/Games"
  fi
fi

# ---------- Minecraft server ----------

# --with-minecraft: a Minecraft Java server for friends (minecraft.sh), as its own user, its world in
# MC_DIR, managed in the server tools' Minecraft tab. The server program is checked against the
# SHA-256 (Paper) or SHA-1 (Mojang) its makers publish; one that doesn't match stops here. It starts
# only once the owner has accepted Mojang's EULA (--accept-minecraft-eula). Without the option
# nothing of it is installed; --without-minecraft takes the service and the program away again,
# and the firewall section below closes its port. The world stays.
MC_BIN=/usr/lib/wapa-box/minecraft
if $with_minecraft; then
  mc_ram=$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo 2>/dev/null || echo 0)
  mc_mb=${MC_MEMORY%[MG]}
  if [[ $MC_MEMORY == *G ]]; then mc_mb=$((mc_mb * 1024)); fi
  if (( mc_ram > 0 && mc_mb > mc_ram - 2048 )); then
    warn "MC_MEMORY=$MC_MEMORY leaves less than 2 GB of this machine's $((mc_ram / 1024)) GB for Jellyfin and the rest. sudo MC_MEMORY=2G ./install.sh gives Minecraft less."
  fi
  install -D -m 755 -- "$SRC/minecraft.sh" "$MC_BIN"
  install -D -m 644 -- "$SRC/minecraft-rcon.py" /usr/lib/wapa-box/minecraft-rcon
  env "${mc_env[@]}" "$MC_BIN" setup ||
    die "The Minecraft server wasn't set up (see above). sudo ./install.sh --without-minecraft leaves it out."
elif [[ -e $MC_BIN || -e /etc/systemd/system/wapa-box-minecraft.service ]]; then
  say "Switching the Minecraft server off"
  env "${mc_env[@]}" bash "$SRC/minecraft.sh" off
  rm -f -- "$MC_BIN" /usr/lib/wapa-box/minecraft-rcon
fi

# ---------- nginx site ----------

# The name servers in /etc/resolv.conf, as nginx's resolver directive wants them. Scoped IPv6
# addresses (fe80::1%eth0) are left out, since nginx can't use them; 127.0.0.1 if none are left.
name_servers() {
  local key ip ns=()
  if [[ -r /etc/resolv.conf ]]; then
    while read -r key ip _; do
      [[ $key == nameserver ]] || continue
      if [[ $ip =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then ns+=("$ip")
      elif [[ $ip =~ ^[0-9A-Fa-f:]+$ ]]; then ns+=("[$ip]"); fi
    done < /etc/resolv.conf
  fi
  printf '%s' "${ns[*]:-127.0.0.1}"
}

# The Airing page's service and the auto-downloader (airing.py, below) run as wapa-airing. Made
# here too, since the auto-downloader's socket folder (below) belongs to its group.
airing_user() {
  if ! id -u wapa-airing >/dev/null 2>&1; then
    if getent group wapa-airing >/dev/null; then
      useradd --system --gid wapa-airing --no-create-home --home-dir /var/lib/wapa-box/airing --shell /usr/bin/nologin wapa-airing
    else
      useradd --system --user-group --no-create-home --home-dir /var/lib/wapa-box/airing --shell /usr/bin/nologin wapa-airing
    fi
  fi
}

say "Writing $SITE (port $PORT${SEERR_URL:+, requests through $SEERR_URL}${TR_URL:+, downloads through $TR_URL})"
install -d -m 755 /etc/nginx/conf.d
# Lines marked #@SEERR in the template are the Jellyseerr proxy: switched on, or left out.
if [[ -n $SEERR_URL ]]; then
  seerr_lines=(-e "s|#@SEERR ||" -e "s|@SEERR_URL@|$SEERR_URL|")
else
  seerr_lines=(-e '/#@SEERR /d')
fi
# Lines marked #@SEERRJOBS let admins, and accounts trusted with it on the Accounts page, run and
# reschedule Jellyseerr's jobs (access.sh checks; nginx adds the API key). Only for a Jellyseerr
# on this machine, whose settings file holds the key. Running this again picks up a new key.
seerr_key=''
if [[ $SEERR_URL =~ ^http://(127\.0\.0\.1|localhost)(:[0-9]{1,5})?$ ]]; then
  for f in /var/lib/seerr/settings.json /var/lib/jellyseerr/settings.json; do
    if [[ -r $f ]]; then seerr_key=$(jq -r '.main.apiKey // empty' "$f" 2>/dev/null) || seerr_key=''; break; fi
  done
  [[ $seerr_key =~ ^[A-Za-z0-9+/=_-]{16,200}$ ]] || seerr_key=''
fi
if [[ -n $seerr_key ]]; then
  install -d -m 755 /var/lib/wapa-box   # nginx writes its log of job changes there (nginx -t opens it)
  seerr_lines+=(-e "s|#@SEERRJOBS ||" -e "s|@SEERR_KEY@|$seerr_key|g")
else
  seerr_lines+=(-e '/#@SEERRJOBS /d')
fi
# Sign-in checks (the update report, Downloads) use nginx's auth_request module.
nginx -V 2>&1 | grep -q http_auth_request_module ||
  die "This nginx has no auth_request module, which wapa-box needs to check sign-ins."
# Lines marked #@TR are the Transmission proxy and its permission checks (access.sh), and Nyaa
# search, which sends what it finds to Transmission: its cache folder, and the name servers nginx
# asks for nyaa.si (this machine's own, from /etc/resolv.conf).
if [[ -n $TR_URL ]]; then
  install -d -m 755 /var/cache/wapa-box
  tr_lines=(-e "s|#@TR ||" -e "s|@TR_RPC@|$TR_RPC|" -e "s|@TR_AUTH@|$TR_AUTH|")
  # Lines marked #@GRAB (always with #@TR): the auto-downloader's own way to Nyaa search
  # (airing.py --grab), a socket in a folder only the wapa-airing group may enter. nginx opens
  # the socket when it checks the site, so the folder, and the user for its group, come first.
  airing_user
  printf '%s\n' "# The auto-downloader's way to nginx's Nyaa search (wapa-box)" 'd /run/wapa-box-grab 0750 root wapa-airing -' \
    > /etc/tmpfiles.d/wapa-box-grab.conf
  systemd-tmpfiles --create /etc/tmpfiles.d/wapa-box-grab.conf
  tr_lines+=(-e "s|#@GRAB ||")
else
  tr_lines=(-e '/#@TR /d')
  rm -f -- /etc/tmpfiles.d/wapa-box-grab.conf
fi
# Lines marked #@WEB (trace.moe for "What anime is this?") are always kept, and they, Nyaa and
# SeaDex look names up with this machine's own name servers.
tr_lines+=(-e "s|#@WEB ||" -e "s|@RESOLVER@|$(name_servers)|")
# Lines marked #@GAMES: EmulatorJS and the games folder (--with-games), or left out.
games_lines=(-e '/#@GAMES /d')
if $with_games; then games_lines=(-e "s|#@GAMES ||" -e "s|@GAMES_DIR@|$GAMES_DIR|"); fi
# Lines marked #@TV: Play on TV (/tv/), with the TV screen and games both on, or left out.
tv_lines=(-e '/#@TV /d')
if $with_tv; then tv_lines=(-e "s|#@TV ||"); fi
# The home network goes in place of the "# @HOME_NETS@" line of the geo block.
home_geo=''
for n in $home_nets; do home_geo+="$n 1; "; done
home_lines=()
if [[ -n $home_geo ]]; then home_lines=(-e "s|# @HOME_NETS@|${home_geo% }|"); fi
sed -e "s|@PORT@|$PORT|" -e "s|@ROOT@|$WEBROOT|" "${seerr_lines[@]}" "${tr_lines[@]}" "${games_lines[@]}" "${tv_lines[@]}" "${home_lines[@]}" "$SRC/nginx.conf" > "$SITE"
# HTTPS: nginx-tls.conf goes into the server block right after wapa-box's own listen line (443,
# the certificate, the key exchange), with a redirect for plain HTTP from anywhere but this machine
# ($wapa_to_https); its server_name is dropped, as the block keeps answering to any name. Then
# nginx-redirect.conf, a server of its own on port 80 that sends everyone to the HTTPS name.
if [[ $HTTPS == on ]]; then
  tls=$(mktemp)
  # The $words in single quotes are nginx's variables, written into the site as they are.
  {
    # shellcheck disable=SC2016
    sed -e '/^[[:space:]]*server_name /d' -e "s|@HTTPS_NAME@|$HTTPS_NAME|g" -e "s|@TLS_CERT@|$TLS_CERT|" -e "s|@TLS_KEY@|$TLS_KEY|" \
      -e 's|add_header Strict-Transport-Security "[^"]*"|add_header Strict-Transport-Security $wapa_hsts|' "$SRC/nginx-tls.conf"
    # shellcheck disable=SC2016
    printf '    if ($wapa_to_https) {\n        return 301 https://%s$request_uri;\n    }\n' "$HTTPS_NAME"
  } > "$tls"
  sed -i "/^[[:space:]]*listen $PORT;\$/r $tls" "$SITE"
  sed -e "s|@HTTPS_NAME@|$HTTPS_NAME|g" "$SRC/nginx-redirect.conf" >> "$SITE"
  rm -f -- "$tls"
  grep -q 'listen 443 ssl' "$SITE" || die "Couldn't add HTTPS to $SITE."
fi
# The site holds the Transmission password or Jellyseerr's API key when there is one, so only root may read it then.
if [[ -n $TR_AUTH || -n $seerr_key ]]; then chmod 600 "$SITE"; else chmod 644 "$SITE"; fi

# Arch's stock nginx.conf doesn't read conf.d, so add an include at the top of its http block.
if ! grep -Eq '^[[:space:]]*include[[:space:]]+(/etc/nginx/)?conf\.d/\*\.conf;' "$NGINX_CONF"; then
  cp -- "$NGINX_CONF" "$NGINX_CONF.wapa-box.bak"
  sed -i -E "0,/^[[:space:]]*http[[:space:]]*\{/s||&\n    $INCLUDE|" "$NGINX_CONF"
  grep -qF "$INCLUDE" "$NGINX_CONF" ||
    die "Couldn't edit $NGINX_CONF. Add '$INCLUDE' inside its http { } block, then run this again."
  say "Added '$INCLUDE' to $NGINX_CONF (backup: $NGINX_CONF.wapa-box.bak)"
fi

# Arch's MIME types list outgrows nginx's default hash, and nginx warns at every reload.
if ! grep -Eq '^[[:space:]]*types_hash_max_size[[:space:]]' "$NGINX_CONF"; then
  sed -i -E "0,/^[[:space:]]*http[[:space:]]*\{/s||&\n    types_hash_max_size 4096;|" "$NGINX_CONF"
fi

nginx -t -q || die "nginx rejected the configuration (see above)."

cat > "$CONF" <<EOF
# wapa-box settings, written by install.sh and read again on every run.
# Change them by running it with PORT=..., SEERR_URL=..., or TR_URL=... (empty turns that off).
# WITH_SHOKO, WITH_ARR, WITH_RECYCLARR, and WITH_GAMES change with --with-shoko or --without-shoko and so on.
PORT=$PORT
SEERR_URL=$SEERR_URL
TR_URL=$TR_URL
TR_ACCESS=$TR_ACCESS
DOWNLOAD_DIR=$DOWNLOAD_DIR
KIOSK=$KIOSK
FIREWALL=$FIREWALL
HTTPS=$HTTPS
DDNS=$DDNS
WITH_SHOKO=$WITH_SHOKO
WITH_ARR=$WITH_ARR
WITH_RECYCLARR=$WITH_RECYCLARR
WITH_GAMES=$WITH_GAMES
GAMES_DIR=$GAMES_DIR
WITH_SAMBA=$WITH_SAMBA
WITH_MINECRAFT=$WITH_MINECRAFT
WITH_VPN=$WITH_VPN
EOF
# The Minecraft server's settings, once it has had any (see Settings).
for v in MC_SOFTWARE MC_VERSION MC_MEMORY MC_DIR MC_OUTSIDE MC_BACKUP_DIR MC_BACKUP_KEEP MC_EULA; do
  if [[ -n ${!v} ]]; then echo "$v=${!v}" >> "$CONF"; fi
done
# HOME_NETS only when it was given: otherwise it's worked out again on each run.
if [[ -n $HOME_NETS ]]; then echo "HOME_NETS=$HOME_NETS" >> "$CONF"; fi
if [[ -n $HTTPS_NAME ]]; then echo "HTTPS_NAME=$HTTPS_NAME" >> "$CONF"; fi
if [[ -n $HTTPS_DOMAIN ]]; then echo "HTTPS_DOMAIN=$HTTPS_DOMAIN" >> "$CONF"; fi
if [[ -n $TLS_CERT ]]; then echo "TLS_CERT=$TLS_CERT" >> "$CONF"; fi
if [[ -n $TLS_KEY ]]; then echo "TLS_KEY=$TLS_KEY" >> "$CONF"; fi
if [[ -n $KIOSK_SCALE ]]; then echo "KIOSK_SCALE=$KIOSK_SCALE" >> "$CONF"; fi
if [[ -n $ANILIST_CLIENT_ID ]]; then echo "ANILIST_CLIENT_ID=$ANILIST_CLIENT_ID" >> "$CONF"; fi
if [[ -n $DISK_WARN_PCT ]]; then echo "DISK_WARN_PCT=$DISK_WARN_PCT" >> "$CONF"; fi
if [[ -n $DISK_WARN_GB ]]; then echo "DISK_WARN_GB=$DISK_WARN_GB" >> "$CONF"; fi
if [[ -n $BACKUP_DIR ]]; then echo "BACKUP_DIR=$BACKUP_DIR" >> "$CONF"; fi
if [[ -n $BACKUP_KEEP ]]; then echo "BACKUP_KEEP=$BACKUP_KEEP" >> "$CONF"; fi
if [[ -n $TR_AUTH ]]; then
  (umask 077; printf '%s\n' "$TR_AUTH" > "$TR_SECRET")
else
  rm -f -- "$TR_SECRET"
fi

# ---------- Update check ----------

# Once a day, what has updates (wapa-box on GitHub, Arch packages, Shoko, Jellyseerr) goes to
# /var/lib/wapa-box/updates.json, which the app shows to Jellyfin admins. It only looks.
install -D -m 755 -- "$SRC/check-updates.sh" /usr/lib/wapa-box/check-updates
install -d -m 755 /var/lib/wapa-box
cat > /etc/systemd/system/wapa-box-updates.service <<EOF
[Unit]
Description=Check for updates to wapa-box and what it runs on
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
Nice=19
Environment=WAPA_SRC=$SRC
ExecStart=/usr/lib/wapa-box/check-updates
EOF
cat > /etc/systemd/system/wapa-box-updates.timer <<EOF
[Unit]
Description=Check for updates to wapa-box and what it runs on, daily

[Timer]
OnCalendar=daily
RandomizedDelaySec=2h
Persistent=true

[Install]
WantedBy=timers.target
EOF

# Every 10 minutes, finished downloads that Sonarr and Radarr didn't send (wapa-box's own Nyaa
# search, links added by hand) go into the library through them: Sonarr names the show and the
# episodes, adds a new show unmonitored (so it doesn't start downloading the rest), and copies the
# files in, leaving the originals to seed. What it did goes to /var/lib/wapa-box/autoimport.json.
install -D -m 755 -- "$SRC/autoimport.sh" /usr/lib/wapa-box/autoimport
cat > /etc/systemd/system/wapa-box-autoimport.service <<EOF
[Unit]
Description=Bring finished downloads into the library through Sonarr and Radarr
Wants=network-online.target
After=network-online.target sonarr.service radarr.service transmission-daemon.service

[Service]
Type=oneshot
Nice=10
IOSchedulingClass=idle
TimeoutStartSec=1h
ExecStart=/usr/lib/wapa-box/autoimport
EOF
cat > /etc/systemd/system/wapa-box-autoimport.timer <<EOF
[Unit]
Description=Bring finished downloads into the library, every 10 minutes

[Timer]
OnBootSec=5min
OnUnitInactiveSec=10min
RandomizedDelaySec=1min

[Install]
WantedBy=timers.target
EOF

# Every 30 minutes, with Jellyseerr and Sonarr or Radarr: requests Jellyseerr approved that aren't
# downloading get going (reqwatch.sh). The show or movie and the seasons asked for are monitored, a
# 4K-only profile on a request that isn't 4K (or a non-anime profile on anime) is switched to
# Jellyseerr's, and what's missing is searched for: at most 5 searches a run, and the same thing
# again only after 6 hours. It never unmonitors or deletes anything. What it did goes to
# /var/lib/wapa-box/reqwatch.json.
install -D -m 755 -- "$SRC/reqwatch.sh" /usr/lib/wapa-box/reqwatch
cat > /etc/systemd/system/wapa-box-reqwatch.service <<EOF
[Unit]
Description=Make sure requests Jellyseerr approved get downloaded
Wants=network-online.target
After=network-online.target sonarr.service radarr.service seerr.service jellyseerr.service

[Service]
Type=oneshot
Nice=10
IOSchedulingClass=idle
TimeoutStartSec=30min
ExecStart=/usr/lib/wapa-box/reqwatch
EOF
cat > /etc/systemd/system/wapa-box-reqwatch.timer <<EOF
[Unit]
Description=Make sure approved requests get downloaded, every 30 minutes

[Timer]
OnBootSec=10min
OnUnitInactiveSec=30min
RandomizedDelaySec=2min

[Install]
WantedBy=timers.target
EOF

# Every 30 minutes and soon after boot, free space and the disks' SMART health go to
# /var/lib/wapa-box/disks.json for the System page (diskhealth.sh). It only reads: smartctl is
# asked, never told to test, and a disk that has spun down is left asleep.
install -D -m 755 -- "$SRC/diskhealth.sh" /usr/lib/wapa-box/diskhealth
cat > /etc/systemd/system/wapa-box-diskhealth.service <<EOF
[Unit]
Description=Check free space and disk health (SMART) for wapa-box's System page

[Service]
Type=oneshot
Nice=19
IOSchedulingClass=idle
TimeoutStartSec=10min
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=read-only
# Its own /tmp: ProtectSystem=strict leaves the shared one read-only, and the check needs one.
PrivateTmp=yes
ReadWritePaths=/var/lib/wapa-box
ExecStart=/usr/lib/wapa-box/diskhealth
EOF
cat > /etc/systemd/system/wapa-box-diskhealth.timer <<EOF
[Unit]
Description=Check free space and disk health, every 30 minutes

[Timer]
OnBootSec=3min
OnUnitActiveSec=30min
RandomizedDelaySec=2min

[Install]
WantedBy=timers.target
EOF

# Every 5 minutes, with DDNS=on: when the home's public address has changed, the name's A record
# at Cloudflare follows it (ddns.sh). The units are always written; the timer only runs when
# HTTPS and DDNS are on and Cloudflare's token is there (see Services, below). It runs as root to
# read the token, with the rest of the system read-only to it.
install -D -m 755 -- "$SRC/ddns.sh" /usr/lib/wapa-box/ddns
cat > /etc/systemd/system/wapa-box-ddns.service <<EOF
[Unit]
Description=Point wapa-box's name at this home's public address (Cloudflare DNS)
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
Nice=10
TimeoutStartSec=5min
ExecStart=/usr/lib/wapa-box/ddns
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/wapa-box
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
EOF
cat > /etc/systemd/system/wapa-box-ddns.timer <<EOF
[Unit]
Description=Point wapa-box's name at this home's public address, every 5 minutes (with DDNS=on)

[Timer]
OnCalendar=*:0/5
RandomizedDelaySec=30s

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload

# ---------- Accounts and permissions ----------

# What each account may do with downloads lives in permissions.json, edited from the Accounts page.
# access.sh answers nginx's question "may this request's account do this?" for each request, from
# a socket only nginx's workers can open, as a throwaway user with no rights of its own.
# TR_ACCESS sets the level for accounts with none of their own: users = manage, admins = none.
install -D -m 755 -- "$SRC/access.sh" /usr/lib/wapa-box/access
perms=/var/lib/wapa-box/permissions.json
if [[ ! -e $perms || -n $tr_access_given ]]; then
  level=manage
  if [[ $TR_ACCESS == admins ]]; then level=none; fi
  cur='{}'
  if [[ -s $perms ]]; then cur=$(cat "$perms"); fi
  jq -c --arg l "$level" '{default: $l, users: (.users // {}), seerr: (.seerr // {})}' <<<"$cur" > "$perms.new" && chmod 644 "$perms.new" && mv -f -- "$perms.new" "$perms"
fi
acc_user=$(sed -n 's/^[[:space:]]*user[[:space:]]\{1,\}\([^[:space:];]\{1,\}\).*/\1/p' "$NGINX_CONF" | head -n 1)
acc_user=${acc_user:-$(nginx -V 2>&1 | grep -o -- '--user=[^ ]*' | cut -d= -f2)}
acc_group=$(id -gn "${acc_user:-http}" 2>/dev/null || echo http)
cat > /etc/systemd/system/wapa-box-access.socket <<EOF
[Unit]
Description=Lets nginx ask what a wapa-box account may do

[Socket]
ListenStream=/run/wapa-box-access.sock
SocketUser=root
SocketGroup=$acc_group
SocketMode=0660
Accept=yes
MaxConnections=32
# nginx asks for every visitor, signed in or not. systemd's default (200 starts in 2 seconds, then
# the socket stays off until restarted) would let one busy or hostile device switch it off for
# everyone; MaxConnections already caps how many run at once.
TriggerLimitIntervalSec=0

[Install]
WantedBy=sockets.target
EOF
cat > /etc/systemd/system/wapa-box-access@.service <<EOF
[Unit]
Description=Answer one permission question for wapa-box

[Service]
ExecStart=/usr/lib/wapa-box/access
StandardInput=socket
StandardOutput=socket
StandardError=journal
DynamicUser=yes
# For the sign-in service's socket: from outside, Jellyseerr's jobs also need its two-factor check.
# (The group is made with the sign-in service below.)
SupplementaryGroups=wapa-auth
RuntimeMaxSec=20
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
EOF
# What accounts that aren't Jellyfin admins may send to Transmission (tr-filter.py): nginx passes
# /tr/ to it on a socket only nginx's workers can open; it checks each call and sends it on to
# Transmission, as a throwaway user with no rights of its own. Only with downloads.
if [[ -n $TR_URL ]]; then
  install -D -m 755 -- "$SRC/tr-filter.py" /usr/lib/wapa-box/tr-filter
  cat > /etc/systemd/system/wapa-box-trfilter.socket <<EOF
[Unit]
Description=Lets nginx pass the Downloads page's calls to Transmission, checked

[Socket]
ListenStream=/run/wapa-box-trfilter.sock
SocketUser=root
SocketGroup=$acc_group
SocketMode=0660
Accept=yes
MaxConnections=32
TriggerLimitIntervalSec=0

[Install]
WantedBy=sockets.target
EOF
  cat > /etc/systemd/system/wapa-box-trfilter@.service <<EOF
[Unit]
Description=Check one Downloads call and pass it to Transmission (wapa-box)

[Service]
ExecStart=/usr/bin/python3 -I /usr/lib/wapa-box/tr-filter
StandardInput=socket
StandardOutput=socket
StandardError=journal
Environment=TR_RPC=$TR_RPC
Environment="WAPA_DOWNLOAD_DIR=$DOWNLOAD_DIR"
DynamicUser=yes
RuntimeMaxSec=90
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
EOF
else
  systemctl disable --now wapa-box-trfilter.socket 2>/dev/null || true
  rm -f -- /etc/systemd/system/wapa-box-trfilter.socket /etc/systemd/system/wapa-box-trfilter@.service /usr/lib/wapa-box/tr-filter
fi
systemctl daemon-reload

# ---------- System updates ----------

# The System updates page runs every update with system-update.sh, as root, in its own service.
# The page reaches it through nginx (admins only) and wapa-box-trigger.socket, a socket only
# nginx's workers can open, which hands each request to system-trigger.sh.
install -D -m 755 -- "$SRC/system-update.sh" /usr/lib/wapa-box/system-update
install -D -m 755 -- "$SRC/system-trigger.sh" /usr/lib/wapa-box/system-trigger
install -D -m 755 -- "$SRC/files.py" /usr/lib/wapa-box/files   # the server tools' file manager
ngx_user=$(sed -n 's/^[[:space:]]*user[[:space:]]\{1,\}\([^[:space:];]\{1,\}\).*/\1/p' "$NGINX_CONF" | head -n 1)
ngx_user=${ngx_user:-$(nginx -V 2>&1 | grep -o -- '--user=[^ ]*' | cut -d= -f2)}
ngx_group=$(id -gn "${ngx_user:-http}" 2>/dev/null || echo http)
cat > /etc/systemd/system/wapa-box-system-update.service <<EOF
[Unit]
Description=Run every update for wapa-box and what it runs on (from the System updates page)
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
Environment=WAPA_SRC=$SRC
ExecStart=/usr/lib/wapa-box/system-update
TimeoutStartSec=3h
EOF
cat > /etc/systemd/system/wapa-box-wapa-update.service <<EOF
[Unit]
Description=Update wapa-box alone (from the System updates page)
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
Environment=WAPA_SRC=$SRC
ExecStart=/usr/lib/wapa-box/system-update wapa
TimeoutStartSec=1h
EOF
# The System page's Repair button (repair.sh): install.sh again with the saved settings and no
# pull, the apps' setup steps that are safe to repeat, and the same checks as automatic updates.
install -D -m 755 -- "$SRC/repair.sh" /usr/lib/wapa-box/repair
cat > /etc/systemd/system/wapa-box-repair.service <<EOF
[Unit]
Description=Repair wapa-box: set it up again with the saved settings (from the System page)
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
UMask=0022
Environment=WAPA_SRC=$SRC
ExecStart=/usr/lib/wapa-box/repair
TimeoutStartSec=2h
EOF
# Automatic wapa-box updates (autoupdate.sh). The timer runs it every 15 minutes, and the System
# page's setting (off until it's changed) decides whether a run does anything.
install -D -m 755 -- "$SRC/autoupdate.sh" /usr/lib/wapa-box/autoupdate
cat > /etc/systemd/system/wapa-box-autoupdate.service <<EOF
[Unit]
Description=Update wapa-box by itself, when the System page's setting says so
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
Nice=10
Environment=WAPA_SRC=$SRC
ExecStart=/usr/lib/wapa-box/autoupdate
TimeoutStartSec=1h
EOF
cat > /etc/systemd/system/wapa-box-autoupdate.timer <<EOF
[Unit]
Description=Look for a wapa-box update to install, every 15 minutes (off unless set on the System page)

[Timer]
OnCalendar=*:0/15
RandomizedDelaySec=2min

[Install]
WantedBy=timers.target
EOF
cat > /etc/systemd/system/wapa-box-trigger.socket <<EOF
[Unit]
Description=Lets wapa-box's System updates page start updates (through nginx, for Jellyfin admins)

[Socket]
ListenStream=/run/wapa-box-trigger.sock
SocketUser=root
SocketGroup=$ngx_group
SocketMode=0660
Accept=yes
MaxConnections=8
TriggerLimitIntervalSec=0

[Install]
WantedBy=sockets.target
EOF
cat > /etc/systemd/system/wapa-box-trigger@.service <<EOF
[Unit]
Description=Answer one request from wapa-box's System updates page

[Service]
ExecStart=/usr/lib/wapa-box/system-trigger
Environment=WAPA_SRC=$SRC
StandardInput=socket
StandardOutput=socket
StandardError=journal
# Joining a Wi-Fi network (the Network tab) waits for it, and for the old one if it fails.
RuntimeMaxSec=90
EOF
systemctl daemon-reload

# ---------- NAS: Samba shares and settings backups ----------

# The server tools' Shares and Backups tabs (admins with two-factor on, at home) reach samba.sh and
# backup.sh through system-trigger.sh. A backup's download goes through wapa-box-download.socket:
# the same script, streaming the archive (root's alone, so nginx can't read it), with more time.
install -D -m 755 -- "$SRC/samba.sh" /usr/lib/wapa-box/samba
install -D -m 755 -- "$SRC/backup.sh" /usr/lib/wapa-box/backup
# The Drives tab (drives.sh): new drives set up, or used as they are, from the server tools.
install -D -m 755 -- "$SRC/drives.sh" /usr/lib/wapa-box/drives
# Its check, every 30 minutes: a drive set up for media waits until the media runs low, then takes
# over (new shows and movies go to it, airing shows move to it), and its folders join Jellyfin's
# libraries once they have files. It does nothing while no drive is set up for media.
cat > /etc/systemd/system/wapa-box-drivecheck.service <<EOF
[Unit]
Description=Let a waiting drive take over when the media runs low, and add drive folders with files to the libraries (wapa-box)
After=jellyfin.service

[Service]
Type=oneshot
Nice=10
TimeoutStartSec=15min
ExecStart=/usr/lib/wapa-box/drives check
EOF
cat > /etc/systemd/system/wapa-box-drivecheck.timer <<EOF
[Unit]
Description=Check the drives' room, every 30 minutes (wapa-box)

[Timer]
OnBootSec=5min
OnUnitActiveSec=30min
RandomizedDelaySec=2min

[Install]
WantedBy=timers.target
EOF
install -D -m 755 -- "$SRC/bluetooth.sh" /usr/lib/wapa-box/bluetooth
install -D -m 755 -- "$SRC/wifi.sh" /usr/lib/wapa-box/wifi
cat > /etc/systemd/system/wapa-box-download.socket <<EOF
[Unit]
Description=Lets the server tools download a settings backup (through nginx, for admins with two-factor)

[Socket]
ListenStream=/run/wapa-box-download.sock
SocketUser=root
SocketGroup=$ngx_group
SocketMode=0660
Accept=yes
MaxConnections=4

[Install]
WantedBy=sockets.target
EOF
cat > /etc/systemd/system/wapa-box-download@.service <<EOF
[Unit]
Description=Send one settings backup to the server tools

[Service]
ExecStart=/usr/lib/wapa-box/system-trigger download
StandardInput=socket
StandardOutput=socket
StandardError=journal
RuntimeMaxSec=2h
EOF
# The daily settings backup: off until an admin turns it on (Backups tab).
cat > /etc/systemd/system/wapa-box-backup.service <<EOF
[Unit]
Description=Back up wapa-box's settings (the server tools' daily backup)

[Service]
Type=oneshot
Nice=10
IOSchedulingClass=idle
ExecStart=/usr/lib/wapa-box/backup run
TimeoutStartSec=2h
EOF
cat > /etc/systemd/system/wapa-box-backup.timer <<EOF
[Unit]
Description=Back up wapa-box's settings every night (turned on from the server tools)

[Timer]
OnCalendar=*-*-* 03:30
RandomizedDelaySec=20min
Persistent=true

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now wapa-box-download.socket
# Samba: smb.conf from samba.sh (unless it's someone's own), only the home network let in.
if $with_samba; then
  getent group media >/dev/null || groupadd --system media
  WAPA_HOME_NETS="$home_nets" /usr/lib/wapa-box/samba apply || warn "Couldn't write Samba's settings (see above)."
  systemctl enable smb.service
  systemctl restart smb.service || warn "Samba didn't start: journalctl -u smb"
  say "Samba shares on, for the home network only. Add share users in the server tools (Shares tab)."
elif [[ $samba_opt == no ]]; then
  systemctl disable --now smb.service 2>/dev/null || true
  say "Samba shares off (Samba stays installed)"
fi

# ---------- Sign-in service ----------

# Two-factor sign-in (auth/wapa-auth.py): nginx passes /auth/ to it, it lets Jellyfin check the
# password, and then checks the account's authenticator code itself. It also keeps each
# account's AniList link, and tells AniList about finished episodes. It runs as its own user,
# wapa-auth, which owns nothing but the secrets in /var/lib/wapa-box-auth (0700). nginx's user is a
# member of the wapa-auth group, so its workers can reach the socket (folder 0750, socket 0770 with
# UMask=0007), while the service itself stays out of nginx's group and away from the sockets above.
# (Handing the folder to nginx's group at start doesn't work: systemd puts RuntimeDirectory= back to
# wapa-auth:wapa-auth 0750 before every command it starts, ExecStart included.)
install -D -m 755 -- "$SRC/auth/wapa-auth.py" /usr/lib/wapa-box/auth
# The group can outlive the user: userdel keeps a user's own group while it has other members
# (nginx's user), so a reinstall after "userdel wapa-auth" finds the group already there.
if ! id -u wapa-auth >/dev/null 2>&1; then
  if getent group wapa-auth >/dev/null; then
    useradd --system --gid wapa-auth --no-create-home --home-dir /var/lib/wapa-box-auth --shell /usr/bin/nologin wapa-auth
  else
    useradd --system --user-group --no-create-home --home-dir /var/lib/wapa-box-auth --shell /usr/bin/nologin wapa-auth
  fi
fi
ngx_joined=false
if ! id -nG "${ngx_user:-http}" 2>/dev/null | tr ' ' '\n' | grep -qx wapa-auth; then
  if usermod -aG wapa-auth "${ngx_user:-http}"; then ngx_joined=true
  else warn "Couldn't add nginx's user (${ngx_user:-http}) to the wapa-auth group, so nobody can sign in with a password (wapa-box shows \"Could not reach the server\"). Run: usermod -aG wapa-auth ${ngx_user:-http}; systemctl restart nginx"
  fi
fi
# It looks up AniList's address itself. Without systemd-resolved (archinstall with NetworkManager,
# for example), that question goes straight to the name servers in /etc/resolv.conf, usually the
# router (192.168.1.1, or 10.0.2.3 in a VirtualBox VM), which the home-network block below would
# stop. So those addresses are let through, as they are at each install and update.
auth_dns=
if [[ -r /etc/resolv.conf ]]; then
  while read -r key ip _; do
    [[ $key == nameserver ]] || continue
    ip=${ip%%%*}
    if [[ $ip =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ || $ip =~ ^[0-9A-Fa-f:]+$ ]]; then auth_dns+=" $ip"; fi
  done < /etc/resolv.conf
fi
# Setup links set a new tester's password, which takes a Jellyfin key with admin rights: the one
# setup.sh's jellyfin step made (for automatic updates), copied so only the service's group can
# read it. Without it, the Accounts page says setup links aren't available.
auth_key=/etc/wapa-box-auth.key
if [[ -s /etc/wapa-box-jellyfin.key ]]; then
  install -m 640 -o root -g wapa-auth -- /etc/wapa-box-jellyfin.key "$auth_key"
else
  rm -f -- "$auth_key"
fi
# Sign-in refuses plain HTTP once HTTPS is on. Cast links (web/js/cast.js) send a TV to the HTTPS
# name: a Chromecast plays only from HTTPS with a real certificate, so without HTTPS there's none.
auth_https=0
cast_base=
if [[ $HTTPS == on ]]; then auth_https=1; cast_base=https://$HTTPS_NAME; fi
cat > /etc/systemd/system/wapa-box-auth.service <<EOF
[Unit]
Description=Sign-in for wapa-box, with two-factor codes (through nginx, on top of Jellyfin's passwords), and AniList links
After=jellyfin.service

[Service]
User=wapa-auth
Group=wapa-auth
Environment=WAPA_AUTH_SOCK=/run/wapa-box-auth/auth.sock
Environment=WAPA_AUTH_STATE=/var/lib/wapa-box-auth
Environment=WAPA_JF=$JF
Environment="WAPA_HOME_NETS=127.0.0.0/8 ::1/128 $home_nets"
Environment=WAPA_REQUIRE_HTTPS=$auth_https
Environment=WAPA_JF_KEY_FILE=$auth_key
Environment=WAPA_CAST_BASE=$cast_base
RuntimeDirectory=wapa-box-auth
RuntimeDirectoryMode=0750
StateDirectory=wapa-box-auth
StateDirectoryMode=0700
ExecStart=/usr/bin/python3 /usr/lib/wapa-box/auth
UMask=0007
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
CapabilityBoundingSet=
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
RestrictNamespaces=true
LockPersonality=true
# It talks to Jellyfin on this machine and, for accounts that linked AniList, to AniList
# (graphql.anilist.co, whose addresses change). Nothing else on the home network but the name
# servers that find AniList's address.
IPAddressDeny=10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10 fc00::/7 fe80::/10
IPAddressAllow=localhost$auth_dns

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
# A reinstall brings a new version of it; one that's running starts again with it.
systemctl try-restart wapa-box-auth.service 2>/dev/null || true

# ---------- Airing calendar and auto-download ----------

# The Airing page and auto-download of new episodes (airing.py, PLAN 2.9c and 2.9e). nginx passes
# /airing/ to it on a socket only nginx's workers can open, one process per request, as with the
# Downloads filter. It asks AniList for the week's schedule itself, so it may reach AniList and
# the name servers that find it, and nothing else on the home network (as the sign-in service).
# It runs as wapa-airing, who owns nothing but /var/lib/wapa-box/airing (0700). With downloads,
# the wapa-box-autograb timer runs it every 10 minutes to look on Nyaa for new episodes of the
# shows with auto-download on: through nginx's socket in /run/wapa-box-grab (the Nyaa page's
# search and cache), then to Transmission, which it may reach too, with Transmission's password
# when there is one (handed over by systemd, so the user never reads root's file).
install -D -m 755 -- "$SRC/airing.py" /usr/lib/wapa-box/airing
airing_user
cat > /etc/systemd/system/wapa-box-airing.socket <<EOF
[Unit]
Description=Lets nginx ask for the Airing page's schedule and auto-download rules (wapa-box)

[Socket]
ListenStream=/run/wapa-box-airing.sock
SocketUser=root
SocketGroup=$acc_group
SocketMode=0660
Accept=yes
MaxConnections=32
TriggerLimitIntervalSec=0

[Install]
WantedBy=sockets.target
EOF
# What both units share: the user, the state folder, and what they may not do.
airing_unit="User=wapa-airing
Group=wapa-airing
Environment=WAPA_AIRING_DIR=/var/lib/wapa-box/airing
StateDirectory=wapa-box/airing
StateDirectoryMode=0700
UMask=0077
NoNewPrivileges=true
CapabilityBoundingSet=
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
RestrictNamespaces=true
LockPersonality=true
IPAddressDeny=10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10 fc00::/7 fe80::/10"
cat > /etc/systemd/system/wapa-box-airing@.service <<EOF
[Unit]
Description=Answer one Airing page request (wapa-box)

[Service]
ExecStart=/usr/bin/python3 -I /usr/lib/wapa-box/airing
StandardInput=socket
StandardOutput=socket
StandardError=journal
RuntimeMaxSec=120
$airing_unit
# AniList (graphql.anilist.co, whose addresses change) and the name servers that find it.
IPAddressAllow=localhost$auth_dns
EOF
if [[ -n $TR_URL ]]; then
  # A Transmission elsewhere on the home network: its address is let through too.
  tr_host=${TR_URL#*://}
  tr_host=${tr_host%%/*}
  tr_host=${tr_host##*@}
  if [[ $tr_host == \[* ]]; then tr_host=${tr_host#[}; tr_host=${tr_host%%]*}; else tr_host=${tr_host%%:*}; fi
  grab_allow=
  if [[ $tr_host =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ || $tr_host =~ ^[0-9A-Fa-f]*:[0-9A-Fa-f:]*$ ]]; then
    grab_allow=" $tr_host"
  elif [[ -n $tr_host && $tr_host != localhost ]]; then
    for ip in $(getent ahosts "$tr_host" 2>/dev/null | cut -d' ' -f1 | sort -u); do grab_allow+=" $ip"; done
    if [[ -z $grab_allow ]]; then
      warn "Couldn't find $tr_host's address, so auto-download can't reach Transmission there yet. Run this again once it answers."
    fi
  fi
  grab_cred=
  if [[ -s $TR_SECRET ]]; then grab_cred="LoadCredential=tr.auth:$TR_SECRET"; fi
  cat > /etc/systemd/system/wapa-box-autograb.service <<EOF
[Unit]
Description=Look on Nyaa for new episodes of the shows with auto-download on, and send them to Transmission (wapa-box)
Wants=network-online.target
After=network-online.target nginx.service

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I /usr/lib/wapa-box/airing --grab
Environment=WAPA_GRAB_NYAA=unix:/run/wapa-box-grab/nyaa.sock
Environment=TR_RPC=$TR_RPC
$grab_cred
TimeoutStartSec=15min
Nice=10
$airing_unit
# AniList and its name servers, as above, and Transmission. Nyaa is asked through nginx.
IPAddressAllow=localhost$auth_dns$grab_allow
EOF
  cat > /etc/systemd/system/wapa-box-autograb.timer <<'EOF'
[Unit]
Description=Look for new episodes to auto-download, every 10 minutes (wapa-box)

[Timer]
OnBootSec=5min
OnUnitInactiveSec=10min
RandomizedDelaySec=1min

[Install]
WantedBy=timers.target
EOF
else
  systemctl disable --now wapa-box-autograb.timer 2>/dev/null || true
  rm -f -- /etc/systemd/system/wapa-box-autograb.service /etc/systemd/system/wapa-box-autograb.timer
fi
systemctl daemon-reload

# ---------- Game saves ----------

# Saves on the server, per account (saves.py, PLAN 2.10b), with games: the browser games' in-game
# saves and save states, and the TV's (PLAN 2.10c). nginx passes /games/saves/ to it with the
# account's id from access.sh, and the TV's launcher asks the same socket. Whoever can open the
# socket may say whose saves it wants, so only the wapa-saves group can: nginx's user, and wapa-tv
# once the TV screen is set up (the TV's setup adds it too; either order works). The service runs
# as its own user, wapa-saves, who owns nothing but /var/lib/wapa-box/saves (0700, so the group's
# members can't read the saves themselves). --without-games stops it; the saves stay.
if $with_games; then
  install -D -m 755 -- "$SRC/saves.py" /usr/lib/wapa-box/saves
  # The group may come first (from the TV's setup), or outlive the user (userdel keeps a group
  # that has other members).
  getent group wapa-saves >/dev/null || groupadd --system wapa-saves
  if ! id -u wapa-saves >/dev/null 2>&1; then
    useradd --system --gid wapa-saves --no-create-home --home-dir /var/lib/wapa-box/saves --shell /usr/bin/nologin wapa-saves
  fi
  for who in "${ngx_user:-http}" wapa-tv; do
    if ! id -u "$who" >/dev/null 2>&1 || id -nG "$who" | tr ' ' '\n' | grep -qx wapa-saves; then continue; fi
    if usermod -aG wapa-saves "$who"; then
      # nginx's workers pick up the group when nginx restarts (below); the TV at its next sign-in.
      if [[ $who != wapa-tv ]]; then ngx_joined=true; fi
    else
      warn "Couldn't add $who to the wapa-saves group, so it can't reach the game saves (games then save in each browser only). Run: usermod -aG wapa-saves $who"
    fi
  done
  cat > /etc/systemd/system/wapa-box-saves.socket <<'EOF'
[Unit]
Description=Lets nginx and the TV reach each account's game saves (wapa-box)

[Socket]
ListenStream=/run/wapa-box-saves.sock
SocketUser=root
SocketGroup=wapa-saves
SocketMode=0660
Accept=yes
MaxConnections=32
TriggerLimitIntervalSec=0

[Install]
WantedBy=sockets.target
EOF
  cat > /etc/systemd/system/wapa-box-saves@.service <<'EOF'
[Unit]
Description=Read or store one game save (wapa-box)

[Service]
ExecStart=/usr/bin/python3 -I /usr/lib/wapa-box/saves
StandardInput=socket
StandardOutput=socket
StandardError=journal
User=wapa-saves
Group=wapa-saves
Environment=WAPA_SAVES_DIR=/var/lib/wapa-box/saves
StateDirectory=wapa-box/saves
StateDirectoryMode=0700
UMask=0077
RuntimeMaxSec=60
NoNewPrivileges=true
CapabilityBoundingSet=
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
PrivateNetwork=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_UNIX
RestrictNamespaces=true
LockPersonality=true
EOF
else
  systemctl disable --now wapa-box-saves.socket 2>/dev/null || true
  rm -f -- /etc/systemd/system/wapa-box-saves.socket /etc/systemd/system/wapa-box-saves@.service /usr/lib/wapa-box/saves
fi
systemctl daemon-reload

# ---------- Firewall ----------

# With FIREWALL=on, wapa-box keeps a firewall of its own: an nftables table (inet wapa_box), apart
# from /etc/nftables.conf, so a ruleset someone already has stays as it is (a packet then has to
# pass both). Coming in, it lets through only:
#   - from the home network: wapa-box's port, SSH, mDNS, and Jellyseerr's and Shoko's own pages
#     (their setup still happens in a browser at home);
#   - from anywhere, once HTTPS is on: 443, and 80 for the redirect to it;
#   - answers to the server's own connections, DHCP, and ICMP (which IPv6 needs to work at all).
# Everything else is dropped: Jellyfin's port 8096, Transmission's 9091 and its peer port, Sonarr,
# Radarr, and Prowlarr. A mistake here can cut off SSH (the check below catches the usual one), but
# the server's own screen (or the VM's console) always works, and FIREWALL=off ./install.sh takes
# the table away again.
FW_RULES=/etc/wapa-box/firewall.nft
FW_UNIT=/etc/systemd/system/wapa-box-firewall.service

# Questions about addresses and subnets, IPv4 and IPv6, answered by python's ipaddress (python is
# here for the sign-in service). Prints yes or no, or nothing when it can't tell (not an address).
#   net_check inside ADDRESS "SUBNETS"      is the address in one of the subnets, or this machine itself?
#   net_check overlap "SUBNETS" "SUBNETS"   do the two lists share any addresses?
net_check() {
  python3 -c '
import ipaddress, sys
nets = lambda s: [ipaddress.ip_network(n, strict=False) for n in s.split()]
try:
    if sys.argv[1] == "inside":
        a = ipaddress.ip_address(sys.argv[2].split("%")[0])
        a = getattr(a, "ipv4_mapped", None) or a
        found = a.is_loopback or any(n.version == a.version and a in n for n in nets(sys.argv[3]))
    else:
        found = any(a.version == b.version and a.overlaps(b) for a in nets(sys.argv[2]) for b in nets(sys.argv[3]))
    print("yes" if found else "no")
except ValueError:
    pass
' "$@" 2>/dev/null || true
}

# The addresses SSH sessions come from, one per line: the session running this install when that
# can be told, otherwise every session it might be. sudo usually takes SSH_CONNECTION away, so
# after it come who's list (the terminal this runs in, then the sessions of the user who ran sudo)
# and the connections to port 22. Nothing when nobody is on SSH. WAPA_SSH_PEER says it outright,
# for the tests.
ssh_peers() {
  local found
  if [[ -v WAPA_SSH_PEER ]]; then printf '%s\n' "$WAPA_SSH_PEER"; return 0; fi
  found=${SSH_CONNECTION:-${SSH_CLIENT:-}}
  if [[ -n $found ]]; then printf '%s\n' "${found%% *}"; return 0; fi
  # who ends an SSH session's line with where it comes from: "alex pts/0 2026-12-02 10:00 (192.168.3.20)".
  local from='s/.*(\([0-9A-Fa-f:.]\{2,\}\)\(%[^)]*\)\{0,1\})[[:space:]]*$/\1/p'
  found=$(who -m 2>/dev/null | sed -n "$from" || true)
  if [[ -z $found ]]; then
    found=$(who 2>/dev/null | awk -v u="${SUDO_USER:-}" 'u == "" || $1 == u' | sed -n "$from" || true)
  fi
  if [[ -z $found ]]; then
    found=$(ss -Htn state established '( sport = :22 )' 2>/dev/null | awk '{print $4}' |
      sed -e 's/:[0-9]*$//' -e 's/^\[//' -e 's/\]$//' || true)
  fi
  if [[ -n $found ]]; then sort -u <<<"$found"; fi
}

# A HOME_NETS given by hand that has none of this machine's own networks in it is probably a
# mistake (a test range left in /etc/wapa-box.conf, an old router's range): nothing at home would
# count as at home. Said on every run, SSH or not.
if [[ -n $HOME_NETS ]]; then
  own_nets=$(home_subnets | sed -e 's|fe80::/10||' -e 's/  */ /g' -e 's/^ //' -e 's/ $//')
  if [[ -n $own_nets && $(net_check overlap "$HOME_NETS" "$own_nets") == no ]]; then
    warn "HOME_NETS ($HOME_NETS) has none of the networks this machine is on ($own_nets), so devices at home don't count as at home (admin pages, sign-in without two-factor, the firewall). If that isn't meant: sudo HOME_NETS=\"a.b.c.d/nn\" ./install.sh, or HOME_NETS= to work it out from this machine's networks on every run."
  fi
fi

# Don't lock out whoever is installing: with a wrong home network, turning the firewall on drops
# the SSH session this runs in, and only the server's own screen gets it back. So when an SSH
# session comes from an address the firewall wouldn't let in, the firewall stays off (and is saved
# as off), with the reason, and the rest of the install carries on. FIREWALL_FORCE=1 skips this.
if [[ $FIREWALL == on && ${FIREWALL_FORCE:-} != 1 ]]; then
  fw_outside=()
  while read -r peer; do
    if [[ -n $peer && $(net_check inside "$peer" "$home_nets") == no ]]; then fw_outside+=("$peer"); fi
  done < <(ssh_peers)
  if (( ${#fw_outside[@]} )); then
    warn "Leaving the firewall off: there's an SSH session from ${fw_outside[*]}, which isn't in the home network the firewall would let in (${home_nets:-none found}), so turning it on would cut that session off. If the home network is wrong, give the right one: sudo HOME_NETS=\"a.b.c.d/nn\" FIREWALL=on ./install.sh (HOME_NETS= works it out from this machine's networks). To turn the firewall on anyway: sudo FIREWALL=on FIREWALL_FORCE=1 ./install.sh"
    FIREWALL=off
    sed -i 's/^FIREWALL=.*/FIREWALL=off/' "$CONF"
  fi
fi

if [[ $FIREWALL == on ]]; then
  command -v nft >/dev/null || pacman -S --needed --noconfirm nftables
  fw4=() fw6=()
  for n in $home_nets; do if [[ $n == *:* ]]; then fw6+=("$n"); else fw4+=("$n"); fi; done
  home_tcp=("22" "$PORT")
  if [[ $SEERR_URL == http://127.0.0.1:* ]]; then home_tcp+=("${SEERR_URL##*:}"); fi
  if systemctl cat shoko-server.service >/dev/null 2>&1; then home_tcp+=("8111"); fi
  if [[ ${WITH_SAMBA:-no} == yes ]]; then home_tcp+=("445"); fi   # Samba's shares: from home only
  home_tcp_list=$(IFS=,; echo "${home_tcp[*]}")
  install -d -m 755 /etc/wapa-box
  {
    echo "# Written by wapa-box's install.sh; changes here are lost on the next run (FIREWALL=on)."
    echo "table inet wapa_box"
    echo "delete table inet wapa_box"
    echo "table inet wapa_box {"
    if (( ${#fw4[@]} )); then echo "    set home4 { type ipv4_addr; flags interval; elements = { $(IFS=,; echo "${fw4[*]}") } }"; fi
    if (( ${#fw6[@]} )); then echo "    set home6 { type ipv6_addr; flags interval; elements = { $(IFS=,; echo "${fw6[*]}") } }"; fi
    echo "    chain input {"
    echo "        type filter hook input priority filter; policy drop;"
    echo "        ct state established,related accept"
    echo "        ct state invalid drop"
    echo "        iif lo accept"
    echo "        ip protocol icmp accept"
    echo "        meta l4proto ipv6-icmp accept"
    echo "        udp dport { 68, 546 } accept"
    if (( ${#fw4[@]} )); then
      echo "        ip saddr @home4 udp dport 5353 accept"
      echo "        ip saddr @home4 tcp dport { $home_tcp_list } accept"
    fi
    if (( ${#fw6[@]} )); then
      echo "        ip6 saddr @home6 udp dport 5353 accept"
      echo "        ip6 saddr @home6 tcp dport { $home_tcp_list } accept"
    fi
    # The Minecraft server's port (--with-minecraft): from home, or from anywhere with friends
    # outside on (MC_OUTSIDE=on; forwarding it on the router is the owner's to do). Marked, so the
    # Minecraft tab can swap these lines (minecraft.sh outside) without a run of this.
    if [[ ${WITH_MINECRAFT:-no} == yes ]]; then
      if [[ ${MC_OUTSIDE:-off} == on ]]; then
        echo "        tcp dport 25565 accept comment \"wapa-box minecraft\""
      else
        if (( ${#fw4[@]} )); then echo "        ip saddr @home4 tcp dport 25565 accept comment \"wapa-box minecraft\""; fi
        if (( ${#fw6[@]} )); then echo "        ip6 saddr @home6 tcp dport 25565 accept comment \"wapa-box minecraft\""; fi
      fi
    fi
    if [[ $HTTPS == on ]]; then echo "        tcp dport { 80, 443 } accept"; fi
    echo "    }"
    echo "}"
  } > "$FW_RULES"
  nft -c -f "$FW_RULES" || die "nftables rejected wapa-box's firewall rules ($FW_RULES). FIREWALL=off ./install.sh leaves the firewall out."
  cat > "$FW_UNIT" <<EOF
[Unit]
Description=wapa-box's firewall (nftables table inet wapa_box)
Wants=network-pre.target
Before=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/nft -f $FW_RULES
ExecStop=-/usr/bin/nft delete table inet wapa_box

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable wapa-box-firewall.service
  systemctl restart wapa-box-firewall.service
  say "Firewall on: from home ${home_nets:-(no home network found)}, ports $home_tcp_list; from anywhere: $([[ $HTTPS == on ]] && echo '80, 443' || echo 'nothing')"
  if [[ ${WITH_MINECRAFT:-no} == yes && ${MC_OUTSIDE:-off} == on ]]; then
    say "Minecraft's port 25565 is open to everyone (friends outside). Forward it on your router to this server yourself; wapa-box never changes the router."
  elif [[ ${WITH_MINECRAFT:-no} == yes ]]; then
    say "Minecraft's port 25565 is open to the home network only (friends outside: off)."
  fi
elif [[ -e $FW_UNIT ]]; then
  systemctl disable --now wapa-box-firewall.service 2>/dev/null || true
  rm -f -- "$FW_UNIT" "$FW_RULES"
  systemctl daemon-reload
  say "Firewall off (wapa-box's table removed)"
fi

# ---------- Services ----------

services=(jellyfin.service nginx.service)
if $with_seerr; then services+=("$seerr_svc"); fi
if $with_shoko; then services+=(shoko-server.service); fi
if $with_tr; then services+=("$tr_unit" wapa-box-peers.timer); fi
if $with_arr; then services+=(sonarr.service radarr.service prowlarr.service); fi
if [[ -n $TR_URL ]]; then services+=(wapa-box-trfilter.socket wapa-box-autograb.timer); fi
if $with_games; then services+=(wapa-box-saves.socket); fi
services+=(wapa-box-updates.timer wapa-box-autoupdate.timer wapa-box-trigger.socket wapa-box-access.socket wapa-box-auth.service)
services+=(wapa-box-airing.socket)
services+=(wapa-box-diskhealth.timer wapa-box-drivecheck.timer)
# The importer, with downloads and Sonarr or Radarr. It looks at what's installed rather than
# this run's options, since an update runs install.sh with fewer of them.
if [[ -n $TR_URL ]] && { systemctl cat sonarr.service >/dev/null 2>&1 || systemctl cat radarr.service >/dev/null 2>&1; }; then
  services+=(wapa-box-autoimport.timer)
else
  systemctl disable --now wapa-box-autoimport.timer 2>/dev/null || true
fi
# The request watchdog, with a Jellyseerr set up on this machine (its settings file holds the API
# key) and Sonarr or Radarr. Like the importer, it looks at what's installed.
if [[ -n $SEERR_URL ]] && { [[ -e /var/lib/seerr/settings.json ]] || [[ -e /var/lib/jellyseerr/settings.json ]]; } &&
   { systemctl cat sonarr.service >/dev/null 2>&1 || systemctl cat radarr.service >/dev/null 2>&1; }; then
  services+=(wapa-box-reqwatch.timer)
else
  systemctl disable --now wapa-box-reqwatch.timer 2>/dev/null || true
fi
# Dynamic DNS, when everything it needs is there. DDNS=on stays saved either way, so it starts
# by itself on the run that turns HTTPS on.
ddns_runs=false
if [[ $DDNS == on && $HTTPS == on && -e $CF_INI ]]; then
  services+=(wapa-box-ddns.timer)
  ddns_runs=true
else
  systemctl disable --now wapa-box-ddns.timer 2>/dev/null || true
  if [[ $DDNS == on && $HTTPS != on ]]; then
    warn "DDNS is on, but HTTPS isn't, so there's no name to keep up to date yet. It starts once HTTPS is on (./setup.sh https)."
  elif [[ $DDNS == on ]]; then
    warn "DDNS is on, but Cloudflare's token isn't there ($CF_INI). ./setup.sh https asks for it; then run this again."
  fi
fi
# --without-shoko, --without-arr, and --without-recyclarr switch those off; they stay installed.
off=()
if [[ $shoko_opt == no ]]; then off+=(shoko-server.service); fi
if [[ $arr_opt == no ]]; then off+=(sonarr.service radarr.service prowlarr.service); fi
if [[ $recyclarr_opt == no ]]; then off+=(recyclarr.timer); fi
if (( ${#off[@]} )); then
  say "Switching off ${off[*]} (still installed)"
  systemctl disable --now "${off[@]}" 2>/dev/null || true
fi
say "Starting ${services[*]}"
systemctl enable --now "${services[@]}"
# The VPN for downloads. Transmission (just started) already brought its namespace up; a tunnel
# that doesn't come up only stops downloads, not the rest, and the watcher keeps trying. It runs
# the vpn.py just installed, and picks up the port and its notes again.
if $with_vpn; then
  vpn_run=(wapa-box-vpn-netns.service wapa-box-vpn-rpc.socket wapa-box-vpn.service wapa-box-vpn-watch.service)
  say "Starting the VPN for downloads: ${vpn_run[*]}"
  systemctl enable "${vpn_run[@]}"
  systemctl start "${vpn_run[@]}" ||
    warn "The VPN tunnel didn't start, so Transmission can't reach anyone until it does (the watcher tries again). See: systemctl status wapa-box-vpn; journalctl -u wapa-box-vpn -u wapa-box-vpn-watch"
  systemctl try-restart wapa-box-vpn-watch.service || true
fi
# A worker only picks up a new group when it starts, so nginx restarts the time its user joins wapa-auth.
if $ngx_joined; then systemctl restart nginx.service; else systemctl reload nginx.service; fi
# A first update report now, in the background, rather than tomorrow.
systemctl start --no-block wapa-box-updates.service
# And a first look at the name's address, rather than in five minutes.
if $ddns_runs; then systemctl start --no-block wapa-box-ddns.service; fi

# ---------- Hardware transcoding ----------

# gpu.sh lets the jellyfin user use the graphics cards and tests what works, now and at every
# boot (a kernel or driver update can change it). setup.sh's gpu step, or the System page, then
# tells Jellyfin to use it.
install -D -m 755 -- "$SRC/gpu.sh" /usr/lib/wapa-box/gpu
cat > /etc/systemd/system/wapa-box-gpu.service <<EOF
[Unit]
Description=Test the graphics cards for Jellyfin's hardware transcoding (wapa-box)
After=jellyfin.service

[Service]
Type=oneshot
Nice=10
ExecStart=/usr/lib/wapa-box/gpu probe

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable wapa-box-gpu.service
say "Testing the graphics cards for hardware transcoding"
/usr/lib/wapa-box/gpu setup | sed 's/^/   /' || warn "The graphics card test didn't finish; run sudo /usr/lib/wapa-box/gpu setup to try again."

# ---------- TV screen (kiosk) ----------

# greetd becomes the display manager. At boot it signs in the wapa-tv user, who has no password
# and no sudo, and runs kiosk.sh: wapa-box full-screen in Chromium, in cage. Closing it leaves
# greetd's text login. Nothing changes until the next boot, so a desktop in use isn't cut off.
GREETD_CONF=/etc/greetd/config.toml
current_dm() { basename "$(readlink -f /etc/systemd/system/display-manager.service 2>/dev/null)" .service; }
if [[ $KIOSK == on ]]; then
  say "Setting up the TV screen (it starts at the next boot)"
  install -D -m 755 -- "$SRC/kiosk.sh" /usr/lib/wapa-box/kiosk
  if ! id -u wapa-tv >/dev/null 2>&1; then
    useradd --system --create-home --home-dir /var/lib/wapa-tv --shell /bin/bash wapa-tv
  fi
  for g in video render audio input; do
    if getent group "$g" >/dev/null; then usermod -aG "$g" wapa-tv; fi
  done
  id -u greeter >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/bin/nologin greeter
  # Remember the display manager this replaces (greetd itself, if it ran your own setup), and
  # greetd's own config, to put them back with --without-kiosk.
  ours=false
  if grep -q "wapa-box's TV screen" "$GREETD_CONF" 2>/dev/null; then ours=true; fi
  dm=$(current_dm)
  if [[ -n $dm && ! -e /var/lib/wapa-box/kiosk-previous-dm ]] && ! { [[ $dm == greetd ]] && $ours; }; then
    echo "$dm" > /var/lib/wapa-box/kiosk-previous-dm
  fi
  if [[ -e $GREETD_CONF && ! -e $GREETD_CONF.wapa-box.bak ]] && ! $ours; then
    cp -- "$GREETD_CONF" "$GREETD_CONF.wapa-box.bak"
  fi
  install -d -m 755 /etc/greetd
  cat > "$GREETD_CONF" <<EOF
# wapa-box's TV screen (install.sh --with-kiosk). An earlier config is kept as config.toml.wapa-box.bak.
[terminal]
vt = 1

# At boot: wapa-box full-screen, signed in as wapa-tv.
[initial_session]
command = "/usr/lib/wapa-box/kiosk"
user = "wapa-tv"

# When the TV screen closes: a text login, for maintenance.
[default_session]
command = "agreety --cmd /bin/bash"
user = "greeter"
EOF
  # Chromium on the TV opens wapa-box and nothing else: no other sites, downloads, or tools.
  install -d -m 755 "$(dirname "$POLICY")"
  cat > "$POLICY" <<'EOF'
{
  "URLBlocklist": ["*"],
  "URLAllowlist": ["127.0.0.1", "localhost"],
  "DownloadRestrictions": 3,
  "DeveloperToolsAvailability": 2,
  "PasswordManagerEnabled": false,
  "TranslateEnabled": false,
  "BrowserSignin": 0,
  "MetricsReportingEnabled": false,
  "AutoplayAllowed": true
}
EOF
  # Sound for the TV session: PipeWire, started for each user who signs in.
  systemctl --global enable pipewire.socket pipewire-pulse.socket wireplumber.service >/dev/null 2>&1 || true
  # greetd takes over as the display manager.
  if [[ -n $dm && $dm != greetd ]]; then systemctl disable "$dm.service" >/dev/null 2>&1 || true; fi
  systemctl enable greetd.service
  systemctl set-default graphical.target >/dev/null
elif [[ -e /usr/lib/wapa-box/kiosk ]]; then
  say "Turning the TV screen off (from the next boot)"
  systemctl disable greetd.service >/dev/null 2>&1 || true
  if [[ -e $GREETD_CONF.wapa-box.bak ]]; then mv -f -- "$GREETD_CONF.wapa-box.bak" "$GREETD_CONF"; fi
  rm -f -- "$POLICY" /usr/lib/wapa-box/kiosk
  if [[ -s /var/lib/wapa-box/kiosk-previous-dm ]]; then
    systemctl enable "$(cat /var/lib/wapa-box/kiosk-previous-dm).service" && rm -f /var/lib/wapa-box/kiosk-previous-dm
  else
    systemctl set-default multi-user.target >/dev/null
  fi
  say "The wapa-tv user stays, with the TV's browser profile in /var/lib/wapa-tv (userdel -r wapa-tv removes both)."
fi

# ---------- Play on TV (RetroArch) ----------

# With the TV screen and games both on, games can play on the TV itself: tv-launch.py runs in the
# TV screen's session (kiosk.sh starts it inside cage, before the browser) and starts RetroArch
# there, and nginx passes /tv/ to it, from home only. wapa-tv can't make a socket in /run, so it
# gets a folder there, /run/wapa-box-tv: wapa-tv's, and nginx's group may go in (the setgid bit
# gives the socket that group too). wapa-tv joins wapa-saves for the saves service's socket, so
# in-game saves follow each account between the browser and the TV. RetroArch's settings for the
# TV, rewritten on every run, are root's (in /etc/wapa-box, not wapa-tv's home: root writing into a
# folder wapa-tv owns could be pointed at any file with a link). Nothing changes on the TV until
# the TV screen starts again.
TV_CFG=/etc/wapa-box/retroarch.cfg
if $with_tv; then
  say "Setting up Play on TV (RetroArch on the TV screen)"
  install -D -m 755 -- "$SRC/tv-launch.py" /usr/lib/wapa-box/tv-launch
  cat > /etc/tmpfiles.d/wapa-box-tv.conf <<EOF
# wapa-box's Play on TV: the folder for the game launcher's socket (install.sh writes this).
d /run/wapa-box-tv 2750 wapa-tv $ngx_group -
EOF
  systemd-tmpfiles --create /etc/tmpfiles.d/wapa-box-tv.conf
  # The saves service makes this group too: whichever runs first makes it, and the other finds it.
  getent group wapa-saves >/dev/null || groupadd --system wapa-saves
  usermod -aG wapa-saves wapa-tv
  install -d -m 755 "${TV_CFG%/*}"
  {
    cat <<'EOF'
# RetroArch on wapa-box's TV screen (Play on TV). install.sh writes this on every run, so a change
# here doesn't last. RetroArch's menu keeps core options and overrides in wapa-tv's home instead
# (~/.config/retroarch). tv-launch.py adds each game's own folders after this: saves and save states
# per account, and the BIOS folder.
config_save_on_exit = "false"
libretro_directory = "/usr/lib/libretro"
libretro_info_path = "/usr/share/libretro/info"
rgui_config_directory = "~/.config/retroarch/config"
input_remapping_directory = "~/.config/retroarch/config/remaps"
playlist_directory = "~/.config/retroarch/playlists"
screenshot_directory = "~/.config/retroarch/screenshots"
# OpenGL works on any graphics chip, and without one (as in the test VM); the PlayStation core
# draws with it too.
video_driver = "gl"
video_fullscreen = "true"
video_windowed_fullscreen = "true"
video_vsync = "true"
video_shader_enable = "false"
# Through pipewire-pulse, which the TV screen already runs for the browser.
audio_driver = "pulse"
audio_enable = "true"
pause_nonactive = "false"
# In-game saves are written every minute as well as on quitting, so a power cut loses little; they
# go to the saves service when the game ends. Save states only when asked for.
autosave_interval = "60"
savestate_auto_save = "false"
savestate_auto_load = "false"
# No first-run prompts, downloads or updaters. RGUI draws the menu without picture files (Ozone and
# XMB want the retroarch-assets packages, and would point at the online updater, which is off).
menu_driver = "rgui"
menu_show_online_updater = "false"
menu_show_core_updater = "false"
network_on_demand_thumbnails = "false"
check_firmware_before_loading = "false"
history_list_enable = "false"
# Quitting: Select+Start on a pad (Select is the hotkey button: held, the button pressed with it
# is a command), Esc on a keyboard, or Stop on the Games page. Select and the top face button open
# RetroArch's menu (F1 on a keyboard); Select+R1 saves a state, Select+L1 loads it.
quit_press_twice = "false"
input_enable_hotkey = "nul"
input_enable_hotkey_btn = "4"
# The pad's hotkey button holds back the pad's commands only, so Esc and F1 work on their own. A
# quick press of Select still reaches the game: RetroArch waits a few frames
# (input_hotkey_block_delay) before holding the game's buttons back.
input_hotkey_device_merge = "false"
input_exit_emulator = "escape"
input_exit_emulator_btn = "6"
input_menu_toggle = "f1"
input_menu_toggle_btn = "3"
input_menu_toggle_gamepad_combo = "0"
input_save_state_btn = "10"
input_load_state_btn = "9"
# Pads: Arch has no package of RetroArch's own pad profiles, so pads go through SDL's list of game
# controllers (Xbox, PlayStation, Switch, 8BitDo and many more), which gives them all one layout,
# bound below for four players. SDL's numbers: buttons 0 A (bottom), 1 B (right), 2 X (left), 3 Y
# (top), 4 Back or Select, 6 Start, 7 and 8 the sticks pressed in, 9 and 10 the shoulder buttons,
# 11 to 14 the d-pad (up, down, left, right); axes 0 and 1 the left stick, 2 and 3 the right one,
# 4 and 5 the triggers. RetroArch names buttons as on a Super Nintendo pad: its B is the bottom one.
input_joypad_driver = "sdl2"
input_autodetect_enable = "true"
EOF
    for p in 1 2 3 4; do
      while read -r key value; do printf 'input_player%s_%s = "%s"\n' "$p" "$key" "$value"; done <<'EOF'
b_btn 0
a_btn 1
y_btn 2
x_btn 3
select_btn 4
start_btn 6
l3_btn 7
r3_btn 8
l_btn 9
r_btn 10
up_btn 11
down_btn 12
left_btn 13
right_btn 14
l2_axis +4
r2_axis +5
l_x_plus_axis +0
l_x_minus_axis -0
l_y_plus_axis +1
l_y_minus_axis -1
r_x_plus_axis +2
r_x_minus_axis -2
r_y_plus_axis +3
r_y_minus_axis -3
EOF
    done
  } > "$TV_CFG.new"
  chmod 644 "$TV_CFG.new"
  mv -f -- "$TV_CFG.new" "$TV_CFG"
  # A new group counts from wapa-tv's next sign-in, which restarting greetd (or a reboot) brings.
  say "Play on TV starts with the TV screen at the next boot (or now: sudo systemctl restart greetd)."
elif [[ -e /usr/lib/wapa-box/tv-launch ]]; then
  say "Turning Play on TV off (it needs the TV screen and games both on)"
  rm -f -- /usr/lib/wapa-box/tv-launch /etc/tmpfiles.d/wapa-box-tv.conf "$TV_CFG"
  rm -rf -- /run/wapa-box-tv
  gpasswd -d wapa-tv wapa-saves >/dev/null 2>&1 || true
  say "The TV's saves and save states stay in /var/lib/wapa-tv/games. RetroArch stays installed (pacman -Rns ${TV_PACKAGES[*]} removes it)."
fi

# ---------- Jellyfin's Shoko plugin ----------

# Adds the Shoko team's plugin repository to Jellyfin and installs the plugin, through Jellyfin's
# API as an administrator: JELLYFIN_API_KEY, or a sign-in typed at the prompt. On failure, sets
# shokofin_why and returns 1, and the instructions at the end say how to add it by hand.
shokofin_why=
shokofin() {
  local auth='MediaBrowser Client="wapa-box installer", Device="install.sh", DeviceId="wapa-box-installer", Version="1"'
  local info='' token user pw repos h installed
  local has="any(.[]; (.Id | gsub(\"-\"; \"\") | ascii_downcase) == \"${SHOKOFIN_GUID//-/}\")"
  for _ in {1..30}; do
    info=$(curl -fsS "$JF/System/Info/Public" 2>/dev/null) && break
    sleep 2
  done
  [[ -n $info ]] || { shokofin_why="Jellyfin didn't answer on $JF"; return 1; }
  [[ $(jq -r .StartupWizardCompleted <<<"$info") == true ]] ||
    { shokofin_why="Jellyfin's setup wizard isn't finished yet"; return 1; }

  if [[ -n ${JELLYFIN_API_KEY:-} ]]; then
    token=$JELLYFIN_API_KEY
  elif [[ -t 0 ]]; then
    read -rp "Jellyfin admin user, to add the Shoko plugin (Enter to skip): " user
    [[ -n $user ]] || { shokofin_why="skipped"; return 1; }
    read -rsp "Password for $user: " pw
    echo
    # The sign-in goes to jq through its environment, which other users can't read.
    token=$(JF_USER=$user JF_PW=$pw jq -n '{Username: env.JF_USER, Pw: env.JF_PW}' |
      curl -fsS -H "Authorization: $auth" -H 'Content-Type: application/json' --data-binary @- "$JF/Users/AuthenticateByName" |
      jq -r '.AccessToken // empty') || token=
    [[ -n $token ]] || { shokofin_why="Jellyfin didn't accept that sign-in"; return 1; }
  else
    shokofin_why="there was no JELLYFIN_API_KEY and no terminal to ask for a sign-in"
    return 1
  fi
  # curl reads the header from a file, so the token stays out of the process list.
  printf 'Authorization: %s, Token="%s"\n' "$auth" "$token" > "$shoko_tmp/auth"
  h=(-H "@$shoko_tmp/auth")

  installed=$(curl -fsS "${h[@]}" "$JF/Plugins") ||
    { shokofin_why="Jellyfin refused the request (is that user an administrator?)"; return 1; }
  if jq -e "$has" <<<"$installed" >/dev/null; then
    say "Jellyfin's Shoko plugin is already installed"
    return 0
  fi
  repos=$(curl -fsS "${h[@]}" "$JF/Repositories") || { shokofin_why="Jellyfin wouldn't list its plugin repositories"; return 1; }
  if ! jq -e --arg u "$SHOKOFIN_REPO" 'any(.[]; .Url == $u)' <<<"$repos" >/dev/null; then
    say "Adding the Shoko plugin repository to Jellyfin"
    jq --arg u "$SHOKOFIN_REPO" '. + [{Name: "Shokofin", Url: $u, Enabled: true}]' <<<"$repos" |
      curl -fsS "${h[@]}" -H 'Content-Type: application/json' --data-binary @- "$JF/Repositories" >/dev/null ||
      { shokofin_why="Jellyfin wouldn't add the plugin repository"; return 1; }
  fi
  say "Installing Jellyfin's Shoko plugin"
  curl -fsS "${h[@]}" -d '' "$JF/Packages/Installed/Shoko?assemblyGuid=$SHOKOFIN_GUID&repositoryUrl=$(jq -rn --arg u "$SHOKOFIN_REPO" '$u | @uri')" >/dev/null ||
    { shokofin_why="Jellyfin couldn't install it (the plugin may not support this Jellyfin version yet)"; return 1; }
  # Jellyfin downloads the plugin in the background, then loads it on the next start.
  for _ in {1..45}; do
    curl -fsS "${h[@]}" "$JF/Plugins" 2>/dev/null | jq -e "$has" >/dev/null && break
    sleep 2
  done
  say "Restarting Jellyfin to load the plugin"
  systemctl restart jellyfin.service
}
# setup.sh (WAPA_WIZARD) adds plugins and explains the next steps itself. Only when --with-shoko
# asked: a remembered Shoko had its plugin added back then, so nobody is asked to sign in again.
if [[ $shoko_opt == yes && -z ${WAPA_WIZARD:-} ]]; then
  shokofin || warn "Didn't add Jellyfin's Shoko plugin: $shokofin_why."
fi
# ---------- Sonarr and Radarr tell Jellyfin about imports ----------

# Sonarr's and Radarr's "Emby / Jellyfin" connection: after an import, upgrade, rename or delete
# they ask Jellyfin to look at that folder at once. It's the quick way; Jellyfin watching its
# folders (the next step) catches everything else, so this needs no scan of its own. Added once,
# when Jellyfin's key (setup.sh writes it) and the app's key are there. Sonarr 4 and Radarr 5 sign
# in to Jellyfin with the older X-MediaBrowser-Token header, so it needs Jellyfin's legacy
# authorization, which setup.sh keeps on (jf_legacy_auth).
# Returns 0 only when it added the connection.
jf_notify() {
  local who=$1 cfg=/var/lib/$1/config.xml key port base url have schema
  [[ -r $cfg ]] || return 1
  key=$(sed -n 's|.*<ApiKey>\([^<]*\)</ApiKey>.*|\1|p' "$cfg" | head -n 1)
  port=$(sed -n 's|.*<Port>\([0-9]*\)</Port>.*|\1|p' "$cfg" | head -n 1)
  base=$(sed -n 's|.*<UrlBase>\([^<]*\)</UrlBase>.*|\1|p' "$cfg" | head -n 1)
  [[ -n $key ]] || return 1
  url="http://127.0.0.1:${port:-$2}${base%/}/api/v3"
  # The keys go to curl and jq in a private file and the environment, not on their command lines.
  printf 'X-Api-Key: %s\n' "$key" > "$jfn_tmp/$who"
  have=$(curl -fsS --max-time 10 -H "@$jfn_tmp/$who" "$url/notification" 2>/dev/null) || return 1
  if jq -e 'any(.[]; .implementation == "MediaBrowser")' <<<"$have" >/dev/null 2>&1; then return 1; fi
  schema=$(curl -fsS --max-time 10 -H "@$jfn_tmp/$who" "$url/notification/schema" 2>/dev/null |
    jq 'first(.[] | select(.implementation == "MediaBrowser")) // empty' 2>/dev/null) || schema=''
  if [[ -z $schema ]]; then warn "${who^} didn't offer its Emby / Jellyfin connection, so Jellyfin finds its imports only at its next scan."; return 1; fi
  if JF_K=$jf_key jq --argjson port "${JF##*:}" '
       .name = "Jellyfin" | .enable = true |
       reduce (keys_unsorted[] | select(test("^on(Download|Upgrade|ImportComplete|Rename|SeriesDelete|EpisodeFileDelete|EpisodeFileDeleteForUpgrade|MovieDelete|MovieFileDelete|MovieFileDeleteForUpgrade)$"))) as $k
         (.; ("supports" + ($k[0:1] | ascii_upcase) + $k[1:]) as $s | .[$k] = (if has($s) then .[$s] == true else true end)) |
       .fields |= map(
         if .name == "host" then .value = "127.0.0.1"
         elif .name == "port" then .value = $port
         elif .name == "useSsl" then .value = false
         elif .name == "apiKey" then .value = env.JF_K
         elif .name == "notify" then .value = false
         elif .name == "updateLibrary" then .value = true
         else . end)' <<<"$schema" |
     curl -fsS --max-time 30 -X POST -H "@$jfn_tmp/$who" -H 'Content-Type: application/json' --data-binary @- "$url/notification" >/dev/null 2>&1; then
    say "${who^} now tells Jellyfin about what it imports"
    return 0
  fi
  warn "${who^} wouldn't add its Jellyfin connection; add it under Settings → Connect → Emby / Jellyfin."
  return 1
}
if [[ -s /etc/wapa-box-jellyfin.key ]] && arr_there; then
  jf_key=$(tr -d '[:space:]' < /etc/wapa-box-jellyfin.key)
  if [[ $jf_key =~ ^[0-9a-f]{32}$ ]]; then
    jfn_tmp=$(mktemp -d)
    # Sonarr and Radarr check the connection with Jellyfin, which may still be (re)starting.
    for _ in {1..30}; do curl -fsS --max-time 5 "$JF/System/Info/Public" >/dev/null 2>&1 && break; sleep 2; done
    for s in sonarr:8989 radarr:7878; do jf_notify "${s%%:*}" "${s#*:}" || true; done
    rm -rf -- "$jfn_tmp"
  fi
  unset jf_key
fi

# ---------- New files show up by themselves ----------

# Jellyfin watches a library's folders only when the library says so (EnableRealtimeMonitor), and a
# library added through its API, as setup.sh did before, doesn't: whatever Sonarr, Radarr, the file
# manager or a share put there waited for Jellyfin's next scheduled scan. This turns it on for every
# library, and the run that does has Jellyfin scan them all once, for what came before.
#
# Shoko only reads anime folders (setup.sh's default), but a folder added in Shoko's own page may be
# a "drop source", one Shoko moves files out of. Shoko opens each new file there for writing first,
# can't, and gives up on it after a minute, so the file is never matched on AniDB. A drop source
# Shoko can't write to can't work anyway, so it becomes a plain watched folder (a drop destination
# stays one), and Shoko looks through it again for what it gave up on. A folder Shoko may write to
# (setup.sh asks) is left as it is.
#
# Both need Jellyfin's key (setup.sh writes it); Shoko's key comes from Jellyfin's Shoko plugin.
# Without them this waits for a later run.
jf_api() {
  local m=$1 p=$2
  shift 2
  curl -fsS --max-time 30 -X "$m" -H "@$watch_tmp/jellyfin" -H 'Content-Type: application/json' "$@" "$JF$p"
}
if [[ -s /etc/wapa-box-jellyfin.key ]]; then
  watch_tmp=$(mktemp -d)
  jf_key=$(tr -d '[:space:]' < /etc/wapa-box-jellyfin.key)
  if [[ $jf_key =~ ^[0-9a-f]{32}$ ]]; then
    # Keys go to curl in private files, not on its command line.
    printf 'Authorization: MediaBrowser Client="wapa-box installer", Device="install.sh", DeviceId="wapa-box-installer", Version="1", Token="%s"\n' \
      "$jf_key" > "$watch_tmp/jellyfin"
    # Jellyfin may still be starting (or restarting for the Shoko plugin).
    for _ in {1..30}; do curl -fsS --max-time 5 "$JF/System/Info/Public" >/dev/null 2>&1 && break; sleep 2; done
    watched=0
    if libs=$(jf_api GET /Library/VirtualFolders 2>/dev/null); then
      while IFS=$'\t' read -r name body; do
        if jf_api POST /Library/VirtualFolders/LibraryOptions --data-binary "$body" >/dev/null 2>&1; then
          watched=$((watched + 1))
        else
          warn "Jellyfin wouldn't watch $name's folders; turn on \"Real time monitoring\" in that library's settings."
        fi
      done < <(jq -r '.[] | select(.ItemId != null and .LibraryOptions.EnableRealtimeMonitor != true) |
        [.Name, ({Id: .ItemId, LibraryOptions: (.LibraryOptions // {} | .EnableRealtimeMonitor = true)} | tojson)] | @tsv' <<<"$libs" 2>/dev/null)
    fi
    if (( watched )); then
      say "Jellyfin now watches its libraries' folders, so new files show up by themselves"
      if jf_api POST /Library/Refresh >/dev/null 2>&1; then say "Jellyfin is scanning its libraries once, for what was added before"; fi
    fi
    # The player's timeline shows a picture of where the pointer is (Jellyfin's trickplay images).
    # Jellyfin makes them only for libraries that ask, in its nightly "Generate Trickplay Images"
    # task, at low priority. Turned on once (the marker), so a library switched off in Jellyfin's
    # dashboard stays off; setup.sh asks for them on libraries it adds.
    tp_mark=/var/lib/wapa-box/jf-trickplay
    if [[ ! -e $tp_mark ]] && libs=$(jf_api GET /Library/VirtualFolders 2>/dev/null) &&
      [[ $(jq '[.[] | select(.ItemId != null)] | length' <<<"$libs" 2>/dev/null) =~ ^[1-9] ]]; then
      tp_ok=1
      tp_n=0
      while IFS=$'\t' read -r name body; do
        if jf_api POST /Library/VirtualFolders/LibraryOptions --data-binary "$body" >/dev/null 2>&1; then
          tp_n=$((tp_n + 1))
        else
          tp_ok=0
          warn "Jellyfin wouldn't make timeline pictures for $name; turn on \"Enable trickplay image extraction\" in that library's settings."
        fi
      done < <(jq -r '.[] | select(.ItemId != null and .LibraryOptions.EnableTrickplayImageExtraction != true) |
        [.Name, ({Id: .ItemId, LibraryOptions: (.LibraryOptions // {} | .EnableTrickplayImageExtraction = true)} | tojson)] | @tsv' <<<"$libs" 2>/dev/null)
      if (( tp_n )); then say "Jellyfin will make the player's timeline pictures overnight"; fi
      if (( tp_ok )); then mkdir -p "${tp_mark%/*}" && touch "$tp_mark"; fi
    fi
    if shoko_there && cfg=$(jf_api GET "/Plugins/$SHOKOFIN_GUID/Configuration" 2>/dev/null); then
      shoko_url=$(jq -r '.Url // empty' <<<"$cfg" 2>/dev/null)
      shoko_url=${shoko_url%/}
      shoko_url=${shoko_url:-http://127.0.0.1:8111}
      shoko_key=$(jq -r '.ApiKey // empty' <<<"$cfg" 2>/dev/null)
      printf 'apikey: %s\n' "$shoko_key" > "$watch_tmp/shoko"
      if [[ -z $shoko_key ]]; then
        warn "Jellyfin's Shoko plugin isn't signed in to Shoko, so anime gets no Shoko details and Shoko's folders weren't checked. ./setup.sh shoko signs it in."
      elif folders=$(curl -fsS --max-time 15 -H "@$watch_tmp/shoko" "$shoko_url/api/v3/ManagedFolder" 2>/dev/null); then
        while IFS=$'\t' read -r id new path; do
          [[ $id =~ ^[0-9]+$ && -d $path ]] || continue
          if runuser -u shoko -- test -w "$path" 2>/dev/null; then continue; fi
          if printf '[{"op": "replace", "path": "/DropFolderType", "value": %s}]\n' "$new" |
             curl -fsS --max-time 15 -X PATCH -H "@$watch_tmp/shoko" -H 'Content-Type: application/json-patch+json' \
               --data-binary @- "$shoko_url/api/v3/ManagedFolder/$id" >/dev/null 2>&1; then
            say "Shoko only reads $path now (it was a drop source Shoko can't write to), and looks through it again"
            curl -fsS --max-time 15 -H "@$watch_tmp/shoko" "$shoko_url/api/v3/ManagedFolder/$id/Scan?onlyNewFiles=true" >/dev/null 2>&1 || true
          else
            warn "Shoko wouldn't stop treating $path as a drop source, so it can't read new files there. In Shoko's settings, set that folder's drop type to None."
          fi
        done < <(jq -r '.[] | (.DropFolderType | tostring) as $t | select($t == "Source" or $t == "Both" or $t == "1" or $t == "3") |
          [.ID, ({"Source": "\"None\"", "Both": "\"Destination\"", "1": "0", "3": "2"}[$t]), .Path] | @tsv' <<<"$folders" 2>/dev/null)
      fi
    fi
  fi
  rm -rf -- "$watch_tmp"
  unset jf_key shoko_key
fi

# ---------- Jellyseerr's anime seasons ----------

# Jellyseerr lists a show's seasons from TMDb, which often has an anime as one long season (The
# Apothecary Diaries: one "Season 1" of 60 episodes), while Sonarr numbers seasons the way TheTVDB
# does (three of 24). A request for TMDb's "Season 1" then reaches Sonarr as TheTVDB's season 1,
# and the later seasons can never be asked for. Jellyseerr can take anime seasons from TheTVDB
# instead (its own key; nothing to sign up for), so this switches that on, once: the marker file
# keeps a later choice in Jellyseerr's settings (Settings → Metadata) as it is.
seerr_marker=/var/lib/wapa-box/seerr-anime-tvdb
if [[ -n $seerr_key && ! -e $seerr_marker ]]; then
  seerr_tmp=$(mktemp -d)
  printf 'X-Api-Key: %s\n' "$seerr_key" > "$seerr_tmp/key"
  for _ in {1..30}; do curl -fsS --max-time 5 "$SEERR_URL/api/v1/status" >/dev/null 2>&1 && break; sleep 2; done
  if meta=$(curl -fsS --max-time 15 -H "@$seerr_tmp/key" "$SEERR_URL/api/v1/settings/metadatas" 2>/dev/null) &&
     jq -e 'has("anime")' <<<"$meta" >/dev/null 2>&1; then
    if [[ $(jq -r .anime <<<"$meta") == tvdb ]]; then
      touch "$seerr_marker"
    elif jq -c '{tv: (.tv // "tmdb"), anime: "tvdb"}' <<<"$meta" |
         curl -fsS --max-time 60 -X PUT -H "@$seerr_tmp/key" -H 'Content-Type: application/json' \
           --data-binary @- "$SEERR_URL/api/v1/settings/metadatas" >/dev/null 2>&1; then
      say "Jellyseerr now takes anime seasons from TheTVDB, as Sonarr does, so each season can be requested"
      touch "$seerr_marker"
    else
      warn "Jellyseerr couldn't switch anime seasons to TheTVDB (is TheTVDB reachable?); the next run tries again."
    fi
  fi
  rm -rf -- "$seerr_tmp"
fi

if [[ -n ${WAPA_WIZARD:-} ]]; then
  say "Installed."
  exit 0
fi

host=$(uname -n)
# Jellyfin's own page: on the network, unless ./setup.sh security closed its port to it.
jf_page="http://$host:8096"
if ss -Hltn 'sport = :8096' 2>/dev/null | grep -q . &&
   ! ss -Hltn 'sport = :8096' 2>/dev/null | awk '$4 !~ /^(127\.|\[::1\]|\[::ffff:127\.)/' | grep -q .; then
  jf_page="http://127.0.0.1:8096 (on this machine only; ./setup.sh security closed it to the network)"
fi
step=3
with_tr_dir=
if $with_tr; then with_tr_dir=", saving to $DOWNLOAD_DIR"; fi
# A reinstall or update: Jellyfin's first-run setup may be done already.
jf_first="  1. Finish Jellyfin's setup wizard:  $jf_page
     Create an admin user, then add your Movies and Shows folders as libraries. Then run
     ./setup.sh jellyfin, which turns on the sign-in setting wapa-box's pages need (legacy authorization)."
if [[ $(curl -fsS --max-time 5 "$JF/System/Info/Public" 2>/dev/null | jq -r '.StartupWizardCompleted // false' 2>/dev/null) == true ]]; then
  jf_first="  1. Jellyfin's first-run setup is done. Check that your Movies and Shows folders are libraries
     ($jf_page), and run ./setup.sh jellyfin if you haven't, which turns on the sign-in setting
     wapa-box's pages need (legacy authorization)."
fi
cat <<EOF

wapa-box is installed.

$jf_first
  2. Let Jellyfin read those folders (it runs as the 'jellyfin' user):
       sudo setfacl -R -m u:jellyfin:rX -m d:u:jellyfin:rX /path/to/media
EOF
if $with_seerr; then
  cat <<EOF
  3. Set up Jellyseerr:                http://$host:5055
     Sign in with Jellyfin (server http://127.0.0.1:8096), then connect Radarr and Sonarr.
EOF
  step=4
fi
if $with_shoko; then
  cat <<EOF
  $step. Set up Shoko:                     http://$host:8111
     Create a Shoko user, sign in to AniDB, and add your anime folder as an import folder.
     Let Shoko read that folder (use rwX instead of rX if Shoko should rename and move files):
       sudo setfacl -R -m u:shoko:rX -m d:u:shoko:rX /path/to/anime
EOF
  step=$((step + 1))
  if [[ -n $shokofin_why ]]; then
    cat <<EOF
  $step. Add Jellyfin's Shoko plugin. Run this again, and sign in as a Jellyfin admin when it asks:
       sudo ./install.sh --with-shoko
     or add it by hand: Dashboard → Plugins → Repositories → add
       $SHOKOFIN_REPO
     then install Shoko from the Catalog and restart Jellyfin.
EOF
    step=$((step + 1))
  fi
  cat <<EOF
  $step. Connect Jellyfin to Shoko: give the anime folder its own Shows library, then open
     Dashboard → Plugins → Shoko and enter http://127.0.0.1:8111 and your Shoko user.
     ./setup.sh anime then turns the plugin on for that library (./setup.sh shoko does all of it).
EOF
  step=$((step + 1))
fi
if [[ -n $TR_URL ]]; then
  tr_who="Who may watch or manage downloads is set per account on wapa-box's Accounts page (admins always may)."
  cat <<EOF
  $step. Downloads: wapa-box's Downloads page controls Transmission${with_tr_dir:-}.
     $tr_who
     For requests to download on their own, add Transmission to Radarr and Sonarr as a
     download client (host 127.0.0.1, port 9091).
EOF
  step=$((step + 1))
fi
if $with_arr; then
  cat <<EOF
  $step. Automation: ./setup.sh arr connects Sonarr, Radarr, Prowlarr, Transmission, and Jellyseerr,
     and makes them answer on this machine only. Then, from your computer:
       ssh -L 8989:127.0.0.1:8989 -L 7878:127.0.0.1:7878 -L 9696:127.0.0.1:9696 you@$host
EOF
  step=$((step + 1))
fi
if [[ $(jq -r .method /var/lib/wapa-box/gpu.json 2>/dev/null) =~ ^(qsv|vaapi|nvenc)$ ]]; then
  cat <<EOF
  $step. Hardware transcoding: the GPU test passed. Turn it on in wapa-box (Settings → About →
     System), or with ./setup.sh gpu.
EOF
  step=$((step + 1))
fi
cat <<EOF
  $step. Open wapa-box and sign in:        http://$host:$PORT
EOF
if [[ -n $SEERR_URL ]]; then
  echo "     Requests go through Jellyseerr at $SEERR_URL; each user signs in to it with their Jellyfin account."
fi
echo
echo "Two-factor sign-in and QR login are ready; each person turns two-factor on for their own account."
echo "./setup.sh security explains both, and can close Jellyfin's own port so nothing skips them."
echo "To update later: Settings → About → System in wapa-box (Jellyfin admins) runs every update."
if $with_shoko; then
  echo "Or here: sudo ./install.sh --update --with-shoko (also updates Shoko Server)"
else
  echo "Or here: sudo ./install.sh --update"
fi
echo "The System page can also keep wapa-box itself up to date by itself (off until you turn it on)."
