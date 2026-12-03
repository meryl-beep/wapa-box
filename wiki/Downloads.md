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

## Nyaa search

For anime, **Search Nyaa** (next to Add on the Downloads page, or **Find on Nyaa** on an anime's title page, with its name filled in) searches [nyaa.si](https://nyaa.si) and sends the release you pick to Transmission. Results show the release group, picture size, episode or batch, size, seeders, and age, and can be narrowed to English subs, raw, other languages, or all anime, and to trusted uploaders only, and sorted by seeders, newest, or size. Only accounts that may add downloads see it, and it needs Transmission set up; with a TV remote, the results take the focus.

Nyaa asks people not to hammer it, and may block addresses that do. So wapa-box only asks when someone presses Search (never as you type, never in the background), through the server rather than from the browser, and the server keeps each answer for 10 minutes (in `/var/cache/wapa-box/nyaa`), so the same search again doesn't ask Nyaa again. Each device can search about 10 times a minute. Only the search words, the kind, and the trusted filter go to Nyaa; nothing about the account or the browser does.

Requests tie in: when Radarr and Sonarr use Transmission as their download client, a title requested from Search shows up on the Downloads page as it downloads.

Apart from Nyaa search and [auto-download](Anime#auto-download), wapa-box doesn't look for torrents itself. Links come from you, from Nyaa search, from the auto-download rules you set, or from Radarr and Sonarr through requests.

## Setting it up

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

## Who can use it

Transmission has no user accounts, and its remote control can change any of its settings. So it only listens on `127.0.0.1`, and the only way in from the network is through nginx, which asks for each request what that account may do (see [Accounts](Accounts)). Each account has one of three levels:

| Level | What the account can do |
| --- | --- |
| No downloads | Nothing; the Downloads page isn't in its menu. |
| Watch only | See what's downloading. It reaches Transmission through two addresses where nginx itself writes the question (the list, and quiet mode's state), so nothing the browser sends can change anything. |
| Add and manage | Everything on the Downloads page. |

Jellyfin admins always manage. `TR_ACCESS` (or the wizard's question) only sets the level for accounts that have none of their own: `users` gives manage, `admins` gives none.

Because Transmission now listens only on this machine, its own web interface on port 9091 can't be opened from other computers. Use the Downloads page instead, or an SSH tunnel for Transmission's full settings. A Transmission elsewhere (`TR_URL`) keeps its own settings; when it has a password, the password goes into nginx's site file and `/etc/wapa-box-transmission.auth`, both readable only by root.

wapa-box talks to Transmission with its original RPC protocol, which Transmission 2.x to 4.x all accept. Transmission 4.1 added a newer protocol and plans to drop the original one in a later major version, so a future Transmission 5 may need an update here.

## VPN for downloads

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

