An app for Android phones and tablets, Android TV and Google TV (Android 8.0 or newer) that shows wapa-box full screen, with no browser around it. Inside is wapa-box's own web app in Android's WebView, so it works as the site does, and a wapa-box update reaches the app without a new APK. It talks HTTPS only, so HTTPS has to be on first (`./setup.sh https`). The app is in `android/`; it is new and hasn't been tried on a real phone or TV yet.

**Getting it.** GitHub builds it (`.github/workflows/android.yml`) whenever something in `android/` changes, and on demand: Actions → Android app → Run workflow. Open the run and download the APK under Artifacts: `wapa-box-0.1.<build>.apk`, or `wapa-box-0.1.<build>-debug.apk` until the signing secrets are set (see Signing below). Only people signed in to GitHub can download it, and GitHub keeps it 30 days.

- **On a phone:** open the downloaded APK and allow installing from that app (the browser or Files) when Android asks, once.
- **On a TV:** Android TV and Google TV have no browser to download with. From a computer: turn on Developer options on the TV (in Settings, under About, press OK seven times on Build or Android TV OS build), turn on USB or network debugging there, then `adb connect <the TV's address>` and `adb install wapa-box-0.1.<build>.apk`. Or copy the APK to a USB stick or a cloud drive and open it with a file manager app from the Play Store.
- **Updates:** install the newer APK over the old one; the sign-in stays. Android only takes it when the same key signed both. The app's version is on its first screen and in the question Back asks before leaving.

**First run.** The app asks for the server's address: its HTTPS name, like `wapa.example.com` (with `:port` when it isn't 443). It checks that the name exists, that the server answers over HTTPS with a certificate Android trusts (a self-signed one won't do), and that it's wapa-box (its `manifest.webmanifest` names it), and says which of these failed if one did. Then sign in as in a browser: password and two-factor code, QR login, or a setup link. The app keeps the sign-in the way a browser does (cookies and the site's storage, on the device only, never in a backup); it never sees the password. The only thing it stores itself is the server's address.

**On a TV** it opens wapa-box in TV mode (`?tv`, as the TV screen does), so the remote works as described in [TV screen](TV-screen): arrows, OK, Back, and the on-screen keyboard for text boxes. The easiest sign-in is QR login: the TV shows a QR code and a six-digit code. Scanning the QR code with a phone's camera opens it in the phone's browser, which works if that browser is signed in to wapa-box. In the app on a phone, go to Settings → Sign-in security → Sign in another device and type the code instead. **On a phone or tablet** it opens the usual layout.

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

**Limits of this first version:** Android 8.0 or newer, so a Fire TV with Fire OS 6 or older can't install it. The page runs in the device's Android System WebView: keep it updated (Play Store), since an old TV's WebView can be years behind. On a 1080p TV, Android usually draws the site about 960 pixels across (twice its size), a little bigger than the TV screen's 1280. [Saved on this device](Playback#saved-on-this-device) works in the app as it does in Chrome, since the WebView keeps the site's storage and its service worker: with no connection, the app opens wapa-box's Saved page instead of its can't-reach message (once wapa-box has been opened in the app with a connection). That hasn't been tried on a phone yet either. Not yet: picture in picture, the app checking for its own updates, and a built-in player (PLAN 2.8) for what the WebView can't do: HDR, surround sound passed through to the TV or receiver, and formats the device's Chrome can't play directly, which Jellyfin transcodes for now.

