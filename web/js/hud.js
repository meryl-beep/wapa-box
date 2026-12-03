// The player's own controls (player.js): a Signalis readout, laid out like Deus Ex's menus, with
// VA-11 Hall-A's chunky buttons. Times, timeline marks, picture previews, and the choice lists.
// The helpers at the top don't touch the page, so tests/hud.test.js runs them in node.

// Player accent, from Settings: the theme's signal color, or one of two fixed colors.
const PLAYER_ACCENTS = [['theme', 'Theme signal color'], ['gold', 'Gold'], ['pink', 'Pink']];

// 12:04 under an hour, 1:02:03 from there.
function hudTime(sec) {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

// Where chapters start and skippable parts lie on the timeline, as percentages of the length.
// chapters: Jellyfin's (StartPositionTicks); segments: { type, start, end } in seconds.
function hudMarks(duration, chapters = [], segments = []) {
  if (!(duration > 0)) return { ticks: [], ranges: [] };
  const pct = s => Math.round(Math.max(0, Math.min(100, (s / duration) * 100)) * 100) / 100;
  return {
    ticks: chapters.map(c => (c.StartPositionTicks || 0) / 1e7).filter(s => s > 0 && s < duration).map(pct),
    ranges: segments
      .map(s => ({ type: s.type, left: pct(s.start), width: Math.round((pct(s.end) - pct(s.start)) * 100) / 100 }))
      .filter(r => r.width > 0),
  };
}

// The chapter playing at t seconds: { index, name }, or null without chapters.
function chapterAt(chapters = [], t = 0) {
  let at = -1;
  chapters.forEach((c, n) => { if ((c.StartPositionTicks || 0) / 1e7 <= t) at = n; });
  if (at < 0) return chapters.length ? { index: 0, name: chapters[0].Name || 'Chapter 1' } : null;
  return { index: at, name: chapters[at].Name || `Chapter ${at + 1}` };
}

// Trickplay: Jellyfin's sheets of small pictures, one every few seconds, for the timeline.
// trickplay is the item's Trickplay field: { [mediaSourceId]: { [width]: info } }. Picks the
// size nearest 'want' pixels wide, or null when this version has none.
function trickplayPick(trickplay, sourceId, want = 320) {
  const sizes = Object.values(trickplay?.[sourceId] || {})
    .filter(x => x && x.Width > 0 && x.Height > 0 && x.TileWidth > 0 && x.TileHeight > 0 && x.Interval > 0);
  if (!sizes.length) return null;
  return sizes.sort((a, b) => Math.abs(a.Width - want) - Math.abs(b.Width - want))[0];
}

// Which sheet holds the picture for t seconds, and where in it: sheet number, the picture's
// offset (x, y), its size (w, h), and the sheet's columns and rows.
function trickplayTile(info, t) {
  const last = info.ThumbnailCount > 0 ? info.ThumbnailCount - 1 : Infinity;
  const n = Math.max(0, Math.min(last, Math.floor((Math.max(0, t) * 1000) / info.Interval)));
  const per = info.TileWidth * info.TileHeight;
  const i = n % per;
  return {
    sheet: Math.floor(n / per),
    x: (i % info.TileWidth) * info.Width,
    y: Math.floor(i / info.TileWidth) * info.Height,
    w: info.Width,
    h: info.Height,
    cols: info.TileWidth,
    rows: info.TileHeight,
  };
}

// ---------- On the page ----------

// A list of choices in a <fieldset>: one button per choice, the chosen one lit (Deus Ex's
// inverted row). The fieldset answers .value like a <select>, and .disabled greys it out, so
// syncplay.js can hold the speed at 1× as before. items: [value, label, meta?].
function hudList(el, items, onPick) {
  if (!el.hudList) {
    el.hudList = true;
    el.setAttribute('role', 'radiogroup');
    Object.defineProperty(el, 'value', {
      configurable: true,
      get() { return el.querySelector('[aria-checked="true"]')?.dataset.value ?? ''; },
      set(v) {
        el.querySelectorAll('[data-value]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.value === String(v))));
      },
    });
  }
  el.innerHTML = items.map(([v, label, meta]) => `
    <button type="button" class="hud-item" role="radio" aria-checked="false" data-value="${esc(String(v))}">
      <span class="hud-item-label">${esc(label)}</span>${meta ? `<span class="hud-item-meta">${esc(meta)}</span>` : ''}
    </button>`).join('');
  el.onclick = e => {
    const b = e.target.closest('[data-value]');
    if (!b || el.disabled) return;
    el.value = b.dataset.value;
    onPick(b.dataset.value);
  };
}

// The timeline: the played part, what's loaded, the skippable parts shaded, chapter marks, and
// a preview (time, chapter, and a picture when Jellyfin has made them) under the pointer.
// Dragging shows where it will land and seeks on release. opts: video, length (the runtime
// Jellyfin gives, for streams whose length the browser doesn't know yet), chapters, segments,
// thumb (t => { url, x, y, w, h, cols, rows } or null), onSeek (seconds).
function hudSeek(root, { video, length = 0, chapters, segments, thumb, onSeek }) {
  root.innerHTML = `
    <div class="hud-track">
      <div class="hud-bar">
        <div class="hud-buf"></div>
        <div class="hud-ranges"></div>
        <div class="hud-fill"></div>
      </div>
      <div class="hud-ticks"></div>
      <div class="hud-head"></div>
    </div>
    <div class="hud-preview" hidden>
      <div class="hud-thumb" hidden></div>
      <div class="hud-preview-time"></div>
      <div class="hud-preview-chap"></div>
    </div>`;
  const q = s => root.querySelector(s);
  const bar = q('.hud-bar');
  const preview = q('.hud-preview');
  const thumbEl = q('.hud-thumb');
  let dragging = null;   // the time a drag would land on
  let duration = 0;
  const measure = () => (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : length);

  const marks = () => {
    const m = hudMarks(duration, chapters, segments);
    q('.hud-ticks').innerHTML = m.ticks.map(p => `<i style="left:${p}%"></i>`).join('');
    q('.hud-ranges').innerHTML = m.ranges.map(r => `<i data-type="${esc(r.type)}" style="left:${r.left}%;width:${r.width}%"></i>`).join('');
  };
  const timeAt = x => {
    const r = bar.getBoundingClientRect();
    return duration * Math.max(0, Math.min(1, (x - r.left) / (r.width || 1)));
  };
  const show = (t, x) => {
    const r = root.getBoundingClientRect();
    preview.hidden = false;
    q('.hud-preview-time').textContent = hudTime(t);
    q('.hud-preview-chap').textContent = chapterAt(chapters, t)?.name || '';
    const tile = thumb?.(t);
    thumbEl.hidden = !tile;
    if (tile) {
      Object.assign(thumbEl.style, {
        width: `${tile.w}px`,
        height: `${tile.h}px`,
        backgroundImage: `url("${tile.url}")`,
        backgroundPosition: `-${tile.x}px -${tile.y}px`,
        backgroundSize: `${tile.cols * tile.w}px ${tile.rows * tile.h}px`,
      });
    }
    const half = preview.offsetWidth / 2;
    preview.style.left = `${Math.max(half, Math.min(r.width - half, x - r.left))}px`;
  };
  const paint = () => {
    duration = measure();
    const t = dragging ?? video.currentTime;
    const p = duration ? Math.min(100, (t / duration) * 100) : 0;
    const buf = video.buffered.length ? video.buffered.end(video.buffered.length - 1) : 0;
    root.style.setProperty('--played', `${p}%`);
    root.style.setProperty('--loaded', `${duration ? Math.min(100, (buf / duration) * 100) : 0}%`);
    root.setAttribute('aria-valuenow', String(Math.round(t)));
    root.setAttribute('aria-valuetext', `${hudTime(t)} of ${hudTime(duration)}`);
  };

  root.setAttribute('role', 'slider');
  root.setAttribute('aria-label', 'Seek');
  root.setAttribute('aria-valuemin', '0');
  root.tabIndex = 0;
  root.addEventListener('pointermove', e => {
    if (!duration) return;
    const t = timeAt(e.clientX);
    if (dragging != null) { dragging = t; paint(); }
    show(t, e.clientX);
  });
  root.addEventListener('pointerleave', () => { if (dragging == null) preview.hidden = true; });
  root.addEventListener('pointerdown', e => {
    if (!duration || e.button > 0) return;
    root.setPointerCapture?.(e.pointerId);
    dragging = timeAt(e.clientX);
    show(dragging, e.clientX);
    paint();
  });
  const release = e => {
    if (dragging == null) return;
    const t = dragging;
    dragging = null;
    if (e.type === 'pointerup') onSeek(t);
    if (e.pointerType !== 'mouse') preview.hidden = true;
    paint();
  };
  root.addEventListener('pointerup', release);
  root.addEventListener('pointercancel', release);
  video.addEventListener('timeupdate', paint);
  video.addEventListener('progress', paint);
  const relength = () => {
    duration = measure();
    root.setAttribute('aria-valuemax', String(Math.round(duration)));
    marks();
    paint();
  };
  video.addEventListener('durationchange', relength);
  relength();
  return { paint };
}
