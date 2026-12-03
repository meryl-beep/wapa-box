#!/usr/bin/env bash
# Samba shares for wapa-box (install.sh --with-samba), for the server tools' Shares tab: admins with
# two-factor on, at home only (nginx and system-trigger.sh check that before anything here runs).
#
#   samba render-global          smb.conf as wapa-box writes it (WAPA_HOME_NETS: who may connect)
#   samba render-shares          the shares file smb.conf includes, from the shares' settings
#   samba apply                  writes both (smb.conf only when it's wapa-box's own), then reloads smbd
#   samba shares                 the shares and share users, as JSON
#   samba set <id> <on|off|ro|rw>    turns a share on or off, or read-only or read-write
#   samba useradd <name>         adds a share user; its password comes on standard input
#   samba passwd <name>          sets a share user's password, from standard input
#   samba userdel <name>         removes a share user (only one wapa-box added)
#
# Only the home network (HOME_NETS, and this machine) may connect: "hosts allow" here, and port 445
# only from home in wapa-box's firewall. SMB2 and newer only, no guests: every share wants a share
# user, which is a Linux user of its own (no shell, no home, in the media group) with a Samba
# password. Share users are separate from Jellyfin's accounts. A password only ever travels on
# standard input (smbpasswd -s), never on a command line or in a log.
#
# Shares: Media (/srv/media), Downloads (DOWNLOAD_DIR), and each Jellyfin library folder outside
# those two. Each is read-only until an admin makes it read-write on the Shares tab.
# smb.conf is wapa-box's while its first line has the marker below; delete that line to keep a
# smb.conf of your own (the shares file is still written, and your smb.conf may include it).
#
# The WAPA_ variables point it elsewhere, for the tests:
#   WAPA_CONF WAPA_STATE WAPA_SMB_DIR (for smb.conf) WAPA_JF_ROOT (Jellyfin's library definitions)
#   WAPA_MEDIA WAPA_HOME_NETS WAPA_PASSWD (a passwd file to read users from)
set -uo pipefail

CONF=${WAPA_CONF:-/etc/wapa-box.conf}
STATE=${WAPA_STATE:-/var/lib/wapa-box}
SMB_DIR=${WAPA_SMB_DIR:-/etc/samba}
SMB_CONF=$SMB_DIR/smb.conf
SHARES_CONF=$SMB_DIR/wapa-box-shares.conf
SETTINGS=$STATE/shares.json
NETS_FILE=$STATE/samba-home-nets
JF_ROOT=${WAPA_JF_ROOT:-/var/lib/jellyfin/root/default}
MEDIA=${WAPA_MEDIA:-/srv/media}
PASSWD=${WAPA_PASSWD:-}
MARK='# wapa-box: this smb.conf is written by install.sh (--with-samba). Delete this line to keep your own.'
USER_TAG='wapa-box share user'
# A share user's name: lower case, starts with a letter, 2 to 32 characters. Names that are
# already users (root, jellyfin, http, ...) are refused when adding, whatever they look like.
NAME_RE='^[a-z][a-z0-9_-]{1,31}$'
ID_RE='^(media|downloads|lib-[a-z0-9-]{1,40})$'

conf_get() { [[ -r $CONF ]] && sed -n "s/^$1=//p" "$CONF" | tail -n 1; }
die() { printf '%s\n' "$*" >&2; exit 1; }

# The shares there could be: id, name, path, one per line, tab-separated.
share_list() {
  local dl lib name p id seen=()
  dl=$(conf_get DOWNLOAD_DIR)
  dl=${dl:-/srv/downloads}
  printf 'media\tMedia\t%s\n' "$MEDIA"
  printf 'downloads\tDownloads\t%s\n' "${dl%/}"
  # Jellyfin's libraries: one folder per library, with options.xml listing its folders.
  for lib in "$JF_ROOT"/*/options.xml; do
    [[ -r $lib ]] || continue
    name=$(basename -- "$(dirname -- "$lib")")
    while IFS= read -r p || [[ -n $p ]]; do
      p=${p%/}
      [[ $p == /?* && $p != *[[:cntrl:]]* ]] || continue
      [[ $p == "$MEDIA" || $p == "$MEDIA"/* || $p == "${dl%/}" || $p == "${dl%/}"/* ]] && continue
      id=lib-$(printf '%s' "$name-$(basename -- "$p")" | LC_ALL=C tr '[:upper:]' '[:lower:]' | LC_ALL=C tr -c '[:lower:][:digit:]' '-' | tr -s '-' | sed 's/^-//; s/-$//' | cut -c1-40 | sed 's/-$//')
      [[ $id =~ $ID_RE ]] || continue
      [[ " ${seen[*]} " == *" $id "* ]] && continue
      seen+=("$id")
      # A share's name: what Windows shows. Letters, digits, spaces, - and _ only.
      printf '%s\t%s\t%s\n' "$id" "$(printf '%s' "$name" | LC_ALL=C tr -cd '[:alnum:] _-' | cut -c1-40)" "$p"
    done < <(sed -n 's:.*<Path>\([^<]*\)</Path>.*:\1:p' "$lib")
  done
}
# The shares' settings (shares.json): {id: {on, rw}}; a share not in it is on and read-only.
settings() { jq -c 'if type == "object" then . else {} end' "$SETTINGS" 2>/dev/null || echo '{}'; }

render_global() {
  local nets=${WAPA_HOME_NETS-}
  if [[ -z ${WAPA_HOME_NETS+x} ]]; then nets=$(cat "$NETS_FILE" 2>/dev/null); fi
  cat <<EOF
$MARK
# Only the home network may connect (hosts allow, and port 445 only from home in wapa-box's
# firewall); SMB2 and newer, and no guests. The shares are in wapa-box-shares.conf, which the
# server tools' Shares tab writes.
[global]
   workgroup = WORKGROUP
   server string = wapa-box
   server role = standalone server
   hosts allow = 127.0.0.1 ::1${nets:+ $nets}
   hosts deny = ALL
   server min protocol = SMB2_10
   client min protocol = SMB2_10
   map to guest = Never
   restrict anonymous = 2
   usershare allow guests = no
   disable netbios = yes
   smb ports = 445
   load printers = no
   printing = bsd
   printcap name = /dev/null
   disable spoolss = yes
   # Fast networks (the 10 GbE card): several connections at once, big reads and writes, and the
   # kernel's sendfile and asynchronous I/O. Past a few hundred MB/s the disks are the limit, not
   # these. Linux tunes the socket buffers itself, so they're left to it.
   server multi channel support = yes
   smb2 max read = 8388608
   smb2 max write = 8388608
   smb2 max trans = 8388608
   use sendfile = yes
   aio read size = 1
   aio write size = 1
   min receivefile size = 16384
   log file = /var/log/samba/%m.log
   max log size = 1000
   logging = file
   include = $SHARES_CONF
EOF
}

render_shares() {
  local s id name path on rw
  s=$(settings)
  printf '# wapa-box: written by the server tools (Shares tab); changes here are lost.\n'
  while IFS=$'\t' read -r id name path; do
    on=$(jq -r --arg id "$id" '.[$id].on != false' <<<"$s")
    rw=$(jq -r --arg id "$id" '.[$id].rw // false' <<<"$s")
    [[ $on == true && -d $path ]] || continue
    printf '\n[%s]\n   path = %s\n   comment = wapa-box %s\n   read only = %s\n   browseable = yes\n   guest ok = no\n   valid users = @media\n' \
      "$name" "$path" "$name" "$([[ $rw == true ]] && echo no || echo yes)"
    if [[ $rw == true ]]; then
      printf '   force group = media\n   create mask = 0664\n   directory mask = 2775\n'
    fi
  done < <(share_list)
}

reload() {
  if systemctl is-active --quiet smb.service 2>/dev/null; then
    smbcontrol smbd reload-config >/dev/null 2>&1 || systemctl reload smb.service 2>/dev/null || true
  fi
}

apply() {
  install -d -m 755 -- "$SMB_DIR" "$STATE" || return 1
  if [[ -n ${WAPA_HOME_NETS+x} ]]; then printf '%s\n' "$WAPA_HOME_NETS" > "$NETS_FILE"; fi
  render_shares > "$SHARES_CONF.new" && chmod 644 "$SHARES_CONF.new" && mv -f -- "$SHARES_CONF.new" "$SHARES_CONF" || return 1
  if [[ ! -e $SMB_CONF ]] || [[ $(head -n 1 "$SMB_CONF") == "$MARK" ]]; then
    render_global > "$SMB_CONF.new" && chmod 644 "$SMB_CONF.new" && mv -f -- "$SMB_CONF.new" "$SMB_CONF" || return 1
  else
    echo "$SMB_CONF is your own (no wapa-box line at the top), so it stays as it is. The shares are in $SHARES_CONF: add 'include = $SHARES_CONF' to it to use them."
  fi
  reload
}

handmade() { [[ -e $SMB_CONF && $(head -n 1 "$SMB_CONF") != "$MARK" ]]; }

# Users from the passwd database (getent, or WAPA_PASSWD for the tests).
pw_line() { if [[ -n $PASSWD ]]; then grep -m1 "^$1:" "$PASSWD"; else getent passwd "$1"; fi; }
ours() { [[ $(pw_line "$1" | cut -d: -f5) == "$USER_TAG" ]]; }
user_names() {
  if [[ -n $PASSWD ]]; then cat "$PASSWD"; else getent passwd; fi | awk -F: -v t="$USER_TAG" '$5 == t {print $1}'
}
# Names with a Samba password (pdbedit -L: name:uid:full name).
samba_names() { pdbedit -L 2>/dev/null | cut -d: -f1; }

shares_json() {
  local s installed=false
  s=$(settings)
  if command -v smbd >/dev/null 2>&1 || [[ -n ${WAPA_SMB_DIR:-} ]]; then installed=true; fi
  [[ $(conf_get WITH_SAMBA) == yes ]] || installed=false
  {
    share_list | while IFS=$'\t' read -r id name path; do
      printf '%s\t%s\t%s\t%s\n' "$id" "$name" "$path" "$([[ -d $path ]] && echo 1 || echo 0)"
    done
  } | jq -R -s -c --argjson s "$s" --argjson installed "$installed" --argjson handmade "$(handmade && echo true || echo false)" \
      --arg users "$(user_names)" --arg smb "$(samba_names)" --arg running "$(systemctl is-active smb.service 2>/dev/null)" '
    ($smb | split("\n")) as $haspw
    | {installed: $installed, handmade: $handmade, running: ($running == "active"),
       shares: [split("\n")[] | select(length > 0) | split("\t")
         | {id: .[0], name: .[1], path: .[2], exists: (.[3] == "1"), on: ($s[.[0]].on != false), rw: ($s[.[0]].rw == true)}],
       users: [$users | split("\n")[] | select(length > 0) | {name: ., password: (. as $n | any($haspw[]; . == $n))}]}'
}

set_share() {
  local id=$1 what=$2 known
  [[ $id =~ $ID_RE ]] || die "Unknown share."
  known=$(share_list | cut -f1 | grep -cx -- "$id")
  (( known > 0 )) || die "Unknown share."
  local s field value
  case $what in
    on) field=on value=true ;; off) field=on value=false ;;
    rw) field=rw value=true ;; ro) field=rw value=false ;;
    *) die "Say on, off, ro, or rw." ;;
  esac
  s=$(settings)
  mkdir -p -- "$STATE"
  jq --arg id "$id" --arg f "$field" --argjson v "$value" '.[$id] = ((.[$id] // {on: true, rw: false}) + {($f): $v})' <<<"$s" > "$SETTINGS.new" &&
    mv -f -- "$SETTINGS.new" "$SETTINGS" || die "Couldn't save the setting."
  apply >/dev/null
}

# The password, from standard input: one line, 8 to 128 characters, no control characters.
read_password() {
  local LC_ALL=C pw
  IFS= read -r pw || [[ -n $pw ]] || die "No password."
  if (( ${#pw} < 8 || ${#pw} > 128 )) || [[ $pw == *[[:cntrl:]]* ]]; then die "The password must be 8 to 128 characters, with no line breaks."; fi
  REPLY=$pw
}

useradd_share() {
  local name=$1 pw
  [[ $name =~ $NAME_RE ]] || die "That name isn't allowed: 2 to 32 lower-case letters, digits, - and _, starting with a letter."
  if pw_line "$name" >/dev/null 2>&1; then die "There is already a user called $name on the server. Pick another name."; fi
  if getent group "$name" >/dev/null 2>&1; then die "There is already a group called $name on the server. Pick another name."; fi
  read_password; pw=$REPLY
  getent group media >/dev/null || groupadd --system media || die "Couldn't add the media group."
  useradd --system --no-create-home --home-dir /nonexistent --shell /usr/bin/nologin --gid media --comment "$USER_TAG" -- "$name" ||
    die "Couldn't add the user."
  # The password twice (smbpasswd asks twice), on its input: never on a command line.
  if ! printf '%s\n%s\n' "$pw" "$pw" | smbpasswd -s -a -- "$name" >/dev/null; then
    userdel -- "$name" 2>/dev/null
    die "Samba didn't take the password."
  fi
}
passwd_share() {
  local name=$1 pw
  [[ $name =~ $NAME_RE ]] && ours "$name" || die "There's no share user called $name."
  read_password; pw=$REPLY
  printf '%s\n%s\n' "$pw" "$pw" | smbpasswd -s -a -- "$name" >/dev/null || die "Samba didn't take the password."
  smbpasswd -e -- "$name" >/dev/null 2>&1 || true
}
userdel_share() {
  local name=$1
  [[ $name =~ $NAME_RE ]] && ours "$name" || die "There's no share user called $name."
  smbpasswd -x -- "$name" >/dev/null 2>&1 || true
  userdel -- "$name" || die "Couldn't remove the user."
}

case ${1:-} in
  render-global) render_global ;;
  render-shares) render_shares ;;
  apply) apply ;;
  shares) shares_json ;;
  set) set_share "${2:-}" "${3:-}" ;;
  useradd) useradd_share "${2:-}" ;;
  passwd) passwd_share "${2:-}" ;;
  userdel) userdel_share "${2:-}" ;;
  *) die "Usage: samba render-global|render-shares|apply|shares|set ID on|off|ro|rw|useradd NAME|passwd NAME|userdel NAME" ;;
esac
