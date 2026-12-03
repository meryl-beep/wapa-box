#!/usr/bin/env bash
# Installs Arch Linux, and wapa-box ready to set itself up at first boot, onto one whole disk.
# Run as root in the Arch live system: by the USB installer (installer.py), or by
# vm/install-arch.sh for the test VM. EVERYTHING ON THE DISK IS ERASED.
#
#   WAPA_DISK=/dev/nvme0n1 USERNAME=you WAPA_HOSTNAME=wapa-box TZ=Europe/Berlin installer/arch-install.sh
#   (the Linux password on standard input, one line, so it's never on a command line)
#
#   WAPA_DISK        the disk to erase (required). The USB stick this runs from is refused.
#   USERNAME         the admin account (sudo)
#   WAPA_HOSTNAME (the server's name), TZ, LOCALE, KEYMAP
#   WAPA_FIRSTBOOT   answers for first boot (installer.py writes them; passwords inside, mode 600):
#                    copied in for installer/firstboot.sh, which sets wapa-box up and deletes them.
#                    Without it, no first-boot setup (the test VM runs setup-tui.sh itself).
#   WAPA_FIRSTBOOT_VPN  Proton VPN's WireGuard file for first boot (mode 600, deleted after it), or nothing
#   WAPA_RESTORE     a settings backup from another wapa-box (backup.sh's wapa-box-settings-*.tar.zst),
#                    copied into the new box's backup folder; first boot restores it (RESTORE= in the answers)
#   WAPA_EXTRA_PKGS  more packages for pacstrap
#
# Progress lines start with ">> [n/6]", which the installer's page shows.
set -euo pipefail

ROOT=${WAPA_ROOT:-/mnt}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SRC=${WAPA_SRC:-$(dirname "$HERE")}
ORIGIN=${WAPA_ORIGIN:-https://github.com/meryl-beep/wapa-box.git}
# Where the newest wapa-box is fetched from at install time (the tests point it elsewhere); off with WAPA_UPDATE=0.
UPDATE_FROM=${WAPA_UPDATE_FROM:-$ORIGIN}
NM_DIR=${WAPA_NM_DIR:-/etc/NetworkManager/system-connections}
DISK=${WAPA_DISK:-}
USERNAME=${USERNAME:-}
HOSTNAME=${WAPA_HOSTNAME:-wapa-box}   # not HOSTNAME: bash sets that itself
TZ=${TZ:-UTC}
LOCALE=${LOCALE:-en_US.UTF-8}
KEYMAP=${KEYMAP:-us}
FIRSTBOOT=${WAPA_FIRSTBOOT:-}
FIRSTBOOT_VPN=${WAPA_FIRSTBOOT_VPN:-}
RESTORE=${WAPA_RESTORE:-}

die() { printf 'error: %s\n' "$*" >&2; exit 1; }
step() { printf '>> [%s/6] %s\n' "$1" "$2"; }

[[ $USERNAME =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "The account name must be lowercase letters, digits, - or _ (up to 32)."
[[ $USERNAME != root ]] || die "The account can't be root."
[[ $HOSTNAME =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$ ]] || die "The server's name must be letters, digits and - (up to 63)."
[[ -f /usr/share/zoneinfo/$TZ || -n ${WAPA_ROOT:-} ]] && [[ $TZ =~ ^[A-Za-z0-9_+/-]+$ && $TZ != *..* ]] || die "Unknown time zone: $TZ"
[[ $LOCALE =~ ^[A-Za-z_]+\.UTF-8$ ]] || die "Unknown locale: $LOCALE"
[[ $KEYMAP =~ ^[A-Za-z0-9_-]+$ ]] || die "Unknown keymap: $KEYMAP"
[[ -n $FIRSTBOOT && ! -r $FIRSTBOOT ]] && die "Can't read the first-boot answers: $FIRSTBOOT"
[[ -n $FIRSTBOOT_VPN && ! -r $FIRSTBOOT_VPN ]] && die "Can't read the VPN file: $FIRSTBOOT_VPN"
if [[ -n $RESTORE ]]; then
  [[ $(basename -- "$RESTORE") =~ ^wapa-box-settings-[0-9]{8}-[0-9]{6}\.tar\.zst$ ]] || die "That isn't a wapa-box backup's name: $RESTORE"
  [[ -f $RESTORE && -r $RESTORE ]] || die "Can't read the backup: $RESTORE"
fi

# The password: one line on standard input.
IFS= read -r PASSWORD || true
(( ${#PASSWORD} >= 8 )) || die "The password must be at least 8 characters."
[[ $PASSWORD != *[[:cntrl:]]* ]] || die "The password can't have control characters."

# The disk: a whole disk, and never the stick this runs from.
[[ $DISK =~ ^/dev/[A-Za-z0-9/_-]+$ ]] || die "Which disk? Set WAPA_DISK."
[[ $(lsblk -dno TYPE "$DISK" 2>/dev/null) == disk ]] || die "$DISK isn't a disk."
boot_src=$(findmnt -no SOURCE /run/archiso/bootmnt 2>/dev/null || true)
if [[ -n $boot_src ]]; then
  boot_disk=/dev/$(lsblk -no PKNAME "$boot_src" 2>/dev/null | head -n 1)
  [[ $boot_disk != "$DISK" && $boot_src != "$DISK" ]] || die "$DISK is the USB stick this runs from."
fi

step 1 "Preparing $DISK (everything on it is erased)"
timedatectl set-ntp true || true
umount -R "$ROOT" 2>/dev/null || true
wipefs -af "$DISK"
sgdisk --zap-all "$DISK"
# UEFI: a 1 GB EFI system partition, the rest ext4.
sgdisk -n1:0:+1G -t1:ef00 -c1:EFI -n2:0:0 -t2:8304 -c2:root "$DISK"
partprobe "$DISK" || true
sleep 2
if [[ $DISK =~ [0-9]$ ]]; then P1=${DISK}p1 P2=${DISK}p2; else P1=${DISK}1 P2=${DISK}2; fi
mkfs.fat -F32 -n EFI "$P1"
mkfs.ext4 -F -L root "$P2"
mount "$P2" "$ROOT"
# The EFI partition readable by root alone (bootctl warns about a world-readable random seed);
# genfstab keeps these options.
mount --mkdir -o fmask=0077,dmask=0077 "$P1" "$ROOT/boot"

step 2 "Installing Arch Linux (the longest part)"
pacman -Sy --noconfirm archlinux-keyring
# A base system, networking, sudo, and what first boot needs: the screen (greetd, cage, Chromium),
# python and jq for the installer's page and setup, git for updates. Both CPU microcode packages,
# so one disk boots on AMD or Intel.
# shellcheck disable=SC2086   # WAPA_EXTRA_PKGS is a list
pacstrap -K "$ROOT" base linux linux-firmware amd-ucode intel-ucode sudo networkmanager openssh git \
  nano less man-db bash-completion python jq curl greetd cage chromium wlr-randr noto-fonts \
  pipewire pipewire-pulse wireplumber ${WAPA_EXTRA_PKGS:-}
genfstab -U "$ROOT" >> "$ROOT/etc/fstab"

step 3 "Setting up the system"
arch-chroot "$ROOT" /bin/bash -euo pipefail <<EOF
ln -sf /usr/share/zoneinfo/$TZ /etc/localtime
hwclock --systohc || true
sed -i 's/^#\\($LOCALE .*\\)/\\1/' /etc/locale.gen
locale-gen
echo "LANG=$LOCALE" > /etc/locale.conf
echo "KEYMAP=$KEYMAP" > /etc/vconsole.conf
echo "$HOSTNAME" > /etc/hostname
cat > /etc/hosts <<HOSTS
127.0.0.1 localhost
::1       localhost
127.0.1.1 $HOSTNAME.localdomain $HOSTNAME
HOSTS
useradd -m -G wheel -s /bin/bash "$USERNAME"
echo '%wheel ALL=(ALL:ALL) ALL' > /etc/sudoers.d/10-wheel
chmod 440 /etc/sudoers.d/10-wheel
systemctl enable NetworkManager sshd systemd-timesyncd
bootctl install
cat > /boot/loader/loader.conf <<LOADER
default arch.conf
timeout 2
LOADER
cat > /boot/loader/entries/arch.conf <<ENTRY
title   wapa-box (Arch Linux)
linux   /vmlinuz-linux
initrd  /amd-ucode.img
initrd  /intel-ucode.img
initrd  /initramfs-linux.img
options root=LABEL=root rw quiet
ENTRY
EOF
# The password last, through chpasswd's standard input.
printf '%s:%s\n' "$USERNAME" "$PASSWORD" | arch-chroot "$ROOT" chpasswd
arch-chroot "$ROOT" passwd -l root

step 4 "Copying the Wi-Fi settings"
install -d -m 700 "$ROOT/etc/NetworkManager/system-connections"
for f in "$NM_DIR"/*.nmconnection; do
  [[ -f $f ]] || continue
  install -m 600 -- "$f" "$ROOT/etc/NetworkManager/system-connections/"
done

step 5 "Copying wapa-box"
home=$ROOT/home/$USERNAME
if git -C "$SRC" rev-parse --git-dir >/dev/null 2>&1; then
  # A clone, so updates work (git pull from GitHub).
  git clone --quiet --no-hardlinks -- "$SRC" "$home/wapabox"
  git -C "$home/wapabox" remote set-url origin "$ORIGIN"
  # The newest wapa-box when GitHub answers, so a stick made months ago still installs today's version
  # (the disk and Arch parts above stay the stick's). Offline, or on any trouble: the stick's copy.
  if [[ ${WAPA_UPDATE:-1} != 0 ]] &&
    timeout 120 git -C "$home/wapabox" fetch -q --depth 1 "$UPDATE_FROM" main 2>/dev/null &&
    [[ $(git -C "$home/wapabox" rev-parse FETCH_HEAD) != "$(git -C "$home/wapabox" rev-parse HEAD)" ]]; then
    git -C "$home/wapabox" reset -q --hard FETCH_HEAD
    echo "   Updated to the newest wapa-box: $(git -C "$home/wapabox" log -1 --format='%h %s')"
  else
    echo "   wapa-box as on the stick: $(git -C "$home/wapabox" log -1 --format='%h %s')"
  fi
  arch-chroot "$ROOT" chown -R "$USERNAME:$USERNAME" "/home/$USERNAME/wapabox"
else
  [[ -z $FIRSTBOOT ]] || die "$SRC isn't a git checkout of wapa-box, and first boot needs one."
  echo "   ($SRC isn't a git checkout: clone wapa-box yourself after the restart)"
fi

step 6 "Getting first boot ready"
if [[ -n $FIRSTBOOT ]]; then
  install -d -m 700 "$ROOT/var/lib/wapa-box/firstboot"
  install -m 600 -- "$FIRSTBOOT" "$ROOT/var/lib/wapa-box/firstboot/answers"
  if [[ -n $FIRSTBOOT_VPN ]]; then install -m 600 -- "$FIRSTBOOT_VPN" "$ROOT/var/lib/wapa-box/firstboot/vpn.conf"; fi
  printf 'USERNAME=%s\n' "$USERNAME" > "$ROOT/var/lib/wapa-box/firstboot/user"
  # The old box's backup, where backup.sh keeps backups (root's only: it holds sign-in secrets).
  if [[ -n $RESTORE ]]; then
    install -d -m 700 "$ROOT/srv/backups/wapa-box"
    install -m 600 -- "$RESTORE" "$ROOT/srv/backups/wapa-box/$(basename -- "$RESTORE")"
    echo "   Your backup is copied in: $(basename -- "$RESTORE")"
  fi
  install -d -m 755 "$ROOT/etc/systemd/system"
  cat > "$ROOT/etc/systemd/system/wapa-box-firstboot.service" <<EOF
[Unit]
Description=wapa-box: set up on first boot
Wants=network-online.target
After=network-online.target NetworkManager.service
ConditionPathExists=/var/lib/wapa-box/firstboot/answers

[Service]
Type=simple
ExecStart=/bin/bash /home/$USERNAME/wapabox/installer/firstboot.sh
Environment=WAPA_USER=$USERNAME

[Install]
WantedBy=multi-user.target
EOF
  # The screen during first boot: its progress page, full screen, until wapa-box's TV screen
  # takes over (install.sh --with-kiosk rewrites this file).
  install -d -m 755 "$ROOT/etc/greetd"
  cat > "$ROOT/etc/greetd/config.toml" <<EOF
# wapa-box first boot: the setup's progress page (installer/firstboot.sh).
[terminal]
vt = 1

[default_session]
command = "cage -s -m last -- bash /home/$USERNAME/wapabox/installer/screen.sh http://127.0.0.1:8090/"
user = "$USERNAME"
EOF
  arch-chroot "$ROOT" systemctl enable wapa-box-firstboot.service greetd.service
  arch-chroot "$ROOT" systemctl set-default graphical.target
  arch-chroot "$ROOT" systemctl --global enable pipewire.socket pipewire-pulse.socket wireplumber.service || true
fi

sync
# Letting go of the disk. pacstrap's keyring setup can leave gpg-agent running inside it, which
# keeps /mnt busy: stop that, try again after a moment, and as a last resort detach it lazily.
# Everything is written by now (sync), so a busy unmount isn't a failed install.
arch-chroot "$ROOT" gpgconf --homedir /etc/pacman.d/gnupg --kill all >/dev/null 2>&1 || true
if ! umount -R "$ROOT" 2>/dev/null; then
  sleep 2
  sync
  umount -R "$ROOT" 2>/dev/null || umount -R -l "$ROOT" || echo "   (couldn't unmount $ROOT; everything is written, so restarting is fine)"
fi
echo ">> Done"
