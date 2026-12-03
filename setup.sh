#!/usr/bin/env bash
# wapa-box setup wizard for Arch Linux.
# Gets wapa-box from GitHub (or updates it), installs it with the options you pick, and walks you
# through Jellyfin's first-run setup, your media folders, plugins, Shoko, Jellyseerr, downloads,
# optional automation (Sonarr, Radarr, Prowlarr), and sign-in security.
# Each step checks what's already done, so it's safe to run again.
#
#   ./setup.sh                  every step, in order
#   ./setup.sh plugins shoko    only some steps: source install jellyfin libraries plugins gpu shoko seerr arr headless kiosk security https check status
#   ./setup.sh check            look for problems and offer to fix them
#   ./setup.sh anime            the anime library alone: AniList (and Shoko) first in its metadata order,
#                               and Jellyfin's Shoko plugin on for it (the plugins and shoko steps do this too)
#   ./setup.sh unlock NAME      switch two-factor off for one account (phone and recovery codes lost)
#   ./setup.sh vpn [FILE]       optional: downloads through Proton VPN (only when asked for; FILE is
#                               Proton's WireGuard .conf, or paste it when asked)
#   ./setup-tui.sh              every question first, on screens, then the steps run by themselves
#
# From scratch, without a copy yet (the repository is private, so sign in to GitHub first):
#   sudo pacman -Syu --needed git github-cli && gh auth login
#   gh repo clone meryl-beep/wapa-box ~/wapa-box && ~/wapa-box/setup.sh
#
# WAPA_REPO (owner/name), WAPA_URL (any git URL), WAPA_BRANCH, and WAPA_DIR (default ~/wapa-box)
# change where it gets wapa-box from.
set -euo pipefail
umask 022   # whatever it was started with: what it writes for others must be readable by them

REPO=${WAPA_REPO:-meryl-beep/wapa-box}
URL=${WAPA_URL:-https://github.com/$REPO.git}
DIR=${WAPA_DIR:-$HOME/wapa-box}
JF=${WAPA_JF:-http://127.0.0.1:8096}
SHOKO=${WAPA_SHOKO:-http://127.0.0.1:8111}
CONF=${WAPA_CONF:-/etc/wapa-box.conf}
# Where the media folders step offers to put Movies, Shows, and Anime.
MEDIA=${WAPA_MEDIA:-/srv/media}
# Automatic wapa-box updates: their Jellyfin key (root only), setting, and last result.
JF_KEY_FILE=${WAPA_JF_KEY:-/etc/wapa-box-jellyfin.key}
AUTO_SETTING=${WAPA_STATE:-/var/lib/wapa-box}/auto-update.json
AUTO_STATUS=${WAPA_STATE:-/var/lib/wapa-box}/autoupdate.json
STEPS=(source install jellyfin libraries plugins gpu shoko seerr arr headless kiosk security https check status)
ARGS=("$@")
ME=${SUDO_USER:-${USER:-$(id -un)}}

# Where this script lives, when it runs from a copy of the repository rather than from a pipe.
SRC=
if [[ -n ${BASH_SOURCE[0]:-} && -f ${BASH_SOURCE[0]} ]]; then
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  if [[ -f $here/install.sh ]]; then SRC=$here; fi
fi

# ---------- Output and questions ----------

R=$'\033[1;31m' D=$'\033[2m' N=$'\033[0m'
say() { printf '%s::%s %s\n' "$R" "$N" "$*"; }
ok() { printf '   %s+%s %s\n' "$R" "$N" "$*"; }
warn() { printf '   \033[1;33m!\033[0m %s\n' "$*"; }
note() { printf '   %s\n' "$@"; }
die() {
  printf '%serror:%s %s\n' "$R" "$N" "$*" >&2
  if [[ -n ${SETUP_LOG:-} ]]; then printf 'The full log is in %s\n' "$SETUP_LOG" >&2; fi
  # Questions are asked inside $(...), where exit only ends that subshell: stop the script too.
  if (( BASH_SUBSHELL > 0 )); then kill -USR1 $$; fi
  exit 1
}
trap 'exit 1' USR1

# Step heading: "── [3/14] JELLYFIN ─────────── Erstes Setup"
header() {
  local n=1 s text rule=''
  for s in "${STEPS[@]}"; do [[ $s == "$1" ]] && break; n=$((n + 1)); done
  text="[$n/${#STEPS[@]}] ${2^^} "
  while (( ${#rule} < 52 - ${#text} )); do rule+='-'; done
  printf '\n%s── %s%s%s %s%s%s\n\n' "$R" "$text" "${rule//-/─}" "$N" "$D" "$3" "$N"
}

# Answers given up front (setup-tui.sh): WAPA_ANSWERS names a private file of "question<TAB>answer"
# lines, where the question is the start of what's asked. A line starting with + answers once
# (in order, for questions asked again in a loop). With it, nothing reads the terminal: a question
# with no line takes its offered answer, and a password with none stops the step.
preset() {
  [[ -n ${WAPA_ANSWERS:-} && -r $WAPA_ANSWERS ]] || return 1
  local q a n=0 used
  used=" $(tr '\n' ' ' 2>/dev/null < "$WAPA_ANSWERS.used" || true) "
  while IFS=$'\t' read -r q a; do
    n=$((n + 1))
    if [[ $q == +* ]]; then [[ $used != *" $n "* && $1 == "${q#+}"* ]] || continue; echo "$n" >> "$WAPA_ANSWERS.used"
    else [[ -n $q && $1 == "$q"* ]] || continue; fi
    printf '%s\n' "$a"
    return 0
  done < "$WAPA_ANSWERS"
  return 1
}
# Questions read from the terminal, even when this script itself arrives through a pipe.
if [[ -z ${WAPA_ANSWERS:-} ]] && ! { exec 3<"${WAPA_TTY:-/dev/tty}"; } 2>/dev/null; then die "setup.sh asks questions, so run it in a terminal."; fi
ask() {
  local a
  if [[ -n ${WAPA_ANSWERS:-} ]]; then
    a=$(preset "$1") || a=${2-}
    printf '%s?%s %s: %s\n' "$R" "$N" "$1" "$a" >&2
    printf '%s\n' "$a"
    return
  fi
  printf '%s?%s %s%s: ' "$R" "$N" "$1" "${2:+ ${D}[$2]$N}" >&2
  read -r -u 3 a || die "No answer (the input ended)."
  printf '%s\n' "${a:-${2-}}"
}
secret() {
  local a
  if [[ -n ${WAPA_ANSWERS:-} ]]; then preset "$1" || die "No answer was given for: $1"; return; fi
  printf '%s?%s %s: ' "$R" "$N" "$1" >&2
  read -rs -u 3 a || die "No answer (the input ended)."
  printf '\n' >&2
  printf '%s\n' "$a"
}
yes_no() {
  local a
  a=$(ask "$1 (y/n)" "${2:-y}")
  [[ ${a,,} == y* ]]
}
# Numbered choice; prints the number picked.
choose() {
  local q=$1 def=$2 i=1 a o
  shift 2
  for o in "$@"; do printf '   %s%d%s  %s\n' "$R" "$i" "$N" "$o" >&2; i=$((i + 1)); done
  while :; do
    a=$(ask "$q" "$def") || exit 1
    if [[ $a =~ ^[0-9]+$ ]] && (( a >= 1 && a <= $# )); then break; fi
    printf '   Pick a number from 1 to %d.\n' "$#" >&2
  done
  printf '%s\n' "$a"
}
# Asks until the answer passes a test, explaining what's wanted when it doesn't.
#   ask_until "Port for wapa-box" 8080 is_port "a number from 1 to 65535"
ask_until() {
  local q=$1 def=$2 test=$3 want=$4 a
  while :; do
    a=$(ask "$q" "$def") || exit 1
    if "$test" "$a"; then printf '%s\n' "$a"; return; fi
    if [[ -n ${WAPA_ANSWERS:-} ]]; then die "The answer to \"$q\" should be $want."; fi
    printf '   That should be %s.\n' "$want" >&2
  done
}
is_port() { [[ $1 =~ ^[0-9]+$ ]] && (( $1 >= 1 && $1 <= 65535 )); }
# The same address check install.sh makes.
is_url() { [[ $1 =~ ^https?://([A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$ ]]; }
is_dir_path() { [[ $1 == /?* && $1 != *[\|\&]* ]]; }
pause() {
  local a
  [[ -z ${WAPA_ANSWERS:-} ]] || return 0
  printf '%s>%s %s ' "$R" "$N" "${1:-Press Enter to carry on.}" >&2
  read -r -u 3 a || true
}

# sudo's first password question of a run says which password it wants. Nothing is said when sudo
# doesn't have to ask (a password typed a moment ago, or a rule that lets you in without one).
sudo_told=''
sudo() {
  if [[ -z $sudo_told ]]; then
    sudo_told=1
    command sudo -n true </dev/null 2>/dev/null || note "sudo asks for your own password on this server (the one you sign in with)." >&2
  fi
  # With answers given up front, nobody is there to answer pacman or install.sh's questions.
  if [[ -n ${WAPA_ANSWERS:-} && ${1:-} == pacman ]]; then set -- pacman --noconfirm "${@:2}"
  elif [[ -n ${WAPA_ANSWERS:-} && ${1:-} == env ]]; then set -- env WAPA_UNATTENDED=1 "${@:2}"; fi
  command sudo "$@"
}
# sudo once per run: asked up front, then kept fresh in the background (sudo forgets a password
# after 5 minutes, and the AUR builds and Jellyfin's setup take longer than that). The keepalive
# stops when setup.sh ends, however it ends.
sudo_keep=''
sudo_once() {
  (( EUID )) || return 0
  sudo_told=1
  if ! command sudo -n true </dev/null 2>/dev/null; then
    note "sudo asks for your own password on this server: the one $ME signs in to Linux with," \
      "not a GitHub or Jellyfin password. It asks once; setup.sh keeps it for the rest of this run."
    command sudo -v || die "sudo didn't take the password, and setup.sh needs it. Run this again to retry."
  fi
  (
    trap 'kill "$s" 2>/dev/null; exit 0' TERM
    while :; do
      sleep "${WAPA_SUDO_EVERY:-60}" & s=$!
      wait "$s"
      kill -0 "$$" 2>/dev/null && command sudo -n true 2>/dev/null || exit 0
    done
  ) </dev/null >/dev/null 2>&1 &
  sudo_keep=$!
}
sudo_stop() {
  if [[ -n $sudo_keep ]]; then kill "$sudo_keep" 2>/dev/null || true; sudo_keep=''; fi
}

# A setting install.sh saved in /etc/wapa-box.conf, or the default.
saved() {
  local v=
  if [[ -r $CONF ]]; then v=$(sed -n "s/^$1=//p" "$CONF" | tail -n 1); fi
  printf '%s\n' "${v:-${2-}}"
}
uri() { jq -rn --arg s "$1" '$s | @uri'; }

# ---------- Before anything ----------

# Everything shown also goes to a log (answers to password questions never appear in it). A run
# that restarts itself after an update keeps writing to the same one.
if [[ -z ${SETUP_LOG:-} ]]; then
  SETUP_LOG=${XDG_CACHE_HOME:-$HOME/.cache}/wapa-box/setup.log
  mkdir -p "$(dirname "$SETUP_LOG")"
  export SETUP_LOG
  exec > >(tee -a "$SETUP_LOG") 2>&1
  printf '\n==== %s  setup.sh %s\n' "$(date -Is)" "${ARGS[*]}" >> "$SETUP_LOG"
fi

printf '\n%s  (( * ))  WAPA-BOX // SETUP%s\n%s           Einrichtung · Arch Linux%s\n' "$R" "$N" "$D" "$N"

command -v pacman >/dev/null || die "This is for Arch Linux; pacman wasn't found."
if (( EUID == 0 )); then
  warn "Running as root. Run setup.sh as your normal user; it asks for sudo when it needs it. (Jellyseerr's AUR build can't run as root.)"
fi
# A fresh Arch has no sudo, and setup.sh asks for it whenever it changes the system.
# (type -P: the program itself, not the sudo function above.)
if ! type -P sudo >/dev/null; then
  if (( EUID == 0 )); then
    yes_no "setup.sh needs sudo. Install it now?" y || die "Install sudo, then run this again."
    pacman -Syu --needed sudo
  else
    die "setup.sh needs sudo, which isn't installed. As root (su -): pacman -S sudo, then let your user use it:" \
      "usermod -aG wheel $ME, and EDITOR=nano visudo (remove the # before %wheel ALL=(ALL:ALL) ALL). Log in again, then run this again."
  fi
fi
# The saved settings must be readable, or every step would quietly act as if nothing were installed.
# (First boot once left them readable by root alone.)
if [[ -e $CONF && ! -r $CONF ]]; then
  warn "$CONF is readable by root alone. Making it readable again (it holds no passwords)."
  sudo chmod go+r -- "$CONF" || die "Couldn't fix it. Run: sudo chmod 644 $CONF, then run this again."
fi
missing=()
for c in git jq curl; do command -v "$c" >/dev/null || missing+=("$c"); done
if (( ${#missing[@]} )); then
  say "setup.sh needs ${missing[*]}."
  yes_no "Install them now? (Arch updates the whole system along with them.)" y || die "Install ${missing[*]}, then run this again."
  sudo pacman -Syu --needed "${missing[@]}"
fi

want=("${ARGS[@]}")
# ./setup.sh unlock NAME runs on its own, and never as part of the normal run.
UNLOCK_WHO=
if [[ " ${want[*]} " == *" unlock "* ]]; then
  (( ${#want[@]} == 2 )) && [[ ${want[0]} == unlock && -n ${want[1]} ]] || die "Usage: ./setup.sh unlock <account name>, on its own"
  UNLOCK_WHO=${want[1]} want=(unlock)
fi
# ./setup.sh vpn [FILE]: the VPN for downloads is optional, so it never runs unless named. A word
# after it that isn't a step is the WireGuard config's file.
VPN_FILE=
for i in "${!want[@]}"; do
  if [[ ${want[i]} == vpn && -n ${want[i + 1]:-} && " ${STEPS[*]} " != *" ${want[i + 1]} "* ]]; then
    VPN_FILE=${want[i + 1]}
    unset 'want[i + 1]'
    want=("${want[@]}")
    break
  fi
done
(( ${#want[@]} )) || want=("${STEPS[@]}")
# anime and vpn run only when named (the plugins and Shoko steps already do anime in a full run).
for s in "${want[@]}"; do [[ " ${STEPS[*]} " == *" $s "* || $s == anime || $s == vpn || ( $s == unlock && -n $UNLOCK_WHO ) ]] || die "Unknown step: $s (steps: ${STEPS[*]} vpn anime)"; done
runs() { [[ " ${want[*]} " == *" $1 "* ]]; }

TMP=$(mktemp -d)
trap 'sudo_stop; rm -rf -- "$TMP"' EXIT
host=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')
host=${host:-$(uname -n)}

# ---------- 1. Source: GitHub ----------

# Extra git settings for this run only (a token pasted below), kept in the environment so the
# token doesn't show in the process list.
git_env=()
gitx() (
  if (( ${#git_env[@]} )); then export "${git_env[@]}"; fi
  GIT_TERMINAL_PROMPT=0 git "$@"
)

# Makes sure git can read the repository: already signed in, an SSH key, the GitHub CLI, or a token.
github_auth() {
  gitx ls-remote --heads "$URL" >/dev/null 2>&1 && return 0
  if [[ $URL == https://github.com/* ]] &&
     ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -T git@github.com 2>&1 | grep -q 'successfully authenticated'; then
    URL="git@github.com:${URL#https://github.com/}"
    gitx ls-remote --heads "$URL" >/dev/null 2>&1 && return 0
  fi
  say "Can't read $URL yet. The repository is private, so git has to sign in to GitHub."
  case $(choose "How do you want to sign in?" 1 \
    "GitHub CLI: a one-time code you enter at github.com, remembered for later updates (recommended)" \
    "Paste a personal access token with read access (used for this run only)" \
    "Quit") in
    1) command -v gh >/dev/null || sudo pacman -Syu --needed github-cli
       # BROWSER=true: gh would otherwise try to open a browser here, and a server has none.
       note "It shows a code. On your phone or computer open https://github.com/login/device and enter it." \
         "(When it says to press Enter, do: no browser opens on this server.)"
       BROWSER=true gh auth login --hostname github.com --git-protocol https --web <&3
       gh auth setup-git ;;
    2) local tok
       tok=$(secret "Token")
       git_env=(GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader
         "GIT_CONFIG_VALUE_0=Authorization: Basic $(printf 'x-access-token:%s' "$tok" | base64 -w0)") ;;
    3) exit 0 ;;
  esac
  gitx ls-remote --heads "$URL" >/dev/null 2>&1 || die "Still can't read $URL. Check the sign-in, and that your account can see $REPO."
}

# The branch to clone: WAPA_BRANCH, or a choice when the repository has more than one.
pick_branch() {
  if [[ -n ${WAPA_BRANCH:-} ]]; then printf '%s\n' "$WAPA_BRANCH"; return; fi
  local heads i def=1 n
  mapfile -t heads < <(gitx ls-remote --heads "$URL" | sed 's|.*refs/heads/||')
  if (( ${#heads[@]} < 2 )); then printf '%s\n' "${heads[0]:-main}"; return; fi
  for i in "${!heads[@]}"; do [[ ${heads[i]} == main ]] && def=$((i + 1)); done
  n=$(choose "Which branch?" "$def" "${heads[@]}")
  printf '%s\n' "${heads[n - 1]}"
}

step_source() {
  header source "Get wapa-box" "Quelle"
  if [[ -n $SRC ]]; then
    local br behind
    if [[ ! -d $SRC/.git ]]; then warn "$SRC isn't a git clone, so it can't update from GitHub. Carrying on with it."; return; fi
    br=$(git -C "$SRC" rev-parse --abbrev-ref HEAD)
    say "Using $SRC (branch $br, $(git -C "$SRC" log -1 --format='%h from %cs'))"
    if [[ -n ${WAPA_UPDATED:-} ]]; then ok "Up to date with GitHub"; return; fi
    URL=$(git -C "$SRC" remote get-url origin 2>/dev/null || printf '%s' "$URL")
    if ! gitx -C "$SRC" fetch -q origin "$br" 2>/dev/null; then
      github_auth
      gitx -C "$SRC" fetch -q origin "$br" || { warn "Couldn't check GitHub for updates; carrying on with this copy."; return; }
    fi
    behind=$(git -C "$SRC" rev-list --count "HEAD..origin/$br" 2>/dev/null || echo 0)
    if (( behind == 0 )); then ok "Up to date with GitHub"; return; fi
    git -C "$SRC" log --format='     %h %s' "HEAD..origin/$br" | head -n 12
    if yes_no "Pull $behind update(s) from GitHub?" y; then
      gitx -C "$SRC" pull --ff-only -q origin "$br" || die "git pull failed. Sort it out in $SRC, then run this again."
      ok "Updated. Starting the new version of setup"
      WAPA_UPDATED=1 exec bash "$SRC/setup.sh" "${ARGS[@]}"
    fi
    return
  fi

  # Running from a pipe: use the copy in $DIR, or clone one there.
  if [[ -d $DIR/.git ]]; then
    say "Found a copy in $DIR"
    exec bash "$DIR/setup.sh" "${ARGS[@]}"
  fi
  say "Getting wapa-box from $URL into $DIR"
  github_auth
  local br
  br=$(pick_branch)
  gitx clone -q -b "$br" "$URL" "$DIR" || die "git clone failed."
  ok "Cloned branch $br"
  WAPA_UPDATED=1 exec bash "$DIR/setup.sh" "${ARGS[@]}"
}

# ---------- 2. Install ----------

# Packages from the AUR (Arch's user-made packages) build with an AUR helper, which plain Arch
# doesn't have. install.sh adds paru first when there's none; this asks before it does.
# $1: what needs the AUR. True when it can go ahead.
aur_ready() {
  if command -v paru >/dev/null || command -v yay >/dev/null; then return 0; fi
  if (( EUID == 0 )); then
    warn "$1 builds from the AUR, which can't run as root. Run setup.sh as your normal user for it."
    return 1
  fi
  note "$1 comes from the AUR (Arch's user-made packages), which needs an AUR helper, and there isn't one yet." \
    "install.sh can add paru, a common one: it builds it as you, with base-devel and git from Arch's repos."
  yes_no "Add paru?" y
}

step_install() {
  header install "Install" "Installation"
  local port seerr env=(WAPA_WIZARD=1) flags=() def=3
  port=$(ask_until "Port for wapa-box" "$(saved PORT 8080)" is_port "a number from 1 to 65535")

  seerr=$(saved SEERR_URL)
  if pacman -Q jellyseerr >/dev/null 2>&1 || pacman -Q seerr >/dev/null 2>&1; then def=1; elif [[ -n $seerr ]]; then def=2; fi
  note "Requests let you ask for missing titles from wapa-box's search. Jellyseerr passes them to Radarr and Sonarr."
  case $(choose "Requests" "$def" \
    "Install Jellyseerr on this machine (builds from the AUR, takes several minutes)" \
    "Use a Jellyseerr I already run" \
    "No requests") in
    1) if pacman -Q seerr >/dev/null 2>&1 || pacman -Q jellyseerr >/dev/null 2>&1 || aur_ready Jellyseerr; then
         flags+=(--with-seerr); env+=(SEERR_URL=http://127.0.0.1:5055)
       else
         note "No requests for now. ./setup.sh install asks again."
         env+=(SEERR_URL=)
       fi ;;
    2) env+=("SEERR_URL=$(ask_until "Jellyseerr address" "$seerr" is_url "an address like http://192.168.1.20:5055")") ;;
    3) env+=(SEERR_URL=) ;;
  esac

  note "Shoko Server matches anime files against AniDB, so titles and episode numbers come out right."
  if [[ -e /etc/systemd/system/shoko-server.service ]]; then
    if yes_no "Update Shoko Server to its newest release?" y; then flags+=(--with-shoko); fi
  elif yes_no "Install Shoko Server for anime?" y; then
    flags+=(--with-shoko)
  fi

  # Downloads: Transmission here, one elsewhere, or none. A first run suggests installing it.
  local tr dir pw='' downloads=true
  tr=$(saved TR_URL)
  def=1
  if pacman -Q transmission-cli >/dev/null 2>&1; then def=1; elif [[ -n $tr ]]; then def=2; elif [[ -r $CONF ]]; then def=3; fi
  note "Downloads: wapa-box's Downloads page starts, pauses, and removes downloads in Transmission."
  case $(choose "Downloads" "$def" "Install Transmission on this machine" "Use a Transmission I already run" "No downloads") in
    1) flags+=(--with-transmission)
       dir=$(ask_until "Folder for downloads" "$(saved DOWNLOAD_DIR /srv/downloads)" is_dir_path "a full path, like /srv/downloads")
       env+=(TR_URL=http://127.0.0.1:9091 "DOWNLOAD_DIR=$dir") ;;
    2) env+=("TR_URL=$(ask_until "Transmission address" "$tr" is_url "an address like http://192.168.1.20:9091")")
       if yes_no "Does that Transmission ask for a username and password?" n; then
         env+=("TR_USER=$(ask "Transmission username")")
         pw=$(secret "Transmission password")
       fi ;;
    3) env+=(TR_URL=); downloads=false ;;
  esac
  if $downloads; then
    def=1
    if [[ $(saved TR_ACCESS) == admins ]]; then def=2; fi
    case $(choose "Who can use the Downloads page?" "$def" "Everyone who can sign in to wapa-box" "Only Jellyfin admins") in
      1) env+=(TR_ACCESS=users) ;;
      2) env+=(TR_ACCESS=admins) ;;
    esac
  fi

  # Samba: the media and download folders as network shares, for computers at home only.
  note "Samba shares the media and download folders with computers at home (read-only at first). Share users are added later, in the server tools."
  if yes_no "Share them on the home network (Samba)?" "$([[ $(saved WITH_SAMBA) == yes ]] && echo y || echo n)"; then
    flags+=(--with-samba)
  elif [[ $(saved WITH_SAMBA) == yes ]]; then
    flags+=(--without-samba)
  fi

  # Minecraft: a server for friends, off unless asked for. It starts only once the owner agrees to
  # Mojang's EULA, asked here (No unless answered yes before).
  note "A Minecraft server lets friends play on this machine (Java edition, Paper), managed in the server tools." \
    "It needs about 4 GB of memory, and is open to the home network only until you let friends outside in."
  if yes_no "Run a Minecraft server?" "$([[ $(saved WITH_MINECRAFT) == yes ]] && echo y || echo n)"; then
    flags+=(--with-minecraft)
    if [[ $(saved MC_EULA) != yes ]]; then
      note "Minecraft's server only runs if you agree to Mojang's EULA: https://aka.ms/MinecraftEULA" \
        "Without it, the server is installed but doesn't start (sudo ./install.sh --accept-minecraft-eula later)."
      if yes_no "Do you agree to Mojang's Minecraft EULA?" n; then flags+=(--accept-minecraft-eula); fi
    fi
  elif [[ $(saved WITH_MINECRAFT) == yes ]]; then
    flags+=(--without-minecraft)
  fi

  env+=("PORT=$port")
  say "Running install.sh"
  # A Transmission password travels in the environment, not on sudo's command line.
  if [[ -n $pw ]]; then
    TR_PASS=$pw sudo --preserve-env=TR_PASS env "${env[@]}" bash "$SRC/install.sh" "${flags[@]}"
  else
    sudo env "${env[@]}" bash "$SRC/install.sh" "${flags[@]}"
  fi
}

# ---------- 3. Jellyfin ----------

# Jellyfin's API, signed in once JF_TOKEN is set. The header sits in a private file so the token
# stays out of the process list. Quiet on errors: every caller says what went wrong itself.
JF_TOKEN=
jf_auth() {
  printf 'Authorization: MediaBrowser Client="wapa-box setup", Device="setup.sh", DeviceId="wapa-box-setup", Version="1"%s\n' \
    "${JF_TOKEN:+, Token=\"$JF_TOKEN\"}" > "$TMP/auth"
}
jf() {
  local m=$1 p=$2
  shift 2
  curl -fs -X "$m" -H "@$TMP/auth" -H 'Content-Type: application/json' "$@" "$JF$p"
}
jf_info() {
  local _
  for _ in {1..60}; do curl -fsS "$JF/System/Info/Public" 2>/dev/null && return 0; sleep 2; done
  return 1
}

# Creates the admin and finishes Jellyfin's first-run wizard through its API.
jf_first_run() {
  local name user pw pw2 lang country
  name=$(ask "Server name" "$(uname -n)")
  user=$(ask "Admin username" "$ME")
  while :; do
    pw=$(secret "Admin password")
    if [[ -z $pw ]]; then warn "The password can't be empty."; continue; fi
    pw2=$(secret "Same password again")
    [[ $pw == "$pw2" ]] && break
    warn "Those didn't match."
  done
  lang=$(ask "Language for titles and descriptions (two letters)" en)
  country=$(ask "Country for ratings (two letters)" US)
  jf_auth
  # A Jellyfin that has just been installed answers "running" while it still sets up its database
  # (several minutes on a first start), and refuses the wizard until that's done: wait for it.
  local code='' i
  for ((i = 0; i < ${WAPA_JF_WAIT:-180}; i += 3)); do
    code=$(curl -s -o /dev/null -w '%{http_code}' -H "@$TMP/auth" "$JF/Startup/User" 2>/dev/null)
    [[ $code == 200 ]] && break
    (( i == 0 )) && say "Waiting for Jellyfin to finish starting (its first start sets up its database)"
    sleep 3
  done
  [[ $code == 200 ]] || die "Jellyfin refused its first-run setup (it answered ${code:-nothing}). Finish it at $(jf_page) instead."
  jq -n --arg n "$name" --arg l "${lang,,}" --arg c "${country^^}" \
    '{ServerName: $n, UICulture: "en-US", PreferredMetadataLanguage: $l, MetadataCountryCode: $c}' |
    jf POST /Startup/Configuration --data-binary @- >/dev/null || die "Jellyfin didn't take the server settings."
  JF_U=$user JF_P=$pw jq -n '{Name: env.JF_U, Password: env.JF_P}' |
    jf POST /Startup/User --data-binary @- >/dev/null || die "Jellyfin didn't take the admin user."
  jf POST /Startup/Complete -d '' >/dev/null || die "Jellyfin didn't finish its setup."
  ok "Created the admin $user and finished Jellyfin's setup"
  first_user=$user first_pw=$pw jf_admin=$user
}

# jf_admin: the admin this run made or last signed in as, offered when it has to sign in again.
# (The Linux user isn't offered: the admin often has another name.)
first_user='' first_pw='' jf_admin='' jf_pass=''
jf_sign_in() {
  local user=$first_user pw=$first_pw r _
  first_user='' first_pw=''
  JF_TOKEN=''
  jf_auth
  # The System page's Repair (repair.sh, WAPA_REPAIR) has nobody's password unless the page sent
  # one: it signs in with wapa-box's own Jellyfin key (an admin key, root only), when there is one.
  if [[ -n ${WAPA_REPAIR:-} && -z $user ]] && ! preset "Jellyfin admin username" >/dev/null && sudo test -s "$JF_KEY_FILE"; then
    JF_TOKEN=$(sudo cat -- "$JF_KEY_FILE" | tr -d '[:space:]')
    jf_auth
    if jf GET /System/Configuration >/dev/null 2>&1; then
      ok "Signed in to Jellyfin with wapa-box's own key"
      return 0
    fi
    warn "Jellyfin didn't take wapa-box's own key."
    JF_TOKEN=''
    jf_auth
  fi
  for _ in 1 2 3; do
    [[ -n $user ]] || user=$(ask "Jellyfin admin username" "$jf_admin")
    [[ -n $pw ]] || pw=$(secret "Password for $user")
    if r=$(JF_U=$user JF_P=$pw jq -n '{Username: env.JF_U, Pw: env.JF_P}' | jf POST /Users/AuthenticateByName --data-binary @- 2>/dev/null); then
      if [[ $(jq -r '.User.Policy.IsAdministrator' <<<"$r") == true ]]; then
        JF_TOKEN=$(jq -r .AccessToken <<<"$r")
        jf_auth
        jf_admin=$user jf_pass=$pw   # kept in memory for Jellyseerr's setup
        ok "Signed in to Jellyfin as $user"
        first_super "$r" "$user"
        return 0
      fi
      warn "$user isn't a Jellyfin administrator."
    else
      warn "Jellyfin didn't accept that username and password."
    fi
    user='' pw=''
  done
  die "Couldn't sign in to Jellyfin."
}

# While wapa-box has no super admin yet, the admin setup signs in with becomes the first: away
# from home they may use the System page and packages after signing in again with a two-factor
# code (auth/wapa-auth.py). Asked through nginx from this machine, which counts as home. $1: the
# sign-in's answer, $2: the name. Quiet when the sign-in service isn't there or says no.
first_super() {
  local port users uid
  systemctl cat wapa-box-auth.service >/dev/null 2>&1 || return 0
  port=$(saved PORT 8080)
  users=$(curl -fs --max-time 10 -H "@$TMP/auth" "http://127.0.0.1:$port/auth/2fa/users" 2>/dev/null) || return 0
  jq -e '(.super | type) == "array" and (.super | length) == 0' <<<"$users" >/dev/null 2>&1 || return 0
  uid=$(jq -r '.User.Id // empty' <<<"$1" | tr -d '-')
  [[ $uid =~ ^[0-9a-fA-F]{32}$ ]] || return 0
  if curl -fs --max-time 10 -X POST -H "@$TMP/auth" -H 'Content-Type: application/json' -d '{"On": true}' \
       "http://127.0.0.1:$port/auth/super/$uid" >/dev/null 2>&1; then
    ok "$2 is wapa-box's super admin: away from home, the System page and packages open after signing in again with a two-factor code"
  fi
}

# Steps that use Jellyfin's API sign in first when they run on their own.
need_jf() {
  [[ -n $JF_TOKEN ]] && return 0
  local info
  info=$(jf_info) || die "Jellyfin isn't answering on $JF. Check it with: systemctl status jellyfin"
  [[ $(jq -r .StartupWizardCompleted <<<"$info") == true ]] || die "Jellyfin's first-run setup isn't done yet. Run: ./setup.sh jellyfin"
  jf_sign_in
}

# Automatic wapa-box updates wait while someone is watching. They run on their own, with nobody's
# sign-in, so they ask Jellyfin with an API key of their own, kept where only root can read it.
jf_autoupdate_key() {
  local key
  if sudo test -s "$JF_KEY_FILE"; then ok "Automatic updates can see who is watching (their Jellyfin key is saved)"; return 0; fi
  if ! jf POST '/Auth/Keys?app=wapa-box-autoupdate' -d '' >/dev/null ||
     ! key=$(jf GET /Auth/Keys | jq -r '[.Items[]? | select(.AppName == "wapa-box-autoupdate")] | last | .AccessToken // empty') ||
     [[ -z $key ]]; then
    warn "Jellyfin didn't make a key for automatic updates. They still work, but can't wait for people watching."
    return 0
  fi
  printf '%s\n' "$key" | sudo install -D -m 600 -o root -g root /dev/stdin "$JF_KEY_FILE"
  ok "Made a Jellyfin key for automatic updates, so they wait while someone is watching ($JF_KEY_FILE, root only)"
}

# Jellyfin 10.11 and newer switch off, on a new install, the older ways an app can send its
# sign-in: the X-Emby-Authorization and X-Emby-Token headers, and api_key in the addresses of
# pictures, videos, and subtitles. wapa-box no longer needs them: its browser app sends
# "Authorization: MediaBrowser ..." and ApiKey=, which Jellyfin always accepts. This still turns
# them on, as a safety net for a browser that has an older copy of the app open, and because
# Sonarr's and Radarr's Jellyfin connection (install.sh) signs in with X-MediaBrowser-Token. Jellyfin keeps this in EnableLegacyAuthorization; older versions have no
# such setting. $1: quiet when it's already on. True when it's on.
# shellcheck disable=SC2120   # callers may pass "quiet"
jf_legacy_auth() {
  local cfg
  cfg=$(jf GET /System/Configuration) || { warn "Jellyfin wouldn't show its settings, so its legacy authorization wasn't checked (wapa-box doesn't need it)."; return 1; }
  if [[ $(jq -r 'if has("EnableLegacyAuthorization") then .EnableLegacyAuthorization else true end' <<<"$cfg") == true ]]; then
    [[ -n ${1:-} ]] || ok "Jellyfin's legacy authorization is on (wapa-box doesn't need it; it's a safety net for older copies of the app)"
    return 0
  fi
  if jq '.EnableLegacyAuthorization = true' <<<"$cfg" | jf POST /System/Configuration --data-binary @- >/dev/null; then
    ok "Turned on Jellyfin's legacy authorization, as a safety net for older copies of the app (wapa-box itself doesn't need it)"
  else
    note "Jellyfin didn't take its legacy authorization setting. That's fine: wapa-box doesn't need it."
    return 1
  fi
}

step_jellyfin() {
  header jellyfin "Jellyfin" "Erstes Setup"
  local info version
  info=$(jf_info) || die "Jellyfin isn't answering on $JF. Check it with: systemctl status jellyfin"
  # Before its first-run setup, Jellyfin doesn't say which version it is.
  version=$(jq -r '.Version // empty' <<<"$info")
  ok "Jellyfin${version:+ $version} is running"
  if [[ $(jq -r .StartupWizardCompleted <<<"$info") == true ]]; then
    ok "Its first-run setup is done"
  else
    case $(choose "Jellyfin needs its first-run setup. Where do you want to do it?" 1 \
      "Here in the terminal (asks for an admin name and password)" \
      "In a browser at $(jf_page)") in
      1) jf_first_run ;;
      2) note "Open $(jf_page) and go through the wizard. You can skip adding libraries; the next step does that."
         until [[ $(curl -fsS "$JF/System/Info/Public" | jq -r .StartupWizardCompleted) == true ]]; do
           pause "Press Enter once the wizard is finished."
         done ;;
    esac
  fi
  jf_sign_in
  jf_legacy_auth || true
  jf_autoupdate_key
}

# ---------- 4. Media folders ----------

# Lets a service user read (rX) or also change (rwX) a folder and what's added to it later, and
# pass through the folders above it.
grant() {
  local who=$1 path=$2 mode=$3 up
  if ! id -u "$who" >/dev/null 2>&1; then
    warn "There's no $who user on this machine, so $path wasn't shared with it."
    return 1
  fi
  if [[ $mode == rX ]] && sudo -u "$who" test -r "$path" -a -x "$path"; then
    ok "$who can already read $path"
    return 0
  fi
  say "Giving $who access to $path"
  # Drives formatted exFAT or NTFS don't keep Linux permissions; their mount options decide instead.
  if ! sudo setfacl -R -m "u:$who:$mode" -m "d:u:$who:$mode" -- "$path"; then
    warn "Couldn't change the permissions on $path. If it's on an exFAT or NTFS drive, mount that" \
      "drive with options that let other users in (for example umask=002)."
    return 1
  fi
  up=$(dirname -- "$path")
  while [[ $up != / ]]; do
    sudo -u "$who" test -x "$up" || sudo setfacl -m "u:$who:x" -- "$up" || true
    up=$(dirname -- "$up")
  done
  if sudo -u "$who" test -r "$path" -a -x "$path"; then ok "$who can read $path"; else
    warn "$who still can't read $path; check its permissions."
    return 1
  fi
}

anime_path='' anime_lib=''
step_libraries() {
  header libraries "Media folders" "Bibliotheken"
  need_jf
  local libs count kind name type path added=0
  libs=$(jf GET /Library/VirtualFolders) || die "Jellyfin wouldn't list its libraries."
  count=$(jq length <<<"$libs")
  if (( count )); then
    say "Jellyfin's libraries:"
    lib_list "$libs"
  else
    say "Jellyfin has no libraries yet."
  fi
  offer_downloads "$libs"
  if ! yes_no "Add a library?" "$( (( count )) && echo n || echo y)"; then lib_missing "$libs"; return 0; fi
  while :; do
    kind=$(choose "What's in it?" 1 "Movies" "Shows" "Anime (shows, in a library of their own for Shoko or AniList)" "Nothing more to add")
    # Each kind's usual folder is offered, so Enter is enough.
    case $kind in
      1) name=Movies type=movies path=$MEDIA/movies ;;
      2) name=Shows type=tvshows path=$MEDIA/shows ;;
      3) name=Anime type=tvshows path=$MEDIA/anime ;;
      4) break ;;
    esac
    name=$(ask "Library name" "$name")
    path=$(ask "Folder, as a full path" "$path")
    if [[ $path != / ]]; then path=${path%/}; fi
    if ! is_dir_path "$path"; then warn "That should be a full path, like /srv/media/movies."; continue; fi
    if [[ $path == *,* ]]; then warn "Jellyfin's API can't take a folder with a comma in it. Add that one in Jellyfin's dashboard."; continue; fi
    if [[ ! -d $path ]]; then
      yes_no "$path doesn't exist yet. Create it?" y || continue
      # Made by root, then handed to you, so you can copy files into it.
      if ! sudo mkdir -p -- "$path"; then warn "Couldn't create $path."; continue; fi
      sudo chown -- "$ME" "$path" 2>/dev/null || true
      ok "Created $path"
    fi
    grant jellyfin "$path" rX || true
    if [[ $kind == 3 ]]; then
      anime_path=$path anime_lib=$name
      if id shoko >/dev/null 2>&1; then
        if yes_no "Let Shoko rename and move files in $path? (No: Shoko only reads them)" n; then grant shoko "$path" rwX || true; else grant shoko "$path" rX || true; fi
      fi
    fi
    if jq -n '{LibraryOptions: {EnableRealtimeMonitor: true, EnableTrickplayImageExtraction: true}}' |
       jf POST "/Library/VirtualFolders?name=$(uri "$name")&collectionType=$type&paths=$(uri "$path")&refreshLibrary=true" --data-binary @- >/dev/null; then
      ok "Added $name. Jellyfin is scanning it now"
      added=$((added + 1))
    else
      warn "Jellyfin wouldn't add $name. Is there already a library with that name?"
    fi
  done
  libs=$(jf GET /Library/VirtualFolders) || return 0
  if (( added )); then
    say "Jellyfin's libraries now:"
    lib_list "$libs"
    # The Jellyseerr step does this itself when it runs.
    runs seerr || seerr_libraries
  fi
  lib_missing "$libs"
}

# $1: Jellyfin's libraries. Prints one line for each.
lib_list() { jq -r '.[] | "     \(.Name) (\(.CollectionType // "mixed")): \(.Locations | join(", "))"' <<<"$1"; }
# $1: Jellyfin's libraries. Says which of Movies, Shows, and Anime there's none of, when Automation
# is installed (a warning) or comes later in this run (a note): Radarr and Sonarr save into those
# libraries' folders, so without one a request downloads and then never shows up.
lib_missing() {
  local missing=() installed=false s
  for s in sonarr radarr; do if systemctl cat "$s.service" >/dev/null 2>&1; then installed=true; fi; done
  $installed || runs arr || return 0
  jq -e 'any(.[]; .CollectionType == "movies")' <<<"$1" >/dev/null || missing+=(Movies)
  jq -e 'any(.[]; .CollectionType == "tvshows" and (.Name | test("anime"; "i") | not))' <<<"$1" >/dev/null || missing+=(Shows)
  jq -e 'any(.[]; .Name | test("anime"; "i"))' <<<"$1" >/dev/null || missing+=(Anime)
  (( ${#missing[@]} )) || return 0
  s="There's no ${missing[*]} library"
  if (( ${#missing[@]} > 1 )); then s="These libraries are missing: ${missing[*]}"; fi
  if $installed; then
    warn "$s. Sonarr and Radarr save what they download into your libraries' folders, so" \
      "without one a request downloads and then never shows up. ./setup.sh libraries adds them."
  else
    note "$s. If you set up Automation (a later step), it saves into your libraries' folders;" \
      "./setup.sh libraries adds the ones you want."
  fi
}

# Finished downloads show up in Jellyfin when their folder is a library. Half-finished ones sit in
# the hidden .incomplete folder, which Jellyfin skips.
offer_downloads() {
  local dir
  [[ $(saved TR_URL) == http://127.0.0.1* ]] || return 0
  dir=$(saved DOWNLOAD_DIR)
  [[ -n $dir && -d $dir ]] || return 0
  jq -e --arg d "$dir" 'any(.[]; any(.Locations[]; . == $d))' <<<"$1" >/dev/null && return 0
  note "Skip this if Radarr and Sonarr will move finished downloads into your Movies and Shows folders."
  yes_no "Show finished downloads in Jellyfin? (Adds $dir as a library called Downloads)" y || return 0
  grant jellyfin "$dir" rX || true
  if jq -n '{LibraryOptions: {EnableRealtimeMonitor: true, EnableTrickplayImageExtraction: true}}' |
     jf POST "/Library/VirtualFolders?name=Downloads&paths=$(uri "$dir")&refreshLibrary=true" --data-binary @- >/dev/null; then
    ok "Added Downloads"
  else
    warn "Jellyfin wouldn't add the Downloads library. Is there already one with that name?"
  fi
}

# The first folder of a library with "anime" in its name, when the libraries step didn't add one.
find_anime() {
  [[ -n $anime_path || -z $JF_TOKEN ]] && return 0
  local libs
  libs=$(jf GET /Library/VirtualFolders 2>/dev/null) || return 0
  anime_lib=$(jq -r 'map(select(.Name | test("anime"; "i")))[0].Name // empty' <<<"$libs")
  anime_path=$(jq -r 'map(select(.Name | test("anime"; "i")))[0].Locations[0] // empty' <<<"$libs")
}

# ---------- 5. Plugins ----------

SHOKOFIN_GUID=5216ccbf-d24a-4eb3-8a7e-7da4230b7052
ANILIST_GUID=1bd22884-44be-40f3-ad95-fc4a7834ba2c
# name | plugin repository (empty: Jellyfin's own catalog) | id | what it's for
PLUGINS=(
  "Shoko|https://raw.githubusercontent.com/ShokoAnime/Shokofin/metadata/stable/manifest.json|$SHOKOFIN_GUID|Anime metadata from your Shoko Server"
  "Intro Skipper|https://intro-skipper.org/manifest.json||Finds intros and credits, so the player's Skip intro works"
  "Open Subtitles||4b9ed42f-5185-48b5-9803-6ff2989014c4|Subtitle downloads for the player's Find subtitles"
  "AniList||$ANILIST_GUID|Anime metadata from AniList, and the AniList ids that let accounts track what they watch"
)
installed_plugins='[]'
plugin_has() {
  local g=${2:-}
  jq -e --arg n "${1,,}" --arg g "${g//-/}" \
    'any(.[]; (.Name | ascii_downcase) == $n or ($g != "" and (.Id | gsub("-"; "") | ascii_downcase) == $g))' <<<"$installed_plugins" >/dev/null
}
plugins_refresh() { installed_plugins=$(jf GET /Plugins) || installed_plugins='[]'; }

# Adds the plugin's repository if it has one, asks Jellyfin to install it, and waits for the download.
plugin_install() {
  local name=$1 repo=$2 guid=$3 repos q _
  if [[ -n $repo ]]; then
    repos=$(jf GET /Repositories) || return 1
    if ! jq -e --arg u "$repo" 'any(.[]; .Url == $u)' <<<"$repos" >/dev/null; then
      jq --arg u "$repo" --arg n "$name" '. + [{Name: $n, Url: $u, Enabled: true}]' <<<"$repos" |
        jf POST /Repositories --data-binary @- >/dev/null || return 1
    fi
  fi
  q="?${guid:+assemblyGuid=$guid&}${repo:+repositoryUrl=$(uri "$repo")}"
  jf POST "/Packages/Installed/$(uri "$name")${q%[?&]}" -d '' >/dev/null || return 1
  for _ in {1..45}; do
    plugins_refresh
    plugin_has "$name" "$guid" && return 0
    sleep 2
  done
  return 0   # still downloading; the restart below loads it once it's there
}

step_plugins() {
  header plugins "Plugins" "Erweiterungen"
  need_jf
  plugins_refresh
  local shoko=false i a name repo guid what added=() failed=()
  if systemctl cat shoko-server.service >/dev/null 2>&1 || plugin_has Shoko "$SHOKOFIN_GUID"; then shoko=true; fi
  # AniList is ticked unless Shoko is there: then Shoko is the anime source, and AniList is
  # only worth adding (below Shoko in the library's order) for AniList tracking.
  local -a pick=()
  for i in "${!PLUGINS[@]}"; do
    IFS='|' read -r name repo guid what <<<"${PLUGINS[i]}"
    case $name in
      Shoko) pick[i]=$shoko ;;
      AniList) if $shoko; then pick[i]=false; else pick[i]=true; fi ;;
      *) pick[i]=true ;;
    esac
  done
  while :; do
    for i in "${!PLUGINS[@]}"; do
      IFS='|' read -r name repo guid what <<<"${PLUGINS[i]}"
      if plugin_has "$name" "$guid"; then
        printf '   %s%d%s  [%s+%s] %-15s %sinstalled%s\n' "$R" $((i + 1)) "$N" "$R" "$N" "$name" "$D" "$N"
      else
        printf '   %s%d%s  [%s] %-15s %s%s%s\n' "$R" $((i + 1)) "$N" "$( ${pick[i]} && echo x || echo ' ')" "$name" "$D" "$what" "$N"
      fi
    done
    a=$(ask "Type a number to tick or untick it, or press Enter to install the ticked ones" "")
    [[ -z $a ]] && break
    if [[ $a =~ ^[0-9]+$ ]] && (( a >= 1 && a <= ${#PLUGINS[@]} )); then
      if ${pick[a - 1]}; then pick[a - 1]=false; else pick[a - 1]=true; fi
    fi
  done

  for i in "${!PLUGINS[@]}"; do
    IFS='|' read -r name repo guid what <<<"${PLUGINS[i]}"
    ${pick[i]} || continue
    plugin_has "$name" "$guid" && continue
    say "Installing $name"
    if plugin_install "$name" "$repo" "$guid"; then added+=("$name"); else failed+=("$name"); fi
  done
  for name in "${failed[@]}"; do
    warn "Jellyfin couldn't install $name. It may not support your Jellyfin version yet; check Dashboard → Plugins → Catalog."
  done
  if (( ${#added[@]} )); then
    say "Restarting Jellyfin to load ${added[*]}"
    sudo systemctl restart jellyfin.service
    jf_info >/dev/null || die "Jellyfin didn't come back after the restart. Check: journalctl -u jellyfin -e"
    # Jellyfin can answer before it has loaded its plugins; give it a moment to list the new ones.
    for _ in {1..15}; do
      plugins_refresh
      plugin_has "${added[-1]}" && break
      sleep 2
    done
    ok "Jellyfin is back"
  fi

  # What each plugin still needs from you.
  local subs=false
  if plugin_has "Open Subtitles" && ! opensubs_login; then subs=true; fi
  $subs && note "" "Open Subtitles: open $(jf_page) → Dashboard → Plugins → Open Subtitles," \
    "and sign in with your OpenSubtitles.com account (a free one works). Then, for each library, open" \
    "Dashboard → Libraries → (the library) and tick Open Subtitles under Subtitle downloaders."
  plugin_has "Intro Skipper" && note "" "Intro Skipper: nothing to set. It scans episodes in the background (Dashboard → Scheduled Tasks)," \
    "and wapa-box's Skip intro button shows up on episodes it has scanned."
  if $subs; then pause; fi
  # AniList (and Shoko, once its plugin is signed in) at the top of the anime library's order.
  if plugin_has AniList "$ANILIST_GUID" || plugin_has Shoko "$SHOKOFIN_GUID"; then anime_order || true; fi
  if plugin_has AniList "$ANILIST_GUID"; then anilist_client; fi
}

# The Open Subtitles plugin's sign-in, saved in its settings through Jellyfin's API, and the plugin
# turned on in every library that has it off. True when it's signed in.
opensubs_login() {
  local id cfg user pw libs lid
  id=$(jq -r 'first(.[] | select(.Name == "Open Subtitles")) | .Id // empty' <<<"$installed_plugins")
  [[ -n $id ]] && cfg=$(jf GET "/Plugins/$id/Configuration") && jq -e 'has("Username") and has("Password")' <<<"$cfg" >/dev/null || return 1
  user=$(jq -r '.Username // empty' <<<"$cfg")
  if [[ -n $user ]]; then ok "Open Subtitles is signed in as $user"; else
    note "" "Open Subtitles finds subtitles for the player's Find subtitles, with an OpenSubtitles.com account (a free one works)."
    user=$(ask "OpenSubtitles.com username (Enter to skip)" "")
    [[ -n $user ]] || return 1
    pw=$(secret "OpenSubtitles.com password")
    if ! O_U=$user O_P=$pw jq '.Username = env.O_U | .Password = env.O_P | (if has("CredentialsInvalid") then .CredentialsInvalid = false else . end)' <<<"$cfg" |
         jf POST "/Plugins/$id/Configuration" --data-binary @- >/dev/null; then
      warn "Jellyfin didn't take the Open Subtitles sign-in."
      return 1
    fi
    ok "Open Subtitles is signed in as $user"
  fi
  libs=$(jf GET /Library/VirtualFolders) || return 0
  while IFS= read -r lid; do
    [[ -n $lid ]] || continue
    jq --arg i "$lid" '{Id: $i, LibraryOptions: (first(.[] | select(.ItemId == $i)).LibraryOptions | .DisabledSubtitleFetchers -= ["Open Subtitles"])}' <<<"$libs" |
      jf POST /Library/VirtualFolders/LibraryOptions --data-binary @- >/dev/null || warn "Jellyfin didn't turn Open Subtitles on for a library."
  done < <(jq -r '.[] | select(any(.LibraryOptions.DisabledSubtitleFetchers[]?; . == "Open Subtitles")) | .ItemId' <<<"$libs")
}

is_client_id() { [[ -z $1 || $1 =~ ^[0-9]{1,10}$ ]]; }

# AniList tracking: each account links its own AniList in wapa-box's settings, through one AniList
# "client" the household registers once. Its id isn't secret; it's saved in /etc/wapa-box.conf.
anilist_client() {
  local cur id q rest=
  cur=$(saved ANILIST_CLIENT_ID)
  note "" "AniList tracking: with it, each account can link its own AniList account in wapa-box's" \
    "Settings, and the anime episodes it finishes update its AniList list. It needs an AniList client, once:" \
    "1. Sign in at https://anilist.co, open Settings → Developer, and choose Create New Client." \
    "2. Name it wapa-box, and set its Redirect URL to https://anilist.co/api/v2/oauth/pin" \
    "   (AniList then shows each person a code to paste into wapa-box; nothing here is opened to the internet)." \
    "3. Save it, and type the client's ID (a number) below."
  q="AniList client ID"
  if [[ -z $cur ]]; then q+=" (Enter to skip)"; fi
  id=$(ask_until "$q" "$cur" is_client_id "a number, or nothing to skip")
  if [[ -z $id || $id == "$cur" ]]; then
    if [[ -n $id ]]; then ok "AniList tracking uses client $id"; fi
    return 0
  fi
  # install.sh rewrites this file on each run and keeps this line.
  if [[ -r $CONF ]]; then rest=$(grep -v '^ANILIST_CLIENT_ID=' "$CONF" || true); fi
  printf '%s\nANILIST_CLIENT_ID=%s\n' "$rest" "$id" | sed '/^$/d' | root_write "$CONF" &&
    ok "Saved. Each account can now link its AniList in Settings → AniList." ||
    warn "Couldn't save it in $CONF."
}

# ---------- 6. Hardware transcoding ----------

GPU_JSON=${WAPA_GPU:-/var/lib/wapa-box/gpu.json}
# The graphics card test (gpu.sh), as installed or from this copy.
gpu_tool() {
  if [[ -x /usr/lib/wapa-box/gpu ]]; then sudo /usr/lib/wapa-box/gpu "$@"; else sudo bash "$SRC/gpu.sh" "$@"; fi
}
# Gives Jellyfin the encoding settings the last test found to work. Returns 1 if it can't.
gpu_apply() {
  local cur
  [[ -n $JF_TOKEN ]] || need_jf
  cur=$(jf GET /System/Configuration/encoding) || { warn "Jellyfin wouldn't show its transcoding settings."; return 1; }
  jq -s '.[0] + .[1].jellyfin' <(printf '%s' "$cur") "$GPU_JSON" | jf POST /System/Configuration/encoding --data-binary @- >/dev/null ||
    { warn "Jellyfin didn't take the transcoding settings."; return 1; }
}
# Jellyfin's current method (none, qsv, vaapi, nvenc, ...), or empty if it can't be asked.
gpu_current() { jf GET /System/Configuration/encoding 2>/dev/null | jq -r '.HardwareAccelerationType // "none"'; }

# NVIDIA's driver: nvidia-open for the stock kernel, the DKMS build for any other. Cards older
# than Turing (GTX 16 and RTX 20 series) need NVIDIA's older driver from the AUR instead.
offer_nvidia() {
  local id kernel pkgs
  id=$(jq -r '[.cards[] | select(.vendor == "nvidia" and .driver != "nvidia") | .id][0] // empty' "$GPU_JSON")
  [[ -n $id ]] || return 0
  if (( id < 0x1e00 )); then
    note "This NVIDIA card is older than the GTX 16 and RTX 20 series. NVIDIA's current driver doesn't support it;" \
      "its older driver is in the AUR (see https://wiki.archlinux.org/title/NVIDIA). Run ./setup.sh gpu after installing it."
    return 0
  fi
  kernel=$(pacman -Qoq "/usr/lib/modules/$(uname -r)/vmlinuz" 2>/dev/null)
  [[ $kernel =~ ^linux[a-z0-9-]*$ ]] || kernel=linux
  if [[ $kernel == linux ]] && pacman -Si nvidia-open >/dev/null 2>&1; then pkgs=(nvidia-open nvidia-utils)
  else pkgs=(nvidia-open-dkms nvidia-utils "${kernel:-linux}-headers"); fi
  note "NVIDIA's driver isn't installed, so Jellyfin can't use the NVIDIA card. The driver for this card" \
    "and kernel ($kernel) is: ${pkgs[*]}"
  yes_no "Install NVIDIA's driver now? (The server restarts afterwards.)" y || return 0
  sudo pacman -Syu --needed "${pkgs[@]}" || { warn "The driver didn't install. The details are in $SETUP_LOG"; return 0; }
  # With no display, nothing else keeps the driver ready between transcodes.
  sudo systemctl enable nvidia-persistenced.service 2>/dev/null || true
  note "The driver loads after a restart. Then run ./setup.sh gpu to finish."
  if yes_no "Restart now?" y; then sudo systemctl reboot; exit 0; fi
}

step_gpu() {
  header gpu "Hardware transcoding" "Grafikkarte"
  local method card cur
  note "Jellyfin re-encodes video that a device can't play as it is. A graphics card does that far" \
    "faster than the CPU, and no monitor is needed."
  say "Testing the graphics cards (a few seconds)"
  gpu_tool setup | sed 's/^/   /'
  [[ -r $GPU_JSON ]] || { warn "The test didn't write $GPU_JSON."; return 0; }
  offer_nvidia
  method=$(jq -r .method "$GPU_JSON")
  card=$(jq -r '.card // ""' "$GPU_JSON")
  if [[ $method == none ]]; then
    note "Jellyfin keeps transcoding on the CPU. Run ./setup.sh gpu again after fixing the problem above."
    return 0
  fi
  [[ -n $JF_TOKEN ]] || need_jf
  cur=$(gpu_current)
  if [[ $cur == "$method" ]]; then
    gpu_apply && ok "Jellyfin uses $card ($method), with the codecs the test found"
  elif yes_no "Let Jellyfin transcode on $card ($method)?" y; then
    gpu_apply && ok "Jellyfin now transcodes on $card. It takes effect with the next video."
  fi
  # gpu_apply has already said what went wrong; the other steps still run.
  return 0
}

# ---------- 7. Shoko ----------

# Shoko's API (v3, Shoko 6), with its key, once there is one, in a private header file.
SHOKO_KEY=''
shoko_api() {
  local m=$1 p=$2 h=()
  shift 2
  if [[ -n $SHOKO_KEY ]]; then h=(-H "@$TMP/shoko.key"); fi
  curl -fs --max-time 60 -X "$m" "${h[@]}" -H 'Content-Type: application/json' "$@" "$SHOKO$p"
}
# Signs in to Shoko as its user: sets SHOKO_KEY (an API key for this device). $1 user, $2 password.
shoko_key() {
  local r
  r=$(S_U=$1 S_P=$2 jq -n '{user: env.S_U, pass: env.S_P, device: "wapa-box setup"}' | shoko_api POST /api/auth --data-binary @-) || return 1
  SHOKO_KEY=$(jq -r '.apikey // empty' <<<"$r")
  [[ -n $SHOKO_KEY ]] || return 1
  printf 'apikey: %s\n' "$SHOKO_KEY" > "$TMP/shoko.key"
}
# The key Jellyfin's Shoko plugin signs in to Shoko with, when there's no key yet. $1: the plugin's
# settings. True when there's a key.
shoko_key_from() {
  [[ -z $SHOKO_KEY ]] || return 0
  SHOKO_KEY=$(jq -r '.ApiKey // empty' <<<"$1")
  [[ -n $SHOKO_KEY ]] || return 1
  printf 'apikey: %s\n' "$SHOKO_KEY" > "$TMP/shoko.key"
}
# Shoko's first run, through its API: its own user (Jellyfin's plugin signs in with it), the AniDB
# sign-in, then it starts. $1: its status. True when it's running and signed in.
shoko_user=''
shoko_first_run() {
  local user pw pw2 aname apw _
  if [[ $(jq -r '.RequiresSetupToken // false' <<<"$1") == true ]]; then
    note "This Shoko wants a setup token, which only its own page can take."
    return 1
  fi
  note "Shoko needs a user of its own (Jellyfin's Shoko plugin signs in with it) and your AniDB" \
    "sign-in (a free account from https://anidb.net works)."
  user=$(ask "Shoko username" "${jf_admin:-$ME}")
  while :; do
    pw=$(secret "Shoko password")
    if [[ -z $pw ]]; then warn "The password can't be empty."; continue; fi
    [[ -n ${WAPA_ANSWERS:-} ]] && break
    pw2=$(secret "Same password again")
    [[ $pw == "$pw2" ]] && break
    warn "Those didn't match."
  done
  aname=$(ask "AniDB username" "")
  apw=$(secret "AniDB password")
  if ! S_U=$user S_P=$pw jq -n '{Username: env.S_U, Password: env.S_P}' | shoko_api POST /api/v3/Init/DefaultUser --data-binary @- >/dev/null; then
    warn "Shoko didn't take its user."
    return 1
  fi
  if [[ -n $aname ]]; then
    A_U=$aname A_P=$apw jq -n '{Username: env.A_U, Password: env.A_P}' | shoko_api POST /api/v3/Settings/AniDB/TestLogin --data-binary @- >/dev/null ||
      warn "AniDB didn't accept that sign-in (or couldn't be reached). It's saved anyway; check it on AniDB."
    A_U=$aname A_P=$apw jq -n '[{op: "replace", path: "/AniDb/Username", value: env.A_U}, {op: "replace", path: "/AniDb/Password", value: env.A_P}]' |
      shoko_api PATCH /api/v3/Settings --data-binary @- >/dev/null || warn "Shoko didn't take the AniDB sign-in."
  fi
  shoko_api POST /api/v3/Init/CompleteSetup -d '' >/dev/null || shoko_api GET /api/v3/Init/StartServer >/dev/null || true
  for _ in {1..90}; do
    [[ $(shoko_api GET /api/v3/Init/Status | jq -r '.State // empty' 2>/dev/null) =~ ^(Started|2)$ ]] && break
    sleep 2
  done
  shoko_key "$user" "$pw" || { warn "Shoko started, but didn't let its new user sign in."; return 1; }
  shoko_user=$user
  ok "Shoko is set up, with the user $user${aname:+ and the AniDB account $aname}"
}
# The anime folder in Shoko, and Jellyfin's Shoko plugin signed in to Shoko. True when both are done.
shoko_link() {
  local cfg pw folders
  plugin_has Shoko "$SHOKOFIN_GUID" || { warn "Jellyfin's Shoko plugin isn't installed. Run ./setup.sh plugins to add it."; return 1; }
  cfg=$(jf GET "/Plugins/$SHOKOFIN_GUID/Configuration") && jq -e 'has("Url") and has("ApiKey")' <<<"$cfg" >/dev/null ||
    { note "Jellyfin's Shoko plugin didn't show settings this setup knows."; return 1; }
  if ! shoko_key_from "$cfg"; then
    shoko_user=$(ask "Shoko username" "${jf_admin:-$ME}")
    pw=$(secret "Shoko password")
    shoko_key "$shoko_user" "$pw" || { warn "Shoko didn't accept that sign-in."; return 1; }
  fi
  if [[ -n $anime_path ]]; then
    folders=$(shoko_api GET /api/v3/ManagedFolder) || folders='[]'
    if jq -e --arg p "$anime_path" 'any(.[]?; (.Path | rtrimstr("/")) == $p)' <<<"$folders" >/dev/null; then
      ok "Shoko watches $anime_path"
    elif jq -n --arg n "${anime_lib:-Anime}" --arg p "$anime_path" '{Name: $n, Path: $p, WatchForNewFiles: true, DropFolderType: "None"}' |
         shoko_api POST /api/v3/ManagedFolder --data-binary @- >/dev/null; then
      ok "Shoko watches $anime_path, and matches what's there on AniDB (a big collection takes a while)"
    else
      warn "Shoko wouldn't add $anime_path. Can the shoko user read it?"
    fi
  else
    note "There's no anime library yet; once there is, ./setup.sh shoko gives Shoko its folder."
  fi
  shoko_groups
  # One show per Shoko group (a show's seasons together, as above), unless another layout was picked:
  # AniDB_Anime is the plugin's own default, and makes each season a show of its own.
  local want
  want=$(K=$SHOKO_KEY U=${shoko_user:-} jq --arg u "${SHOKO%/}" '.Url = $u | .ApiKey = env.K
    | (if env.U != "" and has("Username") then .Username = env.U else . end)
    | (if has("DefaultLibraryStructure") and (.DefaultLibraryStructure // "AniDB_Anime") == "AniDB_Anime"
       then .DefaultLibraryStructure = "Shoko_Groups" else . end)' <<<"$cfg") || return 1
  if [[ $(jq -S . <<<"$want") == "$(jq -S . <<<"$cfg")" ]]; then ok "Jellyfin's Shoko plugin is signed in to Shoko, a show's seasons together"; return 0; fi
  if jf POST "/Plugins/$SHOKOFIN_GUID/Configuration" --data-binary @- <<<"$want" >/dev/null; then
    ok "Jellyfin's Shoko plugin is signed in to Shoko, a show's seasons together"
  else
    warn "Jellyfin didn't take the Shoko plugin's settings."
    return 1
  fi
}
# Shoko puts a show's seasons, sequels and films in one group (AutoGroupSeries, by AniDB's links
# between them), so Jellyfin shows one show with its seasons, not a show per season. Off in Shoko
# unless set; once on, the groups are made again. True when it's on.
shoko_groups() {
  local s
  s=$(shoko_api GET /api/v3/Settings) || { note "Shoko didn't show its settings, so its grouping is left as it is."; return 1; }
  [[ $(jq -r '.AutoGroupSeries // empty' <<<"$s") == true ]] && return 0
  jq -e 'has("AutoGroupSeries")' <<<"$s" >/dev/null || { note "This Shoko has no AutoGroupSeries setting; its grouping is left as it is."; return 1; }
  if ! shoko_api PATCH /api/v3/Settings --data-binary '[{"op": "replace", "path": "/AutoGroupSeries", "value": true}]' >/dev/null; then
    warn "Shoko didn't take the setting that keeps a show's seasons together."
    return 1
  fi
  shoko_api GET /api/v3/Action/RecreateAllGroups >/dev/null || shoko_api POST /api/v3/Action/RecreateAllGroups -d '' >/dev/null || true
  ok "Shoko keeps a show's seasons together"
}

step_shoko() {
  if ! systemctl cat shoko-server.service >/dev/null 2>&1; then
    if (( ${#ARGS[@]} )); then warn "Shoko Server isn't installed. Run ./setup.sh install and choose Shoko."; fi
    return 0
  fi
  header shoko "Shoko" "Anime"
  local st='' _
  # Shoko answers while it's still starting (State Starting, or 1), which isn't "not set up yet":
  # wait for it to say Started or Waiting, so a restart just before doesn't ask to set it up again.
  for _ in {1..90}; do
    st=$(curl -fsS "$SHOKO/api/v3/Init/Status" 2>/dev/null) &&
      ! [[ $(jq -r '.State // empty' <<<"$st" 2>/dev/null) =~ ^(Starting|1)$ ]] && break
    sleep 2
  done
  if [[ -z $st ]]; then warn "Shoko isn't answering on port 8111. Check it with: journalctl -u shoko-server -e"; return 0; fi
  ok "Shoko Server is running"
  # Shoko says Started (or 2, sent as a number) once its first-run setup is done, and Waiting until
  # then. That setup happens in a browser and needs an AniDB account, so it can wait for later.
  local ready=false
  if [[ $(jq -r '.State // empty' <<<"$st" 2>/dev/null) =~ ^(Started|2)$ ]]; then ready=true; fi
  if $ready; then
    ok "Its first-run setup is done"
  elif ! yes_no "Set up Shoko now? (No: skip it; ./setup.sh shoko later)" y; then
    note "Shoko is left for later. ./setup.sh shoko comes back to it."
    return 0
  fi
  if [[ -z $JF_TOKEN ]]; then need_jf; fi
  find_anime
  if [[ -n $anime_path ]]; then grant shoko "$anime_path" rX || true; fi
  plugins_refresh
  # Through Shoko's API: its user, AniDB, the anime folder, and Jellyfin's Shoko plugin. The browser
  # instructions below are only for when that doesn't work.
  if ! $ready && shoko_first_run "$st"; then ready=true; fi
  if $ready && shoko_link; then
    # The plugin on for the anime library, first in its order, and mapped to Shoko's folder.
    anime_order || true
    return 0
  fi
  if ! $ready; then
    note "Open http://$host:8111 in a browser and go through Shoko's first-run setup:" \
      "1. Create a Shoko user. Jellyfin signs in with it next." \
      "2. Sign in with your AniDB account (a free account from https://anidb.net works)." \
      "3. Add an import folder: ${anime_path:-your anime folder}." \
      "Shoko then hashes your files and matches them on AniDB. A big collection takes a while; carry on meanwhile."
    pause "Press Enter once Shoko's setup is done."
  fi
  if plugin_has Shoko "$SHOKOFIN_GUID"; then
    note "" "Now connect Jellyfin to Shoko: open $(jf_page) → Dashboard → Plugins → Shoko," \
      "enter http://127.0.0.1:8111 and sign in with the Shoko user." \
      "The plugin's menus change between versions, so look for these options if they've moved."
    pause "Press Enter once it's signed in. This then turns it on for ${anime_lib:-your anime library}."
    anime_order || true
  else
    warn "Jellyfin's Shoko plugin isn't installed. Run ./setup.sh plugins to add it."
  fi
}

# ---------- The anime library: its metadata order, and Jellyfin's Shoko plugin ----------
# Part of the plugins and Shoko steps; alone on an existing install: ./setup.sh anime

# The anime library: the one the libraries step made in this run, or else the first library with
# "anime" in its name. Only a library of shows (or a mixed one) counts, so a films library is never
# picked, whatever its name, and Shows isn't either. $1: Jellyfin's libraries. Prints that library,
# or nothing.
anime_library() {
  jq -c --arg n "${anime_lib:-}" '[.[] | select((.CollectionType // "") | IN("tvshows", "mixed", ""))] as $l
    | first(($l[] | select($n != "" and .Name == $n)), ($l[] | select(.Name | test("anime"; "i")))) // empty' <<<"$1"
}

# Jellyfin's Shoko plugin counts itself on for a library when Shoko is ticked among the library's
# metadata downloaders for shows, seasons, episodes or movies (Shokofin 5 and 6 alike). $1: the library.
shoko_ticked() {
  jq -e 'any(.LibraryOptions.TypeOptions[]? | select(.Type | IN("Series", "Season", "Episode", "Movie")); any(.MetadataFetchers[]?; . == "Shoko"))' <<<"$1" >/dev/null
}

# The library's options with the downloaders named after --args (in that order) ticked and first,
# for each item type and for its pictures, wherever Jellyfin offers them for that type. Nothing that
# was ticked is unticked, and the others keep their order behind them. A type the library has no
# settings for yet starts from what Jellyfin's own library editor shows for it (what's on by default
# for an existing library, which is what Jellyfin uses until then; Jellyfin 12's similar-titles list
# too), except the names in $hold: Shoko, until its plugin is signed in, since a tick is what makes
# that plugin take a library over.
# In: [the library, Jellyfin's /Libraries/AvailableOptions for its kind].
# shellcheck disable=SC2016   # a jq program: its $names are jq's
ANIME_ORDER_JQ='
def holds($x): any(.[]; . == $x);
def uniq: reduce .[] as $x ([]; if holds($x) then . else . + [$x] end);
def defaults($list): [$list[]? | select(.DefaultEnabled) | .Name | select(. as $n | $hold | holds($n) | not)];
def lead($want; $names; $on; $order):
  [$want[] | select(. as $x | $names | holds($x))] as $w
  | if $w == [] then null else
      ($w + ((($order + $names + $on) | uniq) - $w)) as $o
      | {order: $o, on: [$o[] | select(. as $x | $on + $w | holds($x))]}
    end;
$ARGS.positional as $want
| if (.[0].LibraryOptions | type) != "object" or (.[1].TypeOptions | type) != "array" then error("unexpected settings") else . end
| .[1].TypeOptions as $avail
| .[0].LibraryOptions
| .TypeOptions = (.TypeOptions // [])
| reduce $avail[] as $a (.;
    [$a.MetadataFetchers[]?.Name] as $mnames
    | [$a.ImageFetchers[]?.Name] as $inames
    | (.TypeOptions as $to | [range(0; $to | length) | select($to[.].Type == $a.Type)] | .[0]) as $i
    | (if $i == null then {Type: $a.Type,
         MetadataFetchers: defaults($a.MetadataFetchers), MetadataFetcherOrder: $mnames,
         ImageFetchers: defaults($a.ImageFetchers), ImageFetcherOrder: $inames, ImageOptions: []}
         + (if ($a.SimilarItemProviders | type) == "array" then {SimilarItemProviders: defaults($a.SimilarItemProviders),
              SimilarItemProviderOrder: [$a.SimilarItemProviders[].Name]} else {} end)
       else .TypeOptions[$i] end) as $t
    | lead($want; $mnames; $t.MetadataFetchers // []; $t.MetadataFetcherOrder // []) as $m
    | lead($want; $inames; $t.ImageFetchers // []; $t.ImageFetcherOrder // []) as $g
    | if $m == null and $g == null then . else
        ($t | if $m then .MetadataFetchers = $m.on | .MetadataFetcherOrder = $m.order else . end
            | if $g then .ImageFetchers = $g.on | .ImageFetcherOrder = $g.order else . end) as $new
        | if $i == null then .TypeOptions += [$new] else .TypeOptions[$i] = $new end
      end)'

# What to do in Jellyfin's dashboard when its API refuses. $1: the library; then the downloaders.
anime_by_hand() {
  local name=$1 list it=it
  shift
  list=$*
  if (( $# > 1 )); then it='them, in that order,'; fi
  note "By hand instead: open $(jf_page) → Dashboard → Libraries → $name → Manage library." \
    "Under Metadata downloaders and Image fetchers, for shows, seasons and episodes, tick ${list// /, then }" \
    "and move $it to the top with the arrows. Leave the others as they are. Or run ./setup.sh anime again later."
}

# Puts the anime plugins first in the anime library's metadata downloaders and image fetchers,
# through Jellyfin's API (the library's LibraryOptions.TypeOptions): Shoko, once its plugin is
# signed in to Shoko, then AniList, then the rest as they were. Only moves and ticks. With Shoko,
# the plugin's own settings then get the library too (shoko_map). Asks nothing, and a second run
# changes nothing. True unless Jellyfin refused.
anime_order() {
  local libs lib name id ctype avail q new p first order hold shoko=false shoko_was=false changed=false
  local -a want=() known=()
  libs=$(jf GET /Library/VirtualFolders) ||
    { warn "Jellyfin wouldn't list its libraries, so the anime library's metadata order wasn't checked."; return 1; }
  lib=$(anime_library "$libs")
  if [[ -z $lib ]]; then
    note "There's no anime library yet, so there's no order to set. ./setup.sh libraries adds one; then ./setup.sh anime."
    return 0
  fi
  name=$(jq -r .Name <<<"$lib")
  id=$(jq -r '.ItemId // empty' <<<"$lib")
  ctype=$(jq -r '.CollectionType // empty' <<<"$lib")
  say "The anime library: $name"
  if [[ -z $id ]]; then
    warn "Jellyfin didn't give $name's id, so its order wasn't changed. Run ./setup.sh anime again once Jellyfin has scanned it."
    return 1
  fi
  if shoko_ticked "$lib"; then shoko_was=true; fi
  # Shoko goes first once its plugin is signed in to Shoko (or when someone turned it on already).
  # Before that it has nothing to show, and the library would look empty.
  if plugin_has Shoko "$SHOKOFIN_GUID"; then
    if $shoko_was || jf GET "/Plugins/$SHOKOFIN_GUID/Configuration" | jq -e '(.ApiKey // "") != ""' >/dev/null 2>&1; then
      shoko=true
      want+=(Shoko)
    else
      note "Jellyfin's Shoko plugin isn't signed in to Shoko yet, so it isn't on for $name. The Shoko step" \
        "(./setup.sh shoko) signs it in and turns it on."
    fi
  fi
  if plugin_has AniList "$ANILIST_GUID"; then want+=(AniList); fi
  if (( ${#want[@]} == 0 )); then
    if ! plugin_has Shoko "$SHOKOFIN_GUID"; then
      note "Neither the AniList nor the Shoko plugin is installed, so $name keeps Jellyfin's own order. ./setup.sh plugins adds them."
    fi
    return 0
  fi
  q=isNewLibrary=false
  if [[ $ctype == tvshows ]]; then q="libraryContentType=tvshows&$q"; fi
  if ! avail=$(jf GET "/Libraries/AvailableOptions?$q") || ! jq -e '.TypeOptions | type == "array"' <<<"$avail" >/dev/null 2>&1; then
    warn "Jellyfin wouldn't list its metadata downloaders, so $name's order wasn't changed."
    anime_by_hand "$name" "${want[@]}"
    return 1
  fi
  # A plugin installed a moment ago only shows up once Jellyfin has restarted.
  for p in "${want[@]}"; do
    if jq -e --arg p "$p" 'any(.TypeOptions[].MetadataFetchers[]?; .Name == $p)' <<<"$avail" >/dev/null; then
      known+=("$p")
    else
      warn "Jellyfin doesn't offer $p as a metadata downloader yet. Restart it (sudo systemctl restart jellyfin), then run ./setup.sh anime."
      if [[ $p == Shoko ]]; then shoko=false; fi
    fi
  done
  (( ${#known[@]} )) || return 1
  first=${known[*]}
  first=${first// /, then }
  hold='["Shoko"]'
  if $shoko; then hold='[]'; fi
  if ! new=$(printf '%s\n%s\n' "$lib" "$avail" | jq -sc --argjson hold "$hold" "$ANIME_ORDER_JQ" --args "${known[@]}"); then
    warn "Jellyfin's library settings for $name weren't what this setup expects, so its order wasn't changed."
    anime_by_hand "$name" "${known[@]}"
    return 1
  fi
  if [[ $(jq -S . <<<"$new") == "$(jq -S '.LibraryOptions | .TypeOptions //= []' <<<"$lib")" ]]; then
    ok "$name already has $first at the top of its metadata downloaders"
  elif jq -c --arg i "$id" '{Id: $i, LibraryOptions: .}' <<<"$new" | jf POST /Library/VirtualFolders/LibraryOptions --data-binary @- >/dev/null; then
    changed=true
    if $shoko && ! $shoko_was; then ok "Turned Jellyfin's Shoko plugin on for $name"; fi
    order=$(jq -r 'first((.TypeOptions[] | select(.Type == "Series")), .TypeOptions[0]) | .MetadataFetchers | join(", ")' <<<"$new")
    ok "$name's metadata downloaders for shows, in order: $order. Seasons, episodes and pictures" \
      "have $first first too, where they offer them; nothing was unticked"
  else
    warn "Jellyfin didn't take $name's new metadata order."
    anime_by_hand "$name" "${known[@]}"
    return 1
  fi
  if $shoko; then shoko_map "$lib" || true; fi
  if $changed && $shoko; then
    # The plugin takes the library over (and builds its view of it) during a scan.
    if jf POST "/Items/$id/Refresh?Recursive=true&MetadataRefreshMode=Default&ImageRefreshMode=Default&ReplaceAllMetadata=false&ReplaceAllImages=false" -d '' >/dev/null; then
      ok "Jellyfin is scanning $name, so the Shoko plugin takes it over now"
    else
      note "Jellyfin didn't start a scan of $name; the Shoko plugin takes it over at the next one."
    fi
  elif $changed; then
    note "Titles already in $name keep the details they have; the ones added from now on are looked up in this order."
  fi
  return 0
}

# Jellyfin's Shoko plugin (Shokofin) keeps its own list of the libraries it serves, and which of
# Shoko's folders each library folder is. It fills that in by itself at the next scan, by asking
# Shoko about a sample of the files in the folder, but only once: a folder that's still empty (a new
# install) stays unmapped, and the library then shows nothing until someone asks the plugin to look
# again in its settings. So the folder Shoko watches at the same path (the Shoko step adds it) is
# written in here. Shokofin 6 keeps Libraries and LibraryFolders. Shokofin 5 kept MediaFolders, with
# a Jellyfin folder id this setup doesn't have, so there only a folder the plugin left unmapped is
# filled in. A folder that's mapped (to whatever) or set to be ignored is left alone. The library is
# looked up by its id: once the plugin has taken it over, Jellyfin lists the plugin's own folder for
# it instead of yours. Library ids are written with dashes, which every way of reading them takes.
# shellcheck disable=SC2016   # a jq program: its $names are jq's
SHOKO_MAP_JQ='
def norm: tostring | gsub("-"; "") | ascii_downcase;
def dashed: norm | if test("^[0-9a-f]{32}$") then "\(.[0:8])-\(.[8:12])-\(.[12:16])-\(.[16:20])-\(.[20:32])" else . end;
def dflt($d): if . == null then $d else . end;
def v6: (.Libraries | type) == "array" and (.LibraryFolders | type) == "array";
def v5: (.MediaFolders | type) == "array";
def folders: if v6 then .LibraryFolders elif v5 then .MediaFolders else [] end;
def ours: (.LibraryId | norm) == ($id | norm);
def where: (.Path // .MediaFolderPath // "") | rtrimstr("/");
def mine: ours and where == ($p | rtrimstr("/"));
def folder: .ManagedFolderId // .ImportFolderId // 0;
if $mode == "state" then
  [folders[] | select(ours)] as $all
  | ([$all[] | select(.IsIgnored != true and folder != 0)] | .[0]) as $mapped
  | ([$all[] | select(.IsIgnored != true)] | .[0]) as $open
  | if (v6 | not) and (v5 | not) then "unknown"
    elif $mapped then "already\u001f\($mapped | where)\u001f\($mapped.ManagedFolderName // $mapped.ImportFolderName // ($mapped | folder))"
    elif $open then "fill\u001f\($open | where)"
    elif $all != [] then "ignored\u001f\($all[0] | where)"
    elif v6 then "add\u001f\($p)"
    else "later" end
elif v6 then
  (if any(.Libraries[]; (.Id | norm) == ($id | norm)) then . else
     .Libraries += [{Id: ($id | dashed), Name: $name,
       IsFileEventsEnabled: (.SignalR_FileEvents | dflt(true)), IsRefreshEventsEnabled: (.SignalR_RefreshEnabled | dflt(true)),
       LibraryOperationMode: (.DefaultLibraryOperationMode | dflt("VFS")),
       IterativeVfsGeneration_Enabled: (.VFS_IterativeGenerationEnabled | dflt(false)),
       IterativeVfsGeneration_MaxCount: (.VFS_IterativeGenerationMaxCount | dflt(0))}] end)
  | if any(.LibraryFolders[]; mine) then
      .LibraryFolders |= map(if mine then .ManagedFolderId = $fid | .ManagedFolderName = $fname | .ManagedFolderRelativePath = $rel | .NeedsRefresh = false else . end)
    else
      .LibraryFolders += [{LibraryId: ($id | dashed), Path: $p, ManagedFolderId: $fid, ManagedFolderName: $fname,
        ManagedFolderRelativePath: $rel, NeedsRefresh: false, IsIgnored: false}]
    end
else
  .MediaFolders |= map(if mine then .ImportFolderId = $fid | .ImportFolderName = $fname | .ImportFolderRelativePath = $rel else . end)
end'

# $1: the anime library. Maps its folder in the Shoko plugin's settings (see SHOKO_MAP_JQ): the one
# the plugin listed already, or else the library's first. Sets the caller's changed=true when it
# saves something. True unless Jellyfin refused.
shoko_map() {
  local lib=$1 id name cfg state what path seen folders folder fid=0 fname='' rel='' new
  id=$(jq -r .ItemId <<<"$lib")
  name=$(jq -r .Name <<<"$lib")
  if ! cfg=$(jf GET "/Plugins/$SHOKOFIN_GUID/Configuration"); then
    warn "Jellyfin wouldn't show the Shoko plugin's settings, so $name wasn't mapped to Shoko's folder. The plugin tries itself at its next scan."
    return 1
  fi
  local -a args=(--arg id "$id" --arg name "$name")
  state=$(jq -r --arg mode state "${args[@]}" --arg p "$(jq -r '.Locations[0] // empty' <<<"$lib")" \
    --argjson fid 0 --arg fname '' --arg rel '' "$SHOKO_MAP_JQ" <<<"$cfg") || state=unknown
  IFS=$'\x1f' read -r what path seen <<<"$state" || true
  case $what in
    already) ok "Jellyfin's Shoko plugin already maps $name ($path) to Shoko's folder $seen"; return 0 ;;
    ignored) note "Jellyfin's Shoko plugin is set to ignore $path; that's left as it is."; return 0 ;;
    later) note "This Shoko plugin (an older version) adds $name to its own settings at its next scan, by asking Shoko about the files in it."; return 0 ;;
    add|fill) [[ -n $path ]] || return 0 ;;
    *) note "Jellyfin's Shoko plugin keeps its library settings in a way this setup doesn't know. It still takes $name over at its" \
      "next scan, now that Shoko is ticked, by asking Shoko about the files in it."; return 0 ;;
  esac
  # Which of Shoko's folders holds this one: the same path, or the nearest one above it.
  if ! shoko_key_from "$cfg"; then
    note "Jellyfin's Shoko plugin has no Shoko key, so it maps $name itself at its next scan."
    return 0
  fi
  folders=$(shoko_api GET /api/v3/ManagedFolder || shoko_api GET /api/v3/ImportFolder) || folders=''
  if [[ -z $folders ]]; then
    note "Shoko didn't answer, so the Shoko plugin maps $name itself at its next scan."
    return 0
  fi
  folder=$(jq -r --arg p "${path%/}" '[.[]? | ((.Path // "") | rtrimstr("/")) as $f
    | select($f != "" and ($p == $f or ($p | startswith($f + "/"))))
    | {id: .ID, name: (.Name // ""), rel: ($p | ltrimstr($f)), len: ($f | length)}] | max_by(.len)
    | if . == null then empty else "\(.id)\u001f\(.name)\u001f\(.rel)" end' <<<"$folders" 2>/dev/null) || folder=''
  IFS=$'\x1f' read -r fid fname rel <<<"$folder" || true
  if ! [[ $fid =~ ^[1-9][0-9]*$ ]]; then
    note "Shoko doesn't watch $path yet (./setup.sh shoko gives it the folder), so the Shoko plugin maps $name itself at its next scan."
    return 0
  fi
  new=$(jq -c --arg mode apply "${args[@]}" --arg p "$path" --argjson fid "$fid" --arg fname "$fname" --arg rel "$rel" "$SHOKO_MAP_JQ" <<<"$cfg") || new=''
  if [[ -n $new ]] && jf POST "/Plugins/$SHOKOFIN_GUID/Configuration" --data-binary @- <<<"$new" >/dev/null; then
    changed=true
    ok "Jellyfin's Shoko plugin maps $name ($path) to Shoko's folder ${fname:-$fid}"
  else
    warn "Jellyfin didn't take the Shoko plugin's settings for $name. The plugin tries itself at its next scan. If $name" \
      "stays empty, open $(jf_page) → Dashboard → Plugins → Shoko → Library, pick $name, and press the search button beside $path."
    return 1
  fi
}

# ./setup.sh anime: the same, alone, for an install that's already set up.
step_anime() {
  need_jf
  plugins_refresh
  anime_order || exit 1
}

# ---------- 8. Jellyseerr ----------

# Jellyseerr's service: seerr (its package's name now), or jellyseerr from before the rename.
seerr_unit() {
  if ! systemctl cat seerr.service >/dev/null 2>&1 && systemctl cat jellyseerr.service >/dev/null 2>&1; then echo jellyseerr; else echo seerr; fi
}

# Sonarr, Radarr, and Prowlarr are all installed.
arr_installed() {
  local s
  for s in sonarr radarr prowlarr; do systemctl cat "$s.service" >/dev/null 2>&1 || return 1; done
}
# Whether the Automation step should install them: yes, no, or empty while nobody has been asked.
# Jellyseerr's instructions depend on it, so that step asks first and Automation doesn't ask again.
want_arr=''
ask_arr() {
  if yes_no "Set up Sonarr, Radarr, and Prowlarr? (Most people can skip this)" n; then want_arr=yes; else want_arr=no; fi
}

# Jellyseerr's first-run setup through its API (Seerr 3.5), for a Jellyseerr on this machine: signs
# in as the Jellyfin admin (which connects it to Jellyfin at 127.0.0.1:8096 and makes that admin
# Jellyseerr's), turns every library on, keeps Jellyfin Sign-In on, and marks the setup finished.
# The session cookie stays in a private file. $1: its address. True when it's done.
seerr_first_run() {
  local url=$1 email libs id
  [[ $url == http://127.0.0.1* || $url == http://localhost* ]] || return 1
  need_jf
  # Signed in with wapa-box's key (a repair): Jellyseerr's link needs the admin's own password,
  # which stops here as a question nobody answered, so the repair can ask for it.
  if [[ -z $jf_pass && -n ${WAPA_REPAIR:-} ]]; then secret "Password for your Jellyfin admin" >/dev/null; fi
  [[ -n $jf_pass ]] || return 1
  email=$(ask_until "Your email, for your Jellyseerr account (nothing is sent; Enter for none)" "" is_email_or_none "an email address, or nothing")
  sapi() { local m=$1 p=$2; shift 2; curl -fs --max-time 60 -b "$TMP/seerr.jar" -c "$TMP/seerr.jar" -X "$m" -H 'Content-Type: application/json' "$@" "$url$p"; }
  (umask 077 && : > "$TMP/seerr.jar")
  if ! J_U=$jf_admin J_P=$jf_pass J_E=$email jq -n '{username: env.J_U, password: env.J_P, email: env.J_E,
         hostname: "127.0.0.1", port: 8096, useSsl: false, urlBase: "", serverType: 2}' |
       sapi POST /api/v1/auth/jellyfin --data-binary @- >/dev/null; then
    warn "Jellyseerr couldn't sign in to Jellyfin as $jf_admin."
    return 1
  fi
  ok "Jellyseerr is connected to Jellyfin, with $jf_admin as its admin"
  if libs=$(sapi POST /api/v1/settings/jellyfin/library/sync); then
    while IFS= read -r id; do
      [[ -n $id ]] && { jq -n '{enabled: true}' | sapi PUT "/api/v1/settings/jellyfin/library/$(uri "$id")" --data-binary @- >/dev/null || true; }
    done < <(jq -r '.[]?.id' <<<"$libs")
    ok "Jellyseerr looks through every library: $(jq -r '[.[]?.name] | join(", ")' <<<"$libs")"
  else
    warn "Jellyseerr couldn't sync Jellyfin's libraries; ./setup.sh seerr tries again."
  fi
  jq -n '{mediaServerLogin: true}' | sapi POST /api/v1/settings/main --data-binary @- >/dev/null ||
    warn "Jellyseerr didn't take Jellyfin Sign-In; turn it on in Jellyseerr under Settings → Users."
  sapi POST /api/v1/settings/initialize -d '' >/dev/null || { warn "Jellyseerr didn't finish its setup."; return 1; }
  rm -f -- "$TMP/seerr.jar"
  ok "Jellyseerr is set up; people sign in to requests with their Jellyfin accounts, through wapa-box"
}

step_seerr() {
  local url public st _
  url=$(saved SEERR_URL)
  [[ -n $url ]] || return 0
  header seerr "Jellyseerr" "Anfragen"
  for _ in {1..30}; do st=$(curl -fsS "$url/api/v1/status" 2>/dev/null) && break; sleep 2; done
  if [[ -z ${st:-} ]]; then warn "Jellyseerr isn't answering at $url. Check it with: journalctl -u $(seerr_unit) -e"; return 0; fi
  ok "Jellyseerr $(jq -r '.version // ""' <<<"$st") is running"
  public=$(curl -fsS "$url/api/v1/settings/public" 2>/dev/null || echo '{}')
  # With Automation, that step adds Transmission to Sonarr and Radarr itself.
  local client='' auto=false
  if arr_installed; then auto=true; fi
  # Radarr or Sonarr set up by hand (not by Automation): they need Transmission added. With neither
  # there, nothing to say: the note would only puzzle someone who never installed them.
  if ! $auto && [[ -n $(saved TR_URL) ]] &&
    { systemctl cat radarr.service >/dev/null 2>&1 || systemctl cat sonarr.service >/dev/null 2>&1; }; then
    client="In Radarr and Sonarr, add Transmission as the download client (host 127.0.0.1, port 9091), so requests show on the Downloads page."
  fi
  if [[ $(jq -r '.initialized // false' <<<"$public") == true ]]; then
    ok "Its setup is done"
    seerr_libraries
    note "Each person signs in to requests with their Jellyfin account. If that fails, turn on" \
      "Settings → Users → Enable Jellyfin Sign-In in Jellyseerr."
    if [[ -n $client ]]; then note "$client"; fi
    return 0
  fi
  # Jellyseerr's setup asks about Radarr and Sonarr. What to do there depends on whether the
  # Automation step, which comes after this one, will install them: so that question comes first.
  if ! $auto && runs arr; then
    note "Jellyseerr hands requests to Radarr (movies) and Sonarr (shows), which download them. The Automation" \
      "step, after this one, can install both here (with Prowlarr, which searches the sites) and connect them" \
      "to Jellyseerr for you. The price: three more services, and about 1 GB more memory."
    ask_arr
    if [[ $want_arr == yes ]]; then auto=true; client=''; fi
  fi
  if seerr_first_run "$url"; then
    if $auto; then note "The Automation step connects Radarr and Sonarr to it."; elif [[ -n $client ]]; then note "$client"; fi
    return 0
  fi
  local jfhost=127.0.0.1 services
  [[ $url == http://127.0.0.1* || $url == http://localhost* ]] || jfhost=$host
  if $auto; then
    services="3. Radarr and Sonarr: add nothing here. The Automation step fills this in. Click Finish Setup."
  else
    services="3. Add Radarr (movies) and Sonarr (shows), if you run them, then click Finish Setup. Without them, requests are recorded but nothing downloads."
  fi
  note "Open ${url/127.0.0.1/$host} in a browser and set it up:" \
    "1. Choose Jellyfin. Jellyfin URL: $jfhost. Untick Use SSL (it starts ticked), set the port to 8096" \
    "   (it starts as 443), and leave URL Base empty." \
    "   Email Address: any address (it's only your Jellyseerr account; nothing is sent)." \
    "   Username and password: your Jellyfin admin's." \
    "2. Click Sync Libraries and tick every library; Continue unlocks then." \
    "   If it shows an API key, an External URL, or a Forgot Password URL, leave them as they are" \
    "   (the two URLs empty: people watch through wapa-box)." \
    "$services" \
    "4. Under Settings → Users, turn on Enable Jellyfin Sign-In. People never open Jellyseerr's own page:" \
    "   wapa-box signs each person in to it behind the scenes with their Jellyfin account, and that needs this on."
  if [[ -n $client ]]; then note "$client"; fi
  pause "Press Enter once Jellyseerr is set up."
}

# ---------- 9. Automation (Sonarr, Radarr, Prowlarr) ----------

# Sonarr, Radarr, and Prowlarr from the AUR keep their settings, API key included, in config.xml in
# their data folders, written on their first start. Recyclarr's config lives in /etc/recyclarr.
# Jellyseerr's settings.json holds its API key (/var/lib/seerr for the seerr package, or
# /var/lib/jellyseerr from before the rename).
declare -A ARR_XML=(
  [sonarr]=${WAPA_SONARR_XML:-/var/lib/sonarr/config.xml}
  [radarr]=${WAPA_RADARR_XML:-/var/lib/radarr/config.xml}
  [prowlarr]=${WAPA_PROWLARR_XML:-/var/lib/prowlarr/config.xml}
)
declare -A ARR_PORT=([sonarr]=8989 [radarr]=7878 [prowlarr]=9696)
declare -A ARR_URL=()
ARR_WAIT=${WAPA_ARR_WAIT:-60}   # tries, 2 seconds apart, for an app's first start
RECYCLARR_DIR=${WAPA_RECYCLARR_DIR:-/etc/recyclarr}
SEERR_SETTINGS=${WAPA_SEERR_SETTINGS:-}
TR_SECRET=${WAPA_TR_SECRET:-/etc/wapa-box-transmission.auth}
# TRaSH Guides' profiles, as Recyclarr knows them: "[Anime] Remux-1080p" and "WEB-1080p" for Sonarr,
# "HD Bluray + WEB" for Radarr.
TRASH_ANIME=20e0fc959f1f1704bed501f23bdae76f
TRASH_SHOWS=72dae194fc92bf828f32cde7744e51a1
TRASH_MOVIES=d1d67249d3890e49bc12e275d989a7e9
# Where releases come from, in Prowlarr: definition | name | what it has. Nyaa is ticked to start.
INDEXERS=(
  "nyaasi|Nyaa|Anime, with fansub groups; the source anime releases come from"
  "eztv|EZTV|Shows"
  "yts|YTS|Movies, small files"
  "thepiratebay|The Pirate Bay|Everything"
  "limetorrents|LimeTorrents|Everything"
)
shows_path='' movies_path=''

# A setting from one of the apps' config.xml (they're readable by their own user only).
xml_get() { sudo sed -n "s:.*<$2>\(.*\)</$2>.*:\1:p" "$1" 2>/dev/null | head -n 1; }
# An app's API, with its key in a private header file so it stays out of the process list.
#   arr sonarr GET /api/v3/rootfolder
api() {
  local who=$1 base=$2 m=$3 p=$4
  shift 4
  curl -fs --max-time 60 -X "$m" -H "@$TMP/$who.key" -H 'Content-Type: application/json' "$@" "$base$p"
}
arr() { local who=$1; shift; api "$who" "${ARR_URL[$who]}" "$@"; }
arr_key() { sed -n 's/^X-Api-Key: //p' "$TMP/$1.key"; }

# Waits for an app's first start to write its API key, makes it answer on this machine only, and
# waits for its API. $1: sonarr, radarr, or prowlarr; $2: its API version.
arr_ready() {
  local who=$1 v=$2 xml=${ARR_XML[$1]} name=${1^} key='' bind port base url _
  for _ in $(seq "$ARR_WAIT"); do key=$(xml_get "$xml" ApiKey) && [[ -n $key ]] && break; sleep 2; done
  if [[ -z $key ]]; then warn "$name hasn't written its settings ($xml) yet. Check it with: journalctl -u $who -e"; return 1; fi
  printf 'X-Api-Key: %s\n' "$key" > "$TMP/$who.key"
  bind=$(xml_get "$xml" BindAddress)
  if [[ $bind != 127.0.0.1 ]]; then
    # It writes config.xml back when it stops, so change it while it's stopped.
    sudo systemctl stop "$who.service"
    if [[ -n $bind ]]; then sudo sed -i 's|<BindAddress>[^<]*</BindAddress>|<BindAddress>127.0.0.1</BindAddress>|' "$xml"
    else sudo sed -i 's|</Config>|  <BindAddress>127.0.0.1</BindAddress>\n</Config>|' "$xml"; fi
    sudo systemctl start "$who.service"
    ok "$name only answers on this machine now"
  fi
  port=$(xml_get "$xml" Port)
  base=$(xml_get "$xml" UrlBase)
  url=http://127.0.0.1:${port:-${ARR_PORT[$who]}}${base:+/${base#/}}
  for _ in $(seq "$ARR_WAIT"); do api "$who" "$url" GET "/api/$v/system/status" >/dev/null && break; sleep 2; done
  if ! api "$who" "$url" GET "/api/$v/system/status" >/dev/null; then
    warn "$name isn't answering at $url. Check it with: journalctl -u $who -e"
    return 1
  fi
  ARR_URL[$who]=$url
  ok "$name is running"
}

# The AUR packages leave each config.xml, API key included, readable by every account on the
# server, and their folders are in the media group, which Transmission and Jellyseerr share. This
# keeps it to the app's own user (the owner of its data folder), mode 600; setup.sh and the
# automatic import read it as root. It looks again on every run, in case an app wrote the file anew.
arr_lock_keys() {
  local who xml st owner changed=()
  for who in sonarr radarr prowlarr; do
    xml=${ARR_XML[$who]}
    st=$(sudo stat -c '%U %a' -- "$xml" 2>/dev/null) || continue
    owner=$(sudo stat -c %U -- "$(dirname -- "$xml")" 2>/dev/null) || owner=''
    if [[ -n $owner && $owner != root && $owner != "${st% *}" ]]; then
      sudo chown -- "$owner" "$xml" || { warn "Couldn't give $xml to the $owner user."; continue; }
    elif [[ ${st#* } =~ ^[0-7]00$ ]]; then
      continue
    fi
    if sudo chmod 600 -- "$xml"; then changed+=("${who^}"); else warn "Couldn't change who can read $xml."; fi
  done
  if (( ${#changed[@]} )); then ok "Only the apps themselves can read their API keys now (${changed[*]}: config.xml)"; fi
}

# The folder of a Jellyfin library: anime (a name with "anime" in it), shows, or movies. Empty when
# this run hasn't signed in to Jellyfin.
lib_folder() {
  [[ -n $JF_TOKEN ]] || return 0
  local libs
  libs=$(jf GET /Library/VirtualFolders 2>/dev/null) || return 0
  case $1 in
    anime) jq -r 'map(select(.Name | test("anime"; "i")))[0].Locations[0] // empty' <<<"$libs" ;;
    shows) jq -r 'map(select(.CollectionType == "tvshows" and (.Name | test("anime"; "i") | not)))[0].Locations[0] // empty' <<<"$libs" ;;
    movies) jq -r 'map(select(.CollectionType == "movies"))[0].Locations[0] // empty' <<<"$libs" ;;
  esac
}

# Root folders, where Sonarr and Radarr put what they download: your library folders. $1: the app;
# then kind|question pairs. The matching Jellyfin library's folder is used as it is. It asks only
# when the app has no folder yet and Jellyfin's libraries don't say, offering the kind's usual
# folder (the one the media folders step offers) when that exists, so Enter is enough.
arr_folders() {
  local who=$1 roots item kind q path have def
  shift
  roots=$(arr "$who" GET /api/v3/rootfolder) || { warn "${who^} wouldn't list its root folders."; return 0; }
  have=$(jq 'length' <<<"$roots")
  for item in "$@"; do
    kind=${item%%|*} q=${item#*|}
    path=$(lib_folder "$kind")
    if [[ $kind == anime && -n $anime_path ]]; then path=$anime_path; fi
    if [[ -z $path ]] && (( have == 0 )); then
      def=$MEDIA/$kind
      [[ -d $def ]] || def=''
      while :; do
        if [[ -n $def ]]; then path=$(ask "$q (a full path; type none to skip)" "$def")
        else path=$(ask "$q (a full path; Enter skips)" ""); fi
        if [[ ${path,,} == none ]]; then path=''; fi
        path=${path%/}
        [[ -z $path || -d $path ]] && break
        printf '   %s isn'\''t a folder on this machine.\n' "$path" >&2
      done
    fi
    [[ -n $path ]] || continue
    case $kind in anime) anime_path=$path ;; shows) shows_path=$path ;; movies) movies_path=$path ;; esac
    if jq -e --arg p "$path" 'any(.[]; (.path | rtrimstr("/")) == $p)' <<<"$roots" >/dev/null; then ok "${who^} saves $kind to $path"; continue; fi
    grant "$who" "$path" rwX || true
    if jq -n --arg p "$path" '{path: $p}' | arr "$who" POST /api/v3/rootfolder --data-binary @- >/dev/null; then ok "${who^} saves $kind to $path"
    else warn "${who^} wouldn't take $path as a root folder. Can the $who user write there?"; fi
  done
}

# Transmission as the download client of Sonarr or Radarr, with the address and sign-in install.sh
# saved. $1: the app; $2: its category field; $3: the category (a folder in Transmission's downloads).
arr_transmission() {
  local who=$1 field=$2 cat=$3 tr hostport path host port ssl=false base user='' pw='' auth dir schema
  tr=$(saved TR_URL)
  if [[ -z $tr ]]; then warn "No Transmission is set up, so ${who^} has nowhere to download. ./setup.sh install sets one up; then run this step again."; return 0; fi
  # The category's folder up front: Transmission makes it only with the first download, and until
  # then the app warns that it can't see it. Like the downloads folder: Transmission's, group media
  # with setgid, and its ACLs come from the downloads folder's defaults.
  dir=$(saved DOWNLOAD_DIR)
  if [[ $tr == http://127.0.0.1* && -n $dir && -d $dir && ! -d $dir/$cat ]]; then
    if sudo install -d -m 2775 -o transmission -g media -- "$dir/$cat"; then ok "Made $dir/$cat for ${who^}'s downloads"
    else warn "Couldn't make $dir/$cat; Transmission makes it with ${who^}'s first download."; fi
  fi
  if arr "$who" GET /api/v3/downloadclient | jq -e 'any(.[]; .implementation == "Transmission")' >/dev/null; then
    ok "${who^} downloads with Transmission"
    return 0
  fi
  [[ $tr == https://* ]] && ssl=true
  hostport=${tr#*://}
  path=/${hostport#*/}
  [[ $hostport == */* ]] || path=/
  hostport=${hostport%%/*}
  if [[ $hostport =~ ^(.*):([0-9]+)$ ]]; then host=${BASH_REMATCH[1]} port=${BASH_REMATCH[2]}
  else host=$hostport port=$($ssl && echo 443 || echo 80); fi
  host=${host#[} host=${host%]}
  # The apps add rpc to the path themselves.
  if [[ $path == */rpc ]]; then base=${path%rpc}; elif [[ $path == / ]]; then base=/transmission/; else base=${path%/}/; fi
  # A Transmission elsewhere with a password: install.sh kept the sign-in, for root only.
  if auth=$(sudo cat "$TR_SECRET" 2>/dev/null) && [[ $auth == Basic\ * ]]; then
    auth=$(base64 -d <<<"${auth#Basic }" 2>/dev/null) || auth=''
    user=${auth%%:*} pw=${auth#*:}
  fi
  schema=$(arr "$who" GET /api/v3/downloadclient/schema | jq 'first(.[] | select(.implementation == "Transmission")) // empty') || schema=''
  if [[ -z $schema ]]; then warn "${who^} didn't offer Transmission as a download client."; return 0; fi
  if TR_H=$host TR_P=$port TR_B=$base TR_U=$user TR_PW=$pw jq --argjson ssl "$ssl" --arg f "$field" --arg c "$cat" '
       .name = "Transmission" | .enable = true | .priority = 1 |
       .fields |= map(
         if .name == "host" then .value = env.TR_H
         elif .name == "port" then .value = (env.TR_P | tonumber)
         elif .name == "useSsl" then .value = $ssl
         elif .name == "urlBase" then .value = env.TR_B
         elif .name == "username" then .value = env.TR_U
         elif .name == "password" then .value = env.TR_PW
         elif .name == $f then .value = $c
         else . end)' <<<"$schema" | arr "$who" POST /api/v3/downloadclient --data-binary @- >/dev/null; then
    ok "${who^} downloads with Transmission ($host:$port), into a $cat folder there"
  else
    warn "${who^} couldn't reach Transmission at $tr. Add it in ${who^} under Settings → Download Clients."
    return 0
  fi
  if [[ $tr == http://127.0.0.1* && -n $dir && -d $dir ]]; then
    grant "$who" "$dir" rX || true
  elif [[ $tr != http://127.0.0.1* && $tr != http://localhost* ]]; then
    note "Transmission runs on another machine, so ${who^} has to see its finished downloads too: mount that" \
      "folder here, and if the path differs, add it in ${who^} under Settings → Download Clients → Remote Path Mappings."
  fi
}

# Where releases come from: a checklist of public sites Prowlarr knows, then Prowlarr hands them to
# Sonarr and Radarr.
arr_indexers() {
  local have i a def name what schema profile added=()
  local -a pick=()
  have=$(arr prowlarr GET /api/v1/indexer) || { warn "Prowlarr wouldn't list its indexers."; return 0; }
  for i in "${!INDEXERS[@]}"; do
    IFS='|' read -r def name what <<<"${INDEXERS[i]}"
    if [[ $def == nyaasi ]]; then pick[i]=true; else pick[i]=false; fi
  done
  note "Where Sonarr and Radarr look for releases. You're responsible for what you download from them." \
    "More (including private trackers you're a member of) can be added later in Prowlarr, under Indexers."
  while :; do
    for i in "${!INDEXERS[@]}"; do
      IFS='|' read -r def name what <<<"${INDEXERS[i]}"
      if jq -e --arg d "$def" 'any(.[]; .definitionName == $d)' <<<"$have" >/dev/null; then
        printf '   %s%d%s  [%s+%s] %-15s %sadded%s\n' "$R" $((i + 1)) "$N" "$R" "$N" "$name" "$D" "$N"
      else
        printf '   %s%d%s  [%s] %-15s %s%s%s\n' "$R" $((i + 1)) "$N" "$( ${pick[i]} && echo x || echo ' ')" "$name" "$D" "$what" "$N"
      fi
    done
    a=$(ask "Type a number to tick or untick it, or press Enter to add the ticked ones" "")
    [[ -z $a ]] && break
    if [[ $a =~ ^[0-9]+$ ]] && (( a >= 1 && a <= ${#INDEXERS[@]} )); then
      if ${pick[a - 1]}; then pick[a - 1]=false; else pick[a - 1]=true; fi
    fi
  done
  profile=$(arr prowlarr GET /api/v1/appprofile | jq '.[0].id // 1') || profile=1
  schema=''
  for i in "${!INDEXERS[@]}"; do
    IFS='|' read -r def name what <<<"${INDEXERS[i]}"
    ${pick[i]} || continue
    jq -e --arg d "$def" 'any(.[]; .definitionName == $d)' <<<"$have" >/dev/null && continue
    # Prowlarr's list of every site it knows is large, so fetch it once.
    [[ -n $schema ]] || schema=$(arr prowlarr GET /api/v1/indexer/schema) || { warn "Prowlarr wouldn't list the sites it knows."; return 0; }
    # Sonarr compatibility puts season numbers into Nyaa's release names, where the option exists.
    if jq -e --arg d "$def" --arg n "$name" --argjson a "$profile" '
         first(.[] | select(.definitionName == $d)) |
         .name = $n | .enable = true | .appProfileId = $a | .priority = 25 |
         .fields |= map(if .name == "sonarr_compatibility" then .value = true else . end)' <<<"$schema" > "$TMP/indexer.json" &&
       arr prowlarr POST /api/v1/indexer --data-binary "@$TMP/indexer.json" >/dev/null; then
      added+=("$name")
    else
      warn "Prowlarr couldn't add $name (is it reachable from here?). Add it under Indexers → Add Indexer."
    fi
  done
  if (( ${#added[@]} )); then ok "Prowlarr searches ${added[*]}"; fi
}

# Prowlarr hands its indexers to Sonarr and Radarr, and keeps them in step (full sync).
arr_app() {
  local who=$1 name=${1^} schema
  if arr prowlarr GET /api/v1/applications | jq -e --arg n "$name" 'any(.[]; .implementation == $n)' >/dev/null; then
    ok "Prowlarr hands its indexers to $name"
    return 0
  fi
  schema=$(arr prowlarr GET /api/v1/applications/schema | jq --arg n "$name" 'first(.[] | select(.implementation == $n)) // empty') || schema=''
  if [[ -n $schema ]] && P_URL=${ARR_URL[prowlarr]} A_URL=${ARR_URL[$who]} A_KEY=$(arr_key "$who") jq --arg n "$name" '
       .name = $n | .syncLevel = "fullSync" |
       .fields |= map(
         if .name == "prowlarrUrl" then .value = env.P_URL
         elif .name == "baseUrl" then .value = env.A_URL
         elif .name == "apiKey" then .value = env.A_KEY
         else . end)' <<<"$schema" | arr prowlarr POST /api/v1/applications --data-binary @- >/dev/null; then
    ok "Prowlarr hands its indexers to $name (full sync)"
  else
    warn "Prowlarr couldn't connect to $name. Add it in Prowlarr under Settings → Apps."
  fi
}

# Recyclarr: TRaSH Guides' quality profiles and their custom formats, synced into Sonarr and Radarr
# now and daily after that (the package's recyclarr.timer).
arr_recyclarr() {
  local yml=$RECYCLARR_DIR/recyclarr.yml new group
  systemctl cat recyclarr.service >/dev/null 2>&1 || return 0
  new=$(cat <<EOF
# Written by wapa-box (./setup.sh arr): TRaSH Guides' quality profiles for Sonarr and Radarr, synced
# daily by recyclarr.timer. Running that step again writes it again; delete this line to keep your edits.
sonarr:
  shows:
    base_url: ${ARR_URL[sonarr]}
    api_key: $(arr_key sonarr)
    quality_definition:
      type: series
    quality_profiles:
      - trash_id: $TRASH_SHOWS   # WEB-1080p
      - trash_id: $TRASH_ANIME   # [Anime] Remux-1080p
radarr:
  movies:
    base_url: ${ARR_URL[radarr]}
    api_key: $(arr_key radarr)
    quality_definition:
      type: movie
    quality_profiles:
      - trash_id: $TRASH_MOVIES   # HD Bluray + WEB
EOF
)
  # A config of your own stays: only the package's example (nothing set) or one of ours is replaced.
  if sudo test -s "$yml" && ! sudo grep -q '^# Written by wapa-box' "$yml" && sudo grep -Eq '^[[:space:]]*base_url:' "$yml"; then
    ok "Recyclarr has a config of your own ($yml); it's left as it is"
  elif [[ $(sudo cat "$yml" 2>/dev/null) != "$new" ]]; then
    printf '%s\n' "$new" | sudo install -D -m 640 /dev/stdin "$yml"
    if group=$(id -gn recyclarr 2>/dev/null); then sudo chgrp "$group" "$yml"; fi
    ok "Wrote Recyclarr's config ($yml)"
  fi
  say "Loading TRaSH Guides' quality profiles into Sonarr and Radarr with Recyclarr"
  if sudo systemctl start recyclarr.service; then ok "Sonarr and Radarr have TRaSH Guides' profiles and custom formats"
  else warn "Recyclarr's sync failed. Its messages: journalctl -u recyclarr -e"; fi
  if sudo systemctl enable --now recyclarr.timer >/dev/null 2>&1; then ok "Recyclarr keeps them current, daily"; fi
}

# Jellyseerr's API key, when it runs on this machine and its setup is done. Sets seerr_url.
seerr_url=''
seerr_local() {
  local url f file='' key files=()
  url=$(saved SEERR_URL)
  [[ -n $url ]] || return 1
  if [[ $url != http://127.0.0.1* && $url != http://localhost* ]]; then
    note "Your Jellyseerr runs on another machine, which can't reach Sonarr and Radarr here (they only answer on this one)."
    return 1
  fi
  if [[ -n $SEERR_SETTINGS ]]; then files=("$SEERR_SETTINGS"); fi
  for f in "${files[@]}" /var/lib/seerr/settings.json /var/lib/jellyseerr/settings.json; do
    if sudo test -r "$f"; then file=$f; break; fi
  done
  key=${file:+$(sudo jq -r '.main.apiKey // empty' "$file" 2>/dev/null)}
  if [[ -z $key ]]; then note "Jellyseerr isn't set up yet. After ./setup.sh seerr, run ./setup.sh arr to connect it."; return 1; fi
  printf 'X-Api-Key: %s\n' "$key" > "$TMP/seerr.key"
  seerr_url=$url
}

# Libraries added in Jellyfin after Jellyseerr's setup: Jellyseerr only knows them after a sync, and
# only looks through the ones turned on. This syncs, then turns on every library that's off
# (Seerr 3.5: POST .../library/sync, then PUT .../library/{id}). Quiet when there's nothing to do,
# and when Jellyseerr isn't set up on this machine.
seerr_libraries() {
  local libs id name added=()
  [[ $(saved SEERR_URL) == http://127.0.0.1* || $(saved SEERR_URL) == http://localhost* ]] || return 0
  seerr_local >/dev/null || return 0
  libs=$(api seerr "$seerr_url" POST /api/v1/settings/jellyfin/library/sync) ||
    { warn "Jellyseerr couldn't sync Jellyfin's libraries. Click Sync Libraries in Jellyseerr under Settings → Jellyfin."; return 0; }
  while IFS=$'\t' read -r id name; do
    [[ -n $id ]] || continue
    if jq -n '{enabled: true}' | api seerr "$seerr_url" PUT "/api/v1/settings/jellyfin/library/$(uri "$id")" --data-binary @- >/dev/null; then
      added+=("$name")
    else
      warn "Jellyseerr wouldn't turn on the $name library. Tick it in Jellyseerr under Settings → Jellyfin."
    fi
  done < <(jq -r '.[]? | select(.enabled != true) | [.id, .name] | @tsv' <<<"$libs")
  if (( ${#added[@]} )); then ok "Jellyseerr looks through these libraries now too: $(printf '%s, ' "${added[@]}" | sed 's/, $//')"; fi
}

# Connects Jellyseerr to Sonarr or Radarr here, once: requests then download by themselves.
# $1: the app; $2: Jellyseerr's address.
seerr_link() {
  local who=$1 url=$2 name=${1^} list profiles roots port body
  port=${ARR_URL[$who]#http://127.0.0.1:}
  port=${port%%/*}
  list=$(api seerr "$url" GET "/api/v1/settings/$who") || { warn "Jellyseerr wouldn't show its $name settings."; return 0; }
  if jq -e --argjson p "$port" 'any(.[]; (.hostname == "127.0.0.1" or .hostname == "localhost") and .port == $p)' <<<"$list" >/dev/null; then
    ok "Jellyseerr sends requests to $name"
    return 0
  fi
  if jq -e 'any(.[]; .is4k != true)' <<<"$list" >/dev/null; then
    note "Jellyseerr already uses the $name at $(jq -r 'first(.[] | select(.is4k != true)) | "\(.hostname):\(.port)"' <<<"$list"); left as it is."
    return 0
  fi
  if ! profiles=$(arr "$who" GET /api/v3/qualityprofile) || ! roots=$(arr "$who" GET /api/v3/rootfolder); then
    warn "$name wouldn't list its quality profiles and folders."
    return 0
  fi
  if ! jq -e 'length > 0' <<<"$roots" >/dev/null; then note "$name has no folder yet, so Jellyseerr isn't connected to it."; return 0; fi
  # The test needs only the address and key; it fails when Jellyseerr can't reach the app.
  if ! A_KEY=$(arr_key "$who") jq -n --argjson p "$port" '{hostname: "127.0.0.1", port: $p, apiKey: env.A_KEY, useSsl: false, baseUrl: ""}' |
       api seerr "$url" POST "/api/v1/settings/$who/test" --data-binary @- >/dev/null; then
    warn "Jellyseerr couldn't reach $name. Add it in Jellyseerr under Settings → Services."
    return 0
  fi
  if [[ $who == sonarr ]]; then
    # Anime gets the anime profile (TRaSH's, when Recyclarr made it) and the anime folder; other shows
    # get TRaSH's WEB-1080p (or the first other profile) and the shows folder, or the anime ones when
    # there are no others.
    body=$(A_KEY=$(arr_key sonarr) jq -n --argjson p "$port" --argjson q "$profiles" --argjson r "$roots" \
      --arg a "$anime_path" --arg s "$shows_path" '
      ($q | map(select(.name | test("anime"; "i")))[0] // $q[0]) as $ap |
      ($q | map(select(.name | test("^web-1080p"; "i")))[0] // ($q | map(select(.name | test("anime"; "i") | not))[0]) // $ap) as $sp |
      ($r | map(select(.path | rtrimstr("/") == $a))[0].path // $r[0].path) as $ad |
      ($r | map(select(.path | rtrimstr("/") == $s))[0].path // ($r | map(select(.path != $ad))[0].path) // $ad) as $sd |
      {name: "Sonarr", hostname: "127.0.0.1", port: $p, apiKey: env.A_KEY, useSsl: false, baseUrl: "",
       activeProfileId: $sp.id, activeProfileName: $sp.name, activeDirectory: $sd,
       activeAnimeProfileId: $ap.id, activeAnimeProfileName: $ap.name, activeAnimeDirectory: $ad,
       seriesType: "standard", animeSeriesType: "anime", tags: [], animeTags: [],
       is4k: false, isDefault: true, enableSeasonFolders: true, syncEnabled: true, preventSearch: false, externalUrl: ""}')
  else
    # Movies get TRaSH's profile when Recyclarr made it (it has "Bluray" in its name), or the first one.
    body=$(A_KEY=$(arr_key radarr) jq -n --argjson p "$port" --argjson q "$profiles" --argjson r "$roots" --arg m "$movies_path" '
      ($q | map(select(.name | test("bluray"; "i")))[0] // $q[0]) as $mp |
      ($r | map(select(.path | rtrimstr("/") == $m))[0].path // $r[0].path) as $md |
      {name: "Radarr", hostname: "127.0.0.1", port: $p, apiKey: env.A_KEY, useSsl: false, baseUrl: "",
       activeProfileId: $mp.id, activeProfileName: $mp.name, activeDirectory: $md, minimumAvailability: "released",
       tags: [], is4k: false, isDefault: true, syncEnabled: true, preventSearch: false, externalUrl: ""}')
  fi
  if api seerr "$url" POST "/api/v1/settings/$who" --data-binary @- <<<"$body" >/dev/null; then
    ok "Jellyseerr sends requests to $name ($(jq -r .activeProfileName <<<"$body"))"
  else
    warn "Jellyseerr didn't take the $name settings. Add it in Jellyseerr under Settings → Services."
  fi
}

step_arr() {
  header arr "Automation" "Automatik"
  local flags=() s absent=false
  note "Sonarr (shows and anime) and Radarr (movies), with Prowlarr searching the sites, download new episodes" \
    "and requested films by themselves, by quality rules. wapa-box's own search does without them, when you ask." \
    "The price: three more services, and about 1 GB more memory."
  for s in sonarr radarr prowlarr; do systemctl cat "$s.service" >/dev/null 2>&1 || absent=true; done
  if $absent; then
    # The Jellyseerr step may have asked already.
    if [[ -z $want_arr ]]; then ask_arr; fi
    if [[ $want_arr != yes ]]; then note "No Automation. ./setup.sh arr asks again."; return 0; fi
    aur_ready "Sonarr, Radarr, and Prowlarr" || return 0
    flags=(--with-arr)
    if yes_no "Also Recyclarr, which loads TRaSH Guides' quality rules into them and keeps them current?" y; then flags+=(--with-recyclarr); fi
    say "Running install.sh (they come from the AUR)"
    sudo env WAPA_WIZARD=1 bash "$SRC/install.sh" "${flags[@]}" ||
      { warn "Installing them failed. The details are in $SETUP_LOG"; return 0; }
    # install.sh carries on when an AUR build fails, so look before waiting for apps that aren't there.
    if ! arr_installed; then
      warn "Automation wasn't installed; run ./setup.sh arr to try again." \
        "(What went wrong is in $SETUP_LOG and /var/log/wapa-box/install.log.)"
      return 0
    fi
  elif ! systemctl cat recyclarr.service >/dev/null 2>&1 &&
       yes_no "Add Recyclarr, which loads TRaSH Guides' quality rules into Sonarr and Radarr and keeps them current?" n &&
       aur_ready Recyclarr; then
    sudo env WAPA_WIZARD=1 bash "$SRC/install.sh" --with-recyclarr || warn "Installing Recyclarr failed. The details are in $SETUP_LOG"
  fi

  arr_ready sonarr v3 && arr_ready radarr v3 && arr_ready prowlarr v1 || return 0
  arr_lock_keys
  arr_folders sonarr "anime|Your anime folder, for Sonarr" "shows|Your shows folder, for Sonarr"
  arr_folders radarr "movies|Your movies folder, for Radarr"
  arr_transmission sonarr tvCategory tv
  arr_transmission radarr movieCategory movies
  arr_indexers
  arr_app sonarr
  arr_app radarr
  arr_recyclarr
  if seerr_local; then
    seerr_link sonarr "$seerr_url"
    seerr_link radarr "$seerr_url"
  fi

  note "" "When you add a series yourself in Sonarr, set its Series Type to Anime for anime, so it goes by the" \
    "absolute episode numbers anime releases use. Sonarr checks the sites' feeds every 15 minutes; please don't" \
    "make that more often (Nyaa asks people not to hammer it)." \
    "Sonarr, Radarr, and Prowlarr only answer on this machine. From your computer, through SSH:" \
    "  ssh -L 8989:127.0.0.1:8989 -L 7878:127.0.0.1:7878 -L 9696:127.0.0.1:9696 $ME@$host" \
    "then open http://127.0.0.1:8989 (Sonarr), :7878 (Radarr), and :9696 (Prowlarr). The first visit to each" \
    "asks you to choose a sign-in."
}

# ---------- 10. Headless ----------

FSTAB=${WAPA_FSTAB:-/etc/fstab}
SYSTEMD_ETC=${WAPA_SYSTEMD_ETC:-/etc/systemd}
# Writes a root-owned config file from standard input.
root_write() { sudo install -D -m 644 /dev/stdin "$1"; }
# The services wapa-box runs that exist here.
our_services() {
  local s
  # Arch's transmission-cli names its service transmission-daemon (older packages: transmission).
  for s in jellyfin nginx transmission transmission-daemon shoko-server jellyseerr seerr sonarr radarr prowlarr; do
    if systemctl cat "$s.service" >/dev/null 2>&1; then printf '%s\n' "$s"; fi
  done
}
# Data drives in fstab: everything but the system's own filesystems, swap, and pseudo filesystems.
# Anything on the same filesystem as / is the system disk too: archinstall's btrfs layout mounts
# /var/log, /var/cache/pacman/pkg, and /.snapshots as parts (subvolumes) of it.
data_mounts() {
  awk 'NR == FNR { if (!/^[[:space:]]*#/ && $2 == "/") root = $1; next }
       !/^[[:space:]]*#/ && NF >= 4 && $3 !~ /^(swap|tmpfs|proc|sysfs|devtmpfs|devpts|efivarfs|cgroup2?|overlay)$/ &&
       $2 !~ /^(\/|\/boot|\/boot\/.*|\/efi|\/usr|\/var|\/home|\/tmp|\/\.snapshots|none)$/ &&
       (root == "" || $1 != root) { print $2 "\t" $4 }' "$FSTAB" "$FSTAB" 2>/dev/null
}

# "a", "a or b", "a, b, or c"
either() {
  if (( $# == 1 )); then printf '%s' "$1"; elif (( $# == 2 )); then printf '%s or %s' "$1" "$2"
  else printf '%s, ' "${@:1:$#-1}"; printf 'or %s' "${!#}"; fi
}
# Data drives that would stop the boot when missing (no nofail).
strict_mounts() { data_mounts | awk -F'\t' '$2 !~ /(^|,)nofail(,|$)/ { print $1 }'; }
# Adds nofail (and a 10-second wait) to those drives in fstab, keeping a backup. Only the options
# of those lines change, which the line count and a field check confirm before it's saved.
fstab_nofail() {
  local list
  mapfile -t list < <(strict_mounts)
  awk -v want=" ${list[*]} " 'BEGIN { OFS = "\t" }
    !/^[[:space:]]*#/ && NF >= 4 && index(want, " " $2 " ") && $4 !~ /(^|,)nofail(,|$)/ { $4 = $4 ",nofail,x-systemd.device-timeout=10s" } { print }' \
    "$FSTAB" > "$TMP/fstab" || return 1
  if [[ $(wc -l < "$TMP/fstab") != "$(wc -l < "$FSTAB")" ]] || awk '!/^[[:space:]]*(#|$)/ && NF < 4 { bad = 1 } END { exit !bad }' "$TMP/fstab"; then
    warn "The changed fstab didn't check out, so it was left as it was."
    return 1
  fi
  sudo cp -- "$FSTAB" "$FSTAB.wapa-box.bak" && sudo install -m 644 "$TMP/fstab" "$FSTAB" && sudo systemctl daemon-reload
}

step_headless() {
  header headless "Headless" "Ohne Bildschirm"
  note "Settings for running the server with no screen or keyboard: you reach it over the network," \
    "and it comes back by itself after a power cut, an update, or a drive left unplugged."
  local name new pkgs=() want_ssh=false want_mdns=false svc s list target units port
  port=$(saved PORT 8080)
  name=$(hostnamectl hostname 2>/dev/null || uname -n)

  # Logging in from another computer.
  if systemctl is-enabled --quiet sshd.service 2>/dev/null; then ok "SSH is on: ssh $ME@$host"
  elif yes_no "Turn on SSH, so you can log in to the server from another computer?" y; then want_ssh=true; pkgs+=(openssh); fi

  # A name to find it by, instead of an address that can change.
  if systemctl is-enabled --quiet avahi-daemon.service 2>/dev/null; then ok "Reachable as $name.local"
  elif yes_no "Make the server reachable by name, as $name.local? (mDNS, with Avahi)" y; then
    want_mdns=true
    pkgs+=(avahi)
    while :; do
      new=$(ask "Name for the server (lowercase letters, numbers, and dashes)" "$name")
      if [[ $new =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]]; then break; fi
      printf '   That should be lowercase letters, numbers, and dashes, like wapa-box.\n' >&2
    done
  fi
  if (( ${#pkgs[@]} )); then
    sudo pacman -Syu --needed "${pkgs[@]}" || { warn "Installing ${pkgs[*]} failed. The details are in $SETUP_LOG"; want_ssh=false; want_mdns=false; }
  fi
  if $want_ssh && sudo systemctl enable --now sshd.service; then
    ok "SSH is on: ssh $ME@$host"
    note "A key is safer than a password. From your computer: ssh-copy-id $ME@$host"
  fi
  if $want_mdns; then
    if [[ $new != "$name" ]] && sudo hostnamectl set-hostname "$new"; then name=$new; fi
    if sudo systemctl enable --now avahi-daemon.service; then ok "Reachable as $name.local: http://$name.local:$port"; fi
  fi

  # Never asleep. Masking the sleep targets stops every way of suspending, and logind ignores
  # a laptop's lid.
  if [[ $(systemctl is-enabled sleep.target 2>/dev/null) == masked* ]]; then ok "The server never sleeps"
  elif yes_no "Stop the server from ever sleeping or hibernating (and from suspending when a laptop lid closes)?" y; then
    sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target suspend-then-hibernate.target >/dev/null &&
      printf '[Login]\nHandleLidSwitch=ignore\nHandleLidSwitchExternalPower=ignore\nHandleLidSwitchDocked=ignore\nIdleAction=ignore\n' |
        root_write "$SYSTEMD_ETC/logind.conf.d/wapa-box.conf" &&
      ok "The server never sleeps (the lid setting takes effect after the next restart)"
  fi

  # No desktop at boot: it would use memory and the GPU with nobody in front of it.
  if [[ $(saved KIOSK) == on ]]; then
    ok "It boots to the TV screen (see the next step)"
  elif [[ $(systemctl get-default 2>/dev/null) == graphical.target ]]; then
    if yes_no "Start without the desktop from the next boot on? (sudo systemctl set-default graphical.target brings it back)" y; then
      sudo systemctl set-default multi-user.target >/dev/null && ok "It starts without the desktop from the next boot"
    fi
  else
    ok "It starts without a desktop"
  fi

  # A data drive in fstab that's missing at boot stops the server at an emergency prompt that
  # needs a keyboard. nofail lets it boot without the drive, after 10 seconds.
  mapfile -t list < <(strict_mounts)
  if (( ${#list[@]} )); then
    warn "If $(either "${list[@]}") isn't there at boot, the server stops and waits for a keyboard."
    if yes_no "Let it boot without them (adds nofail to /etc/fstab, keeping a backup)?" y; then
      fstab_nofail && ok "Boots without them (backup: $FSTAB.wapa-box.bak)"
    fi
  fi
  # And the services start only after the data drives are mounted, so Jellyfin doesn't scan an
  # empty folder and Transmission doesn't fill the system drive.
  mapfile -t list < <(data_mounts | cut -f1)
  if (( ${#list[@]} )); then
    units=$(for target in "${list[@]}"; do systemd-escape --path --suffix=mount "$target"; done | paste -sd' ')
    for svc in $(our_services); do
      [[ $svc == nginx ]] && continue
      printf '[Unit]\nWants=%s\nAfter=%s\n' "$units" "$units" | root_write "$SYSTEMD_ETC/system/$svc.service.d/wapa-box-drives.conf"
    done
    sudo systemctl daemon-reload
    ok "Jellyfin and the others wait for ${list[*]} at boot"
  fi

  # Small things, together.
  if yes_no "Also restart the services by themselves if they crash, keep the clock in sync, and cap the system log at 500 MB?" y; then
    for svc in $(our_services); do
      [[ $(systemctl show -p Restart --value "$svc.service" 2>/dev/null) == no ]] || continue
      printf '[Service]\nRestart=on-failure\nRestartSec=10s\n' | root_write "$SYSTEMD_ETC/system/$svc.service.d/wapa-box-restart.conf"
    done
    sudo systemctl daemon-reload
    # Sign-ins and AniDB need a right clock. Another time service may already do it.
    if ! systemctl is-active --quiet chronyd.service ntpd.service 2>/dev/null; then sudo timedatectl set-ntp true 2>/dev/null || true; fi
    printf '[Journal]\nSystemMaxUse=500M\n' | root_write "$SYSTEMD_ETC/journald.conf.d/wapa-box.conf"
    sudo systemctl restart systemd-journald.service 2>/dev/null || true
    ok "Services restart if they crash, the clock stays in sync, and the log stays under 500 MB"
  fi

  # A frozen server restarts itself, where the board has a hardware watchdog.
  if [[ -e /dev/watchdog0 ]]; then
    if [[ -e $SYSTEMD_ETC/system.conf.d/wapa-box.conf ]]; then ok "The hardware watchdog restarts the server if it freezes"
    elif yes_no "Let the hardware watchdog restart the server if it ever freezes?" y; then
      printf '[Manager]\nRuntimeWatchdogSec=1min\nRebootWatchdogSec=10min\n' | root_write "$SYSTEMD_ETC/system.conf.d/wapa-box.conf" &&
        sudo systemctl daemon-reexec && ok "The watchdog restarts the server if it freezes"
    fi
  fi

  # wapa-box's own firewall (install.sh, FIREWALL=on): only wapa-box, SSH, and mDNS from the home
  # network, and HTTPS from anywhere once it's set up. Plain Arch has no firewall at all, so without
  # this every service that listens (Shoko, Jellyseerr, the torrent peer port) answers the network.
  if [[ $(saved FIREWALL) == on ]]; then ok "wapa-box's firewall is on"
  else
    nets=$(ip -o -4 route show scope link 2>/dev/null | awk '$1 ~ /\// && $0 !~ / dev (lo|docker[0-9]*|br-[^ ]*|virbr[0-9]*|veth[^ ]*) / {print $1}' | tr '\n' ' ')
    note "wapa-box's firewall lets in wapa-box, SSH, and mDNS only from the home network (${nets:-none found}), and" \
      "HTTPS from anywhere once it's set up; everything else is dropped. If you reach this server over SSH from" \
      "another network (a VPN, a second router), say no for now: that address wouldn't count as home."
    if yes_no "Turn on wapa-box's firewall?" y; then
      # install.sh can finish fine and still leave it off: its lockout guard keeps the firewall off
      # when this SSH session's address isn't on the home network (it says why above).
      if sudo env WAPA_WIZARD=1 FIREWALL=on bash "$SRC/install.sh" && [[ $(saved FIREWALL) == on ]]; then ok "Firewall on"
      else warn "The firewall didn't go on (the reason is above). The details are in $SETUP_LOG"; fi
    fi
  fi
  # Another firewall someone already runs would hide the server too.
  if systemctl is-active --quiet ufw.service 2>/dev/null; then
    if yes_no "Open wapa-box (port $port), SSH, and mDNS in the firewall (ufw)?" y; then
      sudo ufw allow "$port/tcp" >/dev/null && sudo ufw allow ssh >/dev/null && sudo ufw allow 5353/udp >/dev/null && ok "Opened in ufw"
    fi
  elif systemctl is-active --quiet firewalld.service 2>/dev/null; then
    if yes_no "Open wapa-box (port $port), SSH, and mDNS in the firewall (firewalld)?" y; then
      sudo firewall-cmd -q --permanent --add-port="$port/tcp" --add-service=ssh --add-service=mdns && sudo firewall-cmd -q --reload && ok "Opened in firewalld"
    fi
  fi

  # Something has to bring the network up at boot, or nobody can reach the server.
  s=''
  for svc in NetworkManager systemd-networkd dhcpcd iwd connman; do
    if systemctl is-enabled --quiet "$svc.service" 2>/dev/null; then s=$svc; break; fi
  done
  if [[ -z $s ]] && ! systemctl list-unit-files 'netctl*' --state=enabled --no-legend 2>/dev/null | grep -q .; then
    warn "Nothing starts the network at boot, so after a restart nobody could reach the server." \
      "Turn on your network service, for example: sudo systemctl enable NetworkManager"
  else
    ok "The network comes up at boot${s:+ ($s)}"
  fi

  note "" "Two settings outside Linux help too:" \
    "- In the BIOS, set what happens after a power cut to Power On, so the server comes back by itself." \
    "- In your router, reserve this server's address ($host), so it never changes."
  note "" "From now on: wapa-box at http://$name.local:$port or http://$host:$port; Settings → About → System" \
    "shows the server's health, and runs updates and restarts."
}

# ---------- 11. TV screen ----------

# A screen connected to this computer shows wapa-box from boot, with no desktop or login
# (install.sh --with-kiosk). Off unless asked for.
step_kiosk() {
  header kiosk "TV screen" "Fernseher"
  local c screen=false
  note "wapa-box can fill a TV or monitor connected to this computer from the moment it starts, with no" \
    "desktop and no login; a remote or any keyboard drives it. Phones and computers keep using it as usual."
  if [[ $(saved KIOSK) == on ]]; then
    ok "The TV screen is on"
    yes_no "Keep it?" y && return 0
    sudo env WAPA_WIZARD=1 bash "$SRC/install.sh" --without-kiosk && ok "The TV screen is off from the next boot"
    return 0
  fi
  yes_no "Show wapa-box on a screen connected to this computer, from boot?" n || return 0
  for c in "${WAPA_DRM:-/sys/class/drm}"/card*-*/status; do
    if [[ $(cat "$c" 2>/dev/null) == connected ]]; then screen=true; fi
  done
  $screen || warn "No screen seems to be connected right now. Connect one before the next boot."
  if systemctl is-enabled --quiet display-manager.service 2>/dev/null; then
    note "Your desktop's login screen makes way for wapa-box from the next boot (--without-kiosk brings it back)."
  fi
  sudo env WAPA_WIZARD=1 bash "$SRC/install.sh" --with-kiosk ||
    { warn "Setting up the TV screen failed. The details are in $SETUP_LOG"; return 0; }
  ok "The TV screen starts at the next boot (sudo systemctl reboot)"
  note "Sign in to wapa-box on it once; it remembers. Ctrl+Alt+F2 opens a text console beside it, and the" \
    "System page (Settings → About → System) can restart it. Its log is /var/lib/wapa-tv/kiosk.log."
}

# ---------- 12. Sign-in security ----------

# While Jellyfin's port is closed to the network, the addresses it listened on before are kept
# here, for opening it again.
JF_BIND_SAVED=${WAPA_JF_BIND:-/var/lib/wapa-box/jellyfin-bind.json}
# The addresses Jellyfin's port answers on, other than this machine's own.
jf_listens_outside() {
  ss -Hltn 'sport = :8096' 2>/dev/null | awk '$4 !~ /^(127\.|\[::1\]|\[::ffff:127\.)/ { print $4 }' | paste -sd' ' || true
}
# Where Jellyfin's own page (its dashboard) opens: on the network, or only on this machine once
# the port is closed to the network. The other steps point people here.
jf_page() {
  if [[ -n $(ss -Hltn 'sport = :8096' 2>/dev/null) && -z $(jf_listens_outside) ]]; then
    printf 'http://127.0.0.1:8096 (on the server, or from your computer after: ssh -L 8096:127.0.0.1:8096 %s@%s)' "$ME" "$host"
  else
    printf 'http://%s:8096' "$host"
  fi
}
# How many accounts have two-factor sign-in on. Only root and the sign-in service can read that.
AUTH_STATE=${WAPA_AUTH_STATE:-/var/lib/wapa-box-auth}
twofa_count() {
  local n
  n=$(sudo jq -r '[.users[]? | select(.secret)] | length' "$AUTH_STATE/auth.json" 2>/dev/null) || n=0
  printf '%s\n' "${n:-0}"
}
# Saves Jellyfin's network settings (all of them, as JSON) and restarts it, since it only reads
# them when it starts.
jf_net_save() {
  jf POST /System/Configuration/network --data-binary @- <<<"$1" >/dev/null ||
    { warn "Jellyfin didn't take the network settings."; return 1; }
  say "Restarting Jellyfin (anything playing stops for a moment)"
  sudo systemctl restart jellyfin.service
  jf_info >/dev/null || die "Jellyfin didn't come back after the restart. Check: journalctl -u jellyfin -e"
}
# Tells Jellyfin which addresses to listen on (a JSON list; an empty one means all of them).
# $2: the network settings to change, when the caller already has them (with changes of its own).
jf_bind() {
  local cur=${2:-}
  if [[ -z $cur ]]; then cur=$(jf GET /System/Configuration/network) || { warn "Jellyfin wouldn't show its network settings."; return 1; }; fi
  jf_net_save "$(jq --argjson a "$1" '.LocalNetworkAddresses = $a' <<<"$cur")"
}
# Jellyfin announcing itself on the network (auto-discovery, UDP port 7359, for Jellyfin apps to
# find it) and letting in connections from the internet (remote access). wapa-box needs neither.
# $1: the network settings; prints them with both off, when that's the answer.
jf_quiet() {
  local net=$1
  if jq -e '.AutoDiscovery == false and .EnableRemoteAccess == false' <<<"$net" >/dev/null; then
    ok "Jellyfin doesn't announce itself on the network, and turns away connections from the internet" >&2
  else
    note "" "Jellyfin also announces itself to every device on your network (auto-discovery), and lets in" \
      "connections from the internet if your router ever forwards them (remote access). wapa-box needs neither." >&2
    if yes_no "Turn both off?" y; then net=$(jq '.AutoDiscovery = false | .EnableRemoteAccess = false' <<<"$net"); fi
  fi
  printf '%s\n' "$net"
}
# Jellyfin's DLNA plugin shows the libraries to any TV or player on the network, with no sign-in.
jf_dlna() {
  local plugins
  plugins=$(jf GET /Plugins) || return 0
  if jq -e 'any(.[]; .Name | test("dlna"; "i"))' <<<"$plugins" >/dev/null; then
    warn "Jellyfin's DLNA plugin is installed. It shows your libraries to any TV or player on the network, with no sign-in." \
      "Remove it in Jellyfin's dashboard: Plugins → DLNA → Uninstall, then restart Jellyfin."
  else
    ok "No DLNA plugin, so nothing shows your libraries without a sign-in"
  fi
}

step_security() {
  header security "Sign-in security" "Anmeldung"
  local port cfg net new prev using seerr outside
  port=$(saved PORT 8080)
  note "Two-factor sign-in: after the password, wapa-box asks for a six-digit code from an authenticator" \
    "app on the person's phone (Aegis, Google Authenticator, a password manager, and so on). Each person" \
    "turns it on for their own account in wapa-box's settings, and gets ten recovery codes for the day" \
    "the phone is lost. An admin can switch it off for someone who is locked out; for an admin" \
    "with no other admin to ask, ./setup.sh unlock NAME does it on the server." \
    "" "QR login: a new device shows a QR code on its sign-in screen. Scan it with a phone that's already" \
    "signed in, approve, and the new device is signed in without typing a password." ""
  if ! systemctl cat wapa-box-auth.service >/dev/null 2>&1; then
    warn "The sign-in service isn't installed yet. Run ./setup.sh install first."
    return 0
  fi
  if systemctl is-active --quiet wapa-box-auth.service; then ok "The sign-in service is running"
  else warn "The sign-in service isn't running, so nobody can sign in with a password. ./setup.sh check looks into it."; fi

  # QR login is Jellyfin's Quick Connect, which an admin can switch off in Jellyfin's dashboard.
  need_jf
  if [[ $(jf GET /QuickConnect/Enabled) == true ]]; then
    ok "QR login is on (Jellyfin's Quick Connect)"
  elif yes_no "QR login needs Jellyfin's Quick Connect, which is switched off. Turn it on?" y; then
    if cfg=$(jf GET /System/Configuration) &&
       jq '.QuickConnectAvailable = true' <<<"$cfg" | jf POST /System/Configuration --data-binary @- >/dev/null &&
       [[ $(jf GET /QuickConnect/Enabled) == true ]]; then
      ok "QR login is on"
    else
      warn "Jellyfin didn't take the setting. Turn on Quick Connect in Jellyfin's dashboard, under General."
    fi
  else
    note "QR login stays off; the sign-in screen works without it."
  fi

  # Jellyfin's auto-discovery, remote access, and DLNA: ways in, or ways to be found, that wapa-box
  # doesn't use. Changes to the network settings are saved together below, with one restart.
  net=$(jf GET /System/Configuration/network) || { warn "Jellyfin wouldn't show its network settings."; return 0; }
  new=$(jf_quiet "$net")
  jf_dlna

  # Jellyfin's own port. The codes are checked by wapa-box, not by Jellyfin, so on port 8096 a
  # password alone still signs in. Jellyfin listening on this machine only closes that.
  if jq -e '[.LocalNetworkAddresses[]? | select(. != "")] | length > 0 and all(.[]; test("^(127\\.|::1$)"))' <<<"$net" >/dev/null; then
    # The setting is saved, but what counts is where Jellyfin listens (it may not have restarted
    # since, or may not have taken it).
    outside=$(jf_listens_outside)
    if [[ -n $outside ]]; then
      warn "Jellyfin is set to answer on this machine only, but it still answers on $outside. Applying it again."
      jf_close_port "$net" "$new" || true
      return 0
    fi
    ok "Jellyfin's own port (8096) only answers on this machine, so every sign-in from the network goes through wapa-box"
    note "Other Jellyfin apps can't connect while it's closed. Jellyfin's dashboard is at http://127.0.0.1:8096" \
      "on the server, or from your computer through SSH: ssh -L 8096:127.0.0.1:8096 $ME@$host"
    if yes_no "Keep it closed?" y; then
      if [[ $new != "$net" ]]; then jf_net_save "$new" && ok "Auto-discovery and remote access are off"; fi
      return 0
    fi
    prev='[]'
    if [[ -s $JF_BIND_SAVED ]]; then prev=$(jq -c 'if type == "array" then . else [] end' "$JF_BIND_SAVED" 2>/dev/null) || prev='[]'; fi
    jf_bind "$prev" "$new" || return 0
    sudo rm -f -- "$JF_BIND_SAVED"
    ok "Jellyfin's port 8096 is open to your network again: http://$host:8096"
    return 0
  fi
  note "" "One gap is left. wapa-box checks the codes, not Jellyfin, and Jellyfin still answers on its own" \
    "port: at http://$host:8096 a password alone signs in, to Jellyfin's web page or any Jellyfin app." \
    "Closing that port to the network shuts the gap: Jellyfin then only answers on this machine, and" \
    "wapa-box (port $port) is the only way in." \
    "The price: other Jellyfin apps (on phones and TVs, Kodi, and so on) stop working, and Jellyfin's" \
    "dashboard at port 8096 only opens on the server itself or through SSH. Running this step again" \
    "opens the port."
  seerr=$(saved SEERR_URL)
  if [[ -n $seerr && $seerr != http://127.0.0.1* && $seerr != http://localhost* ]]; then
    warn "Your Jellyseerr at $seerr reaches Jellyfin through that port from another machine, so requests would stop working."
  fi
  # Closed is the answer offered: wapa-box is the way in, and the gap matters most with two-factor on.
  using=$(twofa_count)
  if (( using > 0 )); then
    warn "$using account(s) have two-factor sign-in on. While that port is open, their passwords alone still sign in there."
  fi
  if ! yes_no "Close Jellyfin's port 8096 to the network?" y; then
    if (( using > 0 )); then note "Left open. ./setup.sh check will keep pointing at it."; else note "Left open."; fi
    if [[ $new != "$net" ]]; then jf_net_save "$new" && ok "Auto-discovery and remote access are off"; fi
    return 0
  fi
  jf_close_port "$net" "$new" || true
}
# Makes Jellyfin listen on this machine only. $1: its network settings as they are now; $2: the
# same with other changes to save along with it (optional).
jf_close_port() {
  local net=$1 outside
  # Addresses picked earlier in Jellyfin's dashboard come back when the port is opened again
  # (not this machine's own, from an earlier close that didn't take).
  if jq -e '[.LocalNetworkAddresses[]? | select(. != "")] | length > 0 and any(.[]; test("^(127\\.|::1$)") | not)' <<<"$net" >/dev/null; then
    jq -c '.LocalNetworkAddresses' <<<"$net" | root_write "$JF_BIND_SAVED"
  fi
  jf_bind '["127.0.0.1"]' "${2:-$net}" || return 1
  outside=$(jf_listens_outside)
  if [[ -z $outside ]]; then
    ok "Jellyfin only answers on this machine now. Sign in at http://$host:$(saved PORT 8080)"
    note "Its dashboard: http://127.0.0.1:8096 on the server, or from your computer through SSH:" \
      "ssh -L 8096:127.0.0.1:8096 $ME@$host, then open http://127.0.0.1:8096"
  else
    warn "Jellyfin took the setting but still answers on $outside. Check Dashboard → Networking → Bind to local network address."
    return 1
  fi
}
# The same, for the check step: signs in to Jellyfin first if this run hasn't yet.
close_jf_port() {
  local net
  need_jf
  net=$(jf GET /System/Configuration/network) || { warn "Jellyfin wouldn't show its network settings."; return 1; }
  jf_close_port "$net"
}

# ---------- 13. Check and repair ----------

problems=0
fixed=0
problem() { problems=$((problems + 1)); warn "$*"; }
# Asks before each fix, runs it, and says whether it worked. A fix that ran isn't proof: with
# --recheck and the check that found the problem, it looks again and says Fixed only if that passes.
#   offer_fix "Restart nginx?" sudo systemctl restart nginx.service --recheck answers 200 "http://127.0.0.1:$port/"
offer_fix() {
  local q=$1 a into=fix fix=() check=()
  shift
  for a in "$@"; do
    if [[ $into == fix && $a == --recheck ]]; then into=check
    elif [[ $into == fix ]]; then fix+=("$a")
    else check+=("$a"); fi
  done
  yes_no "$q" y || return 0
  if ! "${fix[@]}"; then warn "That didn't work. The details are in $SETUP_LOG"; return 0; fi
  if (( ${#check[@]} )) && ! "${check[@]}"; then
    warn "That ran, but the problem is still there. The details are in $SETUP_LOG"
    return 0
  fi
  fixed=$((fixed + 1))
  ok "Fixed"
}
reinstall() { sudo env WAPA_WIZARD=1 bash "$SRC/install.sh"; }
# Checks to run again after a fix. A service that was just restarted gets a few seconds.
#   answers 401 [curl options] URL: the address answers with that code.
answers() {
  local code=$1 _
  shift
  for _ in 1 2 3 4 5; do
    [[ $(http_code "$@") == "$code" ]] && return 0
    sleep 1
  done
  return 1
}
# A service that fails right after starting still counts as started for a moment.
stays_up() { sleep 2; systemctl is-active --quiet "$1"; }
nginx_ok() { sudo nginx -t -q 2>/dev/null; }
no_strict_mounts() { [[ -z $(strict_mounts) ]]; }

# Automatic wapa-box updates: the timer, the System page's setting, and what the last run did.
check_autoupdate() {
  local timer setting last
  if ! systemctl cat wapa-box-autoupdate.timer >/dev/null 2>&1; then
    note "Automatic wapa-box updates aren't installed yet; ./setup.sh install adds them."
    return 0
  fi
  if systemctl is-active --quiet wapa-box-autoupdate.timer; then timer="its timer runs every 15 minutes"
  elif systemctl is-enabled --quiet wapa-box-autoupdate.timer 2>/dev/null; then timer="its timer is switched on but not running"
  else timer="its timer is switched off (sudo systemctl enable --now wapa-box-autoupdate.timer)"; fi
  setting=$(jq -r 'if .mode == "nightly" then "every night at \(.hour):00" elif .mode == "asap" then "as soon as found" else "off" end
    + (if .mode != "off" and .requireChecks == false then ", without waiting for GitHub'"'"'s tests" else "" end)' \
    "$AUTO_SETTING" 2>/dev/null) || setting=off
  ok "Automatic wapa-box updates: ${setting:-off}; $timer. The System page changes the setting."
  last=$(jq -r '"\(.checked // "")  \(.message // "")"' "$AUTO_STATUS" 2>/dev/null) || last=
  if [[ -n ${last// /} ]]; then note "Last run: $last"; fi
  if [[ ${setting:-off} != off ]] && ! sudo test -s "$JF_KEY_FILE"; then
    note "They can't see whether anyone is watching without a Jellyfin key; ./setup.sh jellyfin makes one."
  fi
}
# curl prints 000 and fails when nothing answers; that is an answer here, not a reason to stop.
http_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@" || true; }

step_check() {
  header check "Check" "Prüfung"
  problems=0
  fixed=0
  local svc port code dir libs path free using outside

  # Services that are switched on but not running. Ones you switched off are left alone.
  for svc in jellyfin.service nginx.service transmission.service transmission-daemon.service shoko-server.service jellyseerr.service seerr.service \
             sonarr.service radarr.service prowlarr.service recyclarr.timer \
             wapa-box-peers.timer wapa-box-updates.timer wapa-box-autoupdate.timer wapa-box-trigger.socket wapa-box-access.socket wapa-box-auth.service \
             sshd.service avahi-daemon.service \
             nvidia-persistenced.service greetd.service; do
    systemctl cat "$svc" >/dev/null 2>&1 || continue
    systemctl is-enabled --quiet "$svc" 2>/dev/null || continue
    if systemctl is-active --quiet "$svc"; then ok "$svc is running"; continue; fi
    problem "$svc isn't running. Its last messages:"
    sudo journalctl -u "$svc" -n 6 --no-pager 2>/dev/null | sed 's/^/       /'
    offer_fix "Restart $svc?" sudo systemctl restart "$svc" --recheck stays_up "$svc"
  done
  if ! systemctl cat wapa-box-updates.timer >/dev/null 2>&1; then
    note "The daily update check isn't installed yet; ./setup.sh install adds it."
  fi
  check_autoupdate

  # nginx's configuration, and wapa-box answering through it.
  if ! sudo nginx -t -q 2>/dev/null; then
    problem "nginx rejects its configuration:"
    sudo nginx -t 2>&1 | sed 's/^/       /'
    offer_fix "Write wapa-box's nginx site again (runs install.sh)?" reinstall --recheck nginx_ok
  fi
  port=$(saved PORT 8080)
  code=$(http_code "http://127.0.0.1:$port/")
  if [[ $code == 200 ]]; then ok "wapa-box answers on port $port"; else
    problem "wapa-box doesn't answer on port $port (got ${code:-nothing})."
    offer_fix "Restart nginx?" sudo systemctl restart nginx.service --recheck answers 200 "http://127.0.0.1:$port/"
  fi
  code=$(http_code "http://127.0.0.1:$port/jf/System/Info/Public")
  if [[ $code == 200 ]]; then ok "wapa-box reaches Jellyfin"; elif [[ $(http_code "$JF/System/Info/Public") == 200 ]]; then
    problem "Jellyfin is up, but wapa-box can't reach it through nginx (got ${code:-nothing})."
    offer_fix "Write wapa-box's nginx site again (runs install.sh)?" reinstall --recheck answers 200 "http://127.0.0.1:$port/jf/System/Info/Public"
  fi

  # Password sign-in goes through the sign-in service, where the two-factor code is checked.
  # Passed straight to Jellyfin, it would skip that.
  if systemctl cat wapa-box-auth.service >/dev/null 2>&1; then
    code=$(http_code -X POST "http://127.0.0.1:$port/jf/users/authenticatebyname")
    if [[ $code == 403 ]]; then ok "Password sign-in can't skip the two-factor check through wapa-box"; else
      problem "wapa-box passes password sign-in straight to Jellyfin (got ${code:-nothing}), which skips the two-factor check."
      offer_fix "Write wapa-box's nginx site again (runs install.sh)?" reinstall --recheck answers 403 -X POST "http://127.0.0.1:$port/jf/users/authenticatebyname"
    fi
    code=$(http_code "http://127.0.0.1:$port/auth/2fa")
    if [[ $code == 401 ]]; then ok "The sign-in service answers"; else
      problem "The sign-in service doesn't answer through nginx (got ${code:-nothing}), so nobody can sign in with a password."
      offer_fix "Restart it?" sudo systemctl restart wapa-box-auth.service --recheck answers 401 "http://127.0.0.1:$port/auth/2fa"
    fi
  fi

  # Two-factor sign-in is checked by wapa-box. On Jellyfin's own port a password alone still
  # signs in, so with two-factor in use that port shouldn't answer on the network.
  using=$(twofa_count)
  outside=$(jf_listens_outside)
  if (( using > 0 )) && [[ -n $outside ]]; then
    problem "$using account(s) have two-factor sign-in on, but Jellyfin's own port answers on the network ($outside)," \
      "where their passwords alone still sign in."
    note "Closing it makes wapa-box the only way in. Other Jellyfin apps (phones, TVs, Kodi) stop working;" \
      "./setup.sh security opens it again."
    offer_fix "Close Jellyfin's port 8096 to the network (restarts Jellyfin)?" close_jf_port
  elif (( using > 0 )); then
    ok "Jellyfin's own port is closed to the network, so two-factor sign-in can't be skipped there"
  fi

  # Downloads must not answer without a Jellyfin sign-in.
  if [[ -n $(saved TR_URL) ]]; then
    code=$(http_code -X POST "http://127.0.0.1:$port/tr/")
    case $code in
      401) ok "Downloads ask for a Jellyfin sign-in" ;;
      200|409) problem "Downloads answer without a sign-in, so anyone on your network could use them."
               offer_fix "Write wapa-box's nginx site again (runs install.sh)?" reinstall --recheck answers 401 -X POST "http://127.0.0.1:$port/tr/" ;;
      *) problem "Downloads didn't answer as expected (got ${code:-nothing}). Is Jellyfin running?" ;;
    esac
  fi

  # Folders: Jellyfin can read its libraries; Transmission can write its downloads.
  if [[ -z $JF_TOKEN && $(http_code "$JF/System/Info/Public") == 200 ]] &&
     yes_no "Sign in to Jellyfin to check that it can read its library folders?" y; then
    need_jf
  fi
  # Legacy authorization: wapa-box doesn't need it any more (see jf_legacy_auth), so it being off
  # is only mentioned, not counted as a problem.
  if [[ -n $JF_TOKEN && $(jf GET /System/Configuration 2>/dev/null | jq -r '.EnableLegacyAuthorization') == false ]]; then
    note "Jellyfin's legacy authorization is off. That's fine: wapa-box signs in the current way."
  fi
  if [[ -n $JF_TOKEN ]] && libs=$(jf GET /Library/VirtualFolders); then
    while IFS= read -r path; do
      [[ -n $path && -d $path ]] || { [[ -n $path ]] && problem "Library folder $path doesn't exist on this machine."; continue; }
      if sudo -u jellyfin test -r "$path" -a -x "$path"; then ok "Jellyfin can read $path"; else
        problem "Jellyfin can't read $path."
        offer_fix "Give Jellyfin access to $path?" grant jellyfin "$path" rX
      fi
    done < <(jq -r '.[].Locations[]' <<<"$libs")
  fi
  # Hardware transcoding: what Jellyfin uses, against what the last graphics card test found.
  if [[ -n $JF_TOKEN && -r $GPU_JSON ]]; then
    local method cur card
    method=$(jq -r .method "$GPU_JSON")
    card=$(jq -r '.card // "the GPU"' "$GPU_JSON")
    cur=$(gpu_current)
    if [[ $method != none && $cur == none ]]; then
      problem "$card can transcode, but Jellyfin uses the CPU."
      offer_fix "Let Jellyfin transcode on $card?" gpu_apply
    elif [[ -n $cur && $cur != none && $cur != "$method" ]]; then
      problem "Jellyfin is set to transcode with $cur, but the last graphics card test says: $(jq -r '.problems | join(" ")' "$GPU_JSON")"
      note "./setup.sh gpu tests again and sets it right."
    elif [[ -n $cur && $cur != none ]]; then
      ok "Jellyfin transcodes on $card ($cur)"
    fi
  fi

  # A data drive missing at boot would stop the server at a prompt that needs a keyboard.
  mapfile -t libs < <(strict_mounts)
  if (( ${#libs[@]} )); then
    problem "If $(either "${libs[@]}") isn't there at boot, the server stops and waits for a keyboard."
    offer_fix "Let it boot without them (adds nofail to /etc/fstab, keeping a backup)?" fstab_nofail --recheck no_strict_mounts
  fi

  dir=$(saved DOWNLOAD_DIR)
  if [[ $(saved TR_URL) == http://127.0.0.1* && -n $dir ]]; then
    if [[ ! -d $dir ]]; then
      problem "The download folder $dir is missing."
      offer_fix "Set it up again (runs install.sh)?" sudo env WAPA_WIZARD=1 bash "$SRC/install.sh" --with-transmission --recheck test -d "$dir"
    elif ! sudo -u transmission test -w "$dir"; then
      problem "Transmission can't save to $dir."
      offer_fix "Let Transmission write there?" sudo setfacl -m u:transmission:rwX -m d:u:transmission:rwX -- "$dir" --recheck sudo -u transmission test -w "$dir"
    else
      ok "Transmission can save to $dir"
    fi
    if [[ -d $dir ]]; then
      free=$(df -P -BG -- "$dir" | awk 'NR == 2 { sub("G", "", $4); print $4 }')
      if (( ${free:-0} < 10 )); then problem "Only ${free} GB left where downloads go ($dir)."; fi
    fi
  fi

  # The VPN for downloads, only when it's on: its watcher (port forwarding, restarts), and the tunnel.
  if [[ $(saved WITH_VPN) == yes ]]; then
    if ! systemctl is-active --quiet wapa-box-vpn-watch.service; then
      problem "The VPN for downloads is on, but its watcher isn't running: the forwarded port isn't renewed, and nothing restarts the tunnel."
      offer_fix "Start the tunnel and its watcher?" sudo systemctl restart wapa-box-vpn.service wapa-box-vpn-watch.service --recheck stays_up wapa-box-vpn-watch.service
    elif [[ $(jq -r '.connected' "${WAPA_STATE:-/var/lib/wapa-box}/vpn.json" 2>/dev/null) != true ]]; then
      problem "The VPN for downloads is down, so downloads are paused ($(vpn_status_line || echo 'no report yet'))."
      note "Its watcher restarts the tunnel by itself. If it stays down, the WireGuard config may be too old:" \
        "make a new one on Proton's site, then ./setup.sh vpn."
      offer_fix "Restart the tunnel now?" sudo systemctl restart wapa-box-vpn.service
    else
      ok "The VPN for downloads is $(vpn_status_line)"
    fi
  fi

  echo
  if (( problems == 0 )); then ok "No problems found"; else
    say "$problems problem$( (( problems == 1 )) || echo s) found, $fixed fixed."
  fi
  note "Logs: $SETUP_LOG (this wizard), /var/log/wapa-box/install.log (the installer)," \
    "Settings → System log in wapa-box (the browser), and journalctl -u <service> -e (each service)."
}

# ---------- 14. HTTPS ----------

# A Let's Encrypt certificate for *.<domain> and <domain> itself. certbot proves the domain is
# yours by adding a DNS record through Cloudflare (DNS-01), so nothing here has to be reachable
# from the internet to get it or renew it. It lives in /etc/letsencrypt/live/wapa-box/, certbot's
# timer renews it, and install.sh points nginx at it (nginx-tls.conf).
CERT_NAME=wapa-box
LE=${WAPA_LE:-/etc/letsencrypt}
CF_INI=$LE/cloudflare.ini
https_domain='' cert_domains='' cert_state=''
# A domain like example.com: letters, digits and dashes, in two or more parts.
is_domain() { [[ ${1,,} =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]]; }
# wapa-box's name: the domain itself, or one word in front of it (the wildcard covers one level).
is_https_name() {
  local n=${1,,}
  [[ $n == "$https_domain" ]] && return 0
  [[ $n == *."$https_domain" && ${n%."$https_domain"} =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]]
}
is_email_or_none() { [[ -z $1 || $1 =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]]; }

# What certbot holds under the name wapa-box: sets cert_domains ("*.example.com example.com") and
# cert_state ("VALID: 89 days", "INVALID: TEST_CERT", ...), both empty when there's none.
cert_read() {
  local info
  cert_domains='' cert_state=''
  command -v certbot >/dev/null || return 0
  info=$(sudo certbot certificates --cert-name "$CERT_NAME" 2>/dev/null) || return 0
  cert_domains=$(sed -n 's/^ *Domains: //p' <<<"$info" | head -n 1)
  cert_state=$(sed -n 's/^ *Expiry Date: .*(\(.*\)) *$/\1/p' <<<"$info" | head -n 1)
}
# Whether that certificate covers both *.<domain> and <domain>.
cert_covers() { [[ " $cert_domains " == *" *.$1 "* && " $cert_domains " == *" $1 "* ]]; }

# Asks for the Cloudflare API token, checks that it can see the domain, and saves it for certbot
# where only root can read it. The token never shows on screen or in the log, and never goes on a
# command line (where the process list would show it): from the hidden question it only goes into
# files that only this user, then only root, can read.
cf_token() {
  local token zones
  note "certbot needs a Cloudflare API token that may change $1's DNS records. To make one:" \
    "dash.cloudflare.com → My Profile → API Tokens → Create Token → Create Custom Token, with" \
    "  Permissions:     Zone → DNS → Edit" \
    "  Zone Resources:  Include → Specific zone → $1" \
    "Nothing else. Copy it and paste it here: it doesn't show as you type, and it's saved only on" \
    "this machine, for root ($CF_INI)."
  while :; do
    token=$(secret "Cloudflare API token (Enter to stop)")
    if [[ -z $token ]]; then note "No token, so no certificate for now. ./setup.sh https asks again."; return 1; fi
    if [[ ! $token =~ ^[A-Za-z0-9_-]{20,}$ ]]; then
      warn "That doesn't look like a Cloudflare API token (about 40 letters, digits, - and _). Try again."
      continue
    fi
    # Cloudflare answers with the zone only when the token may work on it. The header sits in a
    # private file (curl -H @file), not on curl's command line.
    (umask 077 && printf 'Authorization: Bearer %s\n' "$token" > "$TMP/cf.header")
    zones=$(curl -fsS --max-time 20 -H @"$TMP/cf.header" "https://api.cloudflare.com/client/v4/zones?name=$1" 2>/dev/null) || zones=
    rm -f -- "$TMP/cf.header"
    if [[ -n $zones ]] && jq -e '.result | length > 0' <<<"$zones" >/dev/null 2>&1; then
      ok "Cloudflare accepts the token for $1"
      break
    fi
    if [[ -n $zones ]]; then
      warn "Cloudflare accepts that token, but it can't see $1. Check its Zone Resources (Specific zone → $1)."
    else
      warn "Cloudflare refused that token, or couldn't be reached. Check that you copied all of it."
    fi
    yes_no "Type the token again?" y && continue
    yes_no "Save it anyway? (certbot will fail if Cloudflare really refuses it)" n && break
    return 1
  done
  (umask 077 && printf 'dns_cloudflare_api_token = %s\n' "$token" > "$TMP/cloudflare.ini")
  # (This runs as part of an "||", where set -e doesn't stop on errors, so it checks itself.)
  if sudo install -d -m 755 "$LE" && sudo install -m 600 -o root -g root "$TMP/cloudflare.ini" "$CF_INI"; then
    rm -f -- "$TMP/cloudflare.ini"
    ok "Saved the token in $CF_INI (only root can read it)"
  else
    rm -f -- "$TMP/cloudflare.ini"
    warn "Couldn't save the token in $CF_INI."
    return 1
  fi
}

# certbot certonly for *.<domain> and <domain>, through Cloudflare's DNS. Extra options first.
# It waits 60 seconds for Cloudflare's DNS to spread before Let's Encrypt looks.
certbot_get() {
  sudo certbot certonly --non-interactive --agree-tos "$@" \
    --dns-cloudflare --dns-cloudflare-credentials "$CF_INI" --dns-cloudflare-propagation-seconds 60 \
    --cert-name "$CERT_NAME" -d "*.$https_domain" -d "$https_domain"
}
certbot_failed() {
  warn "$1 The end of certbot's log:"
  sudo tail -n 15 /var/log/letsencrypt/letsencrypt.log 2>/dev/null | sed 's/^/       /' || true
  note "The usual causes:" \
    "- The token lacks Zone → DNS → Edit, or its Zone Resources name another zone than $https_domain" \
    "  (./setup.sh https offers to replace it)." \
    "- $https_domain's DNS isn't on Cloudflare (its nameservers at the registrar must be Cloudflare's)." \
    "- Too many tries: Let's Encrypt gives the same names 5 certificates a week (tests don't count)."
}

step_https() {
  header https "HTTPS" "Verschlüsselung"
  local domain name def d names rec port code email=() test_email=() fresh=false out
  note "HTTPS encrypts everything between browsers and wapa-box, and lets phones add it to their" \
    "home screen. This step gets a free Let's Encrypt certificate for your domain, proving the domain" \
    "is yours through Cloudflare's DNS, then switches wapa-box's nginx to it." \
    "It doesn't open anything to the internet: forwarding a port to wapa-box is separate, and later."
  cert_read
  def=n
  if [[ $(saved HTTPS) == on || -n $cert_domains ]]; then def=y; fi
  if ! yes_no "Set up HTTPS now? (It needs a domain whose DNS is on Cloudflare.)" "$def"; then
    note "No HTTPS for now. ./setup.sh https sets it up later."
    return 0
  fi

  # The domain and wapa-box's name, as saved, else from the certificate certbot already has.
  https_domain=$(saved HTTPS_DOMAIN)
  if [[ -z $https_domain && -n $cert_domains ]]; then
    read -ra names <<<"$cert_domains"
    for d in "${names[@]}"; do if [[ $d != \*.* ]]; then https_domain=$d; fi; done
  fi
  domain=$(ask_until "Your domain (its DNS on Cloudflare)" "$https_domain" is_domain "a domain like example.com, without https:// or www")
  domain=${domain,,}
  https_domain=$domain
  name=$(saved HTTPS_NAME)
  if [[ $name != *."$domain" && $name != "$domain" ]]; then name=wapa.$domain; fi
  name=$(ask_until "Name for wapa-box" "$name" is_https_name "$domain itself, or one word in front of it, like wapa.$domain")
  name=${name,,}
  note "The certificate covers *.$domain and $domain, so $name itself doesn't show up in the public" \
    "logs of issued certificates."

  if pacman -Q certbot certbot-dns-cloudflare >/dev/null 2>&1; then
    ok "certbot and its Cloudflare plugin are installed"
  else
    say "HTTPS needs certbot and its Cloudflare plugin, from Arch's own repos."
    if ! yes_no "Install them now? (Arch updates the whole system along with them.)" y; then
      note "No HTTPS for now. ./setup.sh https asks again."
      return 0
    fi
    sudo pacman -Syu --needed certbot certbot-dns-cloudflare
  fi

  if sudo test -s "$CF_INI" && yes_no "Keep the Cloudflare token saved in $CF_INI?" y; then
    ok "Using the saved Cloudflare token"
  else
    cf_token "$domain" || return 0
  fi

  # A certificate that's already right is kept; running this again only checks it.
  cert_read
  if [[ $cert_state == VALID:* ]] && cert_covers "$domain"; then
    ok "The certificate for *.$domain and $domain is in place, valid for ${cert_state#VALID: } more"
    if yes_no "Get a new one anyway?" n; then fresh=true; fi
  else
    if [[ -n $cert_domains ]]; then note "certbot holds a wapa-box certificate for $cert_domains ($cert_state); a new one replaces it."; fi
    fresh=true
  fi
  if $fresh; then
    # Let's Encrypt's test server and its real one each keep their own account. A new account can
    # have an email address for notices about it, or none.
    if ! sudo test -d "$LE/accounts/acme-v02.api.letsencrypt.org" || ! sudo test -d "$LE/accounts/acme-staging-v02.api.letsencrypt.org"; then
      note "Let's Encrypt takes an email address for rare notices about your account. It's optional."
      d=$(ask_until "Email address (Enter for none)" "" is_email_or_none "an email address, or nothing")
      if [[ -n $d ]]; then email=(--email "$d"); else email=(--register-unsafely-without-email); fi
      if ! sudo test -d "$LE/accounts/acme-staging-v02.api.letsencrypt.org"; then test_email=("${email[@]}"); fi
      if sudo test -d "$LE/accounts/acme-v02.api.letsencrypt.org"; then email=(); fi
    fi
    def=n
    if [[ -z $cert_domains ]]; then def=y; fi
    # --dry-run: the whole thing against Let's Encrypt's test server, keeping nothing.
    if yes_no "Try it against Let's Encrypt's test server first? (About a minute and a half; nothing is kept.)" "$def"; then
      say "Testing (certbot waits a minute for Cloudflare's DNS to spread)"
      if certbot_get --dry-run "${test_email[@]}"; then ok "The test worked"
      else certbot_failed "The test didn't work."; return 0; fi
    fi
    say "Getting the certificate (about a minute and a half)"
    # --force-renewal: this only runs when a new certificate is wanted, even if one is still valid.
    if certbot_get --force-renewal "${email[@]}"; then ok "Got the certificate for *.$domain and $domain"
    else certbot_failed "certbot couldn't get the certificate."; return 0; fi
  fi

  # Renewal: certbot's own timer (twice a day; it renews about a month before the end), then nginx
  # reloads to pick up the new files.
  sudo install -D -m 755 /dev/stdin "$LE/renewal-hooks/deploy/wapa-box-nginx" <<'EOF'
#!/bin/sh
# Written by wapa-box's setup.sh (./setup.sh https), and again each time that step runs.
# certbot runs this after it renews a certificate, so nginx serves the new one.
nginx -t && systemctl reload nginx
EOF
  ok "nginx reloads after each renewal ($LE/renewal-hooks/deploy/wapa-box-nginx)"
  if systemctl is-enabled --quiet certbot-renew.timer 2>/dev/null && systemctl is-active --quiet certbot-renew.timer; then
    ok "certbot-renew.timer renews the certificate automatically"
  else
    sudo systemctl enable --now certbot-renew.timer
    ok "Switched on certbot-renew.timer: it renews the certificate automatically, about a month before it runs out"
  fi
  if yes_no "Try a renewal now? (Against the test server, about a minute and a half; nothing is replaced.)" n; then
    if sudo certbot renew --dry-run --cert-name "$CERT_NAME"; then ok "Renewing works"
    else certbot_failed "The renewal test didn't work."; fi
  fi

  # install.sh saves these in /etc/wapa-box.conf and adds nginx-tls.conf (and the redirects) to
  # wapa-box's nginx site.
  if ! sudo test -s "$LE/live/$CERT_NAME/fullchain.pem"; then
    warn "The certificate files aren't in $LE/live/$CERT_NAME/, so nginx stays on plain HTTP. Run ./setup.sh https again."
    return 0
  fi
  say "Running install.sh to switch nginx to HTTPS"
  if ! sudo env WAPA_WIZARD=1 HTTPS=on "HTTPS_NAME=$name" "HTTPS_DOMAIN=$domain" \
       "TLS_CERT=$LE/live/$CERT_NAME/fullchain.pem" "TLS_KEY=$LE/live/$CERT_NAME/privkey.pem" bash "$SRC/install.sh"; then
    warn "install.sh failed. The details are in $SETUP_LOG"
    return 0
  fi
  code=$(http_code --resolve "$name:443:127.0.0.1" "https://$name/")
  if [[ $code == 200 ]]; then ok "nginx answers https://$name/ with the new certificate"
  else warn "nginx doesn't answer https://$name/ yet (got: $code). ./setup.sh check looks for the cause."; fi

  # The name's address at Cloudflare. With DDNS on, ddns.sh keeps it at this home's public address
  # (made now, then every 5 minutes). Without, it points at this server at home, so devices at
  # home find wapa-box by name; ddns.sh --set makes or changes that A record with the same token.
  if [[ $(saved DDNS) == on ]]; then
    if sudo bash "$SRC/ddns.sh"; then ok "$name points to this home's public address (DDNS keeps it up to date)"
    else warn "Couldn't set $name's address at Cloudflare yet; DDNS tries again every 5 minutes."; fi
  elif out=$(sudo bash "$SRC/ddns.sh" --set "$host" 2>&1); then
    ok "$name points to $host, this server at home (an A record at Cloudflare, DNS only)"
  else
    rec=${name%."$domain"}
    if [[ $name == "$domain" ]]; then rec=@; fi
    warn "Couldn't add $name's address at Cloudflare: ${out##*$'\n'}"
    note "Add it by hand: dash.cloudflare.com → $domain → DNS → Records → Add record:"       "     Type A, Name: $rec, IPv4 address: $host, Proxy status: DNS only (the grey cloud, not orange)"
  fi
  note "" "Some routers refuse DNS answers that point inside the home; if $name doesn't open at home, allow $domain there."     "From now on wapa-box is https://$name/ (the old http://$host:$(saved PORT 8080) sends you there)."
}

# ---------- 15. Status ----------

step_status() {
  header status "Status" "Übersicht"
  local svc port
  for svc in jellyfin nginx wapa-box-auth shoko-server jellyseerr seerr transmission transmission-daemon sonarr radarr prowlarr; do
    systemctl cat "$svc.service" >/dev/null 2>&1 || continue
    if systemctl is-active --quiet "$svc.service"; then ok "$svc is running"; else warn "$svc isn't running. Check it with: journalctl -u $svc -e"; fi
  done
  port=$(saved PORT 8080)
  note "" "wapa-box     http://$host:$port"
  if [[ -z $(ss -Hltn 'sport = :8096' 2>/dev/null) || -n $(jf_listens_outside) ]]; then note "Jellyfin     http://$host:8096"
  else note "Jellyfin     http://127.0.0.1:8096 (closed to the network; see ./setup.sh security)"; fi
  if systemctl cat shoko-server.service >/dev/null 2>&1; then note "Shoko        http://$host:8111"; fi
  if [[ -n $(saved SEERR_URL) ]]; then note "Jellyseerr   $(saved SEERR_URL | sed "s/127.0.0.1/$host/")"; fi
  if [[ -n $(saved TR_URL) ]]; then note "Downloads    http://$host:$port/#/downloads"; fi
  if [[ $(saved WITH_VPN) == yes ]]; then note "VPN          downloads through Proton VPN: $(vpn_status_line || echo 'no report from its watcher yet')"; fi
  if systemctl cat sonarr.service >/dev/null 2>&1; then
    note "Sonarr       http://127.0.0.1:8989, Radarr :7878, Prowlarr :9696 (this machine only; from your computer:" \
      "             ssh -L 8989:127.0.0.1:8989 -L 7878:127.0.0.1:7878 -L 9696:127.0.0.1:9696 $ME@$host)"
  fi
  note "System       http://$host:$port/#/system (Jellyfin admins: server health, updates)"
  if [[ $(saved KIOSK) == on ]]; then
    if pgrep -u wapa-tv -x cage >/dev/null 2>&1; then note "TV screen    showing wapa-box"
    else note "TV screen    starts at the next boot (sudo systemctl reboot)"; fi
  fi
  if systemctl is-active --quiet avahi-daemon.service 2>/dev/null; then
    note "By name      http://$(hostnamectl hostname 2>/dev/null || uname -n).local:$port"
  fi
  note "" "Run ./setup.sh again any time. ./setup.sh plugins (or libraries, shoko, anime, ...) runs one step."
}

# ---------- The VPN for downloads (only as ./setup.sh vpn [FILE]) ----------

# Optional, and off unless asked for. Transmission, and nothing else on the server, goes through
# Proton VPN over WireGuard, with a port forwarded through NAT-PMP, and stops while the tunnel is
# down (install.sh --with-vpn; the wiki, "VPN for downloads"). The WireGuard config comes from a file
# named here or pasted (not shown as it's pasted); vpn.py checks it and saves it for root only, then
# install.sh moves Transmission into the tunnel. Server tools' VPN tab in the browser does the same.
VPN_SAVED=${WAPA_VPN_CONF:-/etc/wapa-box/vpn/proton.conf}
vpn_status_line() {   # the watcher's last report, in a few words (vpn.json has no key or address)
  jq -r 'if .connected == true then "connected" + (if .country then " through \(.country)" else "" end)
           + (if .port then ", port \(.port)" else ", no forwarded port yet" end)
         else "down: " + (.message // "no tunnel") end' "${WAPA_STATE:-/var/lib/wapa-box}/vpn.json" 2>/dev/null
}
# What vpn.py said, line by line, through ok or warn.
vpn_said() {
  local how=$1 line
  while IFS= read -r line; do
    line=${line#"${line%%[! ]*}"}
    if [[ -n $line ]]; then "$how" "$line"; fi
  done <<<"$2"
}
# Asks for the config (a file, or pasted), and saves it with vpn.py; false when there's none.
vpn_take_config() {
  local file text out
  while :; do
    if [[ -n $VPN_FILE ]]; then file=$VPN_FILE VPN_FILE=''
    else file=$(ask "Path to the .conf file from Proton (Enter: paste it here instead)" ""); fi
    text=''
    if [[ -n $file ]]; then
      file=${file/#\~/$HOME}
      if [[ ! -f $file || ! -r $file ]]; then
        warn "$file isn't a file this user can read."
      else
        text=$(head -c 16385 -- "$file")
      fi
    elif [[ -n ${WAPA_ANSWERS:-} ]]; then
      die "The VPN needs the path of Proton's .conf file (it can't be pasted here)."
    else
      note "Paste the whole file, then press Enter and Ctrl-D. It doesn't show as you paste."
      IFS= read -r -s -d '' -u 3 text || true
      printf '\n' >&2
    fi
    if [[ -n $text ]]; then
      # The config goes to vpn.py on its input, never on a command line; vpn.py never prints a key.
      if out=$(printf '%s\n' "$text" | sudo python3 -I "$SRC/vpn.py" save - 2>&1); then
        text=''
        vpn_said ok "$out"
        if [[ -n $file ]]; then note "Your own copy, $file, holds the private key: delete it when you're done (rm -- '$file')."; fi
        return 0
      fi
      text=''
      vpn_said warn "$out"
    fi
    yes_no "Try another file?" n || return 1
  done
}
step_vpn() {
  say "The VPN for downloads: Proton VPN, for Transmission only"
  local on=false
  if [[ $(saved TR_URL) != http://127.0.0.1:9091 ]] || ! pacman -Q transmission-cli >/dev/null 2>&1; then
    note "The VPN is for a Transmission on this server, and there's none. ./setup.sh install offers one" \
      "(Downloads: install Transmission on this machine); then run ./setup.sh vpn again."
    return 0
  fi
  if [[ $(saved WITH_VPN) == yes ]]; then on=true; fi
  if $on; then
    ok "The VPN for downloads is on: $(vpn_status_line || echo 'no report from its watcher yet')"
    case $(choose "The VPN is on. What now?" 1 "Keep it as it is" "Use a new WireGuard config from Proton" \
      "Turn it off: downloads use the home connection directly") in
      1) note "Nothing changed."; return 0 ;;
      2) vpn_take_config || { note "Nothing changed."; return 0; }
         sudo systemctl try-restart wapa-box-vpn.service || warn "The tunnel didn't start again with it. Check: journalctl -u wapa-box-vpn -e"
         ok "The tunnel uses the new config. The System page's VPN box shows how it's doing within a minute."
         return 0 ;;
      3) if ! yes_no "Turn the VPN off? Downloads will use your home connection directly." n; then note "Nothing changed."; return 0; fi
         say "Running install.sh --without-vpn"
         sudo env WAPA_WIZARD=1 bash "$SRC/install.sh" --without-vpn
         ok "The VPN is off. Its WireGuard config stays in $(dirname -- "$VPN_SAVED"), so ./setup.sh vpn can turn it on again."
         return 0 ;;
    esac
  fi
  note "Downloads can go through Proton VPN instead of your home connection. Only Transmission uses it;" \
    "Jellyfin and everything else stay as they are. When the tunnel is down, downloads pause rather" \
    "than go out without it. It needs a paid Proton VPN plan (P2P servers and port forwarding)." \
    "" \
    "The WireGuard config, from account.protonvpn.com → Downloads → WireGuard configuration:" \
    "  1. Give it a name (wapa-box), and pick GNU/Linux." \
    "  2. Switch NAT-PMP (Port Forwarding) on. Leave VPN Accelerator as it is." \
    "  3. Pick a server with P2P (the double-arrow icon), then Create, and Download the .conf file." \
    "It holds a private key: it's saved for root only, and never shown again."
  if ! yes_no "Set up the VPN for downloads now?" n; then
    note "No VPN. ./setup.sh vpn asks again, or the VPN tab in Server tools (System page)."
    return 0
  fi
  if sudo test -s "$VPN_SAVED" && [[ -z $VPN_FILE ]] &&
     [[ $(choose "Which WireGuard config?" 1 "The one saved in $VPN_SAVED" "A new one from Proton") == 1 ]]; then
    ok "Using the saved WireGuard config"
  else
    vpn_take_config || { note "No VPN for now. ./setup.sh vpn asks again."; return 0; }
  fi
  say "Running install.sh --with-vpn (it adds wireguard-tools; Arch updates the whole system along with it)"
  sudo env WAPA_WIZARD=1 bash "$SRC/install.sh" --with-vpn
  ok "The VPN for downloads is on. The System page's VPN box (or Server tools → VPN) shows the exit" \
    "country and the forwarded port within a minute."
}

# ---------- Unlock (only as ./setup.sh unlock NAME) ----------

# For an account whose phone and recovery codes are gone, when no other admin can switch its
# two-factor off from wapa-box (admins can't do their own). The sign-in service is stopped
# meanwhile: it keeps auth.json in memory and would write its own copy back over the change.
AUTH_BIN=${WAPA_AUTH_BIN:-/usr/lib/wapa-box/auth}   # where install.sh puts auth/wapa-auth.py
step_unlock() {
  say "Unlock an account: switch its two-factor sign-in off"
  local who=$UNLOCK_WHO id name users unlocked=0
  [[ -f $AUTH_BIN ]] || die "The sign-in service isn't installed ($AUTH_BIN). Run ./setup.sh install first."
  id=${who//-/}
  id=${id,,}
  if [[ $id =~ ^[0-9a-f]{32}$ ]]; then
    name=$id
  else
    # The name is looked up in Jellyfin, with the automatic updates' key if there is one, or
    # an admin's password (Jellyfin checks it itself, so a lost phone doesn't matter here).
    if sudo test -s "$JF_KEY_FILE"; then JF_TOKEN=$(sudo cat -- "$JF_KEY_FILE") && jf_auth; fi
    if [[ -z $JF_TOKEN ]] || ! users=$(jf GET /Users); then
      JF_TOKEN=''
      need_jf
      users=$(jf GET /Users) || die "Jellyfin wouldn't list its accounts."
    fi
    id=$(jq -r --arg n "$who" '[.[] | select((.Name | ascii_downcase) == ($n | ascii_downcase))] |
      if length == 1 then .[0].Id else empty end' <<<"$users")
    [[ -n $id ]] || die "Jellyfin has no account called $who. Its accounts: $(jq -r '[.[].Name] | join(", ")' <<<"$users")"
    name=$(jq -r --arg i "$id" '.[] | select(.Id == $i) | .Name' <<<"$users")
    id=${id//-/}
    id=${id,,}
  fi
  note "This switches two-factor sign-in off for $name. Their password alone signs in until they" \
    "turn it on again in Settings → Sign-in security (with their new phone)." \
    "Nobody can sign in to wapa-box for the few seconds the sign-in service is stopped."
  yes_no "Switch two-factor off for $name?" n || { note "Nothing changed."; return 0; }
  sudo systemctl stop wapa-box-auth.service
  if sudo -u wapa-auth /usr/bin/python3 "$AUTH_BIN" --unlock "$id"; then unlocked=1; fi
  sudo systemctl start wapa-box-auth.service || warn "The sign-in service didn't start again. Check: journalctl -u wapa-box-auth -e"
  (( unlocked )) || die "Two-factor wasn't changed (the reason is just above)."
  ok "$name can sign in with their password now, and turn two-factor on again in Settings"
}

# ---------- Run ----------

if [[ -z $SRC ]] || runs source; then step_source; fi
# After the source step, which may start a newer setup.sh in this one's place. The anime step on
# its own only talks to Jellyfin and Shoko, so it doesn't need sudo.
[[ ${want[*]} == anime ]] || sudo_once
if runs install; then step_install; fi
if runs jellyfin; then step_jellyfin; fi
if runs libraries; then step_libraries; fi
if runs plugins; then step_plugins; fi
if runs gpu; then step_gpu; fi
if runs shoko; then step_shoko; fi
if runs anime; then step_anime; fi
if runs seerr; then step_seerr; fi
if runs arr; then step_arr; fi
if runs headless; then step_headless; fi
if runs kiosk; then step_kiosk; fi
if runs security; then step_security; fi
if runs https; then step_https; fi
if runs check; then step_check; fi
if runs vpn; then step_vpn; fi
if runs status; then step_status; fi
if runs unlock; then step_unlock; fi
