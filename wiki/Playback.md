## Playback

Every title plays through Jellyfin's own playback handshake, so the server knows what this browser can decode. The browser says which codecs it plays (H.264, HEVC, AV1, VP9, AAC, Opus, and so on), and Jellyfin answers with the versions and streams. Playback then uses one of two paths:

- **Direct play:** the file itself, when the browser can play it. Nothing is re-encoded.
- **Transcode:** Jellyfin re-encodes to H.264 and AAC in HLS at the chosen quality. Used for MKV and other files the browser can't play, and for quality levels below the file.

**Quality** (the picker in the player; the default is in Settings):

- **Auto** (the default) times how fast the server sends 2 MB to this browser, and plans with 75% of that speed. It plays directly when the file fits, and otherwise picks the best level that fits. On a fast connection it reaches 4K at 120 Mbps. If playback stalls three times within 30 seconds, Auto steps down below the bitrate that stalled. The lowered level stays until you pick a quality again or reopen the video. The Info panel shows the measured speed and the current choice.
- **Maximum:** the original file when the browser can play it, otherwise a transcode at up to 200 Mbps.
- **Fixed levels:** 4K at 120 Mbps, 1080p at 40 and 20, 720p at 8, 480p at 3, and 360p at 1.5. Levels taller than the file are hidden.

The quality you pick in the player becomes your default, as does the subtitle language. Both are also in Settings.

**Versions:** when a title has several files (for example a 4K remux and a 1080p web file), a version picker appears. Changing it resumes at the same point. Each version's resolution, HDR, and audio show on its detail page as tags: 4K, 1080p, HDR10, Dolby Vision, 5.1, and Subs.

**Subtitles:**

- **Text subtitles** (SRT, WebVTT, and so on) are drawn by the browser, so the browser's own captions menu works too. Their size, background, and color come from Settings.
- **Styled subtitles** (ASS and SSA, which most anime releases use) keep their look: signs placed and angled where they belong, the release's own fonts, colors, fades, and karaoke. They're drawn over the video by [JASSUB](https://github.com/ThaUnknown/jassub), libass compiled to WebAssembly, the same renderer Jellyfin's own web app has used. It ships with wapa-box in `web/vendor/jassub` (about 4 MB, LGPL, see its `LICENSE` and `COPYRIGHT`) and only downloads the first time a styled track plays. Fonts packed into the file (MKV attachments) are loaded for it. Subtitle timing works as for other subtitles. **Settings → Playback → Anime subtitles (ASS)** chooses between this (Styled, the default), Burned in by the server (for weak devices; it costs a transcode), and Plain text. If styled drawing fails, the player falls back to plain text and says so.
- **Picture subtitles** (PGS and VobSub, the image kind on Blu-rays) can't be drawn by a browser. Choosing one burns it into the picture, which makes the server transcode. The picker marks them "burn-in".
- **Timing:** the − and + buttons, or `[` and `]`, shift subtitles by half a second. `\` resets them.
- **Language:** the subtitle you pick is remembered, and the next title with that language turns it on. Choosing Off is remembered too. Settings sets a default language.
- **Find subtitles:** searches the subtitle providers installed in Jellyfin (for example OpenSubtitles) for the chosen language, and downloads one. Jellyfin needs a provider plugin and your account must be allowed to download subtitles. Downloaded subtitles are then chosen automatically.

**Fallback:** if a browser claims a file but can't decode it, the player transcodes that version instead, and the message says so.

**The controls** are wapa-box's own, drawn over the picture in the style of Signalis's readouts, laid out like Deus Ex's menus, with VA-11 Hall-A's chunky pixel buttons. They fade three seconds into playback and come back when the mouse moves, the screen is tapped, or a key is pressed; while paused they stay.

- **Along the bottom:** a large clock, the chapter playing, and the timeline: cut into segments, with a mark where each chapter starts and intros, recaps and credits shaded. Hovering or dragging shows the time, the chapter, and a picture of that moment (Jellyfin's trickplay images; install.sh asks Jellyfin to make them, overnight, for every library). Under it: Play, back and forward 10 seconds, Audio, Together, Next, Cast or AirPlay (when there is a TV to cast to; see [Casting](#casting)), the volume, and fullscreen. The fine print under that says what's playing and how (quality, codecs, direct or transcoded).
- **The menus** (the icons at the top right) open a panel over the right side of the picture: **Audio and subtitles** (tracks, subtitle timing, Find subtitles), **Quality, speed, and more** (quality, version, speed, sleep timer, night mode, picture-in-picture), **Chapters**, and the playback info readout. The chosen row is lit.
- **With a remote:** OK (Enter) moves to the controls; the arrows then move between buttons and through the menus, OK picks, and Back (Esc) closes a menu, then leaves the controls so the arrows seek again.
- **Accent:** the theme's signal color, or gold or pink, in **Settings → Playback → Player accent**.

**Player extras:**

- **Speed:** 0.5× to 2×. `<` and `>` step through the speeds.
- **Chapters:** when the file has them, a menu that jumps to each one and follows playback, and marks on the timeline.
- **Sleep timer:** 15, 30 or 60 minutes, or the end of the episode, which stops without offering the next one.
- **Night mode:** a compressor that narrows the gap between loud and quiet parts. Browsers only allow sound processing after a click or key press, so it starts on your first click. Settings can turn it on by default.
- **Picture-in-picture:** `P`, where the browser supports it.
- **Remembered choices:** the audio and subtitle you pick are remembered for the rest of the show, and as the default for movies. Settings sets the default audio language, and subtitles prefer full tracks over SDH (hearing-impaired) ones.
- **Start over:** a button on partly watched movies. It plays from the beginning and keeps the saved position.
- **Watch together:** Jellyfin's SyncPlay. **Watch together** on a title page (or **Together** in the player) lists the groups on this server and starts or joins one; the group's video opens where the group is. Play, pause and seek act for everyone at the same moment (each browser measures how far its clock is from Jellyfin's), anyone still loading holds the group until they're ready, and a player more than a second off jumps back in step. The panel under the player shows who's watching and has **Leave**; leaving the player leaves the group too. In a group the speed stays at 1×, and the next episode goes to everyone (no countdown). Each account needs Jellyfin's SyncPlay permission (*create and join*, or *join only*); without it the dialog says so. One video at a time for now.

**Keyboard:** Space or K play and pause, ← → (or J L) jump 10 seconds, ↑ ↓ volume, M mute, F fullscreen, C cycle subtitles, [ ] and \ subtitle timing, < > speed, P picture-in-picture, I info, S skip, N next episode, Enter the controls, Esc close a menu. The volume is remembered.

**Skip and next:** a button appears during intros, recaps, previews, and credits when Jellyfin marks them. That needs Jellyfin 10.10 or newer with a plugin that detects them, such as Intro Skipper. During credits the button goes to the next episode. Settings can skip intros automatically, and can turn off the next-episode countdown.

### Casting

The player can send a video to a TV: a **Chromecast or Google TV** from Chrome or Edge (on a computer or an Android phone), or an **Apple TV** (AirPlay) from Safari (on a Mac, iPhone or iPad). The button is in the controls, next to the volume, and shows only when the browser finds a TV on the network. The video menu's **Cast** row says why there's no button when there isn't one.

**Chromecast and Google TV:**

- Press **Cast** and pick the TV. It plays from where the video was, and this device stops playing. The player shows a **Playing on (TV)** panel with play and pause, back and forward 10 seconds, the timeline, the TV's volume, the subtitles, the audio track, **Next** for the next episode, and **Stop**. The keys work as usual (space, arrows, M, N).
- **Stop** stops the TV, and the video is back on this device, paused where the TV was, with the audio and subtitles chosen on the TV.
- Watch progress keeps going to Jellyfin while the TV plays, even after you leave the player page, so Continue watching and the watched marks stay right. Opening another video while the TV is connected plays it on the TV.
- Text subtitles (SRT, ASS and the rest) show on the TV as plain text, and switch without stopping. Styled ASS loses its look on the TV. A picture subtitle (PGS) is burned into the picture by the server, so choosing one reloads the video on the TV from the same moment. A new audio track does the same.
- The TV plays the file itself when it can (H.264 with AAC or MP3 in MP4). Anything else, Jellyfin transcodes to HLS at 1080p and 20 Mbps.
- Chrome casts only from a secure page, so it needs wapa-box's HTTPS address (`./setup.sh https`). On the plain home address, the Cast row says to open the HTTPS one.
- Casting uses Google's Cast code (`cast_sender.js` from `www.gstatic.com`). It's the one script wapa-box loads from outside, and only Chrome and Edge load it, when the player opens. The page's security rules (CSP, in `nginx.conf`) allow Google's three Cast folders on `www.gstatic.com`, the Chromecast extension that older Chrome versions use, and nothing else from outside. The TV runs Google's Default Media Receiver, so nothing needs registering with Google.

**Apple TV (AirPlay):** press **AirPlay** and pick the Apple TV in Safari's own list (or use Control Center). Safari's own controls stay in charge. Subtitles drawn by the page (text and styled ones) stay on the phone or Mac and don't reach the TV; burned-in picture subtitles do. To see subtitles on the Apple TV, pick a subtitle that burns in, or set styled subtitles to **Burned in by the server** in Settings.

**How the TV gets the video without the password or token.** The TV never gets your account's token, and no token is ever put in an address:

1. When you press Cast, the page asks the sign-in service for a cast link (`POST /auth/cast/new`). The service checks with Jellyfin that your account can see the item. It then makes a random link id, good for that one item, for 4 hours plus the item's running time. Links live in the service's memory only, so restarting it ends them all.
2. The TV loads `https://(your HTTPS name)/cast/(link id)/Videos/...`. nginx asks the sign-in service about every request (`auth_request`). If the link is good and the address is for its item, the service answers with your token in a header. nginx passes that token to Jellyfin as the sign-in and drops everything else the TV sent, except the range it asks for.
3. HLS playlists and their pieces, the subtitles (as WebVTT), and the poster work the same way under the same link. Nothing else does: Jellyfin's other addresses under `/cast/` get 404.
4. The service refuses the options that would make Jellyfin write the token into a playlist. nginx also strips the token out of every text answer, as a second guard.
5. **Stop**, the end of the episode, or a new video ends the link. Signing out ends every link that sign-in made.

The link is visible to anything on the home network that reads the Chromecast's status (as any cast address is). It plays only that one item, and for a few hours at most.

**The TV's address.** The TV loads the video from the HTTPS name, the same address you use from outside. At home that only works if your router sends its own public address back inside the network. This is called NAT loopback or hairpin NAT. Many routers do it, but not all, and a second router in front (an ISP gateway not in passthrough) can stop it. To check, open the HTTPS address on a phone on the home Wi-Fi. If it loads, casting will work. If it doesn't, casting doesn't either: wapa-box doesn't change the router, so turn on NAT loopback (or a local DNS entry for the name) in the router yourself. Away from home, casting still works, but the TV has to be on the same network as the phone (a hotel TV on your phone's network, say), and it loads the video over the internet. The panel says so.

**DLNA** stays off on purpose. It shares the library with anything on the network without a sign-in. The cast links above give a TV one item for a few hours instead.

### Saved on this device

A movie or an episode can be saved to a phone, tablet or laptop and watched there with no connection: on a plane, on a train, or where the Wi-Fi is bad. It's kept in the browser's own private storage on that device, not as a file in Downloads, and only wapa-box on that device can play it. It works the same in the [Android app](Android-and-Google-TV-app).

- **Saving:** **Save to this device** on a movie's or an episode's page opens a dialog with the version (when there are several), the quality with the size of each, the audio track, and the subtitle to show. **Original file** is the file itself, with its exact size, offered when this browser plays it as it is. The others are smaller copies that Jellyfin makes for this device (H.264 and stereo AAC in MP4): 1080p at about 8 Mbps, 720p at about 3, and 480p at about 1.5, with an estimated size, never taller or richer than the file. Another audio track than the file's default, or a picture subtitle (PGS), needs a smaller copy, since it's mixed or burned in. Every text subtitle is saved too, as WebVTT, to turn on or off while watching, and so is the poster.
- **Save season**, above a show's episodes, saves the ticked episodes one after another at one quality, with the audio and subtitle languages last picked for that show (or the ones in Settings). Saved episodes get a mark on their picture.
- **The Saved page** (in the menu once something is saved) lists what's on this device, with the size of each and the total, and what's still coming, with pause, resume and cancel. One title saves at a time, and the rest wait in line. A save carries on after leaving the page, and the next time wapa-box opens if the tab was closed. An original that was cut off carries on from the byte it stopped at; a smaller copy starts again. If the connection drops, the save pauses and carries on by itself when it's back. **Delete** and **Delete all** free the space; the titles stay on the server.
- **Watching:** playing a saved title plays the copy on this device, with or without a connection, from where you stopped (here or on another device, whichever was later). **Stream from the server** plays the server's copy instead. Where you stop goes to Jellyfin as soon as the server can be reached, so Continue watching and the watched marks stay right on the other devices; if the title was played further somewhere else meanwhile, that place wins.
- **With no connection** wapa-box still opens, and goes to the Saved page when the server can't be reached. A service worker (`web/sw.js`) keeps the app's own files on the device for this. It asks the server first every time, so updates show up as before, and it never keeps anything from Jellyfin, the sign-in service or the other services, nor an address with a sign-in in it.

**What it needs:**

- HTTPS (`./setup.sh https`), or the page opened as `localhost`: browsers only keep this storage for secure pages. On the plain home address the button doesn't show, and the Saved page says why.
- A current browser: Chrome, Edge, Firefox, or Safari 16.4 or newer (iPhone and iPad included).
- The account's **Allow media downloading** in Jellyfin (Dashboard → Users → the user, on by default). Without it the buttons don't show, and Jellyfin refuses the download anyway.
- Room on the device. The dialog shows how much the browser allows this site and warns when a title may not fit. wapa-box asks the browser to keep the saves when the device runs low on space; the Saved page says whether it agreed. Safari may clear a site's storage when it isn't opened for weeks, which adding wapa-box to the Home Screen avoids.
- For smaller copies, Jellyfin's **Throttle transcodes** (Dashboard → Playback → Transcoding) left off, as it is by default. With it on, Jellyfin makes a copy no faster than it plays, so a 45-minute episode takes about 45 minutes to save.

**Limits of this first version:** a saved title plays in a plain player (the browser's own controls), without skip intro, chapters, or the next episode. Styled ASS subtitles are saved as plain text. Saving is off in TV mode, and a saved copy isn't used for watching together. A smaller copy is Jellyfin's MP4 made as it's sent; wapa-box fills in its length once it's complete, but jumping ahead in one hasn't been tried against a real Jellyfin yet (an original file seeks as usual).

## Subtitle downloads

wapa-box doesn't contact OpenSubtitles itself. The "Find subtitles" button asks Jellyfin, which uses its subtitle plugins. That keeps your OpenSubtitles account and download limits on the server, and works for every device. To set it up:

1. In Jellyfin, open **Dashboard → Plugins → Catalog** and install **Open Subtitles**. Restart Jellyfin when it asks.
2. Open the plugin's settings and sign in with your OpenSubtitles.com account (the free account is enough for personal use).
3. For each library, open **Dashboard → Libraries → (the library) → Subtitle downloaders** and tick the provider. Menu names can differ between Jellyfin versions, so look for the same options if they've moved.

After that, "Find subtitles" in the player lists results for the language you choose, with exact matches first. Downloaded subtitles are chosen straight away.

Other options, which I looked at and didn't build in: **Bazarr+** (a Jellyfin plugin that links to a Bazarr server, for managed subtitle searches across a library) and **WhisperSubs** (generates subtitles from the audio with a local model, for titles with none). WhisperSubs is heavy on the CPU, so it suits a box like yours only if you want subtitles for everything.

