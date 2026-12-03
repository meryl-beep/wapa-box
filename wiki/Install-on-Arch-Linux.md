## Guided setup

`setup.sh` walks you through everything in the terminal: it gets wapa-box from GitHub (or updates it), installs it, and sets up Jellyfin, your media folders, plugins, Shoko, Jellyseerr, the optional automation apps, and HTTPS. Run it as your normal user; it asks for sudo when it needs it. A fresh Arch install may not have sudo yet: as root, `pacman -S sudo`, add your user to the `wheel` group (`usermod -aG wheel <you>`), allow that group with `EDITOR=nano visudo` (remove the `#` before `%wheel ALL=(ALL:ALL) ALL`), and log in again. Then get wapa-box and start it:

```
sudo pacman -Syu --needed git
git clone https://github.com/meryl-beep/wapa-box.git ~/wapa-box
~/wapa-box/setup.sh
```

`setup.sh` asks for sudo once, at the start: the password is your own Linux account's (the one you log in to the server with), not GitHub's or Jellyfin's. It keeps sudo fresh until it ends.

**Or all the questions first: `~/wapa-box/setup-tui.sh`** (new, being tried out). It shows checkboxes for what to install (Requests, Downloads, VPN for downloads when Downloads is ticked (unticked at first), Automation, Shoko, Games, Minecraft, Headless, TV screen, Lock down, Firewall, HTTPS, Dynamic DNS; Minecraft starts unticked, and ticking it asks whether you agree to Mojang's EULA), then fields for the Jellyfin admin, the library and download folders, the port, the domain and Cloudflare token, the Shoko user and AniDB sign-in, OpenSubtitles, and, with the VPN ticked, the path of Proton's WireGuard file, each checked as it's typed. A summary with the passwords hidden comes next; Install asks for sudo once, and then it runs by itself: `install.sh` with those options, then `setup.sh`'s steps with your answers, each with its own log in `~/.cache/wapa-box/setup-tui/`. Leave a new password empty to have a strong one made (shown once, at the end). If a step fails it stops there, shows the end of that step's log, and says how to run just that step again (`./setup.sh <step>`, which asks its questions one at a time). The screens use [gum](https://github.com/charmbracelet/gum) (it offers to install it from Arch's repos), else whiptail, else plain questions (`--plain`). Passwords never go on a command line or into a log; for the run only they sit in a private answers file (mode 600) that `setup.sh` reads, deleted when it ends. The other answers are saved in `~/.config/wapa-box/answers.conf` and offered next time (`--answers FILE` starts from another file). It doesn't fetch updates: run `./setup.sh source` first for that.

| Step | What happens |
| --- | --- |
| 1. Get wapa-box | Pulls any updates from GitHub and shows what changed. Run from a pipe, it clones the repository to `~/wapa-box` and lets you pick a branch. If git can't read the repository, it signs in through the GitHub CLI or a pasted token (used for that run only). |
| 2. Install | Asks for the port, how to handle requests (Jellyseerr on this machine, one you already run, or none), whether to install Shoko, and how to handle downloads (Transmission on this machine, one you already run, or none; the download folder; and who may use the Downloads page). Then the optional extras, each no unless you say yes: Samba shares, and a Minecraft server (with the question whether you agree to Mojang's EULA). Then it runs `install.sh` with those options. Jellyseerr comes from the AUR; without an AUR helper it offers to add `paru` first (see [Requests](Anime#setting-it-up)). |
| 3. Jellyfin | Runs Jellyfin's first-run setup in the terminal (admin user and password, language, country), or waits while you do it in a browser. Then it signs in as the admin, turns on Jellyfin's legacy authorization as a safety net for browsers that still have an older copy of the app open (wapa-box itself signs in the current way and doesn't need it), and makes the Jellyfin key that lets automatic updates wait while someone is watching. |
| 4. Media folders | Adds Movies, Shows, and Anime libraries from folders you name; it offers `/srv/media/movies`, `/srv/media/shows`, and `/srv/media/anime`, and creates a folder that isn't there yet. At the end it says which of the three are missing when Automation is installed or coming, since Sonarr and Radarr save into them. It gives the `jellyfin` user access to each folder (and `shoko` to the anime folder) with ACLs, including the folders above it. With Transmission on this machine, it offers to add the download folder as a Downloads library, so finished downloads show up. |
| 5. Plugins | A checklist: Shoko, Intro Skipper (finds intros, for the Skip intro button), Open Subtitles (for Find subtitles), and AniList (anime metadata, ticked unless Shoko is there, and the AniList ids that [AniList tracking](Anime#anilist-tracking) needs). It installs the ticked ones, restarts Jellyfin, asks for your OpenSubtitles.com sign-in and saves it in the plugin's settings through Jellyfin's API (Enter skips it), and says what the others still need. With AniList installed, it puts it at the top of the anime library's metadata downloaders (below Shoko, when Shoko's plugin is signed in; see [The anime library's order](Anime#the-anime-librarys-order)) and asks once for the household's AniList client ID. |
| 6. Hardware transcoding | Tests the graphics cards (see [Hardware transcoding](Hardware-transcoding)), offers NVIDIA's driver if the card needs it, and tells Jellyfin to transcode on the card that works. |
| 7. Shoko | Waits for Shoko Server, then sets it up through its API: asks for a Shoko user and your AniDB sign-in, starts Shoko, gives it your anime folder, and signs Jellyfin's Shoko plugin in to it. Then it turns the plugin on for the anime library: Shoko at the top of the library's metadata downloaders, the library's folder matched to Shoko's, and a scan (see [The anime library's order](Anime#the-anime-librarys-order)). While Shoko's setup isn't done, it asks first whether to do it now; say no to leave it for `./setup.sh shoko` later. If Shoko's API refuses, it falls back to walking you through Shoko's web page. |
| 8. Jellyseerr | If requests are on (and Jellyseerr runs on this machine), sets it up through its API: signs in as the Jellyfin admin (which connects it to Jellyfin and makes that admin Jellyseerr's), turns every library on, keeps Jellyfin Sign-In on, and finishes its setup. It asks only for an email for your Jellyseerr account (optional; nothing is sent). The Automation step adds Radarr and Sonarr to it. If that fails, or Jellyseerr runs elsewhere, it walks you through Jellyseerr's own page instead. |
| 9. Automation | Optional, and skipped unless you say yes: installs Sonarr, Radarr, and Prowlarr (and Recyclarr, if you like) and connects them to each other, to Transmission, and to Jellyseerr, so new episodes and requested films download by themselves (see [Automation](Automation)). |
| 10. Headless | Sets the server up to run with no screen or keyboard, and offers wapa-box's own firewall (see [Running headless](Running-headless)). |
| 11. TV screen | Optional, and off unless you say yes: shows wapa-box full-screen on a TV or monitor connected to the server, from boot (see [TV screen](TV-screen)). |
| 12. Sign-in security | Explains two-factor sign-in and QR login, turns on Jellyfin's Quick Connect if it's off (QR login needs it), turns off Jellyfin's auto-discovery and remote access, warns if the DLNA plugin is installed, and closes Jellyfin's own port 8096 to the network, so no sign-in can skip the two-factor check. Each is a question whose answer offered is yes; other Jellyfin apps (and a Jellyseerr on another machine) stop working with the port closed, so you can keep it open, and running the step again opens it (see [Sign-in security](Sign-in-security)). |
| 13. HTTPS | Optional, and off unless you say yes: gets a Let's Encrypt certificate for your domain through Cloudflare's DNS, renewed automatically, and switches wapa-box to HTTPS (see [HTTPS and away from home](HTTPS-and-away-from-home)). It opens nothing to the internet. |
| 14. Check | Looks for problems and offers to fix each one, then looks again and says Fixed only when the problem is gone: a service that's switched on but not running (it shows the service's last log lines and offers a restart), nginx rejecting its configuration, wapa-box not answering or not reaching Jellyfin, password sign-in that could skip the two-factor check (through wapa-box, or on Jellyfin's own port 8096 while accounts have two-factor on), password sign-in reaching Jellyfin without the two-factor check, the sign-in service not answering, Downloads answering without a sign-in, library folders Jellyfin can't read, a GPU that works but Jellyfin doesn't use (or the other way round), a data drive that would stop the boot when it's missing, a download folder Transmission can't write to, and less than 10 GB free where downloads go. |
| 15. Status | Checks the services and lists the addresses. |

Each step checks what's already done, so run it again any time, for example after an update. `./setup.sh plugins` runs just one step (the steps are `source install jellyfin libraries plugins gpu shoko seerr arr headless kiosk security https check status`), and `./setup.sh check` is the one to run when something seems wrong. Three run only when named: `./setup.sh unlock NAME`; `./setup.sh anime`, which sets the anime library's metadata order on an install that's already set up (see [The anime library's order](Anime#the-anime-librarys-order)); and `./setup.sh vpn` for the optional [VPN for downloads](Downloads#vpn-for-downloads), whose questions all default to no. Questions that need a port, an address, or a folder ask again until the answer fits. `WAPA_BRANCH`, `WAPA_DIR`, `WAPA_REPO`, and `WAPA_URL` change where it gets wapa-box from.

Everything the wizard shows also goes to `~/.cache/wapa-box/setup.log` (passwords never appear in it), and when something fails it says where that log is.

Shoko's first-run setup and the plugins' sign-ins happen in a browser, because they need you to sign in to AniDB and OpenSubtitles. The wizard tells you what to click and waits.

## Installer only

`install.sh` does the install step on its own, without questions:

```
git clone https://github.com/meryl-beep/wapa-box.git
cd wapa-box
sudo ./install.sh
```

The script:

1. Installs `jellyfin-server`, `jellyfin-web`, `nginx`, `jq`, `python` (for the sign-in service), and `pacman-contrib` with `fakeroot` (for the update check) from the official repos, if they aren't installed yet. Arch doesn't support partial upgrades, so this step runs `pacman -Syu`.
2. Copies `web/` to `/usr/share/webapps/wapa-box`.
3. Writes the nginx site to `/etc/nginx/conf.d/wapa-box.conf`, serving on port 8080. Arch's stock `nginx.conf` doesn't read `conf.d`, so the script adds `include /etc/nginx/conf.d/*.conf;` to its `http { }` block and keeps a backup at `/etc/nginx/nginx.conf.wapa-box.bak`.
4. Installs the daily update check and the service behind the System updates page (see [Updates](Updates)).
5. Installs the sign-in service, which runs as its own `wapa-auth` user (see [Sign-in security](Sign-in-security)).
6. Enables and starts `jellyfin.service`, `nginx.service`, `wapa-box-updates.timer`, `wapa-box-trigger.socket`, `wapa-box-access.socket`, and `wapa-box-auth.service`.

Everything it prints also goes to `/var/log/wapa-box/install.log`.

Run it with sudo from your own user (it hands itself to sudo if you forget). The options that add packages from the AUR (`--with-seerr`, `--with-arr`, `--with-recyclarr`) build them as you, since the AUR can't build as root. They use `paru` or `yay`; with neither installed, the script first installs `base-devel` and `git` from the repos and builds `paru-bin` from the AUR with `makepkg`, then carries on with `paru`.

Then:

1. Open `http://<host>:8096` and finish the Jellyfin setup wizard. Create an admin user, then add libraries (Movies, Shows) that point at your media folders.
2. Let Jellyfin read those folders. The service runs as the `jellyfin` user:
   ```
   sudo setfacl -R -m u:jellyfin:rX -m d:u:jellyfin:rX /path/to/media
   ```
   If the media is under your home folder, Jellyfin also needs to pass through it: `sudo setfacl -m u:jellyfin:x /home/<you>`.
3. Run `./setup.sh jellyfin`, which makes the Jellyfin key that lets automatic updates wait while someone is watching. It also turns on Jellyfin's legacy authorization (Jellyfin 10.11 and newer, Jellyfin 12 included, switch it off on a new install), only as a safety net for older copies of the app: wapa-box signs in with `Authorization: MediaBrowser ...` and `ApiKey=`, which work either way.
4. Open `http://<host>:8080` and sign in with a Jellyfin user.

| Task | Command |
| --- | --- |
| Update to the latest wapa-box | `sudo ./install.sh --update` (runs `git pull`, then reinstalls) |
| Serve on another port | `sudo PORT=8090 ./install.sh` |
| Add requests with Jellyseerr | `sudo ./install.sh --with-seerr`, or `sudo SEERR_URL=http://host:5055 ./install.sh` (see [Requests](Requests)) |
| Add anime metadata with Shoko | `sudo ./install.sh --with-shoko` (see [Anime metadata](Anime#anime-metadata-shoko)) |
| Add the Downloads page | `sudo ./install.sh --with-transmission`, or `sudo TR_URL=http://host:9091 ./install.sh` (see [Downloads](Downloads)) |
| Optional: downloads through Proton VPN | Server tools → VPN, or `sudo ./setup.sh vpn` (then `--with-vpn` and `--without-vpn` turn it on and off; see [VPN for downloads](Downloads#vpn-for-downloads)) |
| Add Sonarr, Radarr, and Prowlarr | `sudo ./install.sh --with-arr` (`--with-recyclarr` adds Recyclarr), then `./setup.sh arr` (see [Automation](Automation)) |
| Add the Games page (old consoles in the browser) | `sudo ./install.sh --with-games` (`--without-games` takes EmulatorJS away again; see [Games](Games)) |
| Run a Minecraft server for friends | `sudo ./install.sh --with-minecraft --accept-minecraft-eula` (`--without-minecraft` stops it, and the world stays; see [Minecraft server](Minecraft-server)) |
| Show wapa-box on a connected TV from boot | `sudo ./install.sh --with-kiosk` (`--without-kiosk` turns it off; see [TV screen](TV-screen)) |
| Remove wapa-box (Jellyfin stays) | `sudo ./install.sh --uninstall` (two-factor secrets stay in `/var/lib/wapa-box-auth`) |
| Explain sign-in security, or close or open Jellyfin's own port | `./setup.sh security` |
| Turn HTTPS on, or get a new certificate | `./setup.sh https` (see [HTTPS and away from home](HTTPS-and-away-from-home)) |
| Turn wapa-box's firewall on or off | `sudo FIREWALL=on ./install.sh` (`FIREWALL=off` takes it away), or `./setup.sh headless` |
| Switch two-factor off for an account whose phone and recovery codes are gone | `./setup.sh unlock NAME` |
| Remove Jellyfin too | `sudo pacman -Rns jellyfin-server jellyfin-web` (its data stays in `/var/lib/jellyfin`) |
| Look for problems and fix them | `./setup.sh check` |
| Check the services | `systemctl status jellyfin nginx` and `journalctl -u jellyfin -e` |

The port, the Jellyseerr address, and the firewall and HTTPS settings are saved in `/etc/wapa-box.conf`, so later runs and `--update` keep them.

Plain Arch has no firewall. `FIREWALL=on` gives wapa-box its own (see [Running headless](Running-headless)); if you run ufw or firewalld instead, open the port, for example `sudo ufw allow 8080/tcp`.

