wapa-box works with [Jellyseerr](https://docs.jellyseerr.dev/), the Jellyfin edition of Overseerr. The two projects have merged as Seerr, which works the same way; its Arch package is now `seerr` (the old `jellyseerr` package is gone from the AUR). Jellyseerr connects to Radarr and Sonarr. When you request a title, it hands it to them, and they search for it and download it. Overseerr itself only works with Plex, so for Jellyfin use Jellyseerr.

In wapa-box:

- **Search** gets a "Not in your library" section with matching titles from TMDB, marked Requested, Processing, or Partly available when they already are. Pick one to request it; for shows, choose the seasons. If your Jellyseerr account auto-approves, the search in Radarr or Sonarr starts straight away; otherwise the request waits for an admin.
- **Requests** (in the menu) lists requests with their state. Admins and request managers can approve, decline, or retry failed ones; others can cancel their own pending requests.
- **Show pages** get a "Request 2 more seasons" button when Jellyseerr knows the show (by its TMDB id) and some seasons are neither in the library nor requested. It opens the same request dialog, with the seasons you have ticked off.
- **Requests** has its own search box, on both tabs: type a title and results from Jellyseerr appear as you type, including titles that aren't in your library, ready to tap and request. The search stays in the address, so Back returns to it.
- **Requests → Discover** shows Trending, Anime, and Coming soon rows from Jellyseerr; pick any title to request it. Titles you already have, or have requested, are marked.
- **Settings → Requests** shows the link and lets you unlink or open Jellyseerr.

Each browser signs in to Jellyseerr with the user's own account, so Jellyseerr's permissions, auto-approval, and quotas apply as usual. Signing in to wapa-box signs in to Jellyseerr with the same Jellyfin username and password, and signing out signs out of both. If that sign-in didn't happen (for example, you were already signed in before Jellyseerr was added), the Requests page asks for the password once. Local Jellyseerr accounts sign in with their email.

## Setting it up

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

