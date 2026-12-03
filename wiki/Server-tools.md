## Shares and backups (server tools)

The **Server tools** page (`#/tools`; admins with two-factor on, at home only) has a **Shares**, a **Backups**, a **Drives** and a **VPN** tab beside Packages (Drives: see [Adding a drive](#adding-a-drive-server-tools); the VPN tab: see [VPN for downloads](Downloads#vpn-for-downloads)). Every action goes in `/var/log/wapa-box/admin-tools.log`.

**Shares (Samba)** are off unless you install with `--with-samba` (or say yes in `./setup.sh install`; `--without-samba` stops Samba again, and it stays installed). The shares are Media (`/srv/media`), Downloads (`DOWNLOAD_DIR`), and each Jellyfin library folder outside those, all read-only until an admin makes one writable. Only the home network can connect: `hosts allow` is `HOME_NETS` and the server itself, and with the firewall on, port 445 is open from home only. SMB2 and newer, no guests, multichannel on for the 10 GbE card (the disks are the limit, not Samba). Signing in takes a **share user**: a name and password made on the Shares tab, separate from Jellyfin's accounts (on the server it's a user with no shell and no home, in the `media` group). The password goes from the page to Samba's `smbpasswd` on its input, never on a command line or in a log. `/etc/samba/smb.conf` is wapa-box's while its first line says so; delete that line to keep your own, and include `/etc/samba/wapa-box-shares.conf` from it.

**Settings backups**: **Back up now** (or the nightly backup, off until you switch it on) writes one `wapa-box-settings-<date>-<time>.tar.zst` to `BACKUP_DIR` (default `/srv/backups/wapa-box`), keeping the newest `BACKUP_KEEP` (default 7; both can go in `/etc/wapa-box.conf`). It holds `/etc/wapa-box*` and `/var/lib/wapa-box`, the sign-in service's data (`/var/lib/wapa-box-auth`), Jellyfin's databases, settings and library definitions, Jellyseerr's settings and database, Sonarr's, Radarr's and Prowlarr's `config.xml` and database, Shoko's settings and database, and Samba's settings. Nothing is stopped: each SQLite database is copied with `sqlite3 .backup`. **The archive holds secrets** (two-factor secrets, API keys), so it is root's alone (0600, in a 0700 folder); keep a downloaded copy as private. Download and delete are on the same tab.

**btrfs**: when `/` or the media folder is on btrfs, the tab lists subvolumes and snapshots, takes a read-only snapshot (in `.wapa-snapshots` at the top of the filesystem), deletes those (only those), and starts and shows a scrub. snapper isn't needed. On anything else it just says it isn't btrfs.

### Restoring a settings backup

**Moving to a new computer:** put the downloaded backup on a USB stick and install the new one from the [USB stick](Install-from-a-USB-stick): on the **You** screen pick **Moving from another wapa-box**, then **Look on USB sticks**. You sign in as one of the old box's admins, with that admin's old password. First start then brings the backup back before setting up the rest. Movies and shows aren't in the backup: copy them over afterwards, or plug their drive in.

**On a server that's already installed** (the same wapa-box, `./setup.sh` done): copy the archive into `BACKUP_DIR` (`/srv/backups/wapa-box`), then `sudo /usr/lib/wapa-box/backup restore wapa-box-settings-<date>-<time>.tar.zst`. It stops Jellyfin, the sign-in service, Jellyseerr, Sonarr, Radarr, Prowlarr and Shoko, puts back their accounts, databases and settings (each owned as before), and starts them again. Apps that aren't installed here are skipped. It refuses an archive with links in it or paths outside it.

This machine's own settings stay its own: `/etc/wapa-box.conf`, the firewall, the screen, the VPN, the drives and the graphics chip, so a backup from a different computer is safe to restore.

Share users' passwords aren't in the backup (Samba keeps them in its own database): add the share users again.

## Adding a drive (server tools)

Plug a disk in (or add one to the VM) and open **Server tools → Drives** (admins with two-factor, at home). The System page's Disks box and the admins' bell say when a disk isn't in use yet, with a link there. **Look for new drives** rescans (a disk added to a running VM shows up without a restart). The disk that holds the system is never offered, and neither is one that's mounted or in `/etc/fstab` already.

- **A blank disk: Set up.** Give it a name (a folder name: lower case, digits, `-`) and pick what it's for. It's erased (you type `erase sdX` to confirm), gets one partition and an ext4 filesystem (btrfs under **More options**, for snapshots and scrub on the Backups tab), and is mounted at `/srv/disks/<name>`.
- **A disk with files: Use as it is**, or erase and set up. ext4, btrfs and xfs drives are used fully. NTFS, exFAT and FAT drives (from Windows or a Mac) can hold media only: they keep no Linux permissions, so Jellyfin and the media group get access through the mount options.

What a drive is for, chosen in the same dialog:
- **More room for media**: `movies`, `shows` and `anime` folders on the drive, each added to the matching Jellyfin library (and as a root folder in Sonarr and Radarr, when they're installed). Files and Shares show the drive too. Nothing already on the server moves.
- **Move downloads and media here** (Linux filesystems only): Jellyfin, Transmission, the *arr apps and Shoko stop; `DOWNLOAD_DIR` and `/srv/media` are copied onto the drive in one go (`rsync -aHAX`, so hardlinks between downloads and the library stay hardlinks); the originals are renamed `….wapa-old-<date>-<time>`; and the drive's copies are bind-mounted back at the same paths, so nothing else needs to change. It's refused unless the drive has room for both plus 10%, and a failed copy puts everything back. Once you've checked everything plays, **Free the old copies** deletes the renamed originals.

Each drive goes in `/etc/fstab` by UUID with `nofail` (backed up to `/etc/fstab.wapa-box.bak` first, and checked with `findmnt --verify`), so a missing drive never stops the server from starting; the services wait for it at boot. Settings are in `/var/lib/wapa-box/drives.json`. rsync and btrfs-progs are installed the first time they're needed. **Stop using** takes a media drive out of the libraries and fstab and unmounts it; its files stay on it.

**Moving back off a drive** isn't on the page (it would copy everything again). By hand: stop the services (`sudo systemctl stop jellyfin transmission sonarr radarr shoko-server`), `sudo umount /srv/media <DOWNLOAD_DIR>`, delete the two bind lines under `# wapa-box drive: <name>` in `/etc/fstab`, copy the folders back (`sudo rsync -aHAX /srv/disks/<name>/media/ /srv/media/`, the same for downloads), start the services, and then **Stop using** works.

## Bluetooth controllers and remotes (server tools)

**Server tools → Bluetooth** (admins with two-factor, at home) pairs controllers, TV remotes, keyboards and headphones with the server itself, the box by the TV, so the TV screen and the games on it can use them. Do it from a phone: **Set up Bluetooth** the first time (it installs BlueZ if it's missing, starts it, and switches the adapter on, also after restarts), put the device in pairing mode, **Look for devices** (20 seconds), then **Pair**. Pairing trusts the device too, so it reconnects by itself whenever it's switched on. Paired devices show whether they're connected and, when they say, their battery; **Connect**, **Disconnect** and **Forget** are beside each. The tab lists how to put common pads in pairing mode (Xbox, PlayStation, Switch Pro, 8BitDo) and remotes.

Pairing uses BlueZ's "no input, no output" agent: controllers, remotes, headphones and most keyboards pair with nothing to type. Headphones pair, but the TV screen's sound still goes to the TV. A server without Bluetooth can use a USB Bluetooth adapter. **USB** remotes and controllers need nothing here: plug them in and they work.

