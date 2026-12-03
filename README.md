# wapa-box

A custom front end for Jellyfin, styled after the red-and-black terminals of Signalis: near-black panels, one signal red, bone-white monospace and pixel type, scanlines, dithered duotone artwork, and a heart-monitor status line. Jellyfin does the serving, transcoding, and library work. wapa-box replaces the UI, with typo-tolerant live search, requests through Jellyseerr (so a search can start a download), a Downloads page for Transmission with Nyaa search for anime, AniList tracking, two-factor sign-in, HTTPS for use away from home, a System page with updates (including automatic wapa-box updates), a theme editor (purple included), and a player with subtitles, audio tracks, skip intro, and autoplay.

New computer? [Install from a USB stick](#install-from-a-usb-stick-the-easy-way): Arch and wapa-box together, all on screen.

Optional extras, off until you turn them on: [Games](#games) in the browser and on the TV, [Samba shares](#shares-and-backups-server-tools), the [TV screen](#tv-screen-kiosk), and the [VPN for downloads](#vpn-for-downloads) (Transmission through Proton VPN).

## Install from a USB stick (the easy way)

For a computer that becomes a wapa-box and nothing else, like a Lenovo Legion Go by the TV. The USB installer puts Arch Linux and wapa-box on it in one go, full screen, by touch, a controller or a keyboard, with no terminal anywhere. **It erases the computer's whole disk, Windows included.** For a server that already runs Arch, use the [guided setup](#guided-setup) below instead.

**1. Get the image.** On GitHub: **Actions** → **USB installer image** → the newest green run → **wapa-box-iso** at the bottom. Unzip it: inside are `wapa-box-<date>-x86_64.iso` and its checksum. (Building it yourself on Arch: `sudo iso/build.sh`.)

**2. Write it to a USB stick** (8 GB or more; everything on the stick is erased): with [balenaEtcher](https://etcher.balena.io/) (Flash from file → the .iso → the stick), or with [Rufus](https://rufus.ie/), picking **DD image mode** when it asks.

**3. Start the computer from the stick.** Secure Boot has to be off (the image isn't signed). On the Legion Go: with it off, hold **Volume Up** and press **Power** to get Lenovo's menu; in **BIOS Setup** → Security, set **Secure Boot** to Disabled and save; then the same buttons again → **Boot Menu** → the USB stick. A USB-C hub lets the stick and a charger in at once. Other computers: F12, F11, Esc or F8 at power-on usually opens the boot menu.

**4. Answer the installer's screens** (about five minutes):

| Screen | What it asks |
|---|---|
| Internet | Your Wi-Fi and its password (skipped with a network cable). |
| Where to install | The disk, with what's on it; hold A (or the button) for 3 seconds, or type `erase`, to confirm. |
| You | Your name for signing in, the server's name, the time zone, and **one strong password** (12 characters or more) used for everything: wapa-box, Jellyfin, Jellyseerr, Shoko and the Downloads page. A second password just for the Linux login is optional. |
| What it's for | Requests, Downloads and Anime (on), Games and Minecraft (off; Minecraft asks you to accept Mojang's EULA). |
| Accounts for the extras | AniDB (for Anime), OpenSubtitles, and Proton VPN's file for downloads (copy it onto any USB stick and press **Look on USB sticks**). Each one can stay empty. |
| Away from home | **Only at home**, or **At home and away**: then your domain on Cloudflare and a Cloudflare token, with the steps on screen (a free account, a domain for about $10 a year, a token from the "Edit zone DNS" template). wapa-box checks the token with Cloudflare before going on. |

Then it installs (about ten minutes), and says to take the stick out and restart.

**5. First start.** wapa-box sets itself up on the screen with your answers (about twenty minutes, on the internet): Jellyfin and its libraries, the extras you picked, the firewall, the TV screen, and with **away from home** the HTTPS certificate and the address at Cloudflare, kept pointing at your home. If a part fails, the screen shows which, and **Try again** runs it once more. At the end it shows wapa-box's address at home, and for away from home the one step left for you, on your router, with this server's own address: reserve that address, forward TCP ports 443 and 80 to it, put your internet provider's box in bridge or IP passthrough mode if there are two boxes, and switch on NAT loopback if the address opens away from home but not at home. **Start wapa-box** restarts into the TV screen.

After that, wapa-box is on the TV (and on the Legion's own screen when no TV is plugged in), and on every phone and computer at home at `http://<server's name>.local:8080` (or your HTTPS address). Wi-Fi can be changed later in **Server tools → Network**, Bluetooth pads and remotes in **Server tools → Bluetooth**, and people get their accounts in **Settings → Accounts**.

## Install on Arch Linux

### Guided setup

`setup.sh` walks you through everything in the terminal: it gets wapa-box from GitHub (or updates it), installs it, and sets up Jellyfin, your media folders, plugins, Shoko, Jellyseerr, the optional automation apps, and HTTPS. Run it as your normal user; it asks for sudo when it needs it. A fresh Arch install may not have sudo yet: as root, `pacman -S sudo`, add your user to the `wheel` group (`usermod -aG wheel <you>`), allow that group with `EDITOR=nano visudo` (remove the `#` before `%wheel ALL=(ALL:ALL) ALL`), and log in again. The repository is private, so sign in to GitHub once with the GitHub CLI:

```
sudo pacman -Syu --needed git github-cli
gh auth login
gh repo clone meryl-beep/wapa-box ~/wapa-box
~/wapa-box/setup.sh
```

On a server with no screen there's no keyring, so `gh` keeps its token in plain text in your home folder (`~/.config/gh/hosts.yml`, readable by you and root only). `gh auth logout` removes it, but then the server can't fetch updates from the private repository.

`setup.sh` asks for sudo once, at the start: the password is your own Linux account's (the one you log in to the server with), not GitHub's or Jellyfin's. It keeps sudo fresh until it ends.

**Or all the questions first: `~/wapa-box/setup-tui.sh`** (new, being tried out). It shows checkboxes for what to install (Requests, Downloads, VPN for downloads when Downloads is ticked (unticked at first), Automation, Shoko, Games, Minecraft, Headless, TV screen, Lock down, Firewall, HTTPS, Dynamic DNS; Minecraft starts unticked, and ticking it asks whether you agree to Mojang's EULA), then fields for the Jellyfin admin, the library and download folders, the port, the domain and Cloudflare token, the Shoko user and AniDB sign-in, OpenSubtitles, and, with the VPN ticked, the path of Proton's WireGuard file, each checked as it's typed. A summary with the passwords hidden comes next; Install asks for sudo once, and then it runs by itself: `install.sh` with those options, then `setup.sh`'s steps with your answers, each with its own log in `~/.cache/wapa-box/setup-tui/`. Leave a new password empty to have a strong one made (shown once, at the end). If a step fails it stops there, shows the end of that step's log, and says how to run just that step again (`./setup.sh <step>`, which asks its questions one at a time). The screens use [gum](https://github.com/charmbracelet/gum) (it offers to install it from Arch's repos), else whiptail, else plain questions (`--plain`). Passwords never go on a command line or into a log; for the run only they sit in a private answers file (mode 600) that `setup.sh` reads, deleted when it ends. The other answers are saved in `~/.config/wapa-box/answers.conf` and offered next time (`--answers FILE` starts from another file). It doesn't fetch updates: run `./setup.sh source` first for that.

| Step | What happens |
| --- | --- |
| 1. Get wapa-box | Pulls any updates from GitHub and shows what changed. Run from a pipe, it clones the repository to `~/wapa-box` and lets you pick a branch. If git can't read the repository, it signs in through the GitHub CLI or a pasted token (used for that run only). |
| 2. Install | Asks for the port, how to handle requests (Jellyseerr on this machine, one you already run, or none), whether to install Shoko, and how to handle downloads (Transmission on this machine, one you already run, or none; the download folder; and who may use the Downloads page). Then the optional extras, each no unless you say yes: Samba shares, and a Minecraft server (with the question whether you agree to Mojang's EULA). Then it runs `install.sh` with those options. Jellyseerr comes from the AUR; without an AUR helper it offers to add `paru` first (see [Requests](#setting-it-up)). |
| 3. Jellyfin | Runs Jellyfin's first-run setup in the terminal (admin user and password, language, country), or waits while you do it in a browser. Then it signs in as the admin, turns on Jellyfin's legacy authorization as a safety net for browsers that still have an older copy of the app open (wapa-box itself signs in the current way and doesn't need it), and makes the Jellyfin key that lets automatic updates wait while someone is watching. |
| 4. Media folders | Adds Movies, Shows, and Anime libraries from folders you name; it offers `/srv/media/movies`, `/srv/media/shows`, and `/srv/media/anime`, and creates a folder that isn't there yet. At the end it says which of the three are missing when Automation is installed or coming, since Sonarr and Radarr save into them. It gives the `jellyfin` user access to each folder (and `shoko` to the anime folder) with ACLs, including the folders above it. With Transmission on this machine, it offers to add the download folder as a Downloads library, so finished downloads show up. |
| 5. Plugins | A checklist: Shoko, Intro Skipper (finds intros, for the Skip intro button), Open Subtitles (for Find subtitles), and AniList (anime metadata, ticked unless Shoko is there, and the AniList ids that [AniList tracking](#anilist-tracking) needs). It installs the ticked ones, restarts Jellyfin, asks for your OpenSubtitles.com sign-in and saves it in the plugin's settings through Jellyfin's API (Enter skips it), and says what the others still need. With AniList installed, it puts it at the top of the anime library's metadata downloaders (below Shoko, when Shoko's plugin is signed in; see [The anime library's order](#the-anime-librarys-order)) and asks once for the household's AniList client ID. |
| 6. Hardware transcoding | Tests the graphics cards (see [Hardware transcoding](#hardware-transcoding)), offers NVIDIA's driver if the card needs it, and tells Jellyfin to transcode on the card that works. |
| 7. Shoko | Waits for Shoko Server, then sets it up through its API: asks for a Shoko user and your AniDB sign-in, starts Shoko, gives it your anime folder, and signs Jellyfin's Shoko plugin in to it. Then it turns the plugin on for the anime library: Shoko at the top of the library's metadata downloaders, the library's folder matched to Shoko's, and a scan (see [The anime library's order](#the-anime-librarys-order)). While Shoko's setup isn't done, it asks first whether to do it now; say no to leave it for `./setup.sh shoko` later. If Shoko's API refuses, it falls back to walking you through Shoko's web page. |
| 8. Jellyseerr | If requests are on (and Jellyseerr runs on this machine), sets it up through its API: signs in as the Jellyfin admin (which connects it to Jellyfin and makes that admin Jellyseerr's), turns every library on, keeps Jellyfin Sign-In on, and finishes its setup. It asks only for an email for your Jellyseerr account (optional; nothing is sent). The Automation step adds Radarr and Sonarr to it. If that fails, or Jellyseerr runs elsewhere, it walks you through Jellyseerr's own page instead. |
| 9. Automation | Optional, and skipped unless you say yes: installs Sonarr, Radarr, and Prowlarr (and Recyclarr, if you like) and connects them to each other, to Transmission, and to Jellyseerr, so new episodes and requested films download by themselves (see [Automation](#automation-sonarr-radarr-prowlarr)). |
| 10. Headless | Sets the server up to run with no screen or keyboard, and offers wapa-box's own firewall (see [Running headless](#running-headless)). |
| 11. TV screen | Optional, and off unless you say yes: shows wapa-box full-screen on a TV or monitor connected to the server, from boot (see [TV screen](#tv-screen-kiosk)). |
| 12. Sign-in security | Explains two-factor sign-in and QR login, turns on Jellyfin's Quick Connect if it's off (QR login needs it), turns off Jellyfin's auto-discovery and remote access, warns if the DLNA plugin is installed, and closes Jellyfin's own port 8096 to the network, so no sign-in can skip the two-factor check. Each is a question whose answer offered is yes; other Jellyfin apps (and a Jellyseerr on another machine) stop working with the port closed, so you can keep it open, and running the step again opens it (see [Sign-in security](#sign-in-security)). |
| 13. HTTPS | Optional, and off unless you say yes: gets a Let's Encrypt certificate for your domain through Cloudflare's DNS, renewed automatically, and switches wapa-box to HTTPS (see [HTTPS and away from home](#https-and-away-from-home)). It opens nothing to the internet. |
| 14. Check | Looks for problems and offers to fix each one, then looks again and says Fixed only when the problem is gone: a service that's switched on but not running (it shows the service's last log lines and offers a restart), nginx rejecting its configuration, wapa-box not answering or not reaching Jellyfin, password sign-in that could skip the two-factor check (through wapa-box, or on Jellyfin's own port 8096 while accounts have two-factor on), password sign-in reaching Jellyfin without the two-factor check, the sign-in service not answering, Downloads answering without a sign-in, library folders Jellyfin can't read, a GPU that works but Jellyfin doesn't use (or the other way round), a data drive that would stop the boot when it's missing, a download folder Transmission can't write to, and less than 10 GB free where downloads go. |
| 15. Status | Checks the services and lists the addresses. |

Each step checks what's already done, so run it again any time, for example after an update. `./setup.sh plugins` runs just one step (the steps are `source install jellyfin libraries plugins gpu shoko seerr arr headless kiosk security https check status`), and `./setup.sh check` is the one to run when something seems wrong. Three run only when named: `./setup.sh unlock NAME`; `./setup.sh anime`, which sets the anime library's metadata order on an install that's already set up (see [The anime library's order](#the-anime-librarys-order)); and `./setup.sh vpn` for the optional [VPN for downloads](#vpn-for-downloads), whose questions all default to no. Questions that need a port, an address, or a folder ask again until the answer fits. `WAPA_BRANCH`, `WAPA_DIR`, `WAPA_REPO`, and `WAPA_URL` change where it gets wapa-box from.

Everything the wizard shows also goes to `~/.cache/wapa-box/setup.log` (passwords never appear in it), and when something fails it says where that log is.

Shoko's first-run setup and the plugins' sign-ins happen in a browser, because they need you to sign in to AniDB and OpenSubtitles. The wizard tells you what to click and waits.

### Installer only

`install.sh` does the install step on its own, without questions:

```
git clone https://github.com/meryl-beep/wapa-box.git
cd wapabox
sudo ./install.sh
```

The script:

1. Installs `jellyfin-server`, `jellyfin-web`, `nginx`, `jq`, `python` (for the sign-in service), and `pacman-contrib` with `fakeroot` (for the update check) from the official repos, if they aren't installed yet. Arch doesn't support partial upgrades, so this step runs `pacman -Syu`.
2. Copies `web/` to `/usr/share/webapps/wapa-box`.
3. Writes the nginx site to `/etc/nginx/conf.d/wapa-box.conf`, serving on port 8080. Arch's stock `nginx.conf` doesn't read `conf.d`, so the script adds `include /etc/nginx/conf.d/*.conf;` to its `http { }` block and keeps a backup at `/etc/nginx/nginx.conf.wapa-box.bak`.
4. Installs the daily update check and the service behind the System updates page (see [Updates](#updates)).
5. Installs the sign-in service, which runs as its own `wapa-auth` user (see [Sign-in security](#sign-in-security)).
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
| Add requests with Jellyseerr | `sudo ./install.sh --with-seerr`, or `sudo SEERR_URL=http://host:5055 ./install.sh` (see [Requests](#requests)) |
| Add anime metadata with Shoko | `sudo ./install.sh --with-shoko` (see [Anime metadata](#anime-metadata-shoko)) |
| Add the Downloads page | `sudo ./install.sh --with-transmission`, or `sudo TR_URL=http://host:9091 ./install.sh` (see [Downloads](#downloads)) |
| Optional: downloads through Proton VPN | Server tools → VPN, or `sudo ./setup.sh vpn` (then `--with-vpn` and `--without-vpn` turn it on and off; see [VPN for downloads](#vpn-for-downloads)) |
| Add Sonarr, Radarr, and Prowlarr | `sudo ./install.sh --with-arr` (`--with-recyclarr` adds Recyclarr), then `./setup.sh arr` (see [Automation](#automation-sonarr-radarr-prowlarr)) |
| Add the Games page (old consoles in the browser) | `sudo ./install.sh --with-games` (`--without-games` takes EmulatorJS away again; see [Games](#games)) |
| Run a Minecraft server for friends | `sudo ./install.sh --with-minecraft --accept-minecraft-eula` (`--without-minecraft` stops it, and the world stays; see [Minecraft server](#minecraft-server)) |
| Show wapa-box on a connected TV from boot | `sudo ./install.sh --with-kiosk` (`--without-kiosk` turns it off; see [TV screen](#tv-screen-kiosk)) |
| Remove wapa-box (Jellyfin stays) | `sudo ./install.sh --uninstall` (two-factor secrets stay in `/var/lib/wapa-box-auth`) |
| Explain sign-in security, or close or open Jellyfin's own port | `./setup.sh security` |
| Turn HTTPS on, or get a new certificate | `./setup.sh https` (see [HTTPS and away from home](#https-and-away-from-home)) |
| Turn wapa-box's firewall on or off | `sudo FIREWALL=on ./install.sh` (`FIREWALL=off` takes it away), or `./setup.sh headless` |
| Switch two-factor off for an account whose phone and recovery codes are gone | `./setup.sh unlock NAME` |
| Remove Jellyfin too | `sudo pacman -Rns jellyfin-server jellyfin-web` (its data stays in `/var/lib/jellyfin`) |
| Look for problems and fix them | `./setup.sh check` |
| Check the services | `systemctl status jellyfin nginx` and `journalctl -u jellyfin -e` |

The port, the Jellyseerr address, and the firewall and HTTPS settings are saved in `/etc/wapa-box.conf`, so later runs and `--update` keep them.

Plain Arch has no firewall. `FIREWALL=on` gives wapa-box its own (see [Running headless](#running-headless)); if you run ufw or firewalld instead, open the port, for example `sudo ufw allow 8080/tcp`.

## Search

Type in the search box (or press `/` to jump to it) and results update as you type. Search is built for the way people actually type:

- **Typos:** "intersteller" finds Interstellar, "shawshnk" finds The Shawshank Redemption.
- **Half-typed words:** "blade run" finds Blade Runner.
- **Acronyms and joined words:** "lotr" finds The Lord of the Rings, "spiderman" finds Spider-Man.
- **Any word order, articles optional:** "rings lord" still finds it.

Matches are ranked (exact title, then start of title, then whole words, then close spellings), the matched letters are underlined, and a strong hit is shown large at the top. Movies and shows are matched against a copy of the library index that wapa-box keeps for ten minutes. Episodes and people come from Jellyfin's own search and are ranked the same way.

Filters can go anywhere in the query, alone or with text:

| Filter | Meaning |
| --- | --- |
| `year:1999`, `year:1990-1999`, `year:90s`, `year:>2010` | Release year or range |
| `genre:horror`, `genre:"science fiction"`, `genre:horror,thriller` | Genre (comma means either) |
| `type:movie`, `type:show`, `type:episode`, `type:person` | Only one kind of result |
| `is:unwatched`, `is:watched`, `is:fav`, `is:resume` | Watch state |
| `rating:7` | Community rating of 7 or more |

The chips on the results page add and remove these filters for you. With an empty search box, the page shows your recent searches, your library's genres, and these filters as examples to tap.

## Requests

wapa-box works with [Jellyseerr](https://docs.jellyseerr.dev/), the Jellyfin edition of Overseerr. The two projects have merged as Seerr, which works the same way; its Arch package is now `seerr` (the old `jellyseerr` package is gone from the AUR). Jellyseerr connects to Radarr and Sonarr. When you request a title, it hands it to them, and they search for it and download it. Overseerr itself only works with Plex, so for Jellyfin use Jellyseerr.

In wapa-box:

- **Search** gets a "Not in your library" section with matching titles from TMDB, marked Requested, Processing, or Partly available when they already are. Pick one to request it; for shows, choose the seasons. If your Jellyseerr account auto-approves, the search in Radarr or Sonarr starts straight away; otherwise the request waits for an admin.
- **Requests** (in the menu) lists requests with their state. Admins and request managers can approve, decline, or retry failed ones; others can cancel their own pending requests.
- **Show pages** get a "Request 2 more seasons" button when Jellyseerr knows the show (by its TMDB id) and some seasons are neither in the library nor requested. It opens the same request dialog, with the seasons you have ticked off.
- **Requests** has its own search box, on both tabs: type a title and results from Jellyseerr appear as you type, including titles that aren't in your library, ready to tap and request. The search stays in the address, so Back returns to it.
- **Requests → Discover** shows Trending, Anime, and Coming soon rows from Jellyseerr; pick any title to request it. Titles you already have, or have requested, are marked.
- **Settings → Requests** shows the link and lets you unlink or open Jellyseerr.

Each browser signs in to Jellyseerr with the user's own account, so Jellyseerr's permissions, auto-approval, and quotas apply as usual. Signing in to wapa-box signs in to Jellyseerr with the same Jellyfin username and password, and signing out signs out of both. If that sign-in didn't happen (for example, you were already signed in before Jellyseerr was added), the Requests page asks for the password once. Local Jellyseerr accounts sign in with their email.

### Setting it up

**Install Jellyseerr on this machine:**

```
sudo ./install.sh --with-seerr
```

This builds the `seerr` package (Jellyseerr's AUR package since the projects merged) from the AUR with your AUR helper (`paru` or `yay`, run as you, not root; with neither, the script adds `paru` first), starts `seerr.service` (it runs as the `seerr` user, with its settings in `/var/lib/seerr`), and points wapa-box at it. Building takes several minutes. Then open `http://<host>:5055`, choose Jellyfin, sign in with your Jellyfin admin (server `http://127.0.0.1:8096`), and connect Radarr and Sonarr. If the AUR package is renamed again, `SEERR_PKG` names the new one: `sudo SEERR_PKG=<name> ./install.sh --with-seerr`.

**Already have the old `jellyseerr` package?** wapa-box keeps using it (`jellyseerr.service`, settings in `/var/lib/jellyseerr`), but it's gone from the AUR, so it gets no more updates; the System updates page says so. To move to `seerr` with your settings:

```
paru -S seerr
sudo systemctl disable --now jellyseerr
sudo cp -a /var/lib/jellyseerr/. /var/lib/seerr/
sudo chown -R seerr:media /var/lib/seerr
sudo systemctl enable --now seerr
sudo pacman -Rns jellyseerr
```

**Or use a Jellyseerr you already run** (on a NAS, in Docker, anywhere wapa-box's server can reach):

```
sudo SEERR_URL=http://192.168.1.20:5055 ./install.sh
```

Point it at Jellyseerr's own port rather than an HTTPS proxy in front of it. `sudo SEERR_URL= ./install.sh` turns requests off again.

Either way, nginx proxies Jellyseerr at `/seerr/` on wapa-box's address. The proxy holds no key or password: Jellyseerr checks every request against the user's own sign-in, the same as on its own port. For Jellyfin sign-in to work, Jellyseerr's "Enable Jellyfin Sign-In" setting must be on, and new users need "Enable New Jellyfin Sign-In" or an import in Jellyseerr's Users page.

## Downloads

The Downloads page controls [Transmission](https://transmissionbt.com), so the household can see what's downloading without learning another app. It shows each download's progress, speed, and time left, and lets you:

- **Add** magnet links or .torrent addresses (several at once, one per line), or .torrent files, through the Add button or by dropping a file on the page.
- **Pause and resume** one download or all of them.
- **Remove** a download, keeping its files by default. Ticking "Also delete the files" frees the space; for a finished download, it also takes it out of the library.
- **Quiet mode:** one button that slows downloads (to 2 MB/s by default) so a film doesn't stutter while something downloads. It's Transmission's alternative speed limit.
- **Quiet hours:** in Limits, quiet mode can switch itself on and off on a schedule, for example 19:00 to 23:30 on weekdays. Transmission runs the schedule itself, so it works with no browser open, and the page shows it next to the totals.
- **Ask for more peers** on a download that's running or waiting (the people icon), and move a waiting download to the front of the queue (the arrow).
- **Limits:** caps for downloading and uploading, quiet mode's two speeds, when to stop sharing a finished download (after it has uploaded a set multiple of its size), how many peers to use per download and overall, and the ways Transmission finds peers: DHT (without a tracker), PEX (peers swapping lists), local peer discovery, and µTP. **Remove all limits** turns off both caps, quiet mode, and quiet mode's schedule in one go.
- **Filter** by Downloading, Done, and Paused. The page refreshes every two seconds while it's open, and stops when you leave it.

When anything is downloading, the home page shows a strip with the count, overall progress, and speed, linked to the page. The menu item appears only when Transmission answers for the signed-in user.

### Nyaa search

For anime, **Search Nyaa** (next to Add on the Downloads page, or **Find on Nyaa** on an anime's title page, with its name filled in) searches [nyaa.si](https://nyaa.si) and sends the release you pick to Transmission. Results show the release group, picture size, episode or batch, size, seeders, and age, and can be narrowed to English subs, raw, other languages, or all anime, and to trusted uploaders only, and sorted by seeders, newest, or size. Only accounts that may add downloads see it, and it needs Transmission set up; with a TV remote, the results take the focus.

Nyaa asks people not to hammer it, and may block addresses that do. So wapa-box only asks when someone presses Search (never as you type, never in the background), through the server rather than from the browser, and the server keeps each answer for 10 minutes (in `/var/cache/wapa-box/nyaa`), so the same search again doesn't ask Nyaa again. Each device can search about 10 times a minute. Only the search words, the kind, and the trusted filter go to Nyaa; nothing about the account or the browser does.

Requests tie in: when Radarr and Sonarr use Transmission as their download client, a title requested from Search shows up on the Downloads page as it downloads.

Apart from Nyaa search and [auto-download](#auto-download), wapa-box doesn't look for torrents itself. Links come from you, from Nyaa search, from the auto-download rules you set, or from Radarr and Sonarr through requests.

### Setting it up

`./setup.sh install` asks about downloads. Without the wizard:

```
sudo ./install.sh --with-transmission                 # Transmission on this machine
sudo DOWNLOAD_DIR=/data/downloads ./install.sh --with-transmission   # save somewhere else
sudo TR_URL=http://192.168.1.20:9091 ./install.sh     # a Transmission you already run
sudo TR_URL=http://192.168.1.20:9091 TR_USER=me TR_PASS=secret ./install.sh   # one with a password
sudo TR_ACCESS=admins ./install.sh                    # accounts with no level of their own get no downloads
sudo TR_URL= ./install.sh                             # turn the Downloads page off
```

With Transmission on this machine, `wapa-box-peers.timer` runs `/usr/lib/wapa-box/ask-for-peers` every 30 minutes: any download that's running with no peers or no speed asks its trackers for more. It runs on the server, so it works with no browser open. Trackers set how often they may be asked, usually about every 30 minutes, so it doesn't ask more often. To turn it off: `sudo systemctl disable --now wapa-box-peers.timer`.

`--with-transmission` installs `transmission-cli`, starts its service, `transmission-daemon.service` (`transmission.service` in older packages; it runs as the `transmission` user), and saves downloads to `/srv/downloads` unless you set `DOWNLOAD_DIR`. Half-finished files sit in its hidden `.incomplete` folder, which Jellyfin skips. The script gives `jellyfin` read access to the folder and you (the user who ran sudo) full access, so you can tidy it up. To watch finished downloads, add the folder as a Jellyfin library (`setup.sh` offers this), or let Radarr and Sonarr move them into your Movies and Shows folders. For that, add Transmission in Radarr and Sonarr under Settings → Download Clients (host `127.0.0.1`, port `9091`); `./setup.sh arr` does this for you.

### Who can use it

Transmission has no user accounts, and its remote control can change any of its settings. So it only listens on `127.0.0.1`, and the only way in from the network is through nginx, which asks for each request what that account may do (see [Accounts](#accounts)). Each account has one of three levels:

| Level | What the account can do |
| --- | --- |
| No downloads | Nothing; the Downloads page isn't in its menu. |
| Watch only | See what's downloading. It reaches Transmission through two addresses where nginx itself writes the question (the list, and quiet mode's state), so nothing the browser sends can change anything. |
| Add and manage | Everything on the Downloads page. |

Jellyfin admins always manage. `TR_ACCESS` (or the wizard's question) only sets the level for accounts that have none of their own: `users` gives manage, `admins` gives none.

Because Transmission now listens only on this machine, its own web interface on port 9091 can't be opened from other computers. Use the Downloads page instead, or an SSH tunnel for Transmission's full settings. A Transmission elsewhere (`TR_URL`) keeps its own settings; when it has a password, the password goes into nginx's site file and `/etc/wapa-box-transmission.auth`, both readable only by root.

wapa-box talks to Transmission with its original RPC protocol, which Transmission 2.x to 4.x all accept. Transmission 4.1 added a newer protocol and plans to drop the original one in a later major version, so a future Transmission 5 may need an update here.

### VPN for downloads

Optional, and off unless an admin turns it on. With it, Transmission's traffic, and only Transmission's, goes through [Proton VPN](https://protonvpn.com) over WireGuard, with a port forwarded through NAT-PMP so peers can still reach it. Jellyfin, wapa-box and everything else keep the home connection. When the tunnel is down, downloads pause rather than go out on the home connection. It needs a paid Proton VPN plan (P2P servers and port forwarding) and a Transmission on this server (`--with-transmission`). With it off, nothing of it is installed and Transmission runs exactly as before.

**Turning it on:**

1. On [account.protonvpn.com](https://account.protonvpn.com), open **Downloads**, then **WireGuard configuration**. Give it a name (wapa-box), pick **GNU/Linux**, switch **NAT-PMP (Port Forwarding)** on, pick a server with the **P2P** icon (two arrows), then **Create** and **Download** the `.conf` file.
2. In wapa-box, open **Server tools → VPN** (`#/tools?vpn`; admins with two-factor on, at home only), press **Pick the config file and set it up**, and pick that file. Or, in a terminal on the server, in the wapa-box folder: `sudo ./setup.sh vpn` (it asks for the file's path, or lets you paste the file, hidden as you paste; `./setup.sh vpn ~/wapa-box.conf` names it straight away).
3. The file is checked, and kept on the server where only root can read it (`/etc/wapa-box/vpn/proton.conf`, mode 0600). It's never shown again, and the private key is never logged. A file without port forwarding, for a free server, or with wg-quick's own settings (`PostUp` and the like) is refused, with what's wrong. Then `install.sh --with-vpn` runs as a background action: it installs `wireguard-tools` (Arch updates the whole system along with it) and moves Transmission into the tunnel.
4. A minute later, the System page's **VPN for downloads** box and Server tools → VPN show the exit country, the forwarded port, and the last handshake. Delete your own copy of the `.conf` file: it holds the private key.

In the same tab, the switch turns it off (Transmission goes back to the home connection as it was, and the config stays, so the switch turns it on again), **Replace the config** takes a new file from Proton, and **Remove the config** turns it off and deletes the file, after asking. The choice is saved as `WITH_VPN` in `/etc/wapa-box.conf`, so reruns and updates keep it. Without the page: `sudo ./install.sh --with-vpn` (with the config saved) and `sudo ./install.sh --without-vpn`.

The Downloads page says nothing about it while it's off or working, and **Paused: the VPN is down** while the tunnel is down. Admins also see where it goes out and its port there. `./setup.sh check` checks it while it's on.

**How it works.** Transmission runs in a network namespace of its own, `wapa-vpn`, which holds only its loopback and the WireGuard interface, `wapa-wg` (made outside, then moved in, so its encrypted packets leave through the server's normal connection). That interface is its only way out: with no tunnel there is no route, so there is nothing to forget to block. Its name lookups go to Proton's name server through the tunnel, never to the home's. Its remote control stays on `127.0.0.1:9091` for nginx, Sonarr and Radarr through `wapa-box-vpn-rpc.socket`, which hands each connection into the namespace, so the Downloads page still answers while the tunnel is down. `vpn.py`'s watcher (`wapa-box-vpn-watch.service`) renews the forwarded port with Proton's gateway every 45 seconds, sets it as Transmission's peer port, and restarts the tunnel when its handshake is more than 3 minutes old (after three bad rounds, then at most every 5 minutes, doubling to 30 while it stays down). The home router's ports stay closed, and wapa-box's firewall needs nothing new: peers come in through Proton's forwarded port, inside the tunnel.

**Why a namespace and not policy routing.** Policy routing (a firewall mark or Transmission's user sending its packets to another routing table) keeps Transmission in the server's own network, where the normal route is always one rule away: a rule lost on a reboot, a reload of the firewall, an IPv6 route nobody thought of, or a name lookup through the home's resolver is enough to leak. In a namespace the tunnel is the only interface there is, so a broken tunnel stops traffic by construction, and nothing else on the server (Jellyfin, nginx, updates, the firewall) changes at all.

Units: `wapa-box-vpn-netns.service` (the namespace), `wapa-box-vpn.service` (the tunnel), `wapa-box-vpn-rpc.socket` and its service (the remote control), `wapa-box-vpn-watch.service`, and a drop-in for Transmission's service. `--without-vpn` and `--uninstall` remove them all and put Transmission's peer port and port forwarding back as they were.

## Accounts

**Settings → Accounts** (admins only) manages who can use wapa-box without opening Jellyfin's dashboard. The accounts are Jellyfin's, so the same name and password work in every app and browser:

- **Add** an account, **reset** a password, or **remove** an account (its watch history goes with it).
- **Switch off** an account to stop it signing in for a while.
- **Make admin** or remove admin. The last admin can't be removed, switched off, or demoted, and you can't change your own rights.
- **Libraries:** all of them, or only the ones you tick.
- **Downloads:** none, watch only, or add and manage, per account, plus a default for accounts with no setting of their own.

Admins are the only ones who see the System page (server status, updates, restart) and the Accounts page. Requests have their own permissions in Jellyseerr.

The download levels are enforced on the server, not in the page. They live in `/var/lib/wapa-box/permissions.json`. For each request, nginx asks `/usr/lib/wapa-box/access` (started by `wapa-box-access.socket` as a throwaway user with no rights), which asks Jellyfin whose sign-in the request carries and looks that account up. Only admins can change the file, through the same trigger the System page uses, and only to one of the three levels.

## Sign-in security

Accounts are Jellyfin's, and Jellyfin only knows passwords. wapa-box adds two things on top.

**Two-factor sign-in.** After the password, wapa-box asks for a six-digit code from an authenticator app on the person's phone (Aegis, Google Authenticator, a password manager, or any other app that reads the usual QR code). Each person turns it on for their own account in wapa-box's settings: scan the QR code or type the key, then enter one code to prove the app works. Codes change every 30 seconds; the one before and the one after are accepted too, for clocks that are a little off, and a code works only once.

**Recovery codes.** Turning two-factor on shows ten recovery codes, once. Each one signs in a single time in place of a code, for the day the phone is lost or broken. Keep them somewhere that isn't the phone. Switching two-factor off needs a code or a recovery code as well, even on a device that's already signed in, and so does asking for a new key while it's on: a signed-in device left lying around can't take two-factor away or move it to another phone.

**Lost the phone and the recovery codes?** A Jellyfin admin switches two-factor off for that account from wapa-box, and the person signs in with the password and sets it up again. Admins can't do that for their own account; theirs takes a code like anyone's. If the admin is the one locked out and there is no other admin, do it on the server: `./setup.sh unlock NAME` (the account's Jellyfin name). It looks the account up in Jellyfin (with the automatic updates' Jellyfin key, or an admin's Jellyfin password, which Jellyfin checks on its own without a code), asks before changing anything, stops the sign-in service for a few seconds, switches two-factor off for that one account (and forgets its wrong codes), and starts the service again. Underneath it runs `sudo -u wapa-auth python3 /usr/lib/wapa-box/auth --unlock <account id>`, which only works while the service is stopped.

**Admins without two-factor** are warned in Settings → Sign-in security until they turn it on: an admin can change every account, so their password matters most. At home, signing in isn't refused for it.

**From outside the home network** a password alone isn't enough: an account without two-factor is refused ("two-factor required"). An admin can mark a non-admin account **Allow sign-in without two-factor** on the Accounts page (it asks first); such accounts show a "No two-factor" badge, are listed under the accounts, and still get the rate limits. Admin accounts can never be exempt. For someone who will only ever sign in from outside, **Setup link** on the Accounts page makes a one-time link (shown once, valid 48 hours): whoever opens it sets a password, scans the authenticator key, confirms with a code, and gets their recovery codes. A used, expired, or cancelled link says it isn't valid any more. Setup links need the Jellyfin key the wizard makes.

**QR login.** A new device (a TV, a tablet) shows a QR code and a six-digit code on its sign-in screen. Scan it with a phone that's already signed in to wapa-box, or type the code there, approve, and the new device is signed in as you without a password typed on it. This is Jellyfin's Quick Connect, so it must be on in Jellyfin (it is by default; `./setup.sh security` turns it on if not). The QR code holds the address `http://<your wapa-box>/#/link?code=<the code>` and nothing secret: approving needs a device that's already signed in, and that device has already passed the two-factor check.

How it's wired:

- `wapa-box-auth.service` runs `/usr/lib/wapa-box/auth` (`auth/wapa-auth.py`, Python's standard library only) as its own user, `wapa-auth`, with no rights beyond its own folder. nginx passes `/auth/` to it over a socket in `/run/wapa-box-auth` that only nginx's workers can open.
- Signing in with a password goes to `/auth/login`. The service lets Jellyfin check the password, then checks the code itself. If the code is missing or wrong, it signs the session Jellyfin just made out again, so a password alone leaves nothing usable behind.
- **No way around it through wapa-box:** nginx refuses Jellyfin's own password sign-in under `/jf/` (`/Users/AuthenticateByName` and the older `/Users/<id>/Authenticate`, in any letter case) with 403.
- **Only what wapa-box uses:** nginx passes on only the Jellyfin requests wapa-box's pages make (the list is at the top of `nginx.conf`: browsing, playback, subtitles, Quick Connect, the Accounts page and the GPU settings). Anything else under `/jf/`, like Jellyfin's plugins, API keys, logs, server settings or its first-run setup, gets 404, so a part of Jellyfin wapa-box doesn't use, or one a Jellyfin update or plugin adds, stays closed. Jellyfin's own web page (`/jf/web/`) gets 404 and its PIN password reset 403.
- Wrong passwords are counted per name and address together (5 in 5 minutes) and per address (20, whatever the name; an IPv6 network counts as one address). After too many, that address waits a few minutes. They aren't counted per name alone, or anyone who knows a name could keep its owner locked out. Wrong codes come after a right password, and are counted per account wherever they come from: 5 in 5 minutes, shared between signing in and the two-factor settings. So someone who has the password and keeps guessing codes can make the owner wait too; that is the moment to change the password. The counts are also kept in `/var/lib/wapa-box-auth/fails.json` (written at most every 2 seconds, and when the service stops), so restarting the service doesn't give a guesser a fresh start; only a crash can lose the last couple of seconds. Names in it are hashed. If the file is damaged, it is set aside as `fails.json.damaged` and counting starts over; signing in keeps working.
- **Sign-ins stay out of nginx's log:** picture and video addresses carry the account's sign-in (`?ApiKey=`), so nginx keeps no access log for `/jf/`. Jellyfin keeps its own.
- Nothing can show wapa-box inside a frame on another site (nginx sends `X-Frame-Options: DENY`), so the Approve button of QR login can't be hidden under something else to click.
- The secrets live in `/var/lib/wapa-box-auth/auth.json`, readable only by `wapa-auth`: each account's authenticator key, and its recovery codes as hashes. The authenticator keys have to be stored as they are, since the service needs them to work out the codes, so treat that folder like a password file and leave it out of backups other people can read. `--uninstall` leaves it in place.

What it doesn't cover:

- **Jellyfin's own port.** The codes are checked by wapa-box, not by Jellyfin. On port 8096, in Jellyfin's web page or any Jellyfin app, a password alone still signs in. `./setup.sh security` offers to close that port to the network: Jellyfin then listens on `127.0.0.1` only (its "Bind to local network address" setting), and wapa-box is the only way in. The price is that other Jellyfin apps (phones, TVs, Kodi) stop working, a Jellyseerr on another machine loses its connection, and Jellyfin's dashboard only opens on the server itself or through SSH (`ssh -L 8096:127.0.0.1:8096 you@server`, then `http://127.0.0.1:8096`). A fresh install leaves the port open, because Jellyfin's first-run wizard and other Jellyfin apps need it; the security step offers to close it (yes is the answer offered), and once any account has two-factor on, `./setup.sh check` reports the open port as a problem and offers to close it. Running the security step again opens it. If you leave it open, two-factor protects wapa-box and nothing else. A sign-in made on that port also works in wapa-box, but can't switch two-factor off or move it without a code.
- **Requests at home.** Jellyseerr signs people in with their Jellyfin name and password and knows nothing about the codes. At home, someone with only a password can still get into Jellyseerr (to request titles; it gives no Jellyfin sign-in). From outside, `/seerr/` answers only to people already signed in to wapa-box.
- **People on the server itself.** Anyone who can log in to the server can talk to Jellyfin directly.
- **Devices already signed in** stay signed in when two-factor is turned on. Sign them out in Jellyfin's dashboard (Devices) if that matters.
- **Plain HTTP.** Passwords and codes cross your network unencrypted unless HTTPS is on (`./setup.sh https`); once it is, sign-in refuses plain HTTP. If another proxy sits in front of nginx, every sign-in seems to come from that proxy's address, so the per-address limits count everyone together; the limit on wrong codes per account still works.

## HTTPS and away from home

`./setup.sh https` puts wapa-box on HTTPS with a free [Let's Encrypt](https://letsencrypt.org) certificate. It needs a domain whose DNS is on Cloudflare; nothing has to be reachable from the internet to get the certificate.

1. Asks for the domain and wapa-box's name on it (the domain itself, or one word in front, like `wapa.example.com`).
2. Installs `certbot` and `certbot-dns-cloudflare` from Arch's own repos.
3. Asks for a Cloudflare API token limited to Zone → DNS → Edit on that domain, typed hidden on the server. It's checked against Cloudflare and saved in `/etc/letsencrypt/cloudflare.ini`, readable by root only, never logged or put on a command line.
4. Tries Let's Encrypt's test server first (nothing is kept), then gets a wildcard certificate for `*.<domain>` and `<domain>`, so wapa-box's own name stays out of the public logs of issued certificates.
5. Turns on `certbot-renew.timer` with a hook that reloads nginx after each renewal, and reinstalls with `HTTPS=on`.

nginx then serves wapa-box on port 443 with HTTP/2 and a hybrid post-quantum key exchange (X25519MLKEM768, with classical fallbacks), sends HSTS on that one name, and redirects plain HTTP to it, except for requests from the server itself (the wizard's checks and the automatic update's health check use `http://127.0.0.1:<port>`). Sign-in refuses plain HTTP from then on. Running the step again keeps a certificate that's still right.

**Ready for outside visitors.** These are always on, and matter once wapa-box is reachable from the internet:

- nginx knows who is at home: the server itself and its home network, which `install.sh` works out from the server's own addresses (`HOME_NETS` sets it by hand).
- From outside, the System page's admin requests, the download controls, and Nyaa search answer 404, and `/seerr/` wants a wapa-box sign-in first.
- Rate limits: password sign-in 5 a minute per address, the rest of `/auth/` 60, Quick Connect's steps that need no sign-in 30, setup links 5; past that, 429.
- Two-factor is required from outside (see [Sign-in security](#sign-in-security)).
- The daily check also reports the days left on the certificate (a problem under 14, since certbot renews at 30), whether wapa-box's firewall is loaded, and, with the firewall off, which ports answer the whole network.

**Opening it up** is done on your router, not by wapa-box: forward TCP 443 only (the certificate doesn't need port 80) to the server's fixed address, and point a DNS-only record (not proxied by Cloudflare) at your home's public address. Turn on wapa-box's firewall first. Behind a provider's carrier-grade NAT there's no public address to forward. The Dynamic DNS timer keeps the record on the home address when it changes (see below).

## Automation (Sonarr, Radarr, Prowlarr)

Optional, for people who want downloads to happen by themselves. Sonarr (shows and anime) and Radarr (movies) watch for new episodes and requested films and grab them by quality rules; Prowlarr searches the sites for them. Without them, wapa-box's own search finds releases when you ask. The price is three more services and about 1 GB more memory. `./setup.sh arr` asks (the answer is no unless you say yes), then:

1. Installs `sonarr-bin`, `radarr-bin`, and `prowlarr-bin` from the AUR with your AUR helper (`sudo ./install.sh --with-arr`), and `recyclarr-bin` if you want it (`--with-recyclarr`). `SONARR_PKG`, `RADARR_PKG`, `PROWLARR_PKG`, and `RECYCLARR_PKG` pick other packages, such as `sonarr`, which builds from source.
2. Reads each app's API key from its `config.xml` (in `/var/lib/sonarr`, `/var/lib/radarr`, `/var/lib/prowlarr`) once it has started, and sets its `BindAddress` to `127.0.0.1`, so it answers on the server only. It also sets each `config.xml` to mode 640, since the packages leave the API keys readable by every account on the server.
3. Gives Sonarr your anime and shows folders and Radarr your movies folder (from Jellyfin's libraries, or it asks), and the access to write there.
4. Adds Transmission to both as their download client, with the address and sign-in wapa-box already has, in a `tv` and a `movies` folder.
5. Offers a checklist of public sites for Prowlarr: Nyaa (anime; ticked), EZTV (shows), YTS (movies), The Pirate Bay, and LimeTorrents. You're responsible for what you download from them; add others, such as private trackers, in Prowlarr later. Prowlarr then hands them to Sonarr and Radarr (full sync).
6. With Recyclarr, writes `/etc/recyclarr/recyclarr.yml` with [TRaSH Guides](https://trash-guides.info)' profiles (WEB-1080p and [Anime] Remux-1080p for Sonarr, HD Bluray + WEB for Radarr), syncs them once, and turns on Recyclarr's daily timer. A `recyclarr.yml` of your own is left alone.
7. With Jellyseerr on the same machine, connects it to Sonarr and Radarr, so requests download by themselves: anime gets the anime profile and folder, and Sonarr's series type Anime.

**Nyaa grabs into the libraries.** Downloads that Sonarr and Radarr didn't send (wapa-box's Nyaa search, Add link) would otherwise stay in the download folder. With Sonarr or Radarr installed and downloads set up, `install.sh` runs `/usr/lib/wapa-box/autoimport` (`autoimport.sh`) every 10 minutes: it asks Sonarr, then Radarr, what each finished download is, adds a show or movie they don't have only when the name matches exactly one (unmonitored, with no search, so nothing else starts downloading), and imports it in copy mode, so the download keeps seeding. Anime goes to the anime folder. It never deletes, moves, starts, or stops a download. The first time, it switches on Sonarr's and Radarr's renaming with plain names ("Show Title - S01E03 - Episode Title", "Movie Title (2024)"), only once, so switching it off again sticks. Its last results are in `/var/lib/wapa-box/autoimport.json`.

Running it again finds what's there and adds nothing twice. When you add a series in Sonarr yourself, set its **Series Type** to **Anime** for anime: Sonarr then goes by the absolute episode numbers anime releases use. Sonarr and Radarr check the sites' feeds every 15 minutes; leave it at that (Nyaa asks people not to hammer it).

Their web pages only open on the server, or from your computer through SSH, like Jellyfin's dashboard once its port is closed: `ssh -L 8989:127.0.0.1:8989 -L 7878:127.0.0.1:7878 -L 9696:127.0.0.1:9696 you@server`, then `http://127.0.0.1:8989` (Sonarr), `:7878` (Radarr), and `:9696` (Prowlarr). The first visit to each asks you to choose a sign-in. With Transmission on another machine, Sonarr and Radarr need to see its finished downloads too; mount that folder on the server, and add a Remote Path Mapping in each if the path differs.

To remove them: `sudo pacman -Rns sonarr-bin radarr-bin prowlarr-bin recyclarr-bin`. Their settings stay in `/var/lib/sonarr`, `/var/lib/radarr`, and `/var/lib/prowlarr` until you delete them.

## Anime metadata (Shoko)

wapa-box shows whatever Jellyfin knows about a title: names, episode lists, synopses, cast, and artwork. Jellyfin gets that from TMDB by default, and TMDB often splits anime into seasons and episode numbers that don't match your files. [Shoko Server](https://shokoanime.com) fixes that. It identifies each file by its hash against [AniDB](https://anidb.net), and Jellyfin's Shoko plugin ([Shokofin](https://github.com/ShokoAnime/Shokofin)) uses Shoko's data for your anime library. Nothing changes in wapa-box itself; it just shows the better data.

### Setting it up

```
sudo ./install.sh --with-shoko
```

The script:

1. Downloads the newest Shoko Server release for Linux from GitHub to `/opt/shoko-server`.
2. Installs the ASP.NET Core runtime that release needs, read from the release itself (v5.3.3 needs .NET 8, `aspnet-runtime-8.0`), plus `mediainfo` and `rhash`, which Shoko uses to read and identify files.
3. Creates a `shoko` system user and starts `shoko-server.service`. Shoko's database and settings live in `/var/lib/shoko`.
4. Adds the Shoko team's plugin repository to Jellyfin and installs the Shoko plugin, then restarts Jellyfin. This needs a Jellyfin admin, so the script asks you to sign in. To skip the question, create a key in **Dashboard → API Keys** and run `sudo JELLYFIN_API_KEY=<key> ./install.sh --with-shoko`. If Jellyfin's setup wizard isn't finished yet, the script skips this step; finish the wizard, then run the same command again.

Then:

1. Open `http://<host>:8111` and follow Shoko's setup: create a Shoko user, sign in with your AniDB account (a free account works), and add your anime folder as an import folder. Leave its drop type at None: a drop source is a folder Shoko moves files out of, so it opens every file there for writing and skips the ones it can't write. When Shoko may only read the folder, `install.sh` sets a drop source back to None on its next run, and updates run it.
2. Let Shoko read that folder. Use `rwX` instead of `rX` if you want Shoko to rename and move files:
   ```
   sudo setfacl -R -m u:shoko:rX -m d:u:shoko:rX /path/to/anime
   ```
3. In Jellyfin, give the anime folder its own Shows library, separate from your other shows (`./setup.sh libraries`). Open **Dashboard → Plugins → Shoko** and enter `http://127.0.0.1:8111` and your Shoko user. The plugin's menus change between versions, so look for the same options if they've moved.
4. Turn the plugin on for that library with `./setup.sh anime` (below). `./setup.sh shoko` does steps 1 and 2, the sign-in in step 3, and this one through the APIs instead.

### The anime library's order

Jellyfin asks a library's metadata downloaders in the order the library lists them, and takes each detail from the first one that has it; image fetchers work the same way for pictures. Ticking Shoko there is also what turns Jellyfin's Shoko plugin on for a library. The plugins and Shoko steps set this up for the anime library through Jellyfin's API, so there's nothing to click; `./setup.sh anime` does it alone on an install that's already set up. It needs your Jellyfin admin sign-in, and no sudo.

- **With Shoko** (once its plugin is signed in to Shoko): Shoko first, then AniList if its plugin is installed, then the rest. It also tells the plugin which of Shoko's folders the library's folder is: the plugin otherwise works that out by itself from files already there, so a new, empty folder would stay unmatched and the library would show nothing. Then it starts a scan of the library, during which the plugin takes it over.
- **Without Shoko:** AniList first, then the rest. Titles already in the library keep the details they have; the library's **Refresh metadata** with **Replace all metadata** looks them up again.

That goes for shows, seasons, and episodes, and for their pictures, wherever the plugin offers them. It only ticks and moves: whatever else was ticked stays ticked, in the order it was in. Shoko stays unticked until its plugin is signed in, since before that it has nothing to show. Only the anime library changes (the one the libraries step made, or else the first Shows library with "anime" in its name); Movies and Shows are left alone. A second run changes nothing. If Jellyfin refuses a change, it says what to tick in **Dashboard → Libraries → (the anime library) → Manage library** instead.

Running `sudo ./install.sh --with-shoko` again updates Shoko Server to the newest release. `sudo SHOKO_VERSION=v5.3.3 ./install.sh --with-shoko` installs a particular release instead. The plugin updates through Jellyfin's plugin catalog like any other plugin.

Shoko Server uses a few hundred MB of RAM. Jellyfin reaches it on the same machine, so open port 8111 in a firewall only if you want Shoko's web UI from other computers. Microsoft's support for .NET 8 ends in November 2026, and Shoko's development builds already run on .NET 10. Because the script reads the runtime from each release, rerunning it after a Shoko update installs the right one.

To remove Shoko: `sudo systemctl disable --now shoko-server`, then `sudo rm -r /opt/shoko-server /etc/systemd/system/shoko-server.service`. Its database stays in `/var/lib/shoko` until you delete it. Remove the plugin in **Dashboard → Plugins**.

## AniList tracking

Each account can link its own [AniList](https://anilist.co) account in **Settings → AniList**. Then, when it finishes an anime episode in wapa-box (plays it to the end, or stops in the last 10%), its AniList list moves along: the episode becomes its progress, the show becomes Watching (from Planning, Paused, or Dropped, or added if it wasn't on the list), and Completed after the last episode. Progress never goes back, and a show already Completed is left alone. Each person can switch it off, see the last update (or what went wrong), and unlink.

**Setting it up, once per household.** `./setup.sh plugins` installs Jellyfin's AniList plugin (ticked unless Shoko is there) and asks for an AniList client ID. Make one at **anilist.co → Settings → Developer → Create New Client**, named wapa-box, with the Redirect URL `https://anilist.co/api/v2/oauth/pin`. That address makes AniList show each person a code to paste into wapa-box, so nothing on the server has to be reachable from the internet. The ID isn't secret; it's saved as `ANILIST_CLIENT_ID` in `/etc/wapa-box.conf`. The step then puts AniList at the top of the anime library's metadata downloaders, or just below Shoko when Shoko is there (see [The anime library's order](#the-anime-librarys-order)).

**What is sent, and where it's kept.** Only episodes whose season or show carries an AniList id (set by the AniList plugin) are sent; other shows, movies, specials, and a second season under a show matched as one AniList entry are skipped without asking AniList. Shoko's own ids aren't used. The sign-in service does the talking: it looks the episode up in Jellyfin with the person's own sign-in, then reads and updates their AniList entry (two requests per episode; AniList allows about 90 a minute). The code AniList gave is kept per account in `/var/lib/wapa-box-auth/anilist.json`, readable only by `wapa-auth`, beside the two-factor secrets but in its own file, and it never goes back to the browser. AniList's codes last a year; when one runs out, Settings says so, and unlinking and linking again gets a new one. Unlinking forgets the code here; to take wapa-box's access away on AniList too, use AniList's **Settings → Apps**. Because of AniList, the sign-in service may reach the internet; on the home network it can reach only the name servers it needs to find AniList's address (from `/etc/resolv.conf`), and no other machine.

## Airing

The **Airing** page (`#/airing`, in the menu and as a tab on the archive pages) shows what anime airs this week, from [AniList](https://anilist.co)'s airing schedule: a grid of the seven days (a list on phones, today first), with each episode's cover, title, number, the time in your own time zone, and a countdown to the next one. Last week and next week are one click away. Each episode is marked **LIB** when the show is in the library (by its AniList id, from Jellyfin's AniList plugin), **FOL** when it's on your AniList as Watching or Planning (with [AniList tracking](#anilist-tracking) linked), **AUTO** when auto-download is on for it, **✓** once auto-download has sent it, and **NEW** for a first episode. A show in the library opens its page; any other offers **Find on Nyaa**, **Request**, and auto-download. Any signed-in account can open it, from anywhere; with a TV remote, the episodes take the focus.

**What reaches the internet.** The server asks AniList, never the browser: `airing.py` (installed as `/usr/lib/wapa-box/airing`, started by `wapa-box-airing.socket` for each request, as the `wapa-airing` user) sends AniList one fixed question with the week's start and end, keeps the answer 30 minutes, and asks at most 30 times a minute for the whole server (AniList allows about 90). If AniList doesn't answer, the page shows the last answer it kept, and says how old it is. The covers come from AniList's image server through nginx, so AniList never sees your address or browser. FOL comes from the sign-in service, which reads your two AniList lists with the code you linked (read-only, kept 10 minutes) and passes on only the shows' ids; the code goes nowhere else. Nothing about the account or the browser goes to AniList with the schedule. `airing.py` can reach AniList and the name servers that find it, and no other machine on the home network.

### Auto-download

On an anime's page, accounts that may add downloads get an **Auto-download** box: switch it on, and new episodes are downloaded as they air. The rules, per show: the words to search Nyaa with (the show's name to start with), the release group (any, SeaDex's best when [SeaDex](https://seadex.moe) lists the show, or up to five groups of your choice, best first), the picture size, English subs or raw, and the first episode wanted. The box shows what it waits for (the next episode and when it airs, or the one it's looking for), the last episodes it sent, and a link to try the same search on the Nyaa page. The System page says when it last ran and what it did.

`wapa-box-autograb.timer` runs `airing.py --grab` every 10 minutes, on the server, so it works with no browser open. For each show with auto-download on, it looks only for episodes that have aired, by AniList's schedule, and searches Nyaa politely: one search covers all of a show's missing episodes, a show is searched at most every 30 minutes (every 2 hours after 6 hours of waiting), at most 3 shows a run, and an episode not found within a day is given up on. The search goes through nginx with the same checks and the same 10-minute cache as Nyaa search, so a search someone just made on the Nyaa page isn't sent again. The release names are read the same way as on the Nyaa page (the rules are ported from `nyaa.js`, and the tests check they agree). The best match goes to Transmission as a magnet link, and `autoimport` brings it into the anime library like any Nyaa download. Each episode sent is remembered (show, episode, and the torrent), so nothing is downloaded twice, also when auto-download is switched off and on again.

The rules and what was sent are kept in `/var/lib/wapa-box/airing/autograb.json`, readable only by `wapa-airing`; the rules pages are for accounts that may add downloads, from home, as Nyaa search. `install.sh` sets the timer up only when Transmission is set up (with `--with-transmission` or `TR_URL`), and takes it away when downloads are turned off. To pause it: `sudo systemctl disable --now wapa-box-autograb.timer`.

It goes by the episode numbers AniList gives each season, so a group that numbers a second season on from the first (episode 13 for the second season's first) isn't matched; set the search words to the name the group uses for that season.

## Notifications

The bell in the top bar collects what happened while you weren't looking: downloads that finished, requests of yours that became available to watch, and, for Jellyfin admins, updates for wapa-box and what it runs on, the end of a system update they started, what automatic wapa-box updates did, and Jellyfin's lockdown needing attention (under Updates). New ones also show as a small pop-up in the corner for seven seconds. Pop-ups never take the keyboard focus, wait while the pointer or focus is on them, stack three at most, and close with their × or by opening the bell. Opening the bell marks everything read.

**Settings → Notifications** decides how loud they are:

| Setting | What it does |
| --- | --- |
| Downloads finished, Requests arrived, Updates | Each kind on or off. |
| Pop-ups | Off: only the bell's count changes. |
| Quiet while watching | On by default. Nothing pops up over a playing video; after the player closes, one line says how many came in. |
| Device notifications | System notifications while wapa-box is in a background tab. Browsers only allow these over HTTPS (or on localhost), and only after you allow them. |
| Mute everything | Nothing pops up and the bell shows no count; notifications still collect in the list. |

The checks run in the browser while wapa-box is open (downloads every minute, requests and automatic updates every five minutes, updates every six hours) and pause while its tab is hidden. The first look after signing in only notes what's already there, so old downloads don't all pop up at once. The list is kept per user and the settings per browser.

## Games

Optional: old console games in the browser, with [EmulatorJS](https://github.com/EmulatorJS/EmulatorJS) (libretro's emulators built for WebAssembly). Turn it on with `sudo ./install.sh --with-games`; a **Games** item then shows in the menu for every signed-in account. It's remembered (`WITH_GAMES` in `/etc/wapa-box.conf`), and `--without-games` removes EmulatorJS and stops the saves service again (the games and the saves stay).

The installer fetches EmulatorJS 4.2.3 and one emulator ("core") per system from npm, where the EmulatorJS project publishes them, each checked against a SHA-256 written in `install.sh`, and puts them in `/usr/share/wapa-box/emulatorjs` (about 18 MB). nginx serves them from there: the browser never loads EmulatorJS from its own CDN, and the game's page may only connect to wapa-box itself.

**wapa-box never comes with games or BIOS files.** You add your own, from cartridges and discs you own, to the games folder (`GAMES_DIR`, `/srv/media/games` unless you set another, for example `sudo GAMES_DIR=/mnt/nas/games ./install.sh --with-games`; plain letters, digits, `.`, `_`, `-` and `/`). The first run makes a folder per system:

| Folder | System | Core | Files |
| --- | --- | --- | --- |
| `nes` | NES / Famicom | FCEUmm | `.nes`, `.fds`, `.unf` |
| `snes` | Super Nintendo | Snes9x | `.sfc`, `.smc` |
| `gb`, `gbc` | Game Boy, Game Boy Color | Gambatte | `.gb`, `.gbc` |
| `gba` | Game Boy Advance | mGBA | `.gba` |
| `megadrive` | Mega Drive / Genesis | Genesis Plus GX | `.md`, `.gen`, `.smd`, `.bin` |
| `n64` | Nintendo 64 | Mupen64Plus-Next | `.n64`, `.z64`, `.v64` |
| `psx` | PlayStation | PCSX ReARMed | `.chd`, `.pbp`, `.iso`; a game on several files (`.cue` with `.bin` tracks) as one `.zip` |

Any of them can also be a `.zip` or `.7z`. For box art, put a picture with the same name beside the game (`Super Metroid (USA).sfc` and `Super Metroid (USA).png`, or `.jpg`, `.webp`); without one the game gets a pixel cartridge. Underscores in names show as spaces. Files nginx can read are enough: the folder and files readable by everyone (the default when you copy them in as root or with `sudo cp`). A file manager page that can upload games is planned (PLAN 2.5).

The PlayStation core runs most games without a BIOS (it has its own stand-in), but some need the real one: put `scph5501.bin` (USA; `scph5500.bin` Japan, `scph5502.bin` Europe, or `scph1001.bin`) in the `psx` folder, dumped from your own console. It isn't listed as a game.

Playing: keyboard arrows, Z, X, A, S, Enter (Start) and V (Select), or a gamepad (press a button once so the browser sees it). The bar under the game has save states, full screen, and the controls; with a TV remote, OK starts a game and Back leaves it. Games run on the device you play on, not the server; the Nintendo 64 and PlayStation want a reasonably quick phone or computer. With the TV screen on as well, games can also play on the TV itself, in RetroArch: see [Play on TV](#play-on-tv).

The Games page starts with **Recently played**: up to eight games your account has a save for on the server, newest save first. A card there opens the game just as it does in its system's list. The row is hidden until the account has a save, and when the saves service doesn't answer.

**A gamepad moves around wapa-box as well**, while Arrow-key navigation is on (Settings → Browsing; always on in TV mode): the D-pad or the left stick moves like the arrow keys, and repeats when held; Start goes to the menu, Y (triangle) to the search box, the shoulder buttons (LB and RB) step through a page's tabs, and the right stick scrolls; A is OK and B is Back. Press a button once so the browser sees the pad. While a game is playing in the page, the pad belongs to the game, and B doesn't leave it.

**Saves are kept on the server, for each account**, so they follow you from one browser to another. The game's own save (what the game saves itself, a `.srm` file) goes to the server when it changes (the page looks every 10 seconds) and as you leave the game. When the game starts, the server's copy goes into it, unless this browser has newer changes the server never got; those go to the server instead. The Save State and Load State buttons store to and load from the server, rather than downloading a file. If the server's saves don't answer, the game runs all the same and says its saves stay in this browser this time; they go to the server the next time. A browser that several accounts use (the TV) keeps each account's own copies apart too.

The saves are in `/var/lib/wapa-box/saves/<account id>/<system>/`, named after the game's file (`Super Metroid (USA).srm`, and `.state` for a save state), with the copy from before the last change beside each as `.bak`. To go back to it: `sudo -u wapa-saves cp -- 'X.srm.bak' 'X.srm'` in that folder. Each save can be up to 16 MB, and each account can keep 512 MB, backups included. The saves service (`saves.py`) runs as its own user, `wapa-saves`, and only nginx can reach it and the TV screen's launcher (Play on TV). nginx tells it whose saves they are from the sign-in, so an account never reaches another's. `--without-games` and `--uninstall` stop it and leave the saves where they are. The `.srm` files are the same kind RetroArch writes, so a game saved in the browser carries on on the TV screen ([Play on TV](#play-on-tv)), and the other way round.

Licenses: EmulatorJS is GPL-3.0, like wapa-box. The cores keep their own: FCEUmm, Gambatte, Mupen64Plus-Next and PCSX ReARMed are GPL-2.0, mGBA is MPL-2.0, and **Snes9x and Genesis Plus GX are for non-commercial use only** (their own licenses): fine at home, but not on a server you charge for. Each core carries its license inside it (EmulatorJS shows it in the core's settings).

### Play on TV

With the [TV screen](#tv-screen-kiosk) and games both on (`--with-kiosk` and `--with-games`), games can also play on the TV itself, in [RetroArch](https://www.retroarch.com/), instead of in a browser. `install.sh` adds RetroArch and an emulator per system from Arch's own repositories, and a small launcher, `/usr/lib/wapa-box/tv-launch`, which the TV screen starts before its browser. It starts with the TV screen at the next boot, or now with `sudo systemctl restart greetd` (the System page's restart isn't enough the first time: the TV's user joins the saves group when it signs in again). Turning off either the TV screen or games turns it off too; RetroArch stays installed (the message says how to remove it).

A game started on the TV covers wapa-box until it ends. Any signed-in account can start one from home (from outside, `/tv/` isn't there). One game runs at a time: starting another while one runs is refused unless it asks to replace it, which ends the first one properly, save included.

**On the Games page**, each game the TV can play has a **Play on TV** button under its card, on phones and computers at home; the card itself still plays in the browser. In TV mode it's the other way round: OK on a card starts the game on the TV (the card has a small TV tag), and the button under it says **Play in browser**. A game already open in the browser has **Play on TV instead**, which sends its save to the server first. The buttons only show when the launcher answers, so from outside, or with Play on TV off, the page looks as before. If a game is already running, the page asks first, naming who started it and the file; Replace ends that game and starts yours. Other refusals (a missing file, a PlayStation game that isn't `.chd` or `.pbp`, RetroArch not starting) are shown as the launcher words them.

While a game runs, the top of the Games page says what's on the TV, who started it and since when, with a **Stop** button that asks before ending it (the save goes back as usual). The page asks the TV every 5 seconds while it's open and the tab is showing, so a game started or ended from another phone shows up there too. In TV mode, a gamepad leaves wapa-box alone while a game covers it, so pressing its buttons drives only the game.

**Quitting a game:** Select and Start together on a pad, Esc on a keyboard, or Stop on the Games page. Select with the top face button (Y on an Xbox pad, triangle on a PlayStation one) opens RetroArch's menu (F1 on a keyboard); Select with R1 saves a state and Select with L1 loads it. Pads go through SDL's list of game controllers (Xbox, PlayStation, Switch Pro, 8BitDo and many more), all with the same layout, for up to four players: Arch doesn't package RetroArch's own pad profiles. The Legion Go's detachable controllers are still to be tried (`TODO.md`, J).

The TV uses the same folders, with these emulators: Mesen (or Nestopia) for the NES, Snes9x, Gambatte, mGBA, Genesis Plus GX, Mupen64Plus-Next, and Beetle PSX HW for the PlayStation. Game files must be readable by everyone, as for the browser. **PlayStation games on the TV need a BIOS** from your own console, named in small letters in the `psx` folder: `scph5501.bin` (USA), `scph5500.bin` (Japan) or `scph5502.bin` (Europe); `scph1001.bin` alone isn't enough there. They also need to be `.chd` or `.pbp`: `.iso`, `.img` and zipped games play in the browser but not on the TV. `chdman createcd -i game.cue -o game.chd` (from the `mame-tools` package) makes a `.chd`.

**Saves:** a game's own saves follow the account. Before a game starts, the TV gets that account's save from the saves service the browser games use, and when it ends, the save goes back if it changed. If the saves service isn't there, the game plays with the TV's own copy, which goes back the next time it is. On the TV they're in `/var/lib/wapa-tv/games/<account id>/saves/<system>/`, and save states, which stay on the TV (they don't move between emulators), in `/var/lib/wapa-tv/games/<account id>/states/<system>/`. They stay when Play on TV is turned off.

RetroArch's settings for the TV are `/etc/wapa-box/retroarch.cfg`, written again by every install, so changes in RetroArch's own menu last until the game ends (core options and button remaps are kept, in the TV user's home). Which games started and ended, and whether their saves went back, is in the TV screen's log, `/var/lib/wapa-tv/kiosk.log`. The emulators' licenses are as above: Snes9x and Genesis Plus GX are for non-commercial use only.

## Updates

Once a day, `wapa-box-updates.timer` runs `/usr/lib/wapa-box/check-updates`, which looks for:

- new commits for wapa-box on GitHub (fetched as the owner of your clone, with their GitHub sign-in),
- Arch package updates, through `checkupdates`, which uses its own copy of the package lists, so your system's stay as they are; Jellyfin, nginx, Transmission, the .NET runtime, and Jellyseerr are named, and other updates are counted,
- a newer Shoko Server release, and
- a newer Jellyseerr in the AUR, which pacman can't see.

It also checks that Jellyfin is still locked down the way `./setup.sh security` left it (a change in Jellyfin's dashboard, or an update, can undo it): port 8096 only answers on the server itself, auto-discovery and remote access are off, no DLNA plugin is installed, and Quick Connect is on (QR login needs it). It reads Jellyfin's own settings files (`/var/lib/jellyfin/config/network.xml` and `system.xml`) and its `plugins` folder, so it needs no Jellyfin sign-in. The System page's **Jellyfin lockdown** box lists each check as OK, needs attention, or couldn't check (Jellyfin not running, say), with what to run to fix it; admins get a notification the first time something drifts, and again only if it comes back after being fixed. If you kept port 8096 open on purpose, it stays on the list as needing attention, but is told only once.

It only looks. The report goes to `/var/lib/wapa-box/updates.json`, which nginx serves to Jellyfin admins only. Admins get a notification when something new turns up, and **Settings → About** lists the updates, when the check last ran, and anything it couldn't reach. To run the check now: `sudo systemctl start wapa-box-updates.service` (or **Check again** on the System updates page). To turn it off: `sudo systemctl disable --now wapa-box-updates.timer`.

### System updates

The **System** button in the top bar (also at the top of Settings, and on the update notification) opens a page of its own for Jellyfin admins; others don't see the button. Its second box has everything about updating, terminal style: what's waiting, a **Run all updates** button, and the output as it runs. After you confirm, the server:

1. **Arch packages:** updates the package signing keys, then the whole system with `pacman -Syu`, answering pacman's questions with their defaults.
2. **wapa-box and Shoko Server:** pulls wapa-box from GitHub as the owner of your clone, then runs `install.sh` again with what's installed, which also installs Shoko's newest release.
3. **Jellyseerr:** if the AUR has a newer one, builds it with `makepkg` as the owner of your clone (it can't build as root), installs its build dependencies from the repos, and installs the result. It waits if step 1 failed, so it never mixes old and new packages.
4. **Restarts** what was updated: Jellyfin, Shoko, Transmission, Jellyseerr, and nginx last. If Jellyfin restarts, anything playing stops for a minute.
5. **Checks for updates** again, so the list empties.

Each step shows OK, skipped, or failed with a reason, and a failed step doesn't stop the ones after it, except as above. The update runs on the server, so you can leave the page or close the browser; the bell tells you when it's done. When a new kernel was installed, the box offers **Restart server**. That button only works when a restart is actually needed and no update is running.

Arch sometimes needs a decision by hand (a package replaced, a conflict, or a manual step announced in the [Arch news](https://archlinux.org/news/)). pacman then stops, the step says so, and that update has to be done in a terminal with `sudo pacman -Syu`. The page links the Arch news so you can look first.

**Update wapa-box** beside it does step 2 for wapa-box alone, then checks for updates again: no Arch packages, no Shoko, no Jellyseerr, and nothing restarts that playback needs. It shows its progress and output the same way. If the new wapa-box needs an Arch package that isn't installed, it stops before pulling and says to run all updates instead, since Arch doesn't support installing one package without updating the rest.

How it's wired: the page can't run commands, so nginx passes Jellyfin admins' button presses to `wapa-box-trigger.socket`, a socket only nginx's workers can open. That runs `/usr/lib/wapa-box/system-trigger`, which can start `wapa-box-system-update.service` (running `/usr/lib/wapa-box/system-update` as root) or `wapa-box-wapa-update.service` (`system-update wapa`), start the update check, report whether an update is running, read and set the automatic updates setting, or schedule the restart, and nothing else. One update runs at a time: each holds `/run/wapa-box-update.lock`. Progress goes to `/var/lib/wapa-box/system-update.json` and the output to `system-update.log` (the run before is kept as `system-update.log.1`), both readable by admins only. To turn the page's buttons off: `sudo systemctl disable --now wapa-box-trigger.socket`.

### Automatic wapa-box updates

The System page's third box keeps wapa-box itself up to date without anyone pressing a button. Only wapa-box: Arch packages, Shoko Server, and Jellyseerr still wait for **Run all updates**, since an Arch update can need a decision by hand. The setting, saved on the server in `/var/lib/wapa-box/auto-update.json`:

| Setting | What it does |
| --- | --- |
| Off | The default. Nothing happens by itself. |
| Every night | At the hour you pick (04:00 unless changed), within that hour. |
| As soon as found | Within about 15 minutes of a new version on GitHub. |
| Only once GitHub's tests pass | On by default. See below. |

`wapa-box-autoupdate.timer` runs `/usr/lib/wapa-box/autoupdate` every 15 minutes, and the setting decides whether a run does anything. When it does, it:

1. **Fetches** the branch your clone follows, as the clone's owner (like the daily check), and stops if there's nothing new.
2. **Only moves forward.** If the clone has commits GitHub doesn't, or files changed by hand, it never merges or throws anything away: it stops and tells you, and carries on once you've sorted it out.
3. **Waits for GitHub's tests** of the new version (the workflow in `.github/workflows/tests.yml`, or any other checks on the commit). Still running: it tries again later. Failed: it skips that version, tells you, and waits for a newer one. Can't be read (a private repository it has no access to, or no tests at all): with the setting on, it waits and tells you once why; with it off, it updates anyway. It reads them from GitHub's API for the repository in the clone's `origin`; for a private repository it uses the clone owner's GitHub CLI sign-in (`gh auth login`), which `./setup.sh` already offers when it clones. A new commit gets an hour for its tests to show up.
4. **Stops for new packages.** If the new `install.sh` lists a package that isn't installed (read from git, without checking anything out), it tells you it needs a system update first.
5. **Waits while anyone is watching**, by asking Jellyfin for sessions that are playing something. A background job has nobody's sign-in, so `./setup.sh jellyfin` makes a Jellyfin API key of its own (`wapa-box-autoupdate`, in `/etc/wapa-box-jellyfin.key`, readable by root only). Without that key it can't tell and doesn't wait; the System page says so.
6. **Updates:** moves the clone forward to the version whose tests passed (`git merge --ff-only`), and installs it with `system-update wapa`, without a pull of its own. The System page shows the run like one started there.
7. **Checks** that everything answers: nginx's configuration, nginx, the sign-in service and wapa-box's two sockets, wapa-box on its port, the sign-in service through it, and Jellyfin.
8. **Goes back** if any of that fails: resets the clone to the version before (the only time anything resets it), installs that again, checks again, and tells you. That version isn't tried again; a newer one is.

What it did last shows under the setting, and anything worth knowing (updated, skipped, stopped, gone back) comes to admins through the bell, once. The report is `/var/lib/wapa-box/autoupdate.json` (admins only), and the full story is in `/var/log/wapa-box/autoupdate.log`. `./setup.sh check` shows the timer, the setting, and the last run. To stop the timer altogether: `sudo systemctl disable --now wapa-box-autoupdate.timer`.

**Security:** with automatic updates on, whoever can push to the branch your clone follows decides what runs as root on your server, within 15 minutes. Waiting for tests doesn't change that, since a push can change the tests too. Keep that set of people small: on GitHub, protect `main` (Settings → Branches: require a pull request and passing tests before merging, and no force pushes), and keep the server's clone on `main`.

## Shares and backups (server tools)

The **Server tools** page (`#/tools`; admins with two-factor on, at home only) has a **Shares**, a **Backups**, a **Drives** and a **VPN** tab beside Packages (Drives: see [Adding a drive](#adding-a-drive-server-tools); the VPN tab: see [VPN for downloads](#vpn-for-downloads)). Every action goes in `/var/log/wapa-box/admin-tools.log`.

**Shares (Samba)** are off unless you install with `--with-samba` (or say yes in `./setup.sh install`; `--without-samba` stops Samba again, and it stays installed). The shares are Media (`/srv/media`), Downloads (`DOWNLOAD_DIR`), and each Jellyfin library folder outside those, all read-only until an admin makes one writable. Only the home network can connect: `hosts allow` is `HOME_NETS` and the server itself, and with the firewall on, port 445 is open from home only. SMB2 and newer, no guests, multichannel on for the 10 GbE card (the disks are the limit, not Samba). Signing in takes a **share user**: a name and password made on the Shares tab, separate from Jellyfin's accounts (on the server it's a user with no shell and no home, in the `media` group). The password goes from the page to Samba's `smbpasswd` on its input, never on a command line or in a log. `/etc/samba/smb.conf` is wapa-box's while its first line says so; delete that line to keep your own, and include `/etc/samba/wapa-box-shares.conf` from it.

**Settings backups**: **Back up now** (or the nightly backup, off until you switch it on) writes one `wapa-box-settings-<date>-<time>.tar.zst` to `BACKUP_DIR` (default `/srv/backups/wapa-box`), keeping the newest `BACKUP_KEEP` (default 7; both can go in `/etc/wapa-box.conf`). It holds `/etc/wapa-box*` and `/var/lib/wapa-box`, the sign-in service's data (`/var/lib/wapa-box-auth`), Jellyfin's databases, settings and library definitions, Jellyseerr's settings and database, Sonarr's, Radarr's and Prowlarr's `config.xml` and database, Shoko's settings and database, and Samba's settings. Nothing is stopped: each SQLite database is copied with `sqlite3 .backup`. **The archive holds secrets** (two-factor secrets, API keys), so it is root's alone (0600, in a 0700 folder); keep a downloaded copy as private. Download and delete are on the same tab.

**btrfs**: when `/` or the media folder is on btrfs, the tab lists subvolumes and snapshots, takes a read-only snapshot (in `.wapa-snapshots` at the top of the filesystem), deletes those (only those), and starts and shows a scrub. snapper isn't needed. On anything else it just says it isn't btrfs.

### Restoring a settings backup

By hand, on the server, after a fresh install of the same wapa-box (`./setup.sh`, or `sudo ./install.sh` with the same options):

1. Copy the archive to the server and look inside: `sudo tar --zstd -tf wapa-box-settings-….tar.zst` (`BACKUP-INFO.txt` lists what's in it).
2. Stop what you restore: `sudo systemctl stop jellyfin wapa-box-auth` (and `seerr` or `jellyseerr`, `sonarr radarr prowlarr`, `shoko-server` if they're in it).
3. Unpack it somewhere private: `sudo mkdir -m 700 /root/restore && sudo tar --zstd -xf wapa-box-settings-….tar.zst -C /root/restore`.
4. Copy back what you want, keeping owners: for example `sudo cp -a /root/restore/var/lib/jellyfin/data/*.db /var/lib/jellyfin/data/ && sudo chown jellyfin:jellyfin /var/lib/jellyfin/data/*.db`; the same for `/var/lib/jellyfin/config`, `/etc/jellyfin`, `/var/lib/wapa-box-auth` (owner `wapa-auth`, folder 0700), `/var/lib/sonarr` and so on (owner: that service's user), and `/etc/wapa-box.conf` and the `/etc/wapa-box*` keys (root, 0600 for the keys). Delete any `*.db-wal` and `*.db-shm` beside a database you put back.
5. Run `sudo ./install.sh` once more (it picks up the restored `/etc/wapa-box.conf`), then start the services again, and `sudo rm -r /root/restore`.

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

## Minecraft server

Optional, and off unless you ask for it: a Minecraft server (Java edition) for friends, on this machine, managed from the **Minecraft** tab in Server tools. Without it, nothing of Minecraft is installed (no Java, no user, no service, no open port, no download) and the web app shows no trace of it. Turn it on with `sudo ./install.sh --with-minecraft`, or tick **Minecraft** in `./setup-tui.sh`, or say yes in `./setup.sh install`. It's remembered (`WITH_MINECRAFT` in `/etc/wapa-box.conf`).

**The server only starts once you agree to Mojang's EULA** ([aka.ms/MinecraftEULA](https://aka.ms/MinecraftEULA)). Read it; if you agree, add `--accept-minecraft-eula` (setup.sh and setup-tui.sh ask). wapa-box never accepts it for you. Without it, the server is installed but stays stopped, and the tab says why.

What `install.sh --with-minecraft` does:

- Fetches the server program: **Paper** by default (faster than Mojang's own, and takes plugins), the newest stable build of the pinned Minecraft version (26.3 for a new server), checked against the SHA-256 in PaperMC's API. `MC_SOFTWARE=vanilla` takes Mojang's own server instead, checked against the SHA-1 in Mojang's version list. A file that doesn't match isn't installed. The program is root's, in `/usr/share/wapa-box/minecraft`.
- Installs the Java that version needs from Arch's repos (`jre25-openjdk-headless` for 26.3), and `nftables`.
- Adds a `minecraft` user (no shell) and its folder, `MC_DIR` (`/srv/minecraft`), where the world, `server.properties`, the whitelist and any plugins live.
- Writes `wapa-box-minecraft.service`: Java as the `minecraft` user with `MC_MEMORY` of memory (`4G`; for example `sudo MC_MEMORY=6G ./install.sh`; it warns when that leaves less than 2 GB for the rest), sandboxed (it can write only its own folder; no new privileges, no devices, no capabilities), restarted if it crashes. Stopping sends `stop` over RCON, so the world is saved first.
- Sets up `server.properties` the first time: whitelist on and enforced, online mode on (Mojang accounts only). Always: RCON on port 25575 with a random password, for wapa-box's tab; query and the management server off. Minecraft opens RCON on every address, so the service adds a small nftables table of its own that drops port 25575 from anywhere but the server itself.
- Opens the game's port, TCP 25565, in wapa-box's firewall (`FIREWALL=on`) to the home network. With ufw or firewalld instead, open 25565 there yourself.

The version stays what it was installed with: later runs and updates keep it. **Paper's newer builds of the same version** come from the tab's **Update** (a world backup first, then the new build, then a restart if it was running). **A newer Minecraft version** is a choice of yours, because a world can't go back: `sudo MC_VERSION=26.4 ./install.sh` backs the world up first, then moves to it. An older version than the world's is refused. Mojang's own server has one build per version, so for it only `MC_VERSION` updates.

**The Minecraft tab** (`#/tools?minecraft`; admins with two-factor on, at home only, like the rest of Server tools; every action in `/var/log/wapa-box/admin-tools.log`) shows whether it's running, the version, who's online, the speed (ticks per second), memory, the address to join at, and where the world is. It has Start, Stop and Restart (Stop and Restart ask first when someone's playing); the console (the server's log, and one command at a time, like `list` or `say hello`); players (who's online, the whitelist to add and remove names, operators, kick); settings (message of the day, difficulty, game mode, max players, view distance, whitelist, PvP; some change at once, the rest at the next restart); **Friends outside**; world backups; and Paper updates.

### Friends joining

Add a friend's Minecraft name to the whitelist first (the tab's Players; names are letters, digits and `_`). At home they join at the server's address (the tab shows it), port 25565.

**Friends outside** the home network: turn on **Friends outside** on the tab (it asks first). That opens port 25565 to everyone in wapa-box's firewall. Then forward TCP port 25565 on your router to the server's home address, there, yourself: **wapa-box never changes the router**. Friends join at your home's public address or your domain. The whitelist is what keeps strangers out, so leave it on. Turning Friends outside off closes the port to the home network again; remove the router's forward too. No countries are blocked for Minecraft.

### World backups

**Back up now** on the tab writes `minecraft-world-<date>-<time>.tar.zst` to `MC_BACKUP_DIR` (`/srv/backups/minecraft`), keeping the newest `MC_BACKUP_KEEP` (7; both can go in `/etc/wapa-box.conf`). It holds the server's folder (the world, its settings, the whitelist, plugins), without what the server makes again by itself (libraries, logs). While the server runs, saving is paused for the copy (`save-off`, `save-all flush`, then `save-on`), so players can stay on. The archives are root's (0600, in a 0700 folder). Updates and version changes make one first.

To restore one, on the server:

1. Stop the server (the tab's Stop, or `sudo systemctl stop wapa-box-minecraft`).
2. Move the current folder aside: `sudo mv /srv/minecraft /srv/minecraft.old`.
3. Unpack the backup as the minecraft user: `sudo install -d -m 750 -o minecraft -g minecraft /srv/minecraft`, then `sudo zstd -dc /srv/backups/minecraft/minecraft-world-….tar.zst | sudo -u minecraft tar -xf - -C /srv/minecraft`.
4. Start it again (the tab's Start). Once it's fine, `sudo rm -r /srv/minecraft.old`.

### Turning it off

`sudo ./install.sh --without-minecraft` stops the server, takes away its service and the server program, and closes port 25565. **The world stays** in `MC_DIR` (`/srv/minecraft`), and its backups in `MC_BACKUP_DIR` (`/srv/backups/minecraft`); install.sh says where. `--with-minecraft` brings the server back with the same world. To remove them for good: `sudo rm -r /srv/minecraft /srv/backups/minecraft; sudo userdel minecraft`. Java stays installed (`sudo pacman -Rns jre25-openjdk-headless` removes it).

## Hardware transcoding

When a device can't play a file as it is, Jellyfin re-encodes it on the fly. A graphics card does that far faster than the CPU and leaves the CPU free; none of it needs a monitor. wapa-box sets it up and checks that it really works:

- **Drivers:** `install.sh` finds the graphics cards and installs what they need from the official repos: for Intel, the VA-API drivers, the Quick Sync runtimes, and OpenCL for HDR tone mapping (`intel-media-driver`, `libva-intel-driver`, `vpl-gpu-rt`, `intel-compute-runtime`); for AMD, Mesa's VA-API driver and Vulkan (`mesa`, `vulkan-radeon`); and `jellyfin-ffmpeg` and `libva-utils` for all of them. NVIDIA's driver depends on the card and the kernel and needs a restart, so `./setup.sh gpu` offers it instead: `nvidia-open` for the stock kernel, `nvidia-open-dkms` for others. Cards older than the GTX 16 and RTX 20 series need NVIDIA's older driver from the AUR, which it says.
- **Access:** the `jellyfin` user joins the `render` and `video` groups, and with NVIDIA, `nvidia-persistenced` keeps the driver ready, since no display does.
- **A real test:** `/usr/lib/wapa-box/gpu` runs `jellyfin-ffmpeg` as the `jellyfin` user and tries encoding (H.264, HEVC, AV1), reads which formats the card decodes (with NVIDIA, by decoding small samples), and checks HDR tone mapping (OpenCL on Intel, Vulkan on AMD, CUDA on NVIDIA). On Intel it uses Quick Sync where that works and VA-API otherwise; on AMD, VA-API; on NVIDIA, NVENC. With more than one card, AMD comes first, then Intel, then NVIDIA. It runs at install, at every boot (`wapa-box-gpu.service`, since a kernel or driver update can change things), and after system updates, and writes `/var/lib/wapa-box/gpu.json`.
- **Turning it on:** `./setup.sh gpu`, or **Turn on** on the System page, gives Jellyfin exactly what the test found to work: the method and device, the formats to decode, whether to encode HEVC and AV1, and tone mapping. Jellyfin's other transcoding settings stay as they are.

The System page's **Server status** box says whether Jellyfin transcodes on the GPU, what the card can do, or what's wrong (no driver, no render device, the `jellyfin` user locked out, an encoder that doesn't work). If Jellyfin is set to a GPU that stopped working, for example after a driver update, it offers **Turn off** so videos don't fail, and **Test again** reruns the test after a fix.

## Running headless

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

## TV screen (kiosk)

Optional. If the server sits by the TV, it can show wapa-box full-screen on it from the moment it starts, with no desktop and no login, and a remote drives it. Phones and computers keep using wapa-box as before. `./setup.sh kiosk` asks (the answer is no unless you say yes), or run `sudo ./install.sh --with-kiosk`. It starts at the next boot, so a desktop you're using isn't cut off.

What it sets up:

- **greetd** becomes the display manager (the one it replaces is remembered). At boot it signs in **wapa-tv**, a user with no password and no sudo, and runs `/usr/lib/wapa-box/kiosk`.
- That runs **Chromium** full-screen in **cage**, a compositor that shows one app and nothing else, at `http://127.0.0.1:<port>/?tv`. If the browser closes or crashes, it starts again; if it keeps closing within seconds (often because no screen is connected), it stops, and greetd shows a text login instead.
- **Size:** wapa-box is drawn for about 1280 pixels across, which reads well from the sofa: 1.5 times as big on a 1080p TV and 3 times on 4K. `KIOSK_SCALE=2` in `/etc/wapa-box.conf` (or `sudo KIOSK_SCALE=2 ./install.sh`) sets it yourself.
- **Locked down:** a Chromium policy (`/etc/chromium/policies/managed/wapa-box.json`) lets it open wapa-box and nothing else, with no downloads or developer tools.
- **Sound and fonts:** PipeWire for sound (if it plays through the wrong output, pick HDMI once with `wpctl set-default`), and Noto fonts, including Japanese, so titles don't turn into boxes.
- **Video:** Chromium decodes on the GPU where it can (VA-API), and since it sits next to Jellyfin, more files play without transcoding.
- **Games:** with `--with-games` too, games can play on the TV itself, in RetroArch ([Play on TV](#play-on-tv)).

The TV opens wapa-box in **TV mode**, a switch in Settings → Browsing that any browser on a TV can use. Arrow keys always move (any remote that acts as a keyboard works, and so does a gamepad: see [Games](#games); pair Bluetooth ones in [Server tools → Bluetooth](#bluetooth-controllers-and-remotes-server-tools)); a remote's Back, Home and Search keys, and its Menu key on the TV, do what they say, the focus outline is strong enough to see from across the room, Backspace goes back, the mouse pointer hides after two seconds, and links to other sites (the Arch news, a Jellyseerr elsewhere) say where they go instead of stranding the TV there.

Text boxes and dropdowns work with just arrows, OK and Back, on the TV and with arrow keys anywhere else. Arrows stop on a text box without typing in it; OK starts typing, which brings up a TV's on-screen keyboard (Android TV and Google TV have one; a real keyboard just types). While typing, Up and Down leave the box, Left and Right move the cursor and leave at either end, Back (Escape) stops typing and keeps the text, and Enter searches or sends as before. On a dropdown, OK opens its list, where the arrows and OK pick; arrows elsewhere move past it.

Sign in once on the TV; it remembers. For maintenance, Ctrl+Alt+F2 opens a text console beside it, and SSH works as usual. The System page shows whether the TV screen is showing wapa-box, with a button to restart it; its log is `/var/lib/wapa-tv/kiosk.log`. `sudo ./install.sh --without-kiosk` (or `./setup.sh kiosk` again) turns it off from the next boot and brings back the display manager it replaced, or the console if there was none. Uninstalling wapa-box does the same. The `wapa-tv` user and its browser profile stay until `sudo userdel -r wapa-tv`.

The headless step's "start without the desktop" doesn't apply with the TV screen on: the server boots to the TV screen instead.

## Android and Google TV app

An app for Android phones and tablets, Android TV and Google TV (Android 8.0 or newer) that shows wapa-box full screen, with no browser around it. Inside is wapa-box's own web app in Android's WebView, so it works as the site does, and a wapa-box update reaches the app without a new APK. It talks HTTPS only, so HTTPS has to be on first (`./setup.sh https`). The app is in `android/`; it is new and hasn't been tried on a real phone or TV yet.

**Getting it.** GitHub builds it (`.github/workflows/android.yml`) whenever something in `android/` changes, and on demand: Actions → Android app → Run workflow. Open the run and download the APK under Artifacts: `wapa-box-0.1.<build>.apk`, or `wapa-box-0.1.<build>-debug.apk` until the signing secrets are set (see Signing below). Only people signed in to GitHub can download it, and GitHub keeps it 30 days.

- **On a phone:** open the downloaded APK and allow installing from that app (the browser or Files) when Android asks, once.
- **On a TV:** Android TV and Google TV have no browser to download with. From a computer: turn on Developer options on the TV (in Settings, under About, press OK seven times on Build or Android TV OS build), turn on USB or network debugging there, then `adb connect <the TV's address>` and `adb install wapa-box-0.1.<build>.apk`. Or copy the APK to a USB stick or a cloud drive and open it with a file manager app from the Play Store.
- **Updates:** install the newer APK over the old one; the sign-in stays. Android only takes it when the same key signed both. The app's version is on its first screen and in the question Back asks before leaving.

**First run.** The app asks for the server's address: its HTTPS name, like `wapa.example.com` (with `:port` when it isn't 443). It checks that the name exists, that the server answers over HTTPS with a certificate Android trusts (a self-signed one won't do), and that it's wapa-box (its `manifest.webmanifest` names it), and says which of these failed if one did. Then sign in as in a browser: password and two-factor code, QR login, or a setup link. The app keeps the sign-in the way a browser does (cookies and the site's storage, on the device only, never in a backup); it never sees the password. The only thing it stores itself is the server's address.

**On a TV** it opens wapa-box in TV mode (`?tv`, as the TV screen does), so the remote works as described in [TV screen](#tv-screen-kiosk): arrows, OK, Back, and the on-screen keyboard for text boxes. The easiest sign-in is QR login: the TV shows a QR code and a six-digit code. Scanning the QR code with a phone's camera opens it in the phone's browser, which works if that browser is signed in to wapa-box. In the app on a phone, go to Settings → Sign-in security → Sign in another device and type the code instead. **On a phone or tablet** it opens the usual layout.

**Back** (the remote's Back button, or the phone's back gesture), one step at a time:

1. Leaves full screen.
2. Closes what's open on the page: stops typing in a text box, closes a dialog, the bell or the connection panel, or the player's menu. This is the same Back the remote and the gamepad use (`backInPage()` in `web/js/remote.js`).
3. Goes to the previous page.
4. With no previous page, goes to the front page.
5. On the front page, asks whether to leave the app. That question also shows the server's address and the app's version, and has **Server address** to switch to another server.

**Video** plays as in Chrome on the same device: direct play where the device can, otherwise Jellyfin's transcode through hls.js. Full screen covers the whole screen (a phone turns sideways), the screen stays on while a video plays, and videos pause when the app goes out of sight (Home, another app). If the server can't be reached, the app says why, with **Try again** and **Server address**.

**What stays in the app:** only the pages at the server's address. Links to other sites, and mail and phone links, open in the app that handles them, usually the browser; a TV often has no browser, and then the app says so (TV mode already shows where such links go). Anything else (`file:`, `javascript:`, `intent:`) opens nowhere. Uploads (a `.torrent`, a screenshot for What anime) use Android's file picker. Downloads (from the Files page or a settings backup) don't work in the app yet: use a browser for those.

What the app may do: it asks Android for the network and nothing else (no camera, microphone, location or storage), allows no plain HTTP (not even to the home network), opens no files of its own, and gives the page no way to call into the app. It only runs small scripts of its own in the page: asking `backInPage()` for Back, whether a video is playing, and pausing videos. Debug builds can be inspected from Chrome on a computer (`chrome://inspect`); release builds can't.

**Signing** (once, by the owner). Android installs an update only when the same key signed it, so release builds need one key, kept for good. The workflow signs with it when four repository secrets are set. Without them it builds a debug APK instead: it's called "wapa-box debug", installs beside the release app, and its key is a throwaway one that can change between builds, so a newer debug APK may refuse to install over an older one until the older one is uninstalled (which signs it out).

1. Make the key on your own computer. With a JDK: `keytool -genkeypair -keystore wapa-release.jks -alias wapa -keyalg RSA -keysize 4096 -validity 10000` (it asks for a password and a name). Without one, `openssl` does it too: `openssl req -x509 -newkey rsa:4096 -days 10000 -nodes -subj "/CN=wapa-box" -keyout key.pem -out cert.pem`, then `openssl pkcs12 -export -name wapa -inkey key.pem -in cert.pem -out wapa-release.jks` (it asks for the password), then delete `key.pem`.
2. Turn it into text: `base64 -w0 wapa-release.jks` on Linux, or `[Convert]::ToBase64String([IO.File]::ReadAllBytes("wapa-release.jks"))` in PowerShell.
3. On GitHub: the repository's Settings → Secrets and variables → Actions → New repository secret, four times:
   - `ANDROID_KEYSTORE_BASE64`: the text from step 2.
   - `ANDROID_KEYSTORE_PASSWORD`: the password.
   - `ANDROID_KEY_ALIAS`: `wapa`.
   - `ANDROID_KEY_PASSWORD`: the password again (these keystores use one password for both).
4. Keep `wapa-release.jks` and its password somewhere safe outside the repository (a password manager). A lost key means the next APK, signed with a new one, only installs after uninstalling the app. `android/.gitignore` keeps `.jks` files out of git.

The next run then builds `wapa-box-0.1.<build>.apk`, signed, and its log shows the key's SHA-256 fingerprint, the same on every release. The release app is separate from the debug one: install it, sign in, and uninstall "wapa-box debug". Pull requests from forks never get the secrets, so they build debug APKs.

**Limits of this first version:** Android 8.0 or newer, so a Fire TV with Fire OS 6 or older can't install it. The page runs in the device's Android System WebView: keep it updated (Play Store), since an old TV's WebView can be years behind. On a 1080p TV, Android usually draws the site about 960 pixels across (twice its size), a little bigger than the TV screen's 1280. [Saved on this device](#saved-on-this-device) works in the app as it does in Chrome, since the WebView keeps the site's storage and its service worker: with no connection, the app opens wapa-box's Saved page instead of its can't-reach message (once wapa-box has been opened in the app with a connection). That hasn't been tried on a phone yet either. Not yet: picture in picture, the app checking for its own updates, and a built-in player (PLAN 2.8) for what the WebView can't do: HDR, surround sound passed through to the TV or receiver, and formats the device's Chrome can't play directly, which Jellyfin transcodes for now.

## When something goes wrong

| Where | What's in it |
| --- | --- |
| `./setup.sh check` | Looks for common problems and offers to fix them (see [Guided setup](#guided-setup)). |
| `~/.cache/wapa-box/setup.log` | Everything the setup wizard showed. |
| `/var/log/wapa-box/install.log` | Everything `install.sh` printed. |
| `/var/lib/wapa-tv/kiosk.log` | The TV screen: when the browser started and closed, and why it stopped; with Play on TV, which games started and ended, why one didn't start, and whether its save went back. |
| `/var/lib/wapa-box/system-update.log` | The last system update's output (also on the System updates page); the one before is `system-update.log.1`. |
| **Settings → System log** | The last 50 problems the app ran into in this browser: failed requests to Jellyfin, Jellyseerr, or Transmission, and script errors. Sign-in tokens are blanked out, so it's safe to copy into a bug report with the Copy button. |
| `journalctl -u <service> -e` | Each service's own log, for example `jellyfin`, `nginx`, `transmission`, `shoko-server`, `wapa-box-updates`, or `wapa-box-auth` (sign-ins and why they were refused, without names, passwords, or codes). |

## Accessibility

**Settings → Accessibility** has switches that apply straight away, are saved in each browser, and also work on the sign-in screen. They're kept apart from the theme, so changing or sharing a theme leaves them alone.

| Switch | What it does |
| --- | --- |
| Dyslexia-friendly font | Uses [OpenDyslexic](https://opendyslexic.org) for all text, and drops the all-caps and wide letter spacing, which are harder to read with dyslexia. The font ships with wapa-box (SIL Open Font License, `web/fonts`), so it works without internet, and a browser only downloads it when the switch is on. |
| Plain font | The device's everyday font instead of the terminal and pixel fonts. |
| Larger text | Text and controls a quarter bigger. |
| High contrast | Brighter secondary text and borders, artwork in its own colors, and no scanline overlay. |
| Calm screen | No flicker, static, glitches, scanlines, or animation. The effects also stop when the device asks for reduced motion. |
| Bold focus outline | A thick outline around whatever the keyboard or remote has selected. |
| Underline links | So links don't depend on color alone. |
| English labels only | Hides the German sub-labels. |

## Custom colors

Open **Settings** in the menu.

- **Presets:** Signal (the default), Rust, Amber, Phosphor, Coolant, Bone, and two purples: Ultraviolet (vivid violet) and Nightshade (soft lavender).
- **Colors:** six color pickers: Signal (the accent), Background, Text, Dim text, Alert, and Glitch. Borders, panels, glows, and the artwork tint are mixed from these, so the whole UI follows. Text on accent-colored buttons switches between dark and light to stay readable, and where the accent or alert color is used for small text (labels, links, errors) it's lightened just enough to reach a 4.5:1 contrast (WCAG AA); bars, borders, and buttons keep the exact color. A line under the pickers says whether all text reads clearly, and warns when text or dim text is hard to read on the background. Every preset passes.
- **Effects:** scanlines (with the vignette), flicker and static, phosphor glow, duotone artwork, dither, and low-res artwork (small images scaled up with hard pixels, like low-poly games). Scanlines and glow start off, for the brighter, cleaner look of the redesign; turn them on for the full CRT.
- **Theme code:** copy your theme as a short code to paste on another device, or load one someone sent you. **Reset to default** clears everything.

Themes are saved per browser (in `localStorage`). To change the default for everyone, edit the six `--c-*` colors at the top of `web/css/tokens.css` (as `#rrggbb`) and run `sudo ./install.sh` again.

## Playback

Every title plays through Jellyfin's own playback handshake, so the server knows what this browser can decode. The browser says which codecs it plays (H.264, HEVC, AV1, VP9, AAC, Opus, and so on), and Jellyfin answers with the versions and streams. Playback then uses one of two paths:

- **Direct play:** the file itself, when the browser can play it. Nothing is re-encoded.
- **Transcode:** Jellyfin re-encodes to H.264 and AAC in HLS at the chosen quality. Used for MKV and other files the browser can't play, and for quality levels below the file.

**Quality** (the picker in the player; the default is in Settings):

- **Auto** (the default) times how fast the server sends 2 MB to this browser, and plans with 75% of that speed. It plays directly when the file fits, and otherwise picks the best level that fits. On a fast connection it reaches 4K at 120 Mbps. If playback stalls three times within 30 seconds, Auto steps down below the bitrate that stalled. The lowered level stays until you pick a quality again or reopen the video. The Info panel shows the measured speed and the current choice.
- **Maximum:** the original file when the browser can play it, otherwise a transcode at up to 200 Mbps.
- **Fixed levels:** 4K at 120 Mbps, 1080p at 40 and 20, 720p at 8, 480p at 3, and 360p at 1.5. Levels taller than the file are hidden.

The quality you pick in the player becomes your default, as does the subtitle language. Both are also in Settings.

**Versions:** when a title has several files (for example a 4K remux and a 1080p web file), a version picker appears. Changing it resumes at the same point. Each version's resolution, HDR, and audio show on its detail page as tags: 4K, 1080p, HDR10, Dolby Vision, 5.1, and Subs.

**Subtitles:**

- **Text subtitles** (SRT, WebVTT, and so on) are drawn by the browser, so the browser's own captions menu works too. Their size, background, and color come from Settings.
- **Styled subtitles** (ASS and SSA, which most anime releases use) keep their look: signs placed and angled where they belong, the release's own fonts, colors, fades, and karaoke. They're drawn over the video by [JASSUB](https://github.com/ThaUnknown/jassub), libass compiled to WebAssembly, the same renderer Jellyfin's own web app has used. It ships with wapa-box in `web/vendor/jassub` (about 4 MB, LGPL, see its `LICENSE` and `COPYRIGHT`) and only downloads the first time a styled track plays. Fonts packed into the file (MKV attachments) are loaded for it. Subtitle timing works as for other subtitles. **Settings → Playback → Anime subtitles (ASS)** chooses between this (Styled, the default), Burned in by the server (for weak devices; it costs a transcode), and Plain text. If styled drawing fails, the player falls back to plain text and says so.
- **Picture subtitles** (PGS and VobSub, the image kind on Blu-rays) can't be drawn by a browser. Choosing one burns it into the picture, which makes the server transcode. The picker marks them "burn-in".
- **Timing:** the − and + buttons, or `[` and `]`, shift subtitles by half a second. `\` resets them.
- **Language:** the subtitle you pick is remembered, and the next title with that language turns it on. Choosing Off is remembered too. Settings sets a default language.
- **Find subtitles:** searches the subtitle providers installed in Jellyfin (for example OpenSubtitles) for the chosen language, and downloads one. Jellyfin needs a provider plugin and your account must be allowed to download subtitles. Downloaded subtitles are then chosen automatically.

**Fallback:** if a browser claims a file but can't decode it, the player transcodes that version instead, and the message says so.

**The controls** are wapa-box's own, drawn over the picture in the style of Signalis's readouts, laid out like Deus Ex's menus, with VA-11 Hall-A's chunky pixel buttons. They fade three seconds into playback and come back when the mouse moves, the screen is tapped, or a key is pressed; while paused they stay.

- **Along the bottom:** a large clock, the chapter playing, and the timeline: cut into segments, with a mark where each chapter starts and intros, recaps and credits shaded. Hovering or dragging shows the time, the chapter, and a picture of that moment (Jellyfin's trickplay images; install.sh asks Jellyfin to make them, overnight, for every library). Under it: Play, back and forward 10 seconds, Audio, Together, Next, Cast or AirPlay (when there is a TV to cast to; see [Casting](#casting)), the volume, and fullscreen. The fine print under that says what's playing and how (quality, codecs, direct or transcoded).
- **The menus** (the icons at the top right) open a panel over the right side of the picture: **Audio and subtitles** (tracks, subtitle timing, Find subtitles), **Quality, speed, and more** (quality, version, speed, sleep timer, night mode, picture-in-picture), **Chapters**, and the playback info readout. The chosen row is lit.
- **With a remote:** OK (Enter) moves to the controls; the arrows then move between buttons and through the menus, OK picks, and Back (Esc) closes a menu, then leaves the controls so the arrows seek again.
- **Accent:** the theme's signal color, or gold or pink, in **Settings → Playback → Player accent**.

**Player extras:**

- **Speed:** 0.5× to 2×. `<` and `>` step through the speeds.
- **Chapters:** when the file has them, a menu that jumps to each one and follows playback, and marks on the timeline.
- **Sleep timer:** 15, 30 or 60 minutes, or the end of the episode, which stops without offering the next one.
- **Night mode:** a compressor that narrows the gap between loud and quiet parts. Browsers only allow sound processing after a click or key press, so it starts on your first click. Settings can turn it on by default.
- **Picture-in-picture:** `P`, where the browser supports it.
- **Remembered choices:** the audio and subtitle you pick are remembered for the rest of the show, and as the default for movies. Settings sets the default audio language, and subtitles prefer full tracks over SDH (hearing-impaired) ones.
- **Start over:** a button on partly watched movies. It plays from the beginning and keeps the saved position.
- **Watch together:** Jellyfin's SyncPlay. **Watch together** on a title page (or **Together** in the player) lists the groups on this server and starts or joins one; the group's video opens where the group is. Play, pause and seek act for everyone at the same moment (each browser measures how far its clock is from Jellyfin's), anyone still loading holds the group until they're ready, and a player more than a second off jumps back in step. The panel under the player shows who's watching and has **Leave**; leaving the player leaves the group too. In a group the speed stays at 1×, and the next episode goes to everyone (no countdown). Each account needs Jellyfin's SyncPlay permission (*create and join*, or *join only*); without it the dialog says so. One video at a time for now.

**Keyboard:** Space or K play and pause, ← → (or J L) jump 10 seconds, ↑ ↓ volume, M mute, F fullscreen, C cycle subtitles, [ ] and \ subtitle timing, < > speed, P picture-in-picture, I info, S skip, N next episode, Enter the controls, Esc close a menu. The volume is remembered.

**Skip and next:** a button appears during intros, recaps, previews, and credits when Jellyfin marks them. That needs Jellyfin 10.10 or newer with a plugin that detects them, such as Intro Skipper. During credits the button goes to the next episode. Settings can skip intros automatically, and can turn off the next-episode countdown.

### Casting

The player can send a video to a TV: a **Chromecast or Google TV** from Chrome or Edge (on a computer or an Android phone), or an **Apple TV** (AirPlay) from Safari (on a Mac, iPhone or iPad). The button is in the controls, next to the volume, and shows only when the browser finds a TV on the network. The video menu's **Cast** row says why there's no button when there isn't one.

**Chromecast and Google TV:**

- Press **Cast** and pick the TV. It plays from where the video was, and this device stops playing. The player shows a **Playing on (TV)** panel with play and pause, back and forward 10 seconds, the timeline, the TV's volume, the subtitles, the audio track, **Next** for the next episode, and **Stop**. The keys work as usual (space, arrows, M, N).
- **Stop** stops the TV, and the video is back on this device, paused where the TV was, with the audio and subtitles chosen on the TV.
- Watch progress keeps going to Jellyfin while the TV plays, even after you leave the player page, so Continue watching and the watched marks stay right. Opening another video while the TV is connected plays it on the TV.
- Text subtitles (SRT, ASS and the rest) show on the TV as plain text, and switch without stopping. Styled ASS loses its look on the TV. A picture subtitle (PGS) is burned into the picture by the server, so choosing one reloads the video on the TV from the same moment. A new audio track does the same.
- The TV plays the file itself when it can (H.264 with AAC or MP3 in MP4). Anything else, Jellyfin transcodes to HLS at 1080p and 20 Mbps.
- Chrome casts only from a secure page, so it needs wapa-box's HTTPS address (`./setup.sh https`). On the plain home address, the Cast row says to open the HTTPS one.
- Casting uses Google's Cast code (`cast_sender.js` from `www.gstatic.com`). It's the one script wapa-box loads from outside, and only Chrome and Edge load it, when the player opens. The page's security rules (CSP, in `nginx.conf`) allow Google's three Cast folders on `www.gstatic.com`, the Chromecast extension that older Chrome versions use, and nothing else from outside. The TV runs Google's Default Media Receiver, so nothing needs registering with Google.

**Apple TV (AirPlay):** press **AirPlay** and pick the Apple TV in Safari's own list (or use Control Center). Safari's own controls stay in charge. Subtitles drawn by the page (text and styled ones) stay on the phone or Mac and don't reach the TV; burned-in picture subtitles do. To see subtitles on the Apple TV, pick a subtitle that burns in, or set styled subtitles to **Burned in by the server** in Settings.

**How the TV gets the video without the password or token.** The TV never gets your account's token, and no token is ever put in an address:

1. When you press Cast, the page asks the sign-in service for a cast link (`POST /auth/cast/new`). The service checks with Jellyfin that your account can see the item. It then makes a random link id, good for that one item, for 4 hours plus the item's running time. Links live in the service's memory only, so restarting it ends them all.
2. The TV loads `https://(your HTTPS name)/cast/(link id)/Videos/...`. nginx asks the sign-in service about every request (`auth_request`). If the link is good and the address is for its item, the service answers with your token in a header. nginx passes that token to Jellyfin as the sign-in and drops everything else the TV sent, except the range it asks for.
3. HLS playlists and their pieces, the subtitles (as WebVTT), and the poster work the same way under the same link. Nothing else does: Jellyfin's other addresses under `/cast/` get 404.
4. The service refuses the options that would make Jellyfin write the token into a playlist. nginx also strips the token out of every text answer, as a second guard.
5. **Stop**, the end of the episode, or a new video ends the link. Signing out ends every link that sign-in made.

The link is visible to anything on the home network that reads the Chromecast's status (as any cast address is). It plays only that one item, and for a few hours at most.

**The TV's address.** The TV loads the video from the HTTPS name, the same address you use from outside. At home that only works if your router sends its own public address back inside the network. This is called NAT loopback or hairpin NAT. Many routers do it, but not all, and a second router in front (an ISP gateway not in passthrough) can stop it. To check, open the HTTPS address on a phone on the home Wi-Fi. If it loads, casting will work. If it doesn't, casting doesn't either: wapa-box doesn't change the router, so turn on NAT loopback (or a local DNS entry for the name) in the router yourself. Away from home, casting still works, but the TV has to be on the same network as the phone (a hotel TV on your phone's network, say), and it loads the video over the internet. The panel says so.

**DLNA** stays off on purpose. It shares the library with anything on the network without a sign-in. The cast links above give a TV one item for a few hours instead.

### Saved on this device

A movie or an episode can be saved to a phone, tablet or laptop and watched there with no connection: on a plane, on a train, or where the Wi-Fi is bad. It's kept in the browser's own private storage on that device, not as a file in Downloads, and only wapa-box on that device can play it. It works the same in the [Android app](#android-and-google-tv-app).

- **Saving:** **Save to this device** on a movie's or an episode's page opens a dialog with the version (when there are several), the quality with the size of each, the audio track, and the subtitle to show. **Original file** is the file itself, with its exact size, offered when this browser plays it as it is. The others are smaller copies that Jellyfin makes for this device (H.264 and stereo AAC in MP4): 1080p at about 8 Mbps, 720p at about 3, and 480p at about 1.5, with an estimated size, never taller or richer than the file. Another audio track than the file's default, or a picture subtitle (PGS), needs a smaller copy, since it's mixed or burned in. Every text subtitle is saved too, as WebVTT, to turn on or off while watching, and so is the poster.
- **Save season**, above a show's episodes, saves the ticked episodes one after another at one quality, with the audio and subtitle languages last picked for that show (or the ones in Settings). Saved episodes get a mark on their picture.
- **The Saved page** (in the menu once something is saved) lists what's on this device, with the size of each and the total, and what's still coming, with pause, resume and cancel. One title saves at a time, and the rest wait in line. A save carries on after leaving the page, and the next time wapa-box opens if the tab was closed. An original that was cut off carries on from the byte it stopped at; a smaller copy starts again. If the connection drops, the save pauses and carries on by itself when it's back. **Delete** and **Delete all** free the space; the titles stay on the server.
- **Watching:** playing a saved title plays the copy on this device, with or without a connection, from where you stopped (here or on another device, whichever was later). **Stream from the server** plays the server's copy instead. Where you stop goes to Jellyfin as soon as the server can be reached, so Continue watching and the watched marks stay right on the other devices; if the title was played further somewhere else meanwhile, that place wins.
- **With no connection** wapa-box still opens, and goes to the Saved page when the server can't be reached. A service worker (`web/sw.js`) keeps the app's own files on the device for this. It asks the server first every time, so updates show up as before, and it never keeps anything from Jellyfin, the sign-in service or the other services, nor an address with a sign-in in it.

**What it needs:**

- HTTPS (`./setup.sh https`), or the page opened as `localhost`: browsers only keep this storage for secure pages. On the plain home address the button doesn't show, and the Saved page says why.
- A current browser: Chrome, Edge, Firefox, or Safari 16.4 or newer (iPhone and iPad included).
- The account's **Allow media downloading** in Jellyfin (Dashboard → Users → the user, on by default). Without it the buttons don't show, and Jellyfin refuses the download anyway.
- Room on the device. The dialog shows how much the browser allows this site and warns when a title may not fit. wapa-box asks the browser to keep the saves when the device runs low on space; the Saved page says whether it agreed. Safari may clear a site's storage when it isn't opened for weeks, which adding wapa-box to the Home Screen avoids.
- For smaller copies, Jellyfin's **Throttle transcodes** (Dashboard → Playback → Transcoding) left off, as it is by default. With it on, Jellyfin makes a copy no faster than it plays, so a 45-minute episode takes about 45 minutes to save.

**Limits of this first version:** a saved title plays in a plain player (the browser's own controls), without skip intro, chapters, or the next episode. Styled ASS subtitles are saved as plain text. Saving is off in TV mode, and a saved copy isn't used for watching together. A smaller copy is Jellyfin's MP4 made as it's sent; wapa-box fills in its length once it's complete, but jumping ahead in one hasn't been tried against a real Jellyfin yet (an original file seeks as usual).

## Subtitle downloads

wapa-box doesn't contact OpenSubtitles itself. The "Find subtitles" button asks Jellyfin, which uses its subtitle plugins. That keeps your OpenSubtitles account and download limits on the server, and works for every device. To set it up:

1. In Jellyfin, open **Dashboard → Plugins → Catalog** and install **Open Subtitles**. Restart Jellyfin when it asks.
2. Open the plugin's settings and sign in with your OpenSubtitles.com account (the free account is enough for personal use).
3. For each library, open **Dashboard → Libraries → (the library) → Subtitle downloaders** and tick the provider. Menu names can differ between Jellyfin versions, so look for the same options if they've moved.

After that, "Find subtitles" in the player lists results for the language you choose, with exact matches first. Downloaded subtitles are chosen straight away.

Other options, which I looked at and didn't build in: **Bazarr+** (a Jellyfin plugin that links to a Bazarr server, for managed subtitle searches across a library) and **WhisperSubs** (generates subtitles from the audio with a local model, for titles with none). WhisperSubs is heavy on the CPU, so it suits a box like yours only if you want subtitles for everything.

## Look

- **Palette:** near black and signal red, with bone text. Red marks anything live: the active menu row, focus, progress, and buttons.
- **Type:** Share Tech Mono for UI text and VT323 for titles. The wide menu carries small German sub-labels, like the bilingual signage in the game.
- **Status line:** the heart-monitor trace in the top bar is a live reading of the connection to the server. Every request to Jellyfin is timed (a small ping fills quiet stretches), and each beat on the trace is one answer: taller for a slower answer, flat when there was none, jagged for a stutter during playback. Beside it is the typical answer time, or Slow, Weak, or Lost. Clicking it shows the numbers: answer times, unanswered requests, and stutters and dropped frames for the last video. It's compact on phones and beats faster while a page loads.
- **Pixel icons:** the menu, section headings, and empty states use hand-drawn 12×12 pixel icons in the style of the game's item sprites: a radio tower (its beacon blinks and its arcs pulse in the top bar and on the sign-in screen), a safe-room radio for Continue watching, a cassette for episodes, an ID card for cast, a white flower for favorites, and a static-filled monitor when something can't load. They're original drawings, not game assets, and they take the theme's colors.
- **Signage:** section headings carry German sub-labels like the menu, title pages get an archive stamp with a catalogue number and barcode, and the wide menu ends in an ID card: your user name, User or Admin (with a clearance level), the link (OK, Slow, Weak or Lost, and Home or Away), free space on the media disk with a bar (admins), and a hazard stripe. A line of fine print along the bottom of wide windows shows the signal, Jellyfin's version, and the keys.
- **Artwork:** drawn as a red-and-black duotone with dither and scanlines, and shown in full color on hover or focus. Cards have corner brackets.
- **CRT overlay:** scanlines, vignette, and a faint flicker over the whole page (scanlines and vignette are off by default), plus a burst of static and a color-fringe glitch when a page comes in. Reduced motion turns these off.
- **Navigation:** bottom bar on phones, icon rail from 600px, labelled menu list from 840px.
- **Feedback:** segmented loading bar at the top, terminal-style snackbars, and a boot log on the sign-in screen.

## Files

- `setup.sh`: the guided setup: GitHub, install, Jellyfin's first run, libraries, plugins, hardware transcoding, Shoko, Jellyseerr, automation, headless, the TV screen, sign-in security, HTTPS, and the check-and-repair step; also `./setup.sh unlock NAME` and `./setup.sh vpn`.
- `install.sh`: Arch installer, updater, and uninstaller.
- `check-updates.sh`: the daily update and lockdown check (with the certificate, the firewall, and the open ports); installed as `/usr/lib/wapa-box/check-updates` with `wapa-box-updates.timer`.
- `system-update.sh`: runs every update for the System updates page, or wapa-box alone (`system-update wapa`); installed as `/usr/lib/wapa-box/system-update` with `wapa-box-system-update.service` and `wapa-box-wapa-update.service`.
- `system-trigger.sh`: answers the System updates page's buttons; installed as `/usr/lib/wapa-box/system-trigger` with `wapa-box-trigger.socket`.
- `autoupdate.sh`: automatic wapa-box updates; installed as `/usr/lib/wapa-box/autoupdate` with `wapa-box-autoupdate.timer`.
- `.github/workflows/tests.yml`: runs every test on GitHub for each push and pull request: the unit tests, the sign-in service's tests, `bash -n` and shellcheck on the scripts, nginx's check of the site, and the browser tests. It fetches the code with plain git, since the repository uses git's SHA-256 format, which `actions/checkout` can't fetch yet. Automatic updates wait for it to pass.
- `.github/workflows/android.yml`: builds the Android app when `android/` changes, or by hand: its unit tests, Android's lint (reported, not failing yet), and the APK, kept with the run for 30 days. Signed with the release key from the repository's secrets when they're set, otherwise a debug build (see [Android and Google TV app](#android-and-google-tv-app)).
- `android/`: the Android and Google TV app (Kotlin, one app for both): `app/src/main/kotlin/box/wapa/app/` has `SetupActivity` (the server's address and its check), `MainActivity` (the WebView, Back, full screen, keeping the screen on, the file picker), `Server.kt` (reading an address, and which links stay in the app), `ServerCheck.kt` (is it wapa-box), `Page.kt` (the scripts the app runs in the page) and `Saved.kt`; `app/src/test/` has their unit tests (JUnit, no device needed). Built with Gradle 9.6.1 and the Android Gradle plugin 9.5.3, with no Gradle wrapper in the repository. The icons are drawn from `web/icons/icon.svg`.
- `autoimport.sh`: imports finished downloads that Sonarr and Radarr don't know about; installed as `/usr/lib/wapa-box/autoimport` with `wapa-box-autoimport.timer` when Sonarr or Radarr is there.
- `diskhealth.sh`: free space per filesystem and each disk's SMART health, for the System page's Disks box and the admins' bell; installed as `/usr/lib/wapa-box/diskhealth` with `wapa-box-diskhealth.timer` (every 30 minutes). It only reads, and leaves sleeping disks asleep.
- `samba.sh`: Samba shares for the server tools' Shares tab (smb.conf, the shares, share users); installed as `/usr/lib/wapa-box/samba`, used by `--with-samba`.
- `minecraft.sh`: the Minecraft server (see [Minecraft server](#minecraft-server)): setting it up (the user, the checked server program, the sandboxed service), and the Minecraft tab's server side (status, console, players, settings, world backups, Paper updates, friends outside); installed as `/usr/lib/wapa-box/minecraft` by `--with-minecraft`.
- `minecraft-rcon.py`: talks to the Minecraft server over RCON (on 127.0.0.1, with the password in `server.properties`), and reads and checks `server.properties`; used by `minecraft.sh` and the service's stop, installed as `/usr/lib/wapa-box/minecraft-rcon`. Python's standard library only.
- `bluetooth.sh`: the Bluetooth tab's server side (see [Bluetooth controllers and remotes](#bluetooth-controllers-and-remotes-server-tools)): BlueZ through `bluetoothctl`, set up when first used; installed as `/usr/lib/wapa-box/bluetooth`.
- `drives.sh`: the Drives tab's server side (see [Adding a drive](#adding-a-drive-server-tools)): setting a disk up or using it as it is, the fstab lines, Jellyfin's library folders and Sonarr's and Radarr's root folders, moving downloads and media onto a drive; installed as `/usr/lib/wapa-box/drives`.
- `backup.sh`: settings backups and btrfs snapshots for the Backups tab; installed as `/usr/lib/wapa-box/backup`, with `wapa-box-backup.timer` (off until switched on there) and `wapa-box-download.socket` for downloading a backup.
- `ask-for-peers.sh`: asks trackers for more peers for stuck downloads; installed with a 30-minute timer by `--with-transmission`.
- `vpn.py`: the optional VPN for downloads (see [VPN for downloads](#vpn-for-downloads)): checks and saves Proton's WireGuard config, sets up the namespace and the tunnel, and its watcher keeps the port forwarded (NAT-PMP) and the tunnel up; installed as `/usr/lib/wapa-box/vpn` with `--with-transmission` (it does nothing until `--with-vpn` adds its units).
- `access.sh`: answers nginx's question of what an account may do; installed as `/usr/lib/wapa-box/access` with `wapa-box-access.socket`.
- `tr-filter.py`: what accounts that aren't Jellyfin admins may send to Transmission (only the calls and arguments the Downloads page uses: no `session-set` beyond the limits, no files on the server, no folder but the download folder); installed as `/usr/lib/wapa-box/tr-filter` with `wapa-box-trfilter.socket`, between nginx's `/tr/` and Transmission.
- `saves.py`: each account's game saves and save states (see [Games](#games)), behind nginx's `/games/saves/`, which names the account; installed as `/usr/lib/wapa-box/saves` with `wapa-box-saves.socket` by `--with-games`.
- `airing.py`: the Airing page's schedule from AniList, each show's auto-download rules, and auto-download itself (`--grab`: Nyaa through nginx, then Transmission; see [Airing](#airing)); installed as `/usr/lib/wapa-box/airing` with `wapa-box-airing.socket`, behind nginx's `/airing/`, and with `wapa-box-autograb.timer` when Transmission is set up.
- `auth/wapa-auth.py`: the sign-in service: two-factor codes and recovery codes on top of Jellyfin's passwords, each account's AniList link, and the cast links a TV plays from; installed as `/usr/lib/wapa-box/auth` with `wapa-box-auth.service`.
- `gpu.sh`: finds the graphics cards, picks their driver packages, and tests hardware transcoding; installed as `/usr/lib/wapa-box/gpu` with `wapa-box-gpu.service`.
- `kiosk.sh`: the TV screen's session (Chromium in cage, restarted if it closes, with Play on TV's launcher started first when it's installed); installed as `/usr/lib/wapa-box/kiosk` by `--with-kiosk`.
- `tv-launch.py`: Play on TV: starts a game in RetroArch on the TV screen, one at a time, stops it, and says what's running, with each account's in-game saves fetched from the saves service before and sent back after; installed as `/usr/lib/wapa-box/tv-launch` with `--with-kiosk` and `--with-games` both on, behind nginx's `/tv/` (home only).
- `nginx-tls.conf`, `nginx-redirect.conf`: what `install.sh` adds to the site with `HTTPS=on`: port 443 with the certificate and HSTS, and the port-80 redirect.
- `nginx.conf`: site template. Serves the front end, proxies `/jf/` to Jellyfin on `127.0.0.1:8096` (only the requests wapa-box makes; password sign-in there is refused), `/auth/` to the sign-in service, `/seerr/` to Jellyseerr, and `/tr/` to Transmission and `/nyaa/` to Nyaa's search when they're set up, and `/tv/` to Play on TV's launcher (home only) when it's installed, serves `/cast/` to a TV through the sign-in service's cast links, proxies `/airing/` to the Airing page's service (with AniList's covers), and serves the update reports to admins.
- `web/index.html`: page shell (top bar, status line, navigation, snackbar).
- `web/css/tokens.css`: the six base colors, color roles mixed from them, type, motion, and effect switches.
- `web/css/layout.css`: app shell, CRT overlay, status line, and window-size layouts.
- `web/css/components.css`: buttons, chips, cards, carousel, list items, detail hero, person page, search, player, sign-in, settings, and empty states.
- `web/css/skin.css`: the look over all of it, matched to the redesign mockup (the lit menu row, chunky framed buttons, framed cards with segmented progress, the ID card, the fine print along the bottom), loaded last so it can be removed to bring back the earlier look.
- `web/js/theme.js`: presets, saved themes, theme codes, the accessibility switches, and TV mode. Loads in `<head>` so they apply before the page draws.
- `web/js/core.js`: storage, Jellyfin API client, preferences, snackbar, and loading indicator.
- `web/js/link.js`: the connection monitor behind the status line.
- `web/js/icons.js`: the pixel icons (drawn as text grids), barcodes, archive codes, and section headings.
- `web/js/views.js`: cards and rows, sign-in, home, library, detail, and person pages.
- `web/js/search.js`: the search engine (matching, ranking, filters, library index) and the search page.
- `web/js/playback.js`: what this browser can play, Jellyfin's playback handshake, the quality levels, and Auto's speed test.
- `web/js/player.js`: the player.
- `web/js/cast.js`: casting from the player (see [Casting](#casting)): Google's Cast SDK for Chromecast and Google TV, the "Playing on" panel and its controls, progress reports for what the TV plays, and AirPlay in Safari, all through cast links.
- `web/js/hud.js`: the player's controls: the timeline (chapters, skippable parts, preview pictures), the menu lists, and the time and picture-sheet math (`tests/hud.test.js`).
- `web/js/requests.js`: Jellyseerr: sign-in, request results in search, the request dialog, and the Requests page.
- `web/js/downloads.js`: Transmission: the RPC client, the Downloads page, its dialogs (add, remove, limits), the home page strip, and Settings → Downloads.
- `web/js/nyaa.js`: Nyaa search: the search dialog, its filters, and sending a release to Transmission.
- `web/js/seadex.js`: SeaDex's best releases (title pages, and marks on Nyaa results), and each account's preferred releases, which sort Nyaa's results.
- `web/js/whatanime.js`: "What anime is this?" (`#/whatanime`): a screenshot to trace.moe through the server, and its matches.
- `web/js/accounts.js`: the Accounts page, and what the signed-in account may do.
- `web/js/notify.js`: notifications: the bell, pop-ups, the checks for finished downloads, available requests, and updates, and Settings → Notifications.
- `web/js/system.js`: the System page: server status, hardware transcoding, updates, automatic wapa-box updates, and the Jellyfin lockdown box.
- `web/js/admintools.js`: Server tools (`#/tools`): the package manager (official repos only), for admins with two-factor, from home. Each action is logged to `/var/log/wapa-box/admin-tools.log`.
- `web/js/files.js`: Server tools → Files (`#/tools?files`): the media and download folders (browse, upload, download, rename, move, trash). The server side is `files.py`, run by `system-trigger.sh`.
- `web/js/nastools.js`: the Server tools' Shares and Backups tabs (Samba shares and share users, settings backups, btrfs snapshots).
- `web/js/bttools.js`: Server tools → Bluetooth (`#/tools?bluetooth`): pairing controllers, remotes and more with the server.
- `web/js/drivetools.js`: Server tools → Drives (`#/tools?drives`): the disks, setting one up or using it as it is, the drives in use.
- `web/js/minecraft.js`: Server tools → Minecraft (`#/tools?minecraft`), there only when the server says Minecraft is installed.
- `web/js/vpntools.js`: the VPN for downloads: the Server tools' VPN tab (on and off, the config file), the System page's box, and the Downloads page's paused line.
- `web/js/settings.js`: the settings page, including the system log.
- `web/js/security.js`: sign-in security: the two-factor section of the settings, QR codes, QR sign-in on a new device, and the page that approves one.
- `web/js/anilist.js`: Settings → AniList (link, switch, unlink, last update), and telling the sign-in service an episode was finished.
- `web/js/airing.js`: the Airing page (`#/airing`), the Auto-download box on anime title pages, and auto-download's line on the System page.
- `web/js/remote.js`: arrow-key navigation for remotes, keyboards and gamepads, including into and out of text boxes and dropdowns, and TV mode's Back key, pointer hiding, and link guard. Its `backInPage()` is also what the Android app's Back asks first.
- `web/js/router.js`: hash router and navigation state.
- `web/js/saved.js`: Saved on this device (see [Saved on this device](#saved-on-this-device)): the Save buttons and dialogs, the line of saves, writing to the browser's private storage, the Saved page (`#/saved`), the plain player for a saved copy, and sending where it stopped to Jellyfin later.
- `web/save-writer.js`: the worker that writes a saved video into the browser's private storage piece by piece as it arrives, for `saved.js`.
- `web/sw.js`: the service worker that keeps the app's own files, so wapa-box opens with no connection; never anything from Jellyfin, the sign-in service or the other services. `preview/sw.js` loads it for the preview.
- `web/fonts/`: OpenDyslexic, for the dyslexia-friendly font switch, with its license.
- `web/vendor/jassub/`: JASSUB 1.8.8 (the styled subtitle renderer), unchanged from its npm package, with its licenses.
- `web/vendor/qrcode/`: qrcode-generator 2.0.4 (draws the QR codes), unchanged, with its license.
- `web/vendor/fonts/`: the app's fonts, so it needs no internet: Share Tech Mono and VT323 (SIL Open Font License) and the Material Symbols Sharp icons (Apache 2.0, the whole set), as Google Fonts serves them, with their licenses. `web/css/fonts.css` points at them.
- `web/js/games.js`, `web/games/`: the Games page (with Recently played, and Play on TV's buttons and what's running) and its player frame (`play.html`, `play.js`), which starts EmulatorJS from `/emulatorjs/`, and `saves.js`, which keeps the game's saves on the server. EmulatorJS itself isn't in the repository: `install.sh --with-games` fetches it.
- `web/vendor/hls/`: hls.js 1.5.13 (plays transcoded video where the browser can't play HLS itself), unchanged from its npm package, with its license.
- `tests/*.test.js`: unit tests, run with `node --test tests/*.test.js` (needs `nodejs`): search, playback, the download helpers, the connection monitor, Nyaa search, AniList, the sign-in security helpers (QR codes and code checks, `security.test.js`), and working without internet (`offline.test.js`). `scripts.test.js` checks that `index.html` loads every script and that they compile together, and runs the shell scripts against stand-ins: install.sh's options, the automation step, the anime library's order, automatic updates (against a stand-in GitHub and Jellyfin), and the System page's server side. `lockdown.test.js` runs the daily lockdown check against a stand-in `ss` and a pretend Jellyfin folder. `jf-allowlist.test.js` runs the `/jf/` allow-list in a real nginx, when there is one. `tvlaunch.test.js` runs `/tv/` in a real nginx, `kiosk.sh` starting the launcher, and install.sh's Play on TV section in a sandbox. `minecraft.test.js` runs `minecraft.sh` and the Minecraft tab's server side against a stand-in PaperMC and Mojang, a stand-in Minecraft server and stand-in `systemctl` and `nft`, install.sh's Minecraft parts in a sandbox (with and without `--with-minecraft`), and its nginx locations in a real nginx. `airing.test.js` runs `/airing/` and auto-download's Nyaa socket in a real nginx, checks that the files agree on sockets and folders, and tests the Airing page's helpers (weeks, countdowns, marks). `cast.test.js` checks the addresses a TV is given against nginx's and the sign-in service's rules, and runs `/cast/` in a real nginx in front of the real sign-in service, when both nginx and python3 are there. `saved.test.js` tests Saved on this device's helpers (the choices and their sizes, the plan for each title, the records, carrying on from a byte, filling in a copy's length) and the service worker's rules (what it keeps and never keeps, checked against nginx's locations).
- `tests/tvlaunch_test.py`: tests for `tv-launch.py` (`python3 tests/tvlaunch_test.py`): the real launcher on its socket with a stand-in RetroArch and a stand-in saves service: one game at a time, replacing and stopping, file names that try to leave the games folder, missing emulators and BIOS, and saves fetched before and sent back after, also when the saves service isn't there.
- `tests/auth_test.py`: tests for the sign-in service (`python3 tests/auth_test.py`), which run the real service against stand-ins for Jellyfin and AniList.
- `tests/trfilter_test.py`: tests for `tr-filter.py` (`python3 tests/trfilter_test.py`): the allow-list call by call and argument by argument for each level, then the real filter in front of a stand-in Transmission.
- `tests/vpn_test.py`: tests for `vpn.py` (`python3 -I tests/vpn_test.py`): the config checks, the tunnel's commands against stand-in `ip`, `wg` and `systemctl`, and the watcher against a stand-in NAT-PMP gateway and Transmission. `tests/vpn.test.js` covers the page's helpers, the Server tools routes, nginx's gate, and install.sh with it on, off and back.
- `tests/saves_test.py`: tests for `saves.py` (`python3 tests/saves_test.py`): the names and addresses it accepts, which account asks, sizes and limits, atomic replace with the backup, and links planted in the saves folder.
- `tests/mcrcon_test.py`: tests for `minecraft-rcon.py` (`python3 -I tests/mcrcon_test.py`) against `tests/mc_standin.py`, a stand-in Minecraft server that speaks RCON: logging in, long answers, colour codes, the settings it accepts and refuses, and a clean stop.
- `tests/airing_test.py`: tests for `airing.py` (`python3 tests/airing_test.py`), against stand-ins for AniList, Nyaa and Transmission: the week and its cache, AniList's limits, the release-name rules checked against `nyaa.js` (with node), choosing a release, the rules, and auto-download's runs (when it searches, what it sends, nothing twice, giving up).
- `tests/e2e/`: the browser tests (see [Browser tests](#browser-tests)): `run.sh` and one suite per file: `accounts.js`, `airing.js`, `cast.js`, `connection.js`, `lockdown.js`, `minecraft.js` (the Server tools' Minecraft tab, on and off), `nyaa.js`, `offline.js`, `saved.js` (Saved on this device), `sign-in.js`, `system.js`, and `tv-typing.js`.
- `vm/install-arch.sh`: installs a minimal Arch Linux on the test VM. Run it as root in the Arch ISO's live system (over SSH); it wipes the VM's disk, sets up UEFI boot, your user with sudo, NetworkManager, SSH, git and the GitHub CLI, so the guided setup can start. The user's password comes from the environment, never the command line. See `TEST-INSTALL.md`.
- `preview/` and `demo/`: the preview with stand-in servers, and the standalone demo built from it (see below).

## Preview without a server

`preview/` fakes the Jellyfin and Jellyseerr APIs with sample titles. Run `./preview/serve.sh` (needs `python`) and open http://localhost:8765/preview/. Add `?login` to see the sign-in screen. On Windows, `pwsh preview/serve.ps1` does the same. The preview is not part of the installed app.

The same preview can be built as a standalone demo, a folder of plain files for any static host: `demo/build.sh`.

### Browser tests

`tests/e2e/run.sh` runs the browser tests against the preview, in eight suites (121 checks): accounts and permissions, the connection reading, Nyaa search, sign-in (two-factor and QR login), the System page's wapa-box update and automatic updates setting, its Jellyfin lockdown box with the notification for it, working without internet (fonts, icons, and hls.js with Google Fonts and the CDN blocked), and a TV remote typing in the search, Nyaa and Settings boxes and opening a dropdown. GitHub runs them, with every other test, on each push (`.github/workflows/tests.yml`). They need node and, once, `(cd tests/e2e && npm install && npx playwright install chromium)`. `tests/e2e/run.sh nyaa` runs one suite. `tests/e2e/run.sh airing` checks the Airing page at a fixed time in Berlin: today, the countdown, the marks, the weeks, AniList in trouble, the Auto-download box, TV mode, and the phone list. `cast.js` casts to the preview's pretend Chromecast (a stand-in for Google's Cast framework in `preview/mock.js`): finding the TV, the panel, seeking, subtitles and audio, Stop and back to this device, and the next episode. `saved.js` saves into the browser's private storage from the preview's stand-in downloads, each browser with its own profile: the dialog's choices and sizes, a pause and a resume from the same byte, Save season at 720p with one cancelled, playing the saved copy (a real WebM recorded in the page) with no connection and its place reaching Jellyfin afterwards, deleting, and the service worker opening the Saved page offline. The Android app's unit tests run in its own workflow (`android.yml`), with Gradle: `gradle -p android :app:testDebugUnitTest`. Older browser tests for search, requests, playback, downloads, settings, notifications, the rest of the System page, and TV mode were lost and are being rebuilt (step 0.9 in `PLAN.md`).

## What it does

- **Home:** Continue watching, Next up, recently added per library, and Favorites.
- **Movies and Shows:** sort by name, date added, year, rating, or at random; filter by unwatched, favorites, and genre. More titles load as you scroll.
- **Movie and show pages:** tagline, rating, runtime and the time it would end, genres, director and writers, cast, and More like this. Mark watched or favorite. Shows open on the season of your next episode, with a Play button for it, and episodes show watched marks, progress, runtime, and air date.
- **People:** photo, details, and everything in your library they appear in.
- **Cards** show a check when watched, and shows show how many episodes are left.

## Before you rely on it

- **Internet on client devices:** not needed. The fonts, the icons, and hls.js ship with wapa-box (`web/vendor`). Posters from TMDB (through Jellyseerr) and the Arch news links still need it.
- **Browsers:** colors are mixed with CSS `color-mix()`, which needs Chrome or Edge 111, Firefox 113, or Safari 16.2 and newer (2023 on). Older TV browsers may lose borders and tints.
- **Status:** installed for real for the first time on 2026-12-02, in a test VM (Hyper-V, CPU transcoding only), and used from outside over HTTPS the same night. Not yet run on the Legion Go or with a real GPU. `vm/install-arch.sh` puts a minimal Arch on a test VM.
- **Testing:** `node --test tests/*.test.js` (144 tests), `python3 tests/auth_test.py` (98 tests, the real sign-in service on a socket against stand-ins for Jellyfin and AniList), and `tests/e2e/run.sh` (8 browser suites, 121 checks, against the preview). GitHub runs all of them, plus shellcheck and nginx's check of the site, on every push (`.github/workflows/tests.yml`). The app was tested against the mock Jellyfin, Jellyseerr, and Transmission servers in `preview/` in headless Chromium at phone and desktop widths. The Downloads gate was tested with real nginx in front of stand-ins for Jellyfin and Transmission: no sign-in, a bad sign-in, a user, admins only, a remote Transmission with a password, and turning it off. The `/jf/` allow-list was tested with real nginx in front of a stand-in for Jellyfin (`tests/jf-allowlist.test.js`): every Jellyfin call in `web/js/` (the test finds them in the code and fails on one it doesn't know) and every path the preview's mock Jellyfin answers passes, with real-looking ids and query strings and in any letter case, while about 80 unused Jellyfin paths and wrong methods get 404 and never reach Jellyfin, also when spelled to slip past (percent-encoding, `..`, doubled slashes, the `/emby/` prefix, a trailing `%0A`). It hasn't been run against a real Jellyfin, so a request a real Jellyfin makes the browser send that the code doesn't show (such as a playlist piece in a shape not tried) would show up as a 404 in the browser console. The installer, including `--update` and the Jellyseerr options, was tested with real nginx and git and stand-ins for pacman, systemctl, the AUR helper, and Jellyseerr, and then in the rehearsal on real Arch packages (above). `--with-shoko` was tested with the real Shoko Server v5.3.3 download and a stand-in for Jellyfin's API (repository, plugin install, sign-in, and API key); Shoko Server itself wasn't started in that test. The System updates service was tested with real nginx in front of the trigger script and a stand-in for Jellyfin (no sign-in, a user, and an admin; reading the output a piece at a time; other local users can't open the socket), and `system-update.sh` was run against stand-ins for pacman, git, makepkg, the AUR, and systemctl: a normal run with a kernel update, a locked package database, and pacman, git, `install.sh`, a build dependency, and the build each failing. A real `pacman -Syu` from the System page hasn't run yet. `gpu.sh` was run against a pretend `/sys` with stand-ins for `vainfo`, `jellyfin-ffmpeg`, and `nvidia-smi`: Intel with Quick Sync, Intel with only VA-API, AMD, NVIDIA beside an Intel iGPU, NVIDIA without its driver, an old NVIDIA card, the `jellyfin` user locked out, a broken VA-API driver, and no GPU; it hasn't touched real graphics hardware. The wizard's gpu step was run against that and a stand-in for Jellyfin (the settings merge into Jellyfin's own), and its headless step against a stand-in systemctl and a sample fstab with system, data, network, and already-`nofail` lines. The TV screen was tested without a real screen: `kiosk.sh` against a stand-in cage and a pretend 4K and 1080p display (the size, the crash restarts, giving up, and Chromium's crash prompt), `install.sh --with-kiosk`, `--without-kiosk`, a plain rerun, and `--uninstall` with a pretend SDDM to replace and bring back, and the wizard's kiosk step declined, turned on, and turned off. greetd, cage, and Chromium haven't run on real hardware. Play on TV was tested without RetroArch or a screen: `tv-launch.py` against a stand-in RetroArch and a stand-in saves service (`tests/tvlaunch_test.py`), its `/tv/` block in a real nginx (home only, signed in, the account from the sign-in check even when the browser sends its own), `kiosk.sh` starting and stopping it around a stand-in browser, and install.sh's Play on TV section in a sandbox. It hasn't run in a real TV screen session or with real RetroArch, so its quit and menu buttons, the pads, and a PlayStation game are still to be seen (PLAN 2.10e). `setup.sh` was run end to end against stand-ins for Jellyfin's API (first-run setup, sign-in, libraries, plugin repositories and installs), Shoko, and Jellyseerr, including reruns, single steps, a failed sign-in, input that ends early, a service that's down (the check step restarting it), and cloning from a pipe; its GitHub sign-in through the GitHub CLI or a token wasn't exercised. The anime library's order and the Shoko plugin's library settings (`./setup.sh anime`) were tested against stand-ins for Jellyfin's library and plugin APIs and Shoko's folder list: with and without Shoko, run twice, a library ordered by hand, the Shoko plugin's 6.x and 5.x settings, and Jellyfin refusing. The shapes come from the source of Jellyfin 10.11.11 and 12.4, Shokofin 5.0.6, 6.0.5, and 6.1.0, and the AniList plugin; it hasn't run against a real Jellyfin yet. The sign-in wiring was tested with real nginx (the site rendered the way `install.sh` renders it, with only the socket's path moved to a test folder) in front of the real sign-in service, running as an unprivileged user, and a stand-in for Jellyfin: password sign-in under `/jf/` answers 403 and never reaches Jellyfin in every spelling tried (letter case, trailing and doubled slashes, percent-encoded letters and slashes, `..`, the `/emby/` prefix, and `/Users/<id>/Authenticate`) while allowed `/jf/` requests pass; `/auth/` reaches the service; a forged `X-Real-IP` is replaced; a body over 16 KB is refused; and nginx's worker can open the socket while another local user can't. `install.sh` (install, reinstall, `--uninstall`) was run with stand-ins for pacman and systemctl in a throwaway copy of `/etc`, `/usr`, and `/var`, and `systemd-analyze verify` accepts the unit it writes, but the unit has never been started by a real systemd, so its sandboxing options and the socket folder's group are unproven there. The wizard's security step was run against a stand-in for Jellyfin's API and a stand-in `ss`: turning Quick Connect on, closing the port, keeping it closed, opening it again, and putting back addresses that were set before; and the check step reporting the open port while an account has two-factor on, and closing it. The Quick Connect and network settings it uses (`QuickConnectAvailable`, `LocalNetworkAddresses`, `/System/Configuration/network`) were checked against Jellyfin's source (10.11.11 and the development branch), not against a running Jellyfin: that Jellyfin really stops listening on the network after the change hasn't been seen, which is why the step looks at the open ports afterwards and says so if it didn't. AniList tracking was tested against stand-ins for Jellyfin and AniList's API (linking, the list updates, skipped items, AniList refusing, slowing down, or not answering), not against AniList itself, and the AniList plugin's ids on seasons weren't seen on a real library. The Android app was written without an Android build on hand: its first build is GitHub's, its unit tests cover reading addresses, which links stay in the app, judging the server's answer, and what Back does, and nothing of it has run on a phone or TV yet. Playback (quality levels, the Auto speed test, scrubbing in a transcode, and subtitle downloads) hasn't been tried in a browser against a real Jellyfin, nor the requests pages against a real Jellyseerr, so expect small fixes on the first real install. Check the browser console if a row stays empty.
- **Big libraries:** the search index is one request for every movie and show, refetched every ten minutes. That's quick for thousands of titles; tens of thousands will make the first search of a session slower.
- **Away from home:** works over HTTPS (see [HTTPS and away from home](#https-and-away-from-home)), with two-factor required from outside. Turn HTTPS and the firewall on before forwarding a port, forward 443 only, and never open ports 8096 or 8080 to the internet.
- **Hardware transcoding:** set up and tested for you; see [Hardware transcoding](#hardware-transcoding).

## Server notes

wapa-box adds next to nothing that runs on the server: nginx serves the static files (the app's own JavaScript and CSS are about 400 KB, 120 KB compressed; with the bundled fonts, hls.js, and the subtitle renderer, about 6 MB in all), the sign-in service is one small Python process that only works when someone signs in, and nothing else runs alongside Jellyfin unless you add Jellyseerr or Shoko, which use a few hundred MB each, or Transmission, which uses less than that, or Sonarr, Radarr, and Prowlarr, about 1 GB together. Transcodes cost the most, because they use the CPU or GPU. The test server is a Hyper-V VM on a desktop, transcoding on the CPU (GPU tests run on bare metal); the long-term one is planned as a Lenovo Legion Go (AMD Radeon 780M graphics) by the TV, with its media on a USB4 SSD and 10 GbE through a USB4 adapter or dock (see `PLAN.md`, 1.1b).

- **Hardware transcoding** ([above](#hardware-transcoding)) matters more than anything else. A GPU often handles several 1080p transcodes at once where a CPU manages only one or two. How many depends on the card, so test with your own library.
- **Transcode files in RAM.** Jellyfin writes each transcode's segments to a temporary folder. With enough memory to spare, a RAM disk keeps that off the drive; size it to what the machine can give up. Create the mount with `sudo mkdir -p /var/lib/jellyfin/transcodes`, add `tmpfs /var/lib/jellyfin/transcodes tmpfs size=16G,mode=0750,uid=jellyfin,gid=jellyfin 0 0` to `/etc/fstab`, and run `sudo mount -a`. Then set **Dashboard → Playback → Transcoding → Transcode path** to `/var/lib/jellyfin/transcodes`. The menu names can differ between Jellyfin versions, so check the path in your version's settings.
- **Data saver** (Settings) keeps Auto under 8 Mbps and shrinks artwork, for phones on mobile data or a slow Wi-Fi.

## Evaluated, not built

These came up when comparing with other Jellyfin clients and media apps. Each was left out for a reason:

- **Live TV and recordings:** a separate product in Jellyfin, with its own guide screens.
- **Docker:** wapa-box installs as ordinary Arch packages and services, not containers.
- **Parental controls:** everyone with access is an adult, so there are none beyond each account's libraries.

Casting and offline downloads were once on this list; both are now built ([Casting](#casting) and [Saved on this device](#saved-on-this-device)).

## Next steps

Next are the Legion Go and a real GPU. Wanted eventually but not started: music, mixes, trailers, collections and playlists, typo-tolerant people search, and more than one server.

## License

GNU General Public License v3.0; see `LICENSE`. Bundled third-party files keep their own licenses: OpenDyslexic (SIL Open Font License, `web/fonts`), Share Tech Mono and VT323 (SIL Open Font License) and Material Symbols (Apache 2.0, `web/vendor/fonts`), hls.js (Apache 2.0, `web/vendor/hls`), JASSUB (`web/vendor/jassub`), and qrcode-generator (MIT, `web/vendor/qrcode`). EmulatorJS (GPL-3.0) and its cores, which `--with-games` fetches, keep theirs; see [Games](#games).
