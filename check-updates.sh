#!/usr/bin/env bash
# Checks for updates to what wapa-box runs on and writes them to /var/lib/wapa-box/updates.json,
# which the app shows to Jellyfin admins (nginx serves it only to them). install.sh installs this
# as /usr/lib/wapa-box/check-updates and runs it daily with wapa-box-updates.timer. It only looks;
# updating stays with you (./setup.sh, or sudo ./install.sh --update).
# It also checks that Jellyfin is still locked down (see "lockdown" below), so a change made in
# Jellyfin's dashboard, or by an update, shows on the System page.
#   WAPA_SRC     the wapa-box git clone, to compare with GitHub (install.sh sets it)
#   WAPA_JF_DIR  Jellyfin's data folder (/var/lib/jellyfin), with config/ and plugins/ in it
set -uo pipefail

OUT=${WAPA_UPDATES:-/var/lib/wapa-box/updates.json}
SRC=${WAPA_SRC:-}
# Packages worth naming; other system updates are only counted.
WATCH='^(jellyfin-server|jellyfin-web|jellyfin-ffmpeg|nginx|transmission-cli|aspnet-runtime.*|dotnet-runtime.*|mediainfo|jellyseerr|seerr)$'
errors=()

# wapa-box: commits on GitHub that the clone doesn't have, fetched as the clone's owner so git's
# files stay theirs and their GitHub sign-in is used.
wapa=null
if [[ -n $SRC && -d $SRC/.git ]]; then
  owner=$(stat -c %U "$SRC")
  as_owner() { runuser -u "$owner" -- env GIT_TERMINAL_PROMPT=0 git -C "$SRC" "$@"; }
  branch=$(as_owner rev-parse --abbrev-ref HEAD 2>/dev/null)
  if [[ -n $branch ]] && as_owner fetch -q origin "$branch" 2>/dev/null; then
    wapa=$(jq -n --arg b "$branch" --argjson n "$(as_owner rev-list --count "HEAD..origin/$branch")" \
      --arg l "$(as_owner log -1 --format=%s "origin/$branch")" '{branch: $b, behind: $n, latest: $l}')
  else
    errors+=("GitHub (wapa-box)")
  fi
fi

# Arch packages: checkupdates (pacman-contrib) looks at a copy of the package lists, so this never
# changes the system's own. It exits 2 when there's nothing to update.
packages='[]'
other=0
if command -v checkupdates >/dev/null; then
  list=$(checkupdates 2>/dev/null)
  rc=$?
  if (( rc == 0 )); then
    while read -r name from _ to; do
      if [[ $name =~ $WATCH ]]; then
        packages=$(jq --arg n "$name" --arg f "$from" --arg t "$to" '. + [{name: $n, from: $f, to: $t}]' <<<"$packages")
      else
        other=$((other + 1))
      fi
    done <<<"$list"
  elif (( rc != 2 )); then
    errors+=("the Arch package mirrors")
  fi
else
  errors+=("checkupdates (install pacman-contrib)")
fi

# Shoko Server: the newest release on GitHub, against the one in /opt.
shoko=null
if [[ -r /opt/shoko-server/.release ]]; then
  installed=$(cat /opt/shoko-server/.release)
  latest=$(curl -fsS -o /dev/null -w '%{redirect_url}' \
    https://github.com/ShokoAnime/ShokoServer/releases/latest/download/Shoko.CLI_Framework_any-x64.zip 2>/dev/null |
    sed -n 's|.*/releases/download/\([^/]*\)/.*|\1|p')
  [[ -n $latest ]] || errors+=("GitHub (Shoko)")
  shoko=$(jq -n --arg i "$installed" --arg l "${latest:-$installed}" '{installed: $i, latest: $l}')
fi

# Jellyseerr from the AUR: pacman can't see AUR updates, so ask the AUR.
seerr=null
for pkg in jellyseerr seerr; do
  if installed=$(pacman -Q "$pkg" 2>/dev/null | cut -d' ' -f2); [[ -n $installed ]]; then
    latest=$(curl -fsS "https://aur.archlinux.org/rpc/v5/info?arg%5B%5D=$pkg" 2>/dev/null | jq -r '.results[0].Version // empty')
    [[ -n $latest ]] || errors+=("the AUR")
    seerr=$(jq -n --arg p "$pkg" --arg i "$installed" --arg l "${latest:-$installed}" '{package: $p, installed: $i, latest: $l}')
    break
  fi
done

# Jellyfin's lockdown: the settings ./setup.sh security makes, checked again every day. Jellyfin
# keeps its settings in XML files (config/network.xml, config/system.xml); this reads them, so it
# needs no Jellyfin sign-in. Each check is ok, bad, or unknown (couldn't tell), and "since" says
# when a bad one was first seen, so the app tells admins about each problem once.
JF_DIR=${WAPA_JF_DIR:-/var/lib/jellyfin}
JF_CONF=${WAPA_JF_CONFIG:-$JF_DIR/config}
now=$(date -Is)
lockdown='[]'
prev_lockdown=$(jq -c '.lockdown.checks // []' "$OUT" 2>/dev/null) || prev_lockdown='[]'
[[ -n $prev_lockdown ]] || prev_lockdown='[]'

# One setting from one of Jellyfin's XML files, or nothing when it isn't there.
jf_setting() {
  sed -n "s:.*<$2>[[:space:]]*\([^<[:space:]]*\)[[:space:]]*</$2>.*:\1:p" "$JF_CONF/$1.xml" 2>/dev/null | head -n1
}
# Adds a check. run is the command that fixes it (empty when there isn't one); fix says what to
# do otherwise. A bad check keeps the "since" of the run that first saw it; one that couldn't be
# read keeps what was there, so a Jellyfin that was restarting doesn't make an old problem new.
add_check() {
  lockdown=$(jq -c --arg id "$1" --arg name "$2" --arg state "$3" --arg text "$4" --arg run "$5" --arg fix "${6:-}" \
    --arg now "$now" --argjson prev "$prev_lockdown" '
    ([$prev[] | select(.id == $id)][0].since // null) as $was
    | . + [{id: $id, name: $name, state: $state, text: $text,
            run: (if $run == "" then null else $run end), fix: (if $fix == "" then null else $fix end),
            since: (if $state == "ok" then null elif $state == "bad" then ($was // $now) else $was end)}]' <<<"$lockdown")
}

# Port 8096: only on this machine (127.0.0.1 or ::1), as setup.sh's jf_listens_outside looks.
PORT_NAME="Jellyfin's own port (8096)"
if ! command -v ss >/dev/null; then
  add_check port "$PORT_NAME" unknown "Couldn't look: the ss command is missing." ""
else
  listening=$(ss -Hltn 'sport = :8096' 2>/dev/null)
  outside=$(awk '$4 !~ /^(127\.|\[::1\]|\[::ffff:127\.)/ { print $4 }' <<<"$listening" | paste -sd' ')
  if [[ -z $listening ]]; then
    add_check port "$PORT_NAME" unknown "Jellyfin isn't answering on it. Is it running?" "./setup.sh check"
  elif [[ -n $outside ]]; then
    add_check port "$PORT_NAME" bad \
      "Open to the network ($outside), where a password alone signs in, without two-factor. If you kept it open on purpose, you can ignore this." \
      "./setup.sh security"
  else
    add_check port "$PORT_NAME" ok "Only answers on this machine" ""
  fi
fi

if [[ ! -r $JF_CONF/network.xml || ! -r $JF_CONF/system.xml ]]; then
  for c in "discovery|Auto-discovery" "remote|Remote access" "dlna|DLNA plugin" "quickconnect|Quick Connect"; do
    add_check "${c%%|*}" "${c#*|}" unknown "Couldn't read Jellyfin's settings in $JF_CONF." "./setup.sh check"
  done
else
  # A setting that isn't written down counts as Jellyfin's default, which is on for all three.
  if [[ $(jf_setting network AutoDiscovery) == false ]]; then
    add_check discovery "Auto-discovery" ok "Off" ""
  else
    add_check discovery "Auto-discovery" bad "On: Jellyfin tells everything on the network that it's here." "./setup.sh security"
  fi
  if [[ $(jf_setting network EnableRemoteAccess) == false ]]; then
    add_check remote "Remote access" ok "Off" ""
  else
    add_check remote "Remote access" bad "On: Jellyfin takes connections from outside the home network." "./setup.sh security"
  fi
  # The DLNA plugin: a folder in plugins/ named for it (DLNA_10.0.0.0) or whose meta.json names
  # it, unless it's switched off or waiting to be removed.
  dlna=''
  for d in "$JF_DIR"/plugins/*/; do
    [[ -d $d ]] || continue
    name='' status=''
    if [[ -r $d/meta.json ]]; then
      name=$(jq -r '.name // empty' "$d/meta.json" 2>/dev/null)
      status=$(jq -r '.status // empty | tostring' "$d/meta.json" 2>/dev/null)
    fi
    [[ -n $name ]] || name=$(basename "$d")
    [[ ${name,,} == *dlna* ]] || continue
    [[ $status =~ ^(Disabled|Deleted|Superseded|Superceded|-1|-4|-5)$ ]] && continue
    dlna=$name
  done
  if [[ -z $dlna ]]; then
    add_check dlna "DLNA plugin" ok "Not installed" ""
  else
    add_check dlna "DLNA plugin" bad "Installed: it shows your libraries to any TV or player on the network, with no sign-in." "" \
      "Remove it in Jellyfin's dashboard (Plugins, then DLNA, then Uninstall) and restart Jellyfin."
  fi
  if [[ $(jf_setting system QuickConnectAvailable) == false ]]; then
    add_check quickconnect "Quick Connect" bad "Off, so QR login doesn't work." "./setup.sh security"
  else
    add_check quickconnect "Quick Connect" ok "On, so QR login works" ""
  fi
fi

# Getting ready for visitors from outside (EXTERNAL-ACCESS-PLAN.md): the certificate, the firewall,
# and what answers the network. These follow install.sh's saved settings.
# Only on a machine install.sh set up (it writes the settings file).
CONF=${WAPA_CONF:-/etc/wapa-box.conf}
conf_get() { sed -n "s/^$1=//p" "$CONF" 2>/dev/null | tail -n 1; }

# The certificate: certbot renews it 30 days before it runs out, so under 14 days left means
# renewing has been failing for two weeks.
if [[ -r $CONF && $(conf_get HTTPS) == on ]]; then
  cert=$(conf_get TLS_CERT)
  end=$(openssl x509 -enddate -noout -in "$cert" 2>/dev/null | sed 's/^notAfter=//')
  if [[ -z $end ]]; then
    add_check cert "HTTPS certificate" unknown "Couldn't read it (${cert:-no TLS_CERT saved})." "./setup.sh https"
  else
    days=$(( ($(date -d "$end" +%s) - $(date +%s)) / 86400 ))
    if (( days < 14 )); then
      add_check cert "HTTPS certificate" bad "Runs out in $days days ($end), and renewing it hasn't worked. See: journalctl -u certbot-renew" "./setup.sh https"
    else
      add_check cert "HTTPS certificate" ok "Good for $days more days" ""
    fi
  fi
fi

# The firewall: wapa-box's nftables table, when it's switched on. When it's off, which ports
# answer the whole network (anything not bound to this machine only).
if [[ ! -r $CONF ]]; then
  :
elif [[ $(conf_get FIREWALL) == on ]]; then
  if nft list table inet wapa_box >/dev/null 2>&1; then
    add_check firewall "Firewall" ok "On: only wapa-box, SSH, and mDNS from home$([[ $(conf_get HTTPS) == on ]] && echo ', and HTTPS from anywhere')" ""
  else
    add_check firewall "Firewall" bad "Switched on, but not loaded, so every service answers the network." "systemctl restart wapa-box-firewall"
  fi
elif command -v ss >/dev/null; then
  open=$(ss -Hltn 2>/dev/null | awk '$4 !~ /^(127\.|\[::1\]|\[::ffff:127\.)/ { n = split($4, a, ":"); print a[n] }' | sort -un | paste -sd' ')
  if [[ -z $open ]]; then
    add_check firewall "Firewall" ok "Off, and nothing answers the network" ""
  else
    add_check firewall "Firewall" bad "Off: these ports answer the whole network: $open. The firewall lets in only wapa-box, SSH, and mDNS from home." "./setup.sh headless"
  fi
fi

mkdir -p "$(dirname "$OUT")"
jq -n --arg checked "$now" --argjson wapa "$wapa" --argjson packages "$packages" --argjson other "$other" \
  --argjson shoko "$shoko" --argjson seerr "$seerr" --argjson lockdown "$lockdown" --args \
  '{checked: $checked, wapa: $wapa, packages: $packages, otherPackages: $other, shoko: $shoko, seerr: $seerr,
    lockdown: {ok: all($lockdown[]; .state == "ok"), checks: $lockdown}, errors: $ARGS.positional}' \
  "${errors[@]}" > "$OUT.new" && chmod 644 "$OUT.new" && mv -f "$OUT.new" "$OUT"
echo "Update check written to $OUT"
