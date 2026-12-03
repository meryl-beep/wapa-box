| Where | What's in it |
| --- | --- |
| `./setup.sh check` | Looks for common problems and offers to fix them (see [Guided setup](Install-on-Arch-Linux#guided-setup)). |
| `~/.cache/wapa-box/setup.log` | Everything the setup wizard showed. |
| `/var/log/wapa-box/install.log` | Everything `install.sh` printed. |
| `/var/lib/wapa-tv/kiosk.log` | The TV screen: when the browser started and closed, and why it stopped; with Play on TV, which games started and ended, why one didn't start, and whether its save went back. |
| `/var/lib/wapa-box/system-update.log` | The last system update's output (also on the System updates page); the one before is `system-update.log.1`. |
| **Settings → System log** | The last 50 problems the app ran into in this browser: failed requests to Jellyfin, Jellyseerr, or Transmission, and script errors. Sign-in tokens are blanked out, so it's safe to copy into a bug report with the Copy button. |
| `journalctl -u <service> -e` | Each service's own log, for example `jellyfin`, `nginx`, `transmission`, `shoko-server`, `wapa-box-updates`, or `wapa-box-auth` (sign-ins and why they were refused, without names, passwords, or codes). |

