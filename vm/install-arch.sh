#!/usr/bin/env bash
# Installs a minimal Arch Linux for the wapa-box test VM. Run as root in the Arch ISO's live
# system (over SSH), from a copy of the repo (installer/arch-install.sh does the work; the USB
# installer uses the same script). Wipes the VM's disk.
#   USERNAME=you PASSWORD=... WAPA_HOSTNAME=wapa-box-vm TZ=America/New_York ./install-arch.sh
# The password is read from the environment so it never appears on a command line in history.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

USERNAME=${USERNAME:?set USERNAME}
PASSWORD=${PASSWORD:?set PASSWORD}

# The VM's only disk (VirtualBox SATA shows as /dev/sda, VirtIO as /dev/vda, Hyper-V as /dev/sda).
DISK=$(lsblk -dpno NAME,TYPE | awk '$2 == "disk" && $1 !~ /loop|sr|zram/ { print $1; exit }')
[[ -b $DISK ]] || { echo "No disk found"; exit 1; }

# No first-boot setup here: on the VM, setup-tui.sh is run by hand afterwards. SSH stays on.
printf '%s\n' "$PASSWORD" | WAPA_DISK=$DISK USERNAME=$USERNAME WAPA_HOSTNAME=${WAPA_HOSTNAME:-wapa-box-vm} TZ=${TZ:-UTC} \
  LOCALE=${LOCALE:-en_US.UTF-8} KEYMAP=${KEYMAP:-us} WAPA_EXTRA_PKGS='github-cli vim' \
  bash "$HERE/../installer/arch-install.sh"
echo ">> Done. Detach the ISO and reboot: the VM starts the new system, with SSH on."
