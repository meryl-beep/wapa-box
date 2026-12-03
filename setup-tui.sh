#!/usr/bin/env bash
# wapa-box's interactive installer: every question first, then everything runs by itself.
#   1. Tick what you want, type the names, passwords, and folders (each checked as it's typed), and
#      check the summary.
#   2. One sudo password, then install.sh with those options and setup.sh's steps, unattended, each
#      with a log of its own. If a step fails it stops there, shows the end of that log, and says how
#      to run just that step again.
#
#   ./setup-tui.sh                  ask, then install
#   ./setup-tui.sh --plain          plain questions, without gum or whiptail (a dumb terminal, a pipe)
#   ./setup-tui.sh --answers FILE   start from answers saved by an earlier run (no passwords in it)
#   ./setup-tui.sh --unattended FILE  no questions: the answers in FILE (KEY=value, as saved, plus the
#                                   passwords ADMIN_PW, SHOKO_PW, ANIDB_PW, OS_PW, CF_TOKEN), then the
#                                   run. For the USB installer's first boot (installer/firstboot.sh),
#                                   with sudo that doesn't ask. Keep FILE private (mode 600).
#
# Screens: gum (Arch's extra repo; offered when it's missing), else whiptail, else plain questions.
# Passwords stay in memory and, for the run only, in a private answers file (mode 600, in a folder
# only you can open) that setup.sh's steps read instead of asking; it's deleted when this ends,
# however it ends. They never go on a command line, into a log, or into the saved answers
# (~/.config/wapa-box/answers.conf). ./setup.sh keeps working as before, one question at a time.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SETUP=${WAPA_SETUP_SH:-$HERE/setup.sh}
INSTALL=${WAPA_INSTALL_SH:-$HERE/install.sh}
BACKUP_HELPER=${WAPA_BACKUP_BIN:-/usr/lib/wapa-box/backup}
JF=${WAPA_JF:-http://127.0.0.1:8096}
MEDIA=${WAPA_MEDIA:-/srv/media}
SAVED=${XDG_CONFIG_HOME:-$HOME/.config}/wapa-box/answers.conf
LOGS=${XDG_CACHE_HOME:-$HOME/.cache}/wapa-box/setup-tui
ME=${SUDO_USER:-${USER:-$(id -un)}}
R=$'\033[1;31m' D=$'\033[2m' N=$'\033[0m'

say() { printf '%s::%s %s\n' "$R" "$N" "$*" >&2; }
die() { printf '%serror:%s %s\n' "$R" "$N" "$*" >&2; exit 1; }
if (( EUID == 0 )); then say "Running as root. Run it as your normal user; it asks for sudo once (the AUR builds can't run as root)."; fi

# ---------- Where the answers live ----------

umask 077
PRIV=$(mktemp -d)
ANS=$PRIV/answers
keep=''
cleanup() {
  if [[ -n $keep ]]; then kill "$keep" 2>/dev/null || true; fi
  rm -rf -- "$PRIV"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# ---------- Screens: gum, whiptail, or plain ----------

UI=${WAPA_UI:-}
from=$SAVED
unattended=''
while (( $# )); do
  case $1 in
    --plain|--no-tui) UI=plain ;;
    --answers) [[ -r ${2:-} ]] || die "--answers needs a file it can read"; from=$2; shift ;;
    --unattended) [[ -r ${2:-} ]] || die "--unattended needs a file it can read"; unattended=$2; UI=plain; shift ;;
    -h|--help) sed -n '2,/^set /s/^# \{0,1\}//p' "$0" | sed '$d'; exit 0 ;;
    *) die "Unknown option: $1 (try --help)" ;;
  esac
  shift
done
if [[ -z $UI ]]; then
  if command -v gum >/dev/null; then UI=gum
  elif [[ -t 0 && ${TERM:-dumb} != dumb ]] && command -v pacman >/dev/null && pacman -Si gum >/dev/null 2>&1; then
    printf '%s?%s gum draws these screens (a small program from Arch'\''s repos). Install it? (y/n) [y]: ' "$R" "$N" >&2
    read -r a || a=n
    if [[ ${a:-y} == [yY]* ]] && sudo pacman -S --needed --noconfirm gum; then UI=gum; fi
  fi
  if [[ -z $UI ]]; then
    if command -v whiptail >/dev/null && [[ ${TERM:-dumb} != dumb ]]; then UI=whiptail; else UI=plain; fi
  fi
fi
if [[ $UI == plain && -z $unattended ]] && ! { exec 3<"${WAPA_TTY:-/dev/tty}"; } 2>/dev/null; then die "setup-tui.sh asks questions, so run it in a terminal."; fi

# Red on black.
export GUM_CHOOSE_CURSOR_FOREGROUND=1 GUM_CHOOSE_HEADER_FOREGROUND=1 GUM_CHOOSE_SELECTED_FOREGROUND=1 \
  GUM_INPUT_HEADER_FOREGROUND=1 GUM_INPUT_PROMPT_FOREGROUND=1 GUM_INPUT_CURSOR_FOREGROUND=1 \
  GUM_CONFIRM_PROMPT_FOREGROUND=1 GUM_CONFIRM_SELECTED_BACKGROUND=1 GUM_CONFIRM_SELECTED_FOREGROUND=0 \
  GUM_CONFIRM_UNSELECTED_FOREGROUND=1 GUM_CONFIRM_UNSELECTED_BACKGROUND=0 \
  GUM_SPIN_SPINNER_FOREGROUND=1 GUM_SPIN_TITLE_FOREGROUND=1
export NEWT_COLORS='root=red,black window=red,black border=red,black title=brightred,black textbox=red,black
  button=black,red actbutton=black,brightred compactbutton=red,black checkbox=red,black actcheckbox=black,red
  entry=brightred,black label=red,black listbox=red,black actlistbox=black,red sellistbox=black,red
  actsellistbox=black,brightred emptyscale=,black fullscale=,red helpline=red,black roottext=red,black'

gave_up() { say "Stopped; nothing was installed."; exit 1; }
wt() { whiptail --title "WAPA-BOX // SETUP" "$@" 3>&1 1>&2 2>&3; }

# A page heading: "(( * ))  WAPA-BOX // SETUP   2/4  Accounts"
page() {
  if [[ $UI == gum ]]; then gum style --foreground 1 --bold "(( * ))  WAPA-BOX // SETUP     $1" >&2
  elif [[ $UI == plain ]]; then printf '\n%s(( * ))  WAPA-BOX // SETUP     %s%s\n\n' "$R" "$1" "$N" >&2; fi
}
tell() {
  if [[ $UI == gum ]]; then gum style --foreground 1 "$@" >&2
  elif [[ $UI == whiptail ]]; then whiptail --title "WAPA-BOX // SETUP" --msgbox "$(printf '%s\n' "$@")" 14 76
  else printf '   %s\n' "$@" >&2; fi
}

# ui_input LABEL DEFAULT: one line of text.
ui_input() {
  local a
  case $UI in
    gum) a=$(gum input --header "$1" --value "$2" --width 70) || gave_up ;;
    whiptail) a=$(wt --inputbox "$1" 10 76 "$2") || gave_up ;;
    *) printf '%s?%s %s%s: ' "$R" "$N" "$1" "${2:+ ${D}[$2]$N}" >&2
       read -r -u 3 a || gave_up
       a=${a:-$2} ;;
  esac
  printf '%s\n' "$a"
}
# ui_secret LABEL: a password, never shown and never on a command line.
ui_secret() {
  local a
  case $UI in
    gum) a=$(gum input --password --header "$1" --width 70) || gave_up ;;
    whiptail) a=$(wt --passwordbox "$1" 10 76) || gave_up ;;
    *) printf '%s?%s %s: ' "$R" "$N" "$1" >&2
       read -rs -u 3 a || gave_up
       printf '\n' >&2 ;;
  esac
  printf '%s\n' "$a"
}
# ui_choose LABEL DEFAULT OPTION...: prints the number picked.
ui_choose() {
  local q=$1 def=$2 a i
  shift 2
  local opts=("$@")
  case $UI in
    gum) a=$(gum choose --header "$q" --selected "${opts[def - 1]}" "${opts[@]}") || gave_up
         for i in "${!opts[@]}"; do [[ ${opts[i]} == "$a" ]] && { echo $((i + 1)); return; }; done
         echo "$def" ;;
    whiptail) local items=()
         for i in "${!opts[@]}"; do items+=("$((i + 1))" "${opts[i]}"); done
         wt --default-item "$def" --menu "$q" 16 76 "${#opts[@]}" "${items[@]}" || gave_up ;;
    *) for i in "${!opts[@]}"; do printf '   %s%d%s  %s\n' "$R" $((i + 1)) "$N" "${opts[i]}" >&2; done
       while :; do
         a=$(ui_input "$q" "$def")
         if [[ $a =~ ^[0-9]+$ ]] && (( a >= 1 && a <= ${#opts[@]} )); then echo "$a"; return; fi
         printf '   Pick a number from 1 to %d.\n' "${#opts[@]}" >&2
       done ;;
  esac
}
# ui_check TITLE "key|label|on" ...: prints the keys ticked, one a line.
ui_check() {
  local title=$1 i key label on a sel=() labels=() keys=() ons=()
  shift
  for i in "$@"; do IFS='|' read -r key label on <<<"$i"; keys+=("$key"); labels+=("$label"); ons+=("$on"); done
  case $UI in
    gum) for i in "${!keys[@]}"; do [[ ${ons[i]} == on ]] && sel+=("${labels[i]}"); done
         a=$(IFS=,; gum choose --no-limit --height 16 --header "$title" --selected "${sel[*]}" "${labels[@]}") || gave_up
         for i in "${!keys[@]}"; do grep -qxF -- "${labels[i]}" <<<"$a" && echo "${keys[i]}"; done
         return 0 ;;
    whiptail) local items=()
         for i in "${!keys[@]}"; do items+=("${keys[i]}" "${labels[i]}" "$( [[ ${ons[i]} == on ]] && echo ON || echo OFF)"); done
         wt --separate-output --checklist "$title" 22 78 "${#keys[@]}" "${items[@]}" || gave_up ;;
    *) while :; do
         for i in "${!keys[@]}"; do printf '   %s%2d%s [%s] %s\n' "$R" $((i + 1)) "$N" "$( [[ ${ons[i]} == on ]] && echo x || echo ' ')" "${labels[i]}" >&2; done
         a=$(ui_input "$title: a number ticks or unticks, Enter goes on" "")
         [[ -z $a ]] && break
         if [[ $a =~ ^[0-9]+$ ]] && (( a >= 1 && a <= ${#keys[@]} )); then
           if [[ ${ons[a - 1]} == on ]]; then ons[a - 1]=off; else ons[a - 1]=on; fi
         fi
       done
       for i in "${!keys[@]}"; do [[ ${ons[i]} == on ]] && echo "${keys[i]}"; done
       return 0 ;;
  esac
}
# ui_confirm TEXT: the summary, then Install or Back.
ui_confirm() {
  case $UI in
    gum) gum style --border rounded --border-foreground 1 --padding '0 1' "$1" >&2
         gum confirm --affirmative Install --negative Back "Install with these answers?" ;;
    whiptail) whiptail --title "WAPA-BOX // SETUP" --yes-button Install --no-button Back --scrolltext --yesno "$1" 24 78 ;;
    *) printf '%s\n' "$1" >&2
       [[ $(ui_input "Install with these answers? (y: install, n: back)" y) == [yY]* ]] ;;
  esac
}

# field LABEL DEFAULT TEST WANT: asks until the answer passes TEST, saying what's wanted otherwise.
field() {
  local a
  while :; do
    a=$(ui_input "$1" "$2")
    if "$3" "$a"; then printf '%s\n' "$a"; return; fi
    tell "That should be $4."
  done
}
# password LABEL MIN [empty]: asks until it's at least MIN characters; with "empty", nothing
# passes too (the caller makes one).
password() {
  local a
  while :; do
    a=$(ui_secret "$1")
    if (( ${#a} >= $2 )) || [[ -z $a && ${3:-} == empty ]]; then printf '%s\n' "$a"; return; fi
    if (( $2 > 1 )); then tell "That should be at least $2 characters${3:+, or nothing to have one made}."; else tell "It can't be empty."; fi
  done
}
make_pw() { local s; s=$(head -c 48 /dev/urandom | base64 -w0 | tr -d '/+='); printf '%s\n' "${s:0:20}"; }

is_port() { [[ $1 =~ ^[0-9]+$ ]] && (( $1 >= 1 && $1 <= 65535 )); }
is_dir_or_none() { [[ -z $1 || ( $1 == /* && $1 != *[\|\&,]* ) ]]; }
is_dir() { [[ -n $1 ]] && is_dir_or_none "$1"; }
is_name() { [[ $1 =~ ^[^[:space:]]+$ ]]; }
is_name_or_none() { [[ -z $1 ]] || is_name "$1"; }
is_host() { [[ $1 =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$ ]]; }
is_domain() { [[ ${1,,} =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]]; }
is_https_name() {
  local n=${1,,}
  [[ $n == "$DOMAIN" ]] || { [[ $n == *."$DOMAIN" ]] && [[ ${n%."$DOMAIN"} =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]]; }
}
is_email_or_none() { [[ -z $1 || $1 =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]]; }
is_client_id() { [[ -z $1 || $1 =~ ^[0-9]{1,10}$ ]]; }
is_conf_file() { [[ $1 == /* && -f $1 && -r $1 ]]; }

# ---------- The answers ----------

# Saved answers (never passwords): KEY=value lines, read as text, only the keys below.
KEYS=(PICKS SERVER_NAME ADMIN EMAIL MOVIES SHOWS ANIME DOWNLOADS TR_ACCESS VPN_FILE PORT DOMAIN HTTPS_NAME LE_EMAIL SHOKO_USER ANIDB_USER OS_USER ANILIST_ID MC_EULA)
# The VPN for downloads (vpn) and Minecraft are optional and start unticked.
PICKS='seerr transmission headless lockdown firewall'
SERVER_NAME=$(uname -n) ADMIN=$ME EMAIL='' MOVIES=$MEDIA/movies SHOWS=$MEDIA/shows ANIME=$MEDIA/anime
DOWNLOADS=/srv/downloads TR_ACCESS=1 VPN_FILE='' PORT=8080 DOMAIN='' HTTPS_NAME='' LE_EMAIL='' SHOKO_USER='' ANIDB_USER='' OS_USER='' ANILIST_ID='' MC_EULA=2
ADMIN_PW='' SHOKO_PW='' ANIDB_PW='' OS_PW='' CF_TOKEN='' RESTORE='' made=()
load_answers() {
  local line k v
  [[ -r $1 ]] || return 0
  while IFS= read -r line || [[ -n $line ]]; do
    [[ $line =~ ^([A-Z_]+)=(.*)$ ]] || continue
    k=${BASH_REMATCH[1]} v=${BASH_REMATCH[2]}
    [[ " ${KEYS[*]} " == *" $k "* ]] || continue
    printf -v "$k" '%s' "$v"
  done < "$1"
}
save_answers() {
  local k
  mkdir -p "$(dirname "$SAVED")"
  for k in "${KEYS[@]}"; do printf '%s=%s\n' "$k" "${!k}"; done > "$SAVED"
}
picked() { [[ " $PICKS " == *" $1 "* ]]; }
on() { picked "$1" && echo on || echo off; }

# Jellyfin's first-run setup: done (sign in as its admin) or not (make the admin).
jf_done=false
if [[ $(curl -fsS --max-time 5 "$JF/System/Info/Public" 2>/dev/null | jq -r '.StartupWizardCompleted // false' 2>/dev/null) == true ]]; then jf_done=true; fi
# Checks a Jellyfin admin's sign-in as it's typed (the password goes to curl on its input).
jf_check() {
  $jf_done || return 0
  J_U=$1 J_P=$2 jq -n '{Username: env.J_U, Pw: env.J_P}' |
    curl -fsS --max-time 10 -H 'Content-Type: application/json' \
      -H 'Authorization: MediaBrowser Client="wapa-box setup", Device="setup-tui.sh", DeviceId="wapa-box-setup-tui", Version="1"' \
      --data-binary @- "$JF/Users/AuthenticateByName" 2>/dev/null | jq -e '.User.Policy.IsAdministrator == true' >/dev/null
}

ask_all() {
  local items=() picks vpn_said
  page "1/4  What to install"
  items=(
    "seerr|Requests      Jellyseerr: a search can ask for what's missing|$(on seerr)"
    "transmission|Downloads     Transmission: the Downloads page|$(on transmission)"
  )
  # Only offered with Downloads (ticked when this screen opens; Back on the summary shows it after
  # Downloads is ticked here).
  if picked transmission; then items+=("vpn|VPN           downloads go through Proton VPN (needs a Proton account)|$(on vpn)"); fi
  items+=(
    "arr|Automation    Sonarr + Radarr + Prowlarr + Recyclarr (about 1 GB more memory)|$(on arr)"
    "shoko|Shoko         anime matched against AniDB (needs an AniDB account)|$(on shoko)"
    "games|Games         EmulatorJS for the Games page|$(on games)"
  )
  # Off unless ticked (it isn't in the default PICKS).
  if grep -q -- '--with-minecraft' "$INSTALL" 2>/dev/null; then items+=("minecraft|Minecraft     a Minecraft server for friends, managed from Server tools|$(on minecraft)"); fi
  if grep -q -- '--with-samba' "$INSTALL" 2>/dev/null; then items+=("samba|Shares        your folders on the home network (Samba)|$(on samba)"); fi
  items+=(
    "headless|Headless      no screen or keyboard; comes back after power cuts|$(on headless)"
    "kiosk|TV screen     full-screen wapa-box on a connected TV from boot|$(on kiosk)"
    "lockdown|Lock down     close Jellyfin's port so every sign-in goes through wapa-box|$(on lockdown)"
    "firewall|Firewall      only the home network gets in|$(on firewall)"
    "https|HTTPS         a certificate for your domain (DNS on Cloudflare)|$(on https)"
    "ddns|Dynamic DNS   keeps your domain pointed at home (with HTTPS)|$(on ddns)"
  )
  picks=$(ui_check "Jellyfin and wapa-box always. What else? (space ticks, enter goes on)" "${items[@]}")
  PICKS=$(tr '\n' ' ' <<<"$picks" | sed 's/ $//')
  if picked ddns && ! picked https; then PICKS+=' https'; tell "Dynamic DNS needs HTTPS, so HTTPS is ticked too."; fi
  if picked vpn && ! picked transmission; then
    PICKS=" $PICKS "; PICKS=${PICKS// vpn / }; PICKS=${PICKS# }; PICKS=${PICKS% }
    tell "The VPN is only for downloads, so it's unticked: it needs Downloads (Transmission)."
  fi

  page "2/4  Accounts"
  if $jf_done; then
    while :; do
      ADMIN=$(field "Jellyfin admin name" "$ADMIN" is_name "a name without spaces")
      ADMIN_PW=$(password "Password for $ADMIN" 1)
      jf_check "$ADMIN" "$ADMIN_PW" && break
      tell "Jellyfin didn't accept that admin name and password. Try again."
    done
  else
    SERVER_NAME=$(field "Server name" "$SERVER_NAME" is_host "letters, numbers, and dashes")
    ADMIN=$(field "Admin name" "$ADMIN" is_name "a name without spaces")
    ADMIN_PW=$(password "Admin password (8 or more characters; empty: make one)" 8 empty)
    if [[ -z $ADMIN_PW ]]; then ADMIN_PW=$(make_pw); made+=("Jellyfin ($ADMIN)|ADMIN_PW"); fi
  fi
  if picked seerr; then EMAIL=$(field "Your email, for Jellyseerr (nothing is sent; optional)" "$EMAIL" is_email_or_none "an email address, or nothing"); fi

  page "3/4  Folders and services"
  MOVIES=$(field "Movies folder (empty: none)" "$MOVIES" is_dir_or_none "a full path, like $MEDIA/movies")
  SHOWS=$(field "Shows folder (empty: none)" "$SHOWS" is_dir_or_none "a full path, like $MEDIA/shows")
  ANIME=$(field "Anime folder (empty: none)" "$ANIME" is_dir_or_none "a full path, like $MEDIA/anime")
  if picked transmission; then
    DOWNLOADS=$(field "Download folder" "$DOWNLOADS" is_dir "a full path, like /srv/downloads")
    TR_ACCESS=$(ui_choose "Who can use the Downloads page?" "$TR_ACCESS" "Everyone who can sign in" "Only Jellyfin admins")
  fi
  if picked vpn; then
    tell "The VPN needs its WireGuard config from Proton: account.protonvpn.com → Downloads → WireGuard" \
      "configuration, GNU/Linux, NAT-PMP (Port Forwarding) on, a P2P server, then Create and Download."
    while :; do
      VPN_FILE=$(field "Proton's WireGuard .conf file (its full path)" "$VPN_FILE" is_conf_file "the full path of a file you can read, like /home/$ME/wapa-box.conf")
      # Checked here when Python is there already (vpn.py says what's wrong, never the key).
      if ! command -v python3 >/dev/null || vpn_said=$( { python3 -I "$HERE/vpn.py" check "$VPN_FILE" >/dev/null; } 2>&1 ); then break; fi
      tell "$vpn_said"
    done
  fi
  PORT=$(field "Port for wapa-box" "$PORT" is_port "a number from 1 to 65535")
  if picked https; then
    DOMAIN=$(field "Your domain (its DNS on Cloudflare)" "$DOMAIN" is_domain "a domain like example.com")
    DOMAIN=${DOMAIN,,}
    [[ $HTTPS_NAME == "$DOMAIN" || $HTTPS_NAME == *."$DOMAIN" ]] || HTTPS_NAME=wapa.$DOMAIN
    HTTPS_NAME=$(field "Name for wapa-box" "$HTTPS_NAME" is_https_name "$DOMAIN or one word in front of it")
    HTTPS_NAME=${HTTPS_NAME,,}
    CF_TOKEN=$(ui_secret "Cloudflare API token, Zone → DNS → Edit for $DOMAIN (empty: keep the saved one)")
    LE_EMAIL=$(field "Email for Let's Encrypt notices (optional)" "$LE_EMAIL" is_email_or_none "an email address, or nothing")
  fi
  if picked shoko; then
    SHOKO_USER=$(field "Shoko username" "${SHOKO_USER:-$ADMIN}" is_name "a name without spaces")
    SHOKO_PW=$(password "Shoko password (8 or more characters; empty: make one)" 8 empty)
    if [[ -z $SHOKO_PW ]]; then SHOKO_PW=$(make_pw); made+=("Shoko ($SHOKO_USER)|SHOKO_PW"); fi
    ANIDB_USER=$(field "AniDB username (a free account from anidb.net)" "$ANIDB_USER" is_name "your AniDB username")
    ANIDB_PW=$(password "AniDB password" 1)
  fi
  if picked minecraft; then
    [[ $MC_EULA == 1 ]] || MC_EULA=2
    MC_EULA=$(ui_choose "Minecraft's server only runs if you agree to Mojang's EULA (https://aka.ms/MinecraftEULA). Do you?" "$MC_EULA" \
      "Yes, I agree to it" "No: install it, but don't start it")
  fi
  OS_USER=$(field "OpenSubtitles.com username, for subtitles (optional)" "$OS_USER" is_name_or_none "a name without spaces, or nothing")
  if [[ -n $OS_USER ]]; then OS_PW=$(password "OpenSubtitles.com password" 1); fi
  ANILIST_ID=$(field "AniList client ID, for AniList tracking (optional)" "$ANILIST_ID" is_client_id "a number, or nothing")
}

mask() { [[ -n $1 ]] && printf '••••••••' || printf '(none)'; }
summary() {
  local k s=''
  s+="Installing   Jellyfin, wapa-box"
  for k in $PICKS; do s+=", $k"; done
  s+=$'\n'
  if $jf_done; then s+="Jellyfin     signing in as $ADMIN, password $(mask "$ADMIN_PW")"$'\n'
  else s+="Jellyfin     server $SERVER_NAME, admin $ADMIN, password $(mask "$ADMIN_PW")"$'\n'; fi
  if picked seerr; then s+="Jellyseerr   email ${EMAIL:-(none)}"$'\n'; fi
  s+="Libraries    movies ${MOVIES:-(none)}, shows ${SHOWS:-(none)}, anime ${ANIME:-(none)}"$'\n'
  if picked transmission; then s+="Downloads    $DOWNLOADS, for $( [[ $TR_ACCESS == 2 ]] && echo 'Jellyfin admins only' || echo everyone)"$'\n'; fi
  if picked vpn; then s+="VPN          downloads through Proton VPN, config from $VPN_FILE"$'\n'; fi
  s+="Port         $PORT"$'\n'
  if picked https; then s+="HTTPS        https://$HTTPS_NAME/, Cloudflare token $( [[ -n $CF_TOKEN ]] && mask x || echo '(the saved one)'), notices to ${LE_EMAIL:-nobody}"$'\n'; fi
  if picked shoko; then s+="Shoko        user $SHOKO_USER, password $(mask "$SHOKO_PW"); AniDB $ANIDB_USER, password $(mask "$ANIDB_PW")"$'\n'; fi
  if picked minecraft; then s+="Minecraft    home network only; $( [[ $MC_EULA == 1 ]] && echo "Mojang's EULA agreed to, so it starts" || echo "EULA not agreed to: installed, not started")"$'\n'; fi
  s+="Subtitles    ${OS_USER:-(no OpenSubtitles account)}${OS_USER:+, password $(mask "$OS_PW")}"$'\n'
  s+="AniList      ${ANILIST_ID:-(no client)}"$'\n'
  printf '%s' "$s"
}

# The answers file setup.sh reads: "start of the question<TAB>answer" (see preset in setup.sh). A
# line starting with + answers once, in order (the libraries are asked in a loop).
write_answers() {
  local dl
  : > "$ANS"
  a() { printf '%s\t%s\n' "$1" "$2" >> "$ANS"; }
  yn() { if picked "$1"; then echo y; else echo n; fi; }
  # Jellyfin
  a "Jellyfin needs its first-run setup" 1
  a "Server name" "$SERVER_NAME"
  a "Admin username" "$ADMIN"
  a "Admin password" "$ADMIN_PW"
  a "Same password again" "$ADMIN_PW"
  a "Jellyfin admin username" "$ADMIN"
  a "Password for $ADMIN" "$ADMIN_PW"
  # Libraries: the downloads folder is a library unless Sonarr and Radarr move what's finished.
  if picked arr; then dl=n; else dl=y; fi
  a "Show finished downloads in Jellyfin?" "$dl"
  a "Add a library?" y
  if [[ -n $MOVIES ]]; then a "+What's in it?" 1; a "+Library name" Movies; a "+Folder, as a full path" "$MOVIES"; fi
  if [[ -n $SHOWS ]]; then a "+What's in it?" 2; a "+Library name" Shows; a "+Folder, as a full path" "$SHOWS"; fi
  if [[ -n $ANIME ]]; then a "+What's in it?" 3; a "+Library name" Anime; a "+Folder, as a full path" "$ANIME"; fi
  a "What's in it?" 4
  a "Let Shoko rename and move files" n
  # Plugins
  a "OpenSubtitles.com username" "$OS_USER"
  a "OpenSubtitles.com password" "$OS_PW"
  if [[ -n $ANILIST_ID ]]; then a "AniList client ID" "$ANILIST_ID"; fi
  # Hardware transcoding: a driver, but no restart in the middle of the run.
  a "Install NVIDIA's driver now?" y
  a "Restart now?" n
  a "Let Jellyfin transcode on" y
  # Shoko
  a "Set up Shoko now?" y
  a "Shoko username" "$SHOKO_USER"
  a "Shoko password" "$SHOKO_PW"
  a "AniDB username" "$ANIDB_USER"
  a "AniDB password" "$ANIDB_PW"
  # Jellyseerr and Automation
  a "Your email, for your Jellyseerr account" "$EMAIL"
  a "Set up Sonarr, Radarr, and Prowlarr?" "$(yn arr)"
  a "Add Recyclarr" n
  # The VPN for downloads (./setup.sh vpn runs only when it's ticked): the file named here, or
  # nothing changes when it's on already.
  if picked vpn; then
    a "Set up the VPN for downloads now?" y
    a "Path to the .conf file from Proton" "$VPN_FILE"
    a "Which WireGuard config?" 2
    a "The VPN is on. What now?" 1
    a "Try another file?" n
  fi
  # Headless (the firewall went on with install.sh, when ticked), and sign-in security
  a "Turn on wapa-box's firewall?" "$(yn firewall)"
  a "Close Jellyfin's port 8096 to the network?" "$(yn lockdown)"
  a "Keep it closed?" "$(yn lockdown)"
  # HTTPS
  a "Set up HTTPS now?" y
  a "Your domain" "$DOMAIN"
  a "Name for wapa-box" "$HTTPS_NAME"
  if [[ -n $CF_TOKEN ]]; then a "Keep the Cloudflare token saved in" n; else a "Keep the Cloudflare token saved in" y; fi
  a "Cloudflare API token" "$CF_TOKEN"
  a "Type the token again?" n
  a "Save it anyway?" n
  a "Get a new one anyway?" n
  a "Email address (Enter for none)" "$LE_EMAIL"
  a "Try a renewal now?" n
}

# ---------- The run ----------

# sudo once, after the summary, kept fresh until this ends (the steps' own sudo then never asks).
sudo_up() {
  (( EUID )) || return 0
  if ! sudo -n true 2>/dev/null; then
    say "sudo asks for your own password on this server: the one $ME signs in to Linux with."
    sudo -v || die "sudo didn't take the password. Nothing was installed."
  fi
  ( while kill -0 "$$" 2>/dev/null; do sudo -n true 2>/dev/null || exit 0; sleep "${WAPA_SUDO_EVERY:-60}"; done ) </dev/null >/dev/null 2>&1 &
  keep=$!
}

warnings=() rest=()
# step KEY TITLE COMMAND...: runs one part with its output in its own log; quiet unless it fails.
step() {
  local key=$1 title=$2 log=$LOGS/$1.log rc=0 line start
  shift 2
  printf '\n==== %s  %s\n' "$(date -Is)" "$title" >> "$log"
  start=$(wc -l < "$log")
  if [[ $key == install ]]; then
    # In view: an AUR build can still ask for the sudo password once (TODO.md, section K).
    say "$title"
    "$@" 2>&1 | tee -a "$log" || rc=${PIPESTATUS[0]}
  elif [[ $UI == gum ]]; then
    # shellcheck disable=SC2016   # expanded by that bash, not this one
    WAPA_STEP_LOG=$log gum spin --spinner dot --title "$title" -- bash -c 'exec "$@" >>"$WAPA_STEP_LOG" 2>&1 </dev/null' _ "$@" || rc=$?
  else
    printf '%s..%s %s\n' "$R" "$N" "$title" >&2
    "$@" >>"$log" 2>&1 </dev/null || rc=$?
  fi
  # setup.sh's warnings ("   ! ...") from this run, for the list at the end.
  while IFS= read -r line; do warnings+=("$title: ${line#*! }"); done < <(tail -n "+$((start + 1))" "$log" | sed 's/\x1b\[[0-9;]*m//g' | grep -E '^ +! ' || true)
  if (( rc )); then
    printf '\n%sx %s stopped.%s The end of its log:\n' "$R" "$title" "$N" >&2
    tail -n 15 "$log" | sed 's/^/    /' >&2
    printf '\n   The whole log: %s\n' "$log" >&2
    case $key in
      install) printf '   To run it again: sudo ./install.sh (with the same options), then ./setup.sh for the rest.\n' >&2 ;;
      ddns) printf '   To run just that again: sudo DDNS=on ./install.sh\n' >&2 ;;
      *) printf '   To run just that step again (it asks its questions one at a time): ./setup.sh %s\n' "$key" >&2
         if (( ${#rest[@]} )); then printf '   Then the steps after it: ./setup.sh %s\n' "${rest[*]}" >&2; fi ;;
    esac
    exit 1
  fi
  printf '%s+%s %s\n' "$R" "$N" "$title" >&2
}

run_all() {
  local flags=() env=(WAPA_WIZARD=1 WAPA_UNATTENDED=1 "PORT=$PORT") steps=() s
  if picked seerr; then flags+=(--with-seerr); env+=(SEERR_URL=http://127.0.0.1:5055); fi
  if picked transmission; then flags+=(--with-transmission); env+=(TR_URL=http://127.0.0.1:9091 "DOWNLOAD_DIR=$DOWNLOADS")
    if [[ $TR_ACCESS == 2 ]]; then env+=(TR_ACCESS=admins); else env+=(TR_ACCESS=users); fi; fi
  if picked arr; then flags+=(--with-arr --with-recyclarr); fi
  if picked shoko; then flags+=(--with-shoko); fi
  if picked games; then flags+=(--with-games); fi
  if picked minecraft; then flags+=(--with-minecraft); if [[ $MC_EULA == 1 ]]; then flags+=(--accept-minecraft-eula); fi; fi
  if picked samba; then flags+=(--with-samba); fi
  if picked kiosk; then flags+=(--with-kiosk); fi
  if picked firewall; then env+=(FIREWALL=on); fi

  steps=(jellyfin libraries plugins gpu)
  if picked shoko; then steps+=(shoko); fi
  if picked seerr; then steps+=(seerr); fi
  if picked arr; then steps+=(arr); fi
  if picked vpn && picked transmission; then steps+=(vpn); fi
  if picked headless; then steps+=(headless); fi
  steps+=(security)
  if picked https; then steps+=(https); fi

  mkdir -p "$LOGS"
  say "Installing. Each part keeps a log in $LOGS"
  rest=("${steps[@]}")
  step install "Installing the apps (the longest part, about 15 minutes)" sudo env "${env[@]}" bash "$INSTALL" "${flags[@]}"
  # A backup from the old box (the USB installer copied it in): its accounts and data back before
  # the steps, which then find Jellyfin and the rest already set up and sign in to them.
  if [[ -n $RESTORE ]]; then
    step restore "Bringing back your backup" sudo "$BACKUP_HELPER" restore "$RESTORE"
  fi
  # Plain names: the first-boot page shows these to people who may not know Linux or the apps.
  local -A title=([jellyfin]="Setting up Jellyfin and your account" [libraries]="Adding your media folders"
    [plugins]="Adding Jellyfin's extras (subtitles, anime details)" [gpu]="Getting the graphics chip ready for video"
    [shoko]="Setting up anime matching (Shoko)" [seerr]="Setting up Requests" [arr]="Setting up automatic downloads"
    [vpn]="Sending downloads through the VPN" [headless]="Making it run without a keyboard or mouse"
    [security]="Turning on sign-in protection" [https]="Getting the certificate for secure access from outside")
  for s in "${steps[@]}"; do
    rest=("${rest[@]:1}")
    step "$s" "${title[$s]}" env "WAPA_ANSWERS=$ANS" bash "$SETUP" "$s"
  done
  if picked ddns; then
    if grep -qs '^HTTPS=on$' "${WAPA_CONF:-/etc/wapa-box.conf}"; then
      step ddns "Keeping your web address pointed at home" sudo env WAPA_WIZARD=1 WAPA_UNATTENDED=1 DDNS=on bash "$INSTALL"
    else
      warnings+=("Dynamic DNS: not on, since HTTPS isn't set up (./setup.sh https, then sudo DDNS=on ./install.sh)")
    fi
  fi
}

# The passwords, for --unattended only: from its file, never from the saved answers.
load_secrets() {
  local line k v
  while IFS= read -r line || [[ -n $line ]]; do
    [[ $line =~ ^(ADMIN_PW|SHOKO_PW|ANIDB_PW|OS_PW|CF_TOKEN|RESTORE)=(.*)$ ]] || continue
    k=${BASH_REMATCH[1]} v=${BASH_REMATCH[2]}
    printf -v "$k" '%s' "$v"
  done < "$1"
}

# ---------- Questions, summary, run ----------

if [[ -n $unattended ]]; then
  load_answers "$unattended"
  load_secrets "$unattended"
  [[ -n $ADMIN_PW ]] || die "$unattended has no ADMIN_PW, the password for Jellyfin and the rest."
  [[ $ADMIN =~ ^[A-Za-z0-9._@-]{1,64}$ ]] || die "$unattended: ADMIN isn't a name Jellyfin takes."
  [[ -z $RESTORE || $RESTORE =~ ^wapa-box-settings-[0-9]{8}-[0-9]{6}\.tar\.zst$ ]] || die "$unattended: RESTORE isn't a backup's name."
  say "Setting up wapa-box with the answers in $unattended"
else
  load_answers "$from"
  while :; do
    ask_all
    page "4/4  Summary"
    if ui_confirm "$(summary)"; then break; fi
  done
fi
save_answers
write_answers
sudo_up
run_all

echo >&2
WAPA_ANSWERS=$ANS bash "$SETUP" status 2>&1 </dev/null | sed -n '/STATUS/,$p' >&2 || true
if (( ${#made[@]} )); then
  printf '\n%sPasswords made for you (shown this once; write them down):%s\n' "$R" "$N" >&2
  for m in "${made[@]}"; do v=${m##*|}; printf '   %-22s %s\n' "${m%%|*}" "${!v}" >&2; done
fi
if (( ${#warnings[@]} )); then
  printf '\n%sWorth a look:%s\n' "$R" "$N" >&2
  printf '   - %s\n' "${warnings[@]}" >&2
fi
printf '\n%s+%s Done. ./setup.sh check looks for problems; ./setup.sh STEP runs one step again.\n' "$R" "$N" >&2
