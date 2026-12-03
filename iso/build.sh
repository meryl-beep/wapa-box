#!/usr/bin/env bash
# Builds wapa-box's USB installer image: Arch Linux's live system (archiso's releng profile) that
# starts wapa-box's graphical installer full screen (installer/installer.py, shown by greetd + cage
# + Chromium), with networking by NetworkManager (Ethernet and the installer's Wi-Fi page) and a
# copy of wapa-box in /opt/wapabox. The installer erases the disk picked, installs Arch and
# wapa-box (installer/arch-install.sh), and wapa-box sets itself up at first boot.
#
#   sudo iso/build.sh [OUT_DIR]     on Arch, with archiso and git (pacman -S archiso git)
#
# The image is OUT_DIR/wapa-box-YYYY.MM.DD-x86_64.iso (default OUT_DIR: out/ in the checkout).
# It holds the commit that's checked out (HEAD), so commit first. GitHub builds it too
# (.github/workflows/iso.yml), so nobody has to build it at home.
# WAPA_ISO_WORK (a scratch folder, default /tmp/wapa-iso) and WAPA_RELENG (archiso's releng
# profile) point it elsewhere.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(dirname "$HERE")
OUT=${1:-$REPO/out}
WORK=${WAPA_ISO_WORK:-/tmp/wapa-iso}
RELENG=${WAPA_RELENG:-/usr/share/archiso/configs/releng}
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

(( EUID == 0 )) || die "Run it as root (sudo): mkarchiso needs it."
command -v mkarchiso >/dev/null || die "archiso isn't installed (pacman -S archiso)."
[[ -f $RELENG/profiledef.sh ]] || die "No releng profile at $RELENG."
git -C "$REPO" rev-parse --verify -q HEAD >/dev/null || die "$REPO isn't a git checkout with a commit."

P=$WORK/profile
rm -rf -- "$WORK"
mkdir -p -- "$P"
cp -a -- "$RELENG/." "$P/"
cp -a -- "$HERE/airootfs/." "$P/airootfs/"
sys=$P/airootfs/etc/systemd/system

# Networking: NetworkManager (the installer's Wi-Fi page uses nmcli) in place of releng's iwd and
# systemd-networkd. systemd-resolved stays; NetworkManager hands it the DNS servers.
rm -f -- "$sys"/multi-user.target.wants/{iwd,systemd-networkd}.service \
  "$sys"/sockets.target.wants/systemd-networkd*.socket \
  "$sys"/network-online.target.wants/systemd-networkd-wait-online.service
# The screen: greetd on tty1 (the installer's page), not releng's root shell there.
rm -rf -- "$sys/getty@tty1.service.d"
ln -sfn /dev/null "$sys/getty@tty1.service"
mkdir -p -- "$sys/multi-user.target.wants"
ln -sfn /usr/lib/systemd/system/NetworkManager.service "$sys/multi-user.target.wants/NetworkManager.service"
ln -sfn /usr/lib/systemd/system/greetd.service "$sys/display-manager.service"
ln -sfn /usr/lib/systemd/system/greetd.service "$sys/multi-user.target.wants/greetd.service"
ln -sfn ../wapa-installer.service "$sys/multi-user.target.wants/wapa-installer.service"

# What the installer needs on top of releng's list.
sort -u -- "$P/packages.x86_64" <(grep -v '^#' "$HERE/packages.extra" | sed '/^$/d') > "$P/packages.new"
mv -f -- "$P/packages.new" "$P/packages.x86_64"

# wapa-box itself: a clone of HEAD (arch-install.sh clones it onto the disk, pointed at GitHub).
git clone --quiet --no-hardlinks -- "$REPO" "$P/airootfs/opt/wapabox"
git -C "$P/airootfs/opt/wapabox" remote set-url origin https://github.com/meryl-beep/wapa-box.git

# The image's name and label, and the boot menu's words.
# shellcheck disable=SC2016   # the label is worked out by mkarchiso, as releng does it
sed -i -e 's/^iso_name=.*/iso_name="wapa-box"/' \
  -e 's/^iso_label=.*/iso_label="WAPABOX_$(date --date="@${SOURCE_DATE_EPOCH:-$(date +%s)}" +%Y%m)"/' \
  -e 's|^iso_publisher=.*|iso_publisher="wapa-box <https://github.com/meryl-beep/wapa-box>"|' \
  -e 's/^iso_application=.*/iso_application="wapa-box installer"/' "$P/profiledef.sh"
grep -rl 'Arch Linux install medium' "$P/efiboot" "$P/grub" "$P/syslinux" 2>/dev/null |
  xargs -r sed -i 's/Arch Linux install medium/wapa-box installer (Arch Linux)/g'

mkdir -p -- "$OUT"
mkarchiso -v -w "$WORK/build" -o "$OUT" "$P"
rm -rf -- "$WORK"
ls -l -- "$OUT"/wapa-box-*.iso
