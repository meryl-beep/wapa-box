Once a day, `wapa-box-updates.timer` runs `/usr/lib/wapa-box/check-updates`, which looks for:

- new commits for wapa-box on GitHub (fetched as the owner of your clone, with their GitHub sign-in),
- Arch package updates, through `checkupdates`, which uses its own copy of the package lists, so your system's stay as they are; Jellyfin, nginx, Transmission, the .NET runtime, and Jellyseerr are named, and other updates are counted,
- a newer Shoko Server release, and
- a newer Jellyseerr in the AUR, which pacman can't see.

It also checks that Jellyfin is still locked down the way `./setup.sh security` left it (a change in Jellyfin's dashboard, or an update, can undo it): port 8096 only answers on the server itself, auto-discovery and remote access are off, no DLNA plugin is installed, and Quick Connect is on (QR login needs it). It reads Jellyfin's own settings files (`/var/lib/jellyfin/config/network.xml` and `system.xml`) and its `plugins` folder, so it needs no Jellyfin sign-in. The System page's **Jellyfin lockdown** box lists each check as OK, needs attention, or couldn't check (Jellyfin not running, say), with what to run to fix it; admins get a notification the first time something drifts, and again only if it comes back after being fixed. If you kept port 8096 open on purpose, it stays on the list as needing attention, but is told only once.

It only looks. The report goes to `/var/lib/wapa-box/updates.json`, which nginx serves to Jellyfin admins only. Admins get a notification when something new turns up, and **Settings → About** lists the updates, when the check last ran, and anything it couldn't reach. To run the check now: `sudo systemctl start wapa-box-updates.service` (or **Check again** on the System updates page). To turn it off: `sudo systemctl disable --now wapa-box-updates.timer`.

## System updates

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

## Automatic wapa-box updates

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

