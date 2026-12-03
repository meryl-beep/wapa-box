For a computer that becomes a wapa-box and nothing else, like a Lenovo Legion Go by the TV. The USB installer puts Arch Linux and wapa-box on it in one go, full screen, by touch, a controller or a keyboard, with no terminal anywhere. **It erases the computer's whole disk, Windows included.** For a server that already runs Arch, use the [guided setup](Install-on-Arch-Linux#guided-setup) below instead.

**1. Get the image.** On GitHub: [**Releases**](https://github.com/meryl-beep/wapa-box/releases) → the newest **USB installer** → `wapa-box-<date>-x86_64.iso` (about 1.7 GB), with `SHA256SUMS` to check it. (Building it yourself on Arch: `sudo iso/build.sh`.)

**2. Write it to a USB stick** (8 GB or more; everything on the stick is erased): with [balenaEtcher](https://etcher.balena.io/) (Flash from file → the .iso → the stick), or with [Rufus](https://rufus.ie/), picking **DD image mode** when it asks.

**3. Start the computer from the stick.** Secure Boot has to be off (the image isn't signed). On the Legion Go: with it off, hold **Volume Up** and press **Power** to get Lenovo's menu; in **BIOS Setup** → Security, set **Secure Boot** to Disabled and save; then the same buttons again → **Boot Menu** → the USB stick. A USB-C hub lets the stick and a charger in at once. Other computers: F12, F11, Esc or F8 at power-on usually opens the boot menu.

**4. Answer the installer's screens** (about five minutes):

| Screen | What it asks |
|---|---|
| Internet | Your Wi-Fi and its password (skipped with a network cable). |
| Where to install | The disk, with what's on it; hold A (or the button) for 3 seconds, or type `erase`, to confirm. |
| You | Your name for signing in, the server's name, the time zone, and **one strong password** (12 characters or more) used for everything: wapa-box, Jellyfin, Jellyseerr, Shoko and the Downloads page. A second password just for the Linux login is optional. **Moving from another wapa-box:** pick that, put its settings backup (Server tools → Backups → download) on a USB stick and press **Look on USB sticks**; you sign in as one of its admins with that admin's old password, and first start brings back its accounts, watch history, Requests and settings. |
| What it's for | Requests, Downloads and Anime (on), Games and Minecraft (off; Minecraft asks you to accept Mojang's EULA). |
| Accounts for the extras | AniDB (for Anime), OpenSubtitles, and Proton VPN's file for downloads (copy it onto any USB stick and press **Look on USB sticks**). Each one can stay empty. |
| Away from home | **Only at home**, or **At home and away**: then your domain on Cloudflare and a Cloudflare token, with the steps on screen (a free account, a domain for about $10 a year, a token from the "Edit zone DNS" template). wapa-box checks the token with Cloudflare before going on. |

Then it installs (about ten minutes), and says to take the stick out and restart.

**5. First start.** wapa-box sets itself up on the screen with your answers (about twenty minutes, on the internet): Jellyfin and its libraries, the extras you picked, the firewall, the TV screen, and with **away from home** the HTTPS certificate and the address at Cloudflare, kept pointing at your home. If a part fails, the screen shows which, and **Try again** runs it once more. At the end it shows wapa-box's address at home, and for away from home the one step left for you, on your router, with this server's own address: reserve that address, forward TCP ports 443 and 80 to it, put your internet provider's box in bridge or IP passthrough mode if there are two boxes, and switch on NAT loopback if the address opens away from home but not at home. **Start wapa-box** restarts into the TV screen.

After that, wapa-box is on the TV (and on the Legion's own screen when no TV is plugged in), and on every phone and computer at home at `http://<server's name>.local:8080` (or your HTTPS address). Wi-Fi can be changed later in **Server tools → Network**, Bluetooth pads and remotes in **Server tools → Bluetooth**, and people get their accounts in **Settings → Accounts**.

