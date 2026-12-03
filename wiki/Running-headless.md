`./setup.sh headless` sets the server up for life with no screen or keyboard. Each part asks first:

| Part | What it does |
| --- | --- |
| SSH | Installs and starts `openssh`, so you can log in from another computer (`ssh you@server`). Use a key: `ssh-copy-id you@server`. |
| A name | Installs and starts Avahi, so phones and computers on your network find the server as `name.local` (for example `http://wapa-box.local:8080`), and lets you rename it. |
| Never asleep | Masks every sleep and hibernate target, and has logind ignore a laptop's lid. |
| No desktop | Boots to the console instead of a desktop nobody sits at (`sudo systemctl set-default graphical.target` undoes it). |
| Missing drives | A data drive in `/etc/fstab` that's missing at boot would stop the server at an emergency prompt that needs a keyboard. It adds `nofail` (and a 10-second wait) to those lines, keeping a backup at `/etc/fstab.wapa-box.bak`. Parts of the system disk, such as btrfs subvolumes for `/var/log` or `/.snapshots`, aren't data drives and are left alone. |
| Waiting for drives | Jellyfin, Transmission, Shoko, and Jellyseerr start only after the data drives are mounted, so Jellyfin doesn't scan an empty folder and downloads don't land on the system drive. |
| Crashes, clock, log | Services restart by themselves if they crash, the clock stays in sync (sign-ins and AniDB need it), and the system log stays under 500 MB. |
| Watchdog | Where the board has a hardware watchdog, a frozen server restarts itself. |
| Firewall | Offers wapa-box's own firewall, an nftables table of its own (`FIREWALL=on`): from the home network, wapa-box's port, SSH, mDNS, and Jellyseerr's and Shoko's pages; from anywhere, 80 and 443 once HTTPS is on; everything else coming in is dropped. With ufw or firewalld running instead, it opens wapa-box's port, SSH, and mDNS in those. |
| Network | Warns if nothing brings the network up at boot. |

Two settings are outside Linux: in the BIOS, set what happens after a power cut to **Power On**, so the server comes back by itself; and in your router, reserve the server's address so it never changes.

Day to day, the System page covers what a screen would: whether it's up and for how long, load, memory, temperatures, free space on each drive (nearly full ones stand out), the addresses it's reachable at, which services are running, hardware transcoding, updates, and the restart after a kernel update.

