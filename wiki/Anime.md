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

