Optional. If the server sits by the TV, it can show wapa-box full-screen on it from the moment it starts, with no desktop and no login, and a remote drives it. Phones and computers keep using wapa-box as before. `./setup.sh kiosk` asks (the answer is no unless you say yes), or run `sudo ./install.sh --with-kiosk`. It starts at the next boot, so a desktop you're using isn't cut off.

What it sets up:

- **greetd** becomes the display manager (the one it replaces is remembered). At boot it signs in **wapa-tv**, a user with no password and no sudo, and runs `/usr/lib/wapa-box/kiosk`.
- That runs **Chromium** full-screen in **cage**, a compositor that shows one app and nothing else, at `http://127.0.0.1:<port>/?tv`. If the browser closes or crashes, it starts again; if it keeps closing within seconds (often because no screen is connected), it stops, and greetd shows a text login instead.
- **Size:** wapa-box is drawn for about 1280 pixels across, which reads well from the sofa: 1.5 times as big on a 1080p TV and 3 times on 4K. `KIOSK_SCALE=2` in `/etc/wapa-box.conf` (or `sudo KIOSK_SCALE=2 ./install.sh`) sets it yourself.
- **Locked down:** a Chromium policy (`/etc/chromium/policies/managed/wapa-box.json`) lets it open wapa-box and nothing else, with no downloads or developer tools.
- **Sound and fonts:** PipeWire for sound (if it plays through the wrong output, pick HDMI once with `wpctl set-default`), and Noto fonts, including Japanese, so titles don't turn into boxes.
- **Video:** Chromium decodes on the GPU where it can (VA-API), and since it sits next to Jellyfin, more files play without transcoding.
- **Games:** with `--with-games` too, games can play on the TV itself, in RetroArch ([Play on TV](Games#play-on-tv)).

The TV opens wapa-box in **TV mode**, a switch in Settings → Browsing that any browser on a TV can use. Arrow keys always move (any remote that acts as a keyboard works, and so does a gamepad: see [Games](Games); pair Bluetooth ones in [Server tools → Bluetooth](Server-tools#bluetooth-controllers-and-remotes-server-tools)); a remote's Back, Home and Search keys, and its Menu key on the TV, do what they say, the focus outline is strong enough to see from across the room, Backspace goes back, the mouse pointer hides after two seconds, and links to other sites (the Arch news, a Jellyseerr elsewhere) say where they go instead of stranding the TV there.

Text boxes and dropdowns work with just arrows, OK and Back, on the TV and with arrow keys anywhere else. Arrows stop on a text box without typing in it; OK starts typing, which brings up a TV's on-screen keyboard (Android TV and Google TV have one; a real keyboard just types). While typing, Up and Down leave the box, Left and Right move the cursor and leave at either end, Back (Escape) stops typing and keeps the text, and Enter searches or sends as before. On a dropdown, OK opens its list, where the arrows and OK pick; arrows elsewhere move past it.

Sign in once on the TV; it remembers. For maintenance, Ctrl+Alt+F2 opens a text console beside it, and SSH works as usual. The System page shows whether the TV screen is showing wapa-box, with a button to restart it; its log is `/var/lib/wapa-tv/kiosk.log`. `sudo ./install.sh --without-kiosk` (or `./setup.sh kiosk` again) turns it off from the next boot and brings back the display manager it replaced, or the console if there was none. Uninstalling wapa-box does the same. The `wapa-tv` user and its browser profile stay until `sudo userdel -r wapa-tv`.

The headless step's "start without the desktop" doesn't apply with the TV screen on: the server boots to the TV screen instead.

