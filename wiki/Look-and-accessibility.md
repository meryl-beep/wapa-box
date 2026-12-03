## Accessibility

**Settings → Accessibility** has switches that apply straight away, are saved in each browser, and also work on the sign-in screen. They're kept apart from the theme, so changing or sharing a theme leaves them alone.

| Switch | What it does |
| --- | --- |
| Dyslexia-friendly font | Uses [OpenDyslexic](https://opendyslexic.org) for all text, and drops the all-caps and wide letter spacing, which are harder to read with dyslexia. The font ships with wapa-box (SIL Open Font License, `web/fonts`), so it works without internet, and a browser only downloads it when the switch is on. |
| Plain font | The device's everyday font instead of the terminal and pixel fonts. |
| Larger text | Text and controls a quarter bigger. |
| High contrast | Brighter secondary text and borders, artwork in its own colors, and no scanline overlay. |
| Calm screen | No flicker, static, glitches, scanlines, or animation. The effects also stop when the device asks for reduced motion. |
| Bold focus outline | A thick outline around whatever the keyboard or remote has selected. |
| Underline links | So links don't depend on color alone. |
| English labels only | Hides the German sub-labels. |

## Custom colors

Open **Settings** in the menu.

- **Presets:** Signal (the default), Rust, Amber, Phosphor, Coolant, Bone, and two purples: Ultraviolet (vivid violet) and Nightshade (soft lavender).
- **Colors:** six color pickers: Signal (the accent), Background, Text, Dim text, Alert, and Glitch. Borders, panels, glows, and the artwork tint are mixed from these, so the whole UI follows. Text on accent-colored buttons switches between dark and light to stay readable, and where the accent or alert color is used for small text (labels, links, errors) it's lightened just enough to reach a 4.5:1 contrast (WCAG AA); bars, borders, and buttons keep the exact color. A line under the pickers says whether all text reads clearly, and warns when text or dim text is hard to read on the background. Every preset passes.
- **Effects:** scanlines (with the vignette), flicker and static, phosphor glow, duotone artwork, dither, and low-res artwork (small images scaled up with hard pixels, like low-poly games). Scanlines and glow start off, for the brighter, cleaner look of the redesign; turn them on for the full CRT.
- **Theme code:** copy your theme as a short code to paste on another device, or load one someone sent you. **Reset to default** clears everything.

Themes are saved per browser (in `localStorage`). To change the default for everyone, edit the six `--c-*` colors at the top of `web/css/tokens.css` (as `#rrggbb`) and run `sudo ./install.sh` again.

## Look

- **Palette:** near black and signal red, with bone text. Red marks anything live: the active menu row, focus, progress, and buttons.
- **Type:** Share Tech Mono for UI text and VT323 for titles. The wide menu carries small German sub-labels, like the bilingual signage in the game.
- **Status line:** the heart-monitor trace in the top bar is a live reading of the connection to the server. Every request to Jellyfin is timed (a small ping fills quiet stretches), and each beat on the trace is one answer: taller for a slower answer, flat when there was none, jagged for a stutter during playback. Beside it is the typical answer time, or Slow, Weak, or Lost. Clicking it shows the numbers: answer times, unanswered requests, and stutters and dropped frames for the last video. It's compact on phones and beats faster while a page loads.
- **Pixel icons:** the menu, section headings, and empty states use hand-drawn 12×12 pixel icons in the style of the game's item sprites: a radio tower (its beacon blinks and its arcs pulse in the top bar and on the sign-in screen), a safe-room radio for Continue watching, a cassette for episodes, an ID card for cast, a white flower for favorites, and a static-filled monitor when something can't load. They're original drawings, not game assets, and they take the theme's colors.
- **Signage:** section headings carry German sub-labels like the menu, title pages get an archive stamp with a catalogue number and barcode, and the wide menu ends in an ID card: your user name, User or Admin (with a clearance level), the link (OK, Slow, Weak or Lost, and Home or Away), free space on the media disk with a bar (admins), and a hazard stripe. A line of fine print along the bottom of wide windows shows the signal, Jellyfin's version, and the keys.
- **Artwork:** drawn as a red-and-black duotone with dither and scanlines, and shown in full color on hover or focus. Cards have corner brackets.
- **CRT overlay:** scanlines, vignette, and a faint flicker over the whole page (scanlines and vignette are off by default), plus a burst of static and a color-fringe glitch when a page comes in. Reduced motion turns these off.
- **Navigation:** bottom bar on phones, icon rail from 600px, labelled menu list from 840px.
- **Feedback:** segmented loading bar at the top, terminal-style snackbars, and a boot log on the sign-in screen.

