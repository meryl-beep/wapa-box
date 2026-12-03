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

