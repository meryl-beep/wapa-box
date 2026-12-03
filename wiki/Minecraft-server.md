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

## Friends joining

Add a friend's Minecraft name to the whitelist first (the tab's Players; names are letters, digits and `_`). At home they join at the server's address (the tab shows it), port 25565.

**Friends outside** the home network: turn on **Friends outside** on the tab (it asks first). That opens port 25565 to everyone in wapa-box's firewall. Then forward TCP port 25565 on your router to the server's home address, there, yourself: **wapa-box never changes the router**. Friends join at your home's public address or your domain. The whitelist is what keeps strangers out, so leave it on. Turning Friends outside off closes the port to the home network again; remove the router's forward too. No countries are blocked for Minecraft.

## World backups

**Back up now** on the tab writes `minecraft-world-<date>-<time>.tar.zst` to `MC_BACKUP_DIR` (`/srv/backups/minecraft`), keeping the newest `MC_BACKUP_KEEP` (7; both can go in `/etc/wapa-box.conf`). It holds the server's folder (the world, its settings, the whitelist, plugins), without what the server makes again by itself (libraries, logs). While the server runs, saving is paused for the copy (`save-off`, `save-all flush`, then `save-on`), so players can stay on. The archives are root's (0600, in a 0700 folder). Updates and version changes make one first.

To restore one, on the server:

1. Stop the server (the tab's Stop, or `sudo systemctl stop wapa-box-minecraft`).
2. Move the current folder aside: `sudo mv /srv/minecraft /srv/minecraft.old`.
3. Unpack the backup as the minecraft user: `sudo install -d -m 750 -o minecraft -g minecraft /srv/minecraft`, then `sudo zstd -dc /srv/backups/minecraft/minecraft-world-….tar.zst | sudo -u minecraft tar -xf - -C /srv/minecraft`.
4. Start it again (the tab's Start). Once it's fine, `sudo rm -r /srv/minecraft.old`.

## Turning it off

`sudo ./install.sh --without-minecraft` stops the server, takes away its service and the server program, and closes port 25565. **The world stays** in `MC_DIR` (`/srv/minecraft`), and its backups in `MC_BACKUP_DIR` (`/srv/backups/minecraft`); install.sh says where. `--with-minecraft` brings the server back with the same world. To remove them for good: `sudo rm -r /srv/minecraft /srv/backups/minecraft; sudo userdel minecraft`. Java stays installed (`sudo pacman -Rns jre25-openjdk-headless` removes it).

