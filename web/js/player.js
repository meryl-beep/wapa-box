// Player: Jellyfin's PlaybackInfo handshake, then direct play or an HLS transcode at the chosen
// quality. Also: versions, audio, subtitles (text, picture burn-in, timing, downloads, and a
// remembered language), Auto quality with step-down on stalls, skip intro and credits, next
// episode, keyboard shortcuts, progress reports to Jellyfin, and watching together (syncplay.js).
// The controls are wapa-box's own (hud.js): a timeline with chapters and previews, menus over
// the picture, and buttons that hide while the video plays and come back on a move or a key.

const SEGMENT_LABELS = { Intro: 'Skip intro', Recap: 'Skip recap', Preview: 'Skip preview', Outro: 'Skip credits' };
const SHORTCUTS = [
  ['Space, K', 'Play or pause'],
  ['←, J', 'Back 10 seconds'],
  ['→, L', 'Forward 10 seconds'],
  ['↑, ↓', 'Volume'],
  ['M', 'Mute'],
  ['F', 'Fullscreen'],
  ['C', 'Next subtitle track'],
  ['[ ]', 'Subtitles 0.5 seconds earlier or later'],
  ['\\', 'Reset subtitle timing'],
  ['I', 'Show or hide playback info'],
  ['S', 'Skip intro or credits'],
  ['N', 'Next episode'],
  ['Enter', 'Show the controls; then the arrows move between them'],
  ['Esc', 'Close a menu, or leave the controls'],
];

const trackLabel = s => trackName(s);
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const SLEEP_OPTIONS = [['', 'Off'], ['15', '15 min'], ['30', '30 min'], ['60', '60 min'], ['end', 'End of episode']];
const isTextSub = s => s.Type === 'Subtitle' && !!s.IsTextSubtitleStream;
const isImageSub = s => s.Type === 'Subtitle' && !s.IsTextSubtitleStream;
// Styled subtitles (ASS/SSA): positioned signs, fonts, colors, and karaoke, as anime releases use.
const isStyledSub = s => isTextSub(s) && /^(ass|ssa)$/i.test(s.Codec || '');
// Fonts packed into the file (MKV attachments), which styled subtitles name.
const isFontAttachment = a => /font|truetype|opentype|\.(ttf|otf|woff2?)$/i.test(`${a.MimeType || ''} ${a.FileName || ''}`);
// The app's own files (vendor/), relative to this script, so the preview's paths work too.
const ASSET_BASE = new URL('..', document.currentScript?.src || location.href).href;

async function player(view, id, query = '') {
  // A copy saved on this device plays from there, with or without a connection (saved.js).
  if (await savedPlays(view, id, query)) return;
  const uid = session.userId;
  const token = session.token;
  const item = await api(`/Users/${uid}/Items/${id}?${qs({ Fields: 'Chapters,Trickplay' })}`);
  const isEp = item.Type === 'Episode';
  const title = isEp ? `${item.SeriesName} · ${epCode(item)} · ${item.Name}` : item.Name;
  linkPlayback(isEp ? `${item.SeriesName} ${epCode(item)}` : item.Name);
  const backHref = `#/item/${isEp ? item.SeriesId : id}`;
  // ?start=0 is "Start over": play from the beginning, keeping the saved position for later.
  // Watching together (syncplay.js), the group says where.
  const groupStart = syncStartFor(id);
  const startSec = groupStart ?? (new URLSearchParams(query).get('start') === '0' ? 0 : (item.UserData?.PlaybackPositionTicks || 0) / TICKS);
  const chapters = item.Chapters || [];
  const support = detectSupport();
  const p = prefs();

  const [segments, next] = await Promise.all([
    soft(api(`/MediaSegments/${id}`)).then(r => (r?.Items || [])
      .filter(s => SEGMENT_LABELS[s.Type])
      .map(s => ({ type: s.Type, start: s.StartTicks / TICKS, end: s.EndTicks / TICKS }))),
    isEp
      ? soft(api(`/Shows/${item.SeriesId}/Episodes?${qs({ UserId: uid, StartItemId: id, Limit: 2 })}`)).then(r => r?.Items?.[1] || null)
      : null,
  ]);

  const st = {
    series: isEp ? item.SeriesId : null,   // choices made in one episode carry to the rest of the show
    speed: 1,
    sleepAtEnd: false,
    night: p.nightMode,
    version: '',              // MediaSourceId of the version being played
    sources: [],              // every version Jellyfin offers for this item
    source: null,
    playSessionId: '',
    audio: null,              // audio stream index
    sub: null,                // subtitle stream index, or null
    burn: false,              // the subtitle is a picture track, burned in by the server
    quality: p.quality || 'auto',
    cap: p.dataSaver ? DATA_SAVER_BPS : null,   // Auto's ceiling: after stalls, or data saver's
    plan: null,               // what planPlayback chose last
    method: 'DirectPlay',
    waits: 0,                 // times playback waited for data
    delay: 0,                 // subtitle timing offset in seconds
    away: false,              // a TV plays instead (cast.js): nothing plays or reports here
    loadAt: startSec,         // where the last load starts, until the video knows its time
  };
  let stopped = false;
  let waitTimes = [];
  let lastStep = 0;
  let seekOnLoad = null;
  let subDlg = null;
  let together = null;      // the watch-together hooks (syncplay.js)
  let caster = null;        // the casting hooks (cast.js)
  const directFailed = new Set();   // versions this browser couldn't play directly, though Jellyfin said it could

  // Jellyfin's handshake: the versions, the streams, and a play session for this browser.
  async function negotiate(at) {
    const info = await api(`/Items/${id}/PlaybackInfo`, {
      method: 'POST',
      body: {
        UserId: uid,
        DeviceProfile: deviceProfile(support),
        MaxStreamingBitrate: MAX_BPS,
        StartTimeTicks: Math.floor(at * TICKS),
        AudioStreamIndex: st.audio ?? undefined,
        SubtitleStreamIndex: st.burn ? st.sub : undefined,
        MediaSourceId: st.version || undefined,
        AutoOpenLiveStream: true,
      },
    });
    st.sources = info.MediaSources || [];
    st.playSessionId = info.PlaySessionId || uuid();
    st.source = pickSource(st.sources, st.version);
    st.version = st.source?.Id || id;
    st.audio ??= st.source?.DefaultAudioStreamIndex ?? null;
  }

  // What was chosen last time, for this show if there is one, else the Settings default.
  const remembered = key => (st.series && seriesMemory()[st.series]?.[key]) ?? prefs()[key === 'audio' ? 'audioLang' : 'subLang'];

  // Records a choice: for this show when it's an episode, otherwise as the default.
  function remember(key, value) {
    if (st.series) rememberSeries(st.series, key, value);
    else setPref(key === 'audio' ? 'audioLang' : 'subLang', value);
  }

  // The audio and subtitle to start with, from what was remembered (or the file's defaults).
  function pickTracks() {
    const streams = st.source?.MediaStreams || [];
    st.audio = chooseAudio(streams, remembered('audio'), null);
    st.sub = chooseSubtitle(streams, remembered('sub'));
    st.burn = needsBurn(streams.find(s => s.Index === st.sub));
  }

  // Picture subtitles always need burning in; styled ones when Settings asks for it.
  const needsBurn = s => !!s && (isImageSub(s) || (isStyledSub(s) && prefs().styledSubs === 'burn'));

  const pos = () => video.currentTime;

  const body = () => ({
    ItemId: id,
    MediaSourceId: st.version,
    PlaySessionId: st.playSessionId,
    PositionTicks: Math.floor(video.currentTime * TICKS),
    IsPaused: video.paused,
    CanSeek: true,
    PlayMethod: st.method,
    AudioStreamIndex: st.audio ?? undefined,
    SubtitleStreamIndex: st.sub ?? -1,
  });

  // Points the player at the file or a transcode, and starts it at 'at' seconds.
  async function play(at) {
    const measured = st.quality === 'auto' ? await measureBandwidth() : 0;
    if (stopped) return;
    const info = sourceInfo(st.source);
    const directOK = !directFailed.has(st.version) && !st.burn && !!st.source?.SupportsDirectPlay
      && st.audio === (st.source?.DefaultAudioStreamIndex ?? st.audio);
    st.plan = planPlayback(st.quality, {
      sourceBps: info.bitrate,
      sourceHeight: info.height,
      directOK,
      budgetBps: budgetBps(measured, st.cap),
    });
    st.method = st.plan.direct ? 'DirectPlay' : 'Transcode';
    const common = { itemId: id, sourceId: st.version, playSessionId: st.playSessionId, deviceId: DEVICE_ID, token };
    const url = st.plan.direct
      ? directUrl(common)
      : hlsUrl({ ...common, level: st.plan.level, sourceHeight: info.height, audio: st.audio, burnSub: st.burn ? st.sub : null });
    video.dataset.method = st.method;
    video.dataset.level = st.plan.label;
    video.dataset.burn = st.burn ? 'on' : 'off';
    attach(url, at);
    if (st.quality === 'auto') osd(st.plan.label);
    updateInfo();
    hudStatus();
  }

  // Sets the video source. Native HLS (Safari) plays the URL itself; elsewhere hls.js does.
  function attach(url, at) {
    if (caster) url = caster.src(url);   // AirPlay: the same address under a cast link
    st.loadAt = at;
    if (seekOnLoad) video.removeEventListener('loadedmetadata', seekOnLoad);
    seekOnLoad = at > 0 ? () => { together?.expectSeek(at); video.currentTime = at; } : null;
    if (seekOnLoad) video.addEventListener('loadedmetadata', seekOnLoad, { once: true });
    if (hls) { hls.destroy(); hls = null; }
    if (st.plan.direct || video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url;
      return;
    }
    loadHls().then(() => {
      if (stopped) return;
      hls = new window.Hls();
      hls.on(window.Hls.Events.ERROR, (_, d) => { if (d.fatal) fail(`Playback failed: ${d.details}`); });
      hls.loadSource(url);
      hls.attachMedia(video);
    }).catch(err => fail(err.message));
  }

  // Changes what plays (version, quality, audio, or burned-in subtitle) and resumes at 'at'.
  // Each change is a new play session, so the old one is reported as stopped first (fresh: it
  // was already, as when a TV played in between).
  // The controls call this without waiting, so it handles its own failures: leaving the player
  // mid-change cancels the request (nothing to say), and anything else is shown.
  async function reload(at, { pickSubs = false, fresh = false } = {}) {
    try {
      if (!fresh) send('/Sessions/Playing/Stopped', body());
      await negotiate(at);
      if (stopped) return;
      if (pickSubs) {
        pickTracks();
        if (st.burn) await negotiate(at);
      }
      if (stopped) return;
      setTextTracks();
      renderOptions();
      await play(at);
    } catch (err) {
      if (stopped || err.name === 'AbortError') return;
      fail(err.message);
    }
  }

  function fail(msg) {
    const el = $('#perr');
    if (el) { el.textContent = msg; el.hidden = false; }
    snackbar(msg);
  }

  // ---------- Subtitles ----------

  // Text subtitles are <track> elements, so the browser can draw them and its captions menu
  // works. Picture subtitles only appear in the Subtitles menu, as burn-in.
  function setTextTracks() {
    stopStyled();
    video.querySelectorAll('track').forEach(t => t.remove());
    for (const s of (st.source?.MediaStreams || []).filter(isTextSub)) {
      const t = document.createElement('track');
      t.kind = 'subtitles';
      t.dataset.index = s.Index;
      t.label = trackLabel(s);
      if (s.Language) t.srclang = s.Language;
      t.src = `${API}/Videos/${id}/${st.version}/Subtitles/${s.Index}/Stream.vtt?ApiKey=${token}`;
      t.addEventListener('load', () => applyDelay(t.track));
      video.append(t);
    }
    showSub();
  }

  // Shows the chosen text track. Others stay 'hidden' so they keep loading. A styled track is
  // drawn by JASSUB instead, unless it failed to start (then its plain text shows).
  function showSub() {
    if (stopped) return;
    const s = (st.source?.MediaStreams || []).find(x => x.Index === st.sub);
    const styled = !!s && !st.burn && isStyledSub(s) && prefs().styledSubs === 'styled' && !styledFailed.has(s.Index);
    styledOn = styled;
    video.querySelectorAll('track').forEach(t => {
      t.track.mode = !st.burn && !styled && String(t.dataset.index) === String(st.sub) ? 'showing' : 'hidden';
    });
    if (styled) startStyled(s); else stopStyled();
    syncSubSel();
  }

  // ---------- Styled subtitles (JASSUB, libass in WebAssembly) ----------

  let ass = null;            // the JASSUB renderer, while a styled track shows
  let assIndex = null;       // the stream it draws
  let styledOn = false;      // a styled track is chosen (its <track> stays hidden)
  const styledFailed = new Set();   // streams that couldn't be drawn styled; they show as plain text

  async function startStyled(s) {
    if (assIndex === s.Index) return;
    stopStyled();
    assIndex = s.Index;
    const base = `${API}/Videos/${id}/${st.version}`;
    try {
      // The subtitle and fonts come through this page (with the sign-in), not the worker.
      const [text, fonts] = await Promise.all([
        fetch(`${base}/Subtitles/${s.Index}/Stream.ass?ApiKey=${token}`).then(r => {
          if (!r.ok) throw new Error(`Jellyfin returned ${r.status} for the subtitle`);
          return r.text();
        }),
        Promise.all((st.source?.MediaAttachments || []).filter(isFontAttachment).map(a =>
          fetch(`${base}/Attachments/${a.Index}?ApiKey=${token}`)
            .then(r => (r.ok ? r.arrayBuffer() : null)).then(b => (b ? new Uint8Array(b) : null)).catch(() => null))),
        loadJassub(),
      ]);
      if (stopped || assIndex !== s.Index) return;
      const v = name => new URL(`vendor/jassub/${name}`, ASSET_BASE).href;
      ass = new window.JASSUB({
        video,
        subContent: text,
        fonts: fonts.filter(Boolean),
        availableFonts: { 'liberation sans': v('default.woff2') },
        fallbackFont: 'liberation sans',
        workerUrl: v('jassub-worker.js'),
        wasmUrl: v('jassub-worker.wasm'),
        modernWasmUrl: v('jassub-worker-modern.wasm'),
        timeOffset: st.delay,
      });
      ass.addEventListener?.('error', () => styledFallback(s));
      video.dataset.subs = 'styled';
    } catch (err) {
      console.warn('Styled subtitles failed:', err);
      if (assIndex === s.Index) styledFallback(s);
    }
  }

  function styledFallback(s) {
    stopStyled();
    styledFailed.add(s.Index);
    osd('Styled subtitles failed; showing plain text');
    showSub();
  }

  function stopStyled() {
    try { ass?.destroy(); } catch {}
    ass = null;
    assIndex = null;
    delete video.dataset.subs;
  }

  // Timing: each cue keeps its original time, so the offset can change without drift.
  function applyDelay(track) {
    if (!track?.cues) return;
    for (const cue of track.cues) {
      cue.__orig ??= [cue.startTime, cue.endTime];
      cue.startTime = Math.max(0, cue.__orig[0] + st.delay);
      cue.endTime = Math.max(cue.startTime + 0.05, cue.__orig[1] + st.delay);
    }
  }
  const applyAllDelays = () => {
    video.querySelectorAll('track').forEach(t => applyDelay(t.track));
    if (ass) ass.timeOffset = st.delay;   // JASSUB adds this to the video time it draws for
  };

  function nudgeDelay(d) {
    st.delay = Math.round((st.delay + d) * 10) / 10;
    applyAllDelays();
    $('#delayOut').textContent = `${st.delay.toFixed(1)} s`;
    osd(`Subtitles ${st.delay >= 0 ? '+' : '−'}${Math.abs(st.delay).toFixed(1)} s`);
  }

  // Picks a subtitle, text or picture, and remembers its language for the next title.
  async function pickSub(index) {
    const streams = st.source?.MediaStreams || [];
    const s = index == null ? null : streams.find(x => x.Index === index);
    const wasBurn = st.burn;
    st.sub = s ? s.Index : null;
    st.burn = needsBurn(s);
    remember('sub', s ? s.Language || '' : 'off');
    if (wasBurn || st.burn) await reload(pos());
    else showSub();
  }

  const syncSubSel = () => { if (!stopped) $('#subs').value = st.sub == null ? '' : String(st.sub); };

  // ---------- Options: versions, quality, audio, subtitles ----------

  function renderOptions() {
    if (stopped) return;
    const streams = st.source?.MediaStreams || [];
    const audio = streams.filter(s => s.Type === 'Audio');
    const subs = streams.filter(s => s.Type === 'Subtitle');
    const sh = sourceInfo(st.source).height;
    const levels = QUALITY_LEVELS.filter(l => !sh || l.height <= sh);
    if (!['auto', 'max'].includes(st.quality) && !levels.some(l => l.id === st.quality)) st.quality = 'auto';
    hudList($('#qual'), [['auto', 'Auto'], ['max', 'Maximum'], ...levels.map(l => [l.id, l.name])], pickQuality);
    $('#qual').value = st.quality;

    $('#audioBox').hidden = audio.length < 2;
    hudList($('#audio'), audio.map(a => [a.Index, trackLabel(a)]), pickAudio);
    $('#audio').value = String(st.audio ?? '');

    hudList($('#subs'), [['', 'Off'],
      ...subs.map(s => [s.Index, trackLabel(s), isImageSub(s) ? 'burn-in' : isStyledSub(s) ? 'styled' : ''])],
    v => { if (!stopped) pickSub(v === '' ? null : +v); });
    syncSubSel();

    $('#verBox').hidden = st.sources.length < 2;
    hudList($('#ver'), st.sources.map(s => {
      const v = sourceInfo(s);
      return [s.Id, [v.name || 'Version', v.height && `${v.height}p`, v.container].filter(Boolean).join(' · ')];
    }), pickVersion);
    $('#ver').value = st.version;
    hudStatus();
  }

  // ---------- Find subtitles (Jellyfin's subtitle providers, if installed) ----------

  function openFindSubs() {
    if (!subDlg) {
      subDlg = document.createElement('dialog');
      subDlg.className = 'request-dialog';
      subDlg.addEventListener('click', e => { if (e.target === subDlg) subDlg.close(); });
      document.body.append(subDlg);
    }
    const want = prefs().subLang;
    const lang = want && want !== 'off' ? want : 'eng';
    subDlg.innerHTML = `
      <form method="dialog" class="request-panel">
        <div class="login-head" aria-hidden="true"><span>Subtitle search</span><span>Providers</span></div>
        <label class="field">
          <span>Language</span>
          <select class="pick" aria-label="Language">${LANGS.map(([c, n]) => `<option value="${c}" ${c === lang ? 'selected' : ''}>${n}</option>`).join('')}</select>
        </label>
        <div id="subResults"></div>
        <div class="actions"><button class="btn btn-tonal state" value="close">Close</button></div>
      </form>`;
    subDlg.querySelector('select').onchange = e => loadSubs(e.target.value);
    if (!subDlg.open) subDlg.showModal();
    loadSubs(lang);
  }

  async function loadSubs(lang) {
    const box = subDlg.querySelector('#subResults');
    box.innerHTML = '<p class="body-medium muted">Searching…</p>';
    let list;
    try {
      list = await api(`/Items/${id}/RemoteSearch/Subtitles/${lang}`);
    } catch (err) {
      box.innerHTML = `<p class="error-text" role="alert">${esc(err.message)}</p>`;
      return;
    }
    const rows = (list || [])
      .sort((a, b) => (b.IsHashMatch - a.IsHashMatch) || ((b.DownloadCount || 0) - (a.DownloadCount || 0)))
      .slice(0, 25);
    box.innerHTML = rows.length ? `<div class="list">${rows.map(s => `
      <div class="list-item sub-row">
        <div class="list-text">
          <div class="title">${esc(s.Name || s.ProviderName)}</div>
          <div class="meta">${esc([s.ProviderName, s.Format, s.IsHashMatch && 'exact match', s.IsForced && 'forced',
            s.DownloadCount && `${s.DownloadCount} downloads`, s.CommunityRating && `★ ${s.CommunityRating.toFixed(1)}`]
            .filter(Boolean).join(' · '))}</div>
        </div>
        <button class="btn btn-small btn-filled state" type="button" data-dl="${esc(s.Id)}">Download</button>
      </div>`).join('')}</div>`
      : emptyState('search', 'No subtitles found', 'Try another language, or add a subtitle provider in Jellyfin.');

    box.onclick = async e => {
      const b = e.target.closest('[data-dl]');
      if (!b) return;
      b.disabled = true;
      b.textContent = 'Downloading…';
      try {
        const before = new Set((st.source?.MediaStreams || []).map(s => s.Index));
        await api(`/Items/${id}/RemoteSearch/Subtitles/${b.dataset.dl}`, { method: 'POST' });
        await negotiate(pos());
        setTextTracks();
        renderOptions();
        const added = (st.source?.MediaStreams || []).find(s => isTextSub(s) && !before.has(s.Index));
        if (added) {
          subDlg.close();
          await pickSub(added.Index);
          snackbar('Subtitle added.');
        } else {
          snackbar('Downloaded. It appears once Jellyfin has refreshed the library.');
        }
      } catch (err) {
        b.disabled = false;
        b.textContent = 'Download';
        snackbar(err.message);
      }
    };
  }

  // ---------- Info panel ----------

  let infoTimer = null;
  const infoEl = () => $('#info');

  function updateInfo() {
    const el = infoEl();
    if (!el || el.hidden || !st.source) return;
    const vi = sourceInfo(st.source);
    const q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
    const ahead = video.buffered.length ? video.buffered.end(video.buffered.length - 1) - video.currentTime : 0;
    const rows = [
      ['Version', vi.name || item.Name],
      ['Video', [vi.codec, vi.width && `${vi.width}×${vi.height}`, vi.hdr, vi.bitrate && formatMbps(vi.bitrate)].filter(Boolean).join(' · ')],
      ['Audio', [vi.audioCodec, channelsLabel(vi.channels)].filter(Boolean).join(' · ')],
      ['Playing', st.plan?.label || ''],
      ['Quality', `${qualityName(st.quality)}${st.cap ? ' · lowered after stalls' : ''}`],
      ['Bandwidth', bandwidthCache.bps ? formatMbps(bandwidthCache.bps) : 'not measured'],
      ['Buffer', `${Math.max(0, ahead).toFixed(1)} s ahead`],
      ['Dropped frames', q ? String(q.droppedVideoFrames) : 'n/a'],
      ['Waits', String(st.waits)],
    ];
    el.innerHTML = rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
  }

  // ---------- Page ----------

  await negotiate(startSec);
  pickTracks();
  if (st.burn) await negotiate(startSec);

  const kicker = isEp ? epCode(item) : (item.ProductionYear ? String(item.ProductionYear) : 'Feature');
  const menuTab = (tab, icon, label) =>
    `<button class="hud-tab" type="button" data-menu="${tab}" aria-expanded="false" aria-controls="menu" aria-label="${label}" title="${label}">
      <span class="material-symbols-sharp" aria-hidden="true">${icon}</span></button>`;
  const hudBtn = (id, icon, label, attrs = '') =>
    `<button class="hud-btn" type="button" id="${id}" ${attrs}><span class="material-symbols-sharp" aria-hidden="true">${icon}</span><span class="hud-lbl">${label}</span></button>`;

  view.innerHTML = `
    <div class="player enter">
      <div class="player-stage hud" id="stage" data-accent="${esc(p.playerAccent || 'theme')}">
        <video id="v" ${groupStart == null ? 'autoplay' : ''} playsinline></video>
        <section class="cast-panel" id="castPanel" aria-label="Casting" hidden></section>
        <div class="hud-top player-bar">
          <a class="hud-back" href="${backHref}" aria-label="Back">
            <span class="material-symbols-sharp">arrow_back</span>
          </a>
          <div class="hud-heading">
            <span class="hud-kicker" aria-hidden="true">${esc(kicker)}</span>
            <div class="title">${esc(title)}</div>
          </div>
          <div class="hud-tabs" role="toolbar" aria-label="Menus">
            ${menuTab('audio', 'graphic_eq', 'Audio and subtitles')}
            ${menuTab('video', 'tune', 'Quality, speed, and more')}
            ${chapters.length ? menuTab('chapters', 'bookmark', 'Chapters') : ''}
            <button class="hud-tab" type="button" id="infoBtn" aria-pressed="false" aria-label="Playback info" title="Playback info">
              <span class="material-symbols-sharp" aria-hidden="true">monitoring</span></button>
          </div>
        </div>

        <div class="hud-menu" id="menu" hidden>
          <section class="hud-sec" data-tab="audio">
            <div id="audioBox"><h3>Audio</h3><fieldset id="audio"></fieldset></div>
            <h3>Subtitles</h3><fieldset id="subs"></fieldset>
            <div class="hud-row">
              <span>Timing</span>
              <span class="delay-ctl">
                <button type="button" data-delay="-0.5" aria-label="Subtitles 0.5 seconds earlier">−</button>
                <output id="delayOut">0.0 s</output>
                <button type="button" data-delay="0.5" aria-label="Subtitles 0.5 seconds later">+</button>
              </span>
            </div>
            <button class="hud-item hud-action" type="button" id="findSubs"><span class="hud-item-label">Find subtitles…</span></button>
          </section>
          <section class="hud-sec" data-tab="video" hidden>
            <h3>Quality</h3><fieldset id="qual"></fieldset>
            <div id="verBox"><h3>Version</h3><fieldset id="ver"></fieldset></div>
            <h3>Speed</h3><fieldset id="speed" class="hud-inline"></fieldset>
            <h3>Sleep timer</h3><fieldset id="sleep" class="hud-inline"></fieldset>
            <h3>Sound and picture</h3>
            <button class="hud-item" type="button" id="night" aria-pressed="${!!st.night}">
              <span class="hud-item-label">Night mode</span><span class="hud-item-meta">evens out loud scenes</span></button>
            <button class="hud-item" type="button" id="pip" ${document.pictureInPictureEnabled ? '' : 'hidden'}>
              <span class="hud-item-label">Picture in picture</span></button>
            <div data-cast-box><h3>Cast</h3><p class="hud-note" id="castNote"></p></div>
          </section>
          ${chapters.length ? `<section class="hud-sec" data-tab="chapters" hidden><h3>Chapters</h3><fieldset id="chap"></fieldset></section>` : ''}
        </div>

        <dl class="facts hud-info" id="info" hidden></dl>
        <button class="btn btn-filled skip state" id="skip" type="button" hidden></button>
        <div class="up-next" id="upnext" hidden></div>
        <div class="osd" id="osd" aria-live="polite"></div>

        <div class="hud-bottom">
          <div class="hud-readout">
            <span class="hud-clock" id="clock">0:00</span><span class="hud-dur" id="dur"></span>
            <span class="hud-chap" id="chapName"></span>
          </div>
          <div class="hud-seek" id="seek"></div>
          <div class="hud-btns">
            ${hudBtn('playBtn', 'play_arrow', 'Play')}
            ${hudBtn('back10', 'replay_10', '10 s', 'aria-label="Back 10 seconds"')}
            ${hudBtn('fwd10', 'forward_10', '10 s', 'aria-label="Forward 10 seconds"')}
            <button class="hud-btn" type="button" data-menu="audio" aria-expanded="false" aria-controls="menu"><span class="material-symbols-sharp" aria-hidden="true">subtitles</span><span class="hud-lbl">Audio</span></button>
            ${hudBtn('syncBtn', 'group', 'Together', 'aria-pressed="false"')}
            ${next ? hudBtn('nextBtn', 'skip_next', 'Next') : ''}
            <span class="hud-gap"></span>
            ${hudBtn('castBtn', 'cast', 'Cast', 'hidden aria-label="Cast to a TV"')}
            ${hudBtn('airplayBtn', 'airplay', 'AirPlay', 'hidden')}
            ${hudBtn('muteBtn', 'volume_up', 'Sound', 'aria-label="Mute"')}
            <input class="hud-vol" id="vol" type="range" min="0" max="1" step="0.05" aria-label="Volume">
            ${hudBtn('fullBtn', 'fullscreen', 'Full', 'aria-label="Fullscreen"')}
          </div>
        </div>
        <div class="hud-status" aria-hidden="true">
          <span id="status"></span>
          <span class="hud-keys">[SPACE] PAUSE · [←→] SEEK · [ENTER] CONTROLS · [ESC] CLOSE</span>
        </div>
      </div>
      <p class="error-text player-error" id="perr" role="alert" hidden></p>
      <section class="sync-panel" id="syncPanel" aria-label="Watch together" hidden></section>
      <details class="shortcuts">
        <summary>Keyboard shortcuts</summary>
        <dl>${SHORTCUTS.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
      </details>
    </div>`;

  const video = $('#v');
  const chapSel = $('#chap');
  const stage = $('#stage');
  const skipBtn = $('#skip');
  const upNext = $('#upnext');
  const osdEl = $('#osd');
  applyCueStyle(video, p);
  setTextTracks();
  renderOptions();

  // ---------- Reporting ----------

  video.addEventListener('play', () => { send('/Sessions/Playing', body()); audioGraph?.ctx.resume(); });
  video.addEventListener('pause', () => { if (!stopped && !st.away) send('/Sessions/Playing/Progress', body()); });
  const timer = setInterval(() => {
    if (!video.paused) send('/Sessions/Playing/Progress', body());
  }, 10000);

  // ---------- On-screen messages ----------

  let osdTimer = null;
  const osd = msg => {
    osdEl.textContent = msg;
    osdEl.classList.add('show');
    clearTimeout(osdTimer);
    osdTimer = setTimeout(() => osdEl.classList.remove('show'), 1600);
  };

  // ---------- Watch together (syncplay.js): the group's play, pause, and seek ----------

  together = syncBindPlayer({
    itemId: id, video, osd, panel: $('#syncPanel'), button: $('#syncBtn'), speed: $('#speed'), title: item.Name, pos,
  });

  // ---------- Stalls: Auto steps down after repeated waits ----------

  video.addEventListener('waiting', () => {
    if (stopped || video.seeking || !st.plan) return;
    const now = Date.now();
    st.waits++;
    if (video.currentTime > 1) linkStutter();   // after the start, which always waits once
    waitTimes = waitTimes.filter(t => now - t < 30e3).concat(now);
    if (st.quality !== 'auto' || waitTimes.length < 3 || now - lastStep < 15e3) return;
    waitTimes = [];
    lastStep = now;
    // Step down from the bitrate that stalled, not from the measured speed: a 4K stream
    // that stalls at 120 Mbps must land below 120, not on another 4K level.
    const streamed = st.plan.direct ? (sourceInfo(st.source).bitrate || DEFAULT_BPS) : st.plan.level.mbps * 1e6;
    st.cap = Math.max(STALL_FLOOR_BPS, Math.min(budgetBps(bandwidthCache.bps, st.cap), streamed) * 0.7);
    osd('Connection stalling: lowering quality');
    reload(pos());
  });

  // A direct-play file the browser can't decode: transcode it once instead.
  video.addEventListener('error', () => {
    if (stopped || !st.plan) return;
    if (st.plan.direct && !directFailed.has(st.version)) {
      directFailed.add(st.version);
      osd('Direct play failed. Transcoding instead');
      reload(pos());
      return;
    }
    fail('This file could not be played.');
  });

  // ---------- Night mode: a compressor evens out loud and quiet parts ----------
  // Web Audio needs a user gesture before it can make sound, so the graph is built on the first click or key.

  let audioGraph = null;
  function ensureGraph() {
    if (audioGraph) return;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const source = ctx.createMediaElementSource(video);
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -40;
    comp.knee.value = 30;
    comp.attack.value = 0.005;
    comp.release.value = 0.25;
    source.connect(comp).connect(ctx.destination);
    audioGraph = { ctx, comp };
  }
  function setNight(on) {
    st.night = on;
    setPref('nightMode', on);
    if (on) ensureGraph();
    if (audioGraph) audioGraph.comp.ratio.value = on ? 8 : 1;
    audioGraph?.ctx.resume();
    $('#night').setAttribute('aria-pressed', String(on));
    osd(on ? 'Night mode on' : 'Night mode off');
  }
  const gesture = () => { if (st.night && !stopped) ensureGraph(); };
  if (st.night) {
    window.addEventListener('pointerdown', gesture, { once: true });
    window.addEventListener('keydown', gesture, { once: true });
  }

  // ---------- Skip segments and next episode ----------

  // Watching together, the next episode goes to the whole group.
  const playNext = () => {
    if (!next) return;
    if (together?.active()) syncPlayForGroup(next.Id, 0);
    else location.hash = `#/play/${next.Id}`;
  };
  let segment = null;
  let countdown = null;
  const skipped = new Set();

  const skip = () => {
    if (!segment) return;
    if (segment.type === 'Outro' && next) return playNext();
    video.currentTime = segment.end;
  };
  skipBtn.onclick = skip;

  video.addEventListener('timeupdate', () => {
    if (stopped) return;
    const t = video.currentTime;
    const seg = segments.find(s => t >= s.start && t < s.end - 0.5) || null;
    if (seg !== segment) {
      segment = seg;
      skipBtn.hidden = !seg;
      if (seg) {
        const label = seg.type === 'Outro' && next ? 'Next episode' : SEGMENT_LABELS[seg.type];
        skipBtn.innerHTML = `<span class="material-symbols-sharp" aria-hidden="true">skip_next</span>${label}`;
      }
    }
    // Chapter list follows playback.
    if (chapSel) {
      let at = 0;
      chapters.forEach((c, n) => { if ((c.StartPositionTicks || 0) / TICKS <= t) at = n; });
      if (chapSel.value !== String(at)) chapSel.value = String(at);
    }
    // Auto-skip (Settings) covers intros, recaps, and previews, once each; credits stay manual.
    if (seg && seg.type !== 'Outro' && prefs().autoSkip && !skipped.has(seg)) {
      skipped.add(seg);
      skip();
      osd(`Skipped ${seg.type.toLowerCase()}`);
    }
  });

  // When an episode ends: the next one, with a countdown if autoplay is on (Settings).
  const offerNext = () => {
    const auto = prefs().autoplayNext && !together?.active();
    let n = 10;
    upNext.innerHTML = `
      <span class="kicker">Up next${auto ? ' · <span data-count>10</span>s' : ''}</span>
      <span class="title">${esc(epCode(next))} · ${esc(next.Name)}</span>
      <span class="up-next-actions">
        <button class="btn btn-filled state" type="button" data-next>Play now</button>
        <button class="btn btn-tonal state" type="button" data-cancel>${auto ? 'Cancel' : 'Close'}</button>
      </span>`;
    upNext.hidden = false;
    skipBtn.hidden = true;
    if (!auto) return;
    countdown = setInterval(() => {
      n--;
      if (n > 0) upNext.querySelector('[data-count]').textContent = n;
      else { clearInterval(countdown); playNext(); }
    }, 1000);
  };
  upNext.onclick = e => {
    if (e.target.closest('[data-next]')) playNext();
    if (e.target.closest('[data-cancel]')) { clearInterval(countdown); upNext.hidden = true; }
  };

  // A finished episode also moves the account's AniList list along (anilist.js), once.
  let finishedSent = false;
  const finished = () => {
    if (!isEp || finishedSent) return;
    finishedSent = true;
    anilistWatched(id);
  };

  video.addEventListener('ended', () => {
    send(`/Users/${uid}/PlayedItems/${id}`);
    finished();
    dropLibraryIndex();
    if (st.sleepAtEnd) { st.sleepAtEnd = false; osd('Sleep timer: stopped'); return; }
    if (next) offerNext();
  });

  // ---------- Controls: the choice lists ----------

  function pickVersion(v) {
    st.version = v;
    st.audio = null;
    st.cap = null;
    reload(pos(), { pickSubs: true });
  }
  function pickQuality(v) {
    st.quality = v;
    setPref('quality', st.quality);
    st.cap = null;
    reload(pos());
  }
  function pickAudio(v) {
    if (stopped) return;
    st.audio = +v;
    const track = (st.source?.MediaStreams || []).find(s => s.Index === st.audio);
    remember('audio', track?.Language || '');
    reload(pos());
  }

  // The readout under the buttons: what's playing and how, in Signalis's terse capitals.
  function hudStatus() {
    const el = $('#status');
    if (!el || !st.source) return;
    const vi = sourceInfo(st.source);
    el.textContent = [st.plan?.label || (vi.height && `${vi.height}p`), vi.codec, vi.audioCodec,
      st.method === 'DirectPlay' ? 'Direct' : 'Transcode'].filter(Boolean).join(' · ').toUpperCase();
  }

  hudList($('#speed'), SPEEDS.map(v => [v, `${v}×`]), v => setSpeed(+v));
  $('#speed').value = String(st.speed);
  hudList($('#sleep'), SLEEP_OPTIONS, v => setSleep(v));
  $('#sleep').value = '';
  if (chapSel) {
    hudList(chapSel, chapters.map((c, n) => [n, c.Name || `Chapter ${n + 1}`, clock((c.StartPositionTicks || 0) / TICKS)]),
      v => { video.currentTime = (chapters[+v].StartPositionTicks || 0) / TICKS; });
    chapSel.value = '0';
  }
  $('#night').onclick = () => setNight(!st.night);
  $('#pip').onclick = () => {
    if (document.pictureInPictureElement) document.exitPictureInPicture();
    else video.requestPictureInPicture().catch(() => osd('Picture-in-picture is not available'));
  };

  function setSpeed(v) {
    st.speed = v;
    video.playbackRate = v;
    $('#speed').value = String(v);
    osd(`Speed ${v}×`);
  }

  // Sleep timer: pause after the time, or when the episode ends (no next episode then).
  let sleepTimer = null;
  function setSleep(v) {
    clearTimeout(sleepTimer);
    sleepTimer = null;
    st.sleepAtEnd = v === 'end';
    if (v && v !== 'end') sleepTimer = setTimeout(() => { video.pause(); osd('Sleep timer: paused'); }, +v * 60e3);
    osd(v ? `Sleep: ${SLEEP_OPTIONS.find(o => o[0] === v)[1]}` : 'Sleep timer off');
  }
  video.textTracks.addEventListener('change', () => {
    if (st.burn || stopped || styledOn) return;
    const on = [...video.querySelectorAll('track')].find(t => t.track.mode === 'showing');
    st.sub = on ? +on.dataset.index : null;
    syncSubSel();
  });
  document.querySelectorAll('[data-delay]').forEach(b => { b.onclick = () => nudgeDelay(+b.dataset.delay); });
  $('#findSubs').onclick = openFindSubs;

  const infoBtn = $('#infoBtn');
  infoBtn.onclick = () => {
    const el = infoEl();
    const show = el.hidden;
    el.hidden = !show;
    infoBtn.setAttribute('aria-pressed', String(show));
    clearInterval(infoTimer);
    infoTimer = show ? setInterval(updateInfo, 1000) : null;
    updateInfo();
  };

  const cycleSubs = () => {
    const streams = (st.source?.MediaStreams || []).filter(s => s.Type === 'Subtitle');
    if (!streams.length) return;
    const order = [null, ...streams.map(s => s.Index)];
    const next = order[(order.indexOf(st.sub) + 1) % order.length];
    const s = streams.find(x => x.Index === next);
    osd(`Subtitles: ${s ? trackLabel(s) : 'off'}`);
    pickSub(next);
  };

  // ---------- Controls: the menu over the picture ----------

  const menu = $('#menu');
  const menuOpen = () => !menu.hidden;
  function openMenu(tab, { focus = false } = {}) {
    if (menuOpen() && menu.dataset.tab === tab) return closeMenu();
    menu.hidden = false;
    menu.dataset.tab = tab;
    menu.querySelectorAll('.hud-sec').forEach(s => { s.hidden = s.dataset.tab !== tab; });
    stage.querySelectorAll('[data-menu]').forEach(b => b.setAttribute('aria-expanded', String(b.dataset.menu === tab)));
    wake();
    if (focus) {
      // The chosen row of the first list that shows (a file with one audio track hides its list,
      // and a hidden or disabled button can't take focus), else the first button that can.
      const sec = menu.querySelector(`.hud-sec[data-tab="${tab}"]`);
      const usable = [...sec.querySelectorAll('button')].filter(b => !b.disabled && b.offsetParent !== null && !b.closest('fieldset[disabled]'));
      (usable.find(b => b.getAttribute('aria-checked') === 'true') || usable[0])?.focus();
    }
  }
  function closeMenu() {
    if (!menuOpen()) return;
    const back = stage.querySelector(`[data-menu="${menu.dataset.tab}"]`);
    menu.hidden = true;
    stage.querySelectorAll('[data-menu]').forEach(b => b.setAttribute('aria-expanded', 'false'));
    if (menu.contains(document.activeElement)) back?.focus();
    wake();
  }
  stage.addEventListener('click', e => {
    const b = e.target.closest('[data-menu]');
    if (b) openMenu(b.dataset.menu, { focus: e.detail === 0 });   // a key's click (detail 0) moves focus in
  });

  // ---------- Controls: the buttons and timeline ----------

  const togglePlay = () => (video.paused ? video.play().catch(() => {}) : video.pause());
  const seek = d => {
    video.currentTime = Math.max(0, Math.min(video.duration || Infinity, video.currentTime + d));
    osd(`${d > 0 ? '+' : '−'}${Math.abs(d)} s`);
  };
  const volume = d => {
    video.muted = false;
    video.volume = Math.max(0, Math.min(1, Math.round((video.volume + d) * 10) / 10));
    osd(`Volume ${Math.round(video.volume * 100)}%`);
  };
  // Safari before 16.4 (older iPads) has only the webkit-prefixed calls, and where a page can't put
  // an element full screen at all (an iPhone, or a refusal), the video's own iOS player can.
  const fullscreen = () => {
    const d = document;
    const on = d.fullscreenElement || d.webkitFullscreenElement;
    if (on) return (d.exitFullscreen || d.webkitExitFullscreen)?.call(d)?.catch?.(() => {});
    const native = () => { if (video.webkitEnterFullscreen) try { video.webkitEnterFullscreen(); } catch { /* not ready yet */ } };
    const ask = stage.requestFullscreen || stage.webkitRequestFullscreen;
    if (!ask || d.fullscreenEnabled === false && d.webkitFullscreenEnabled !== true) return native();
    try {
      const p = ask.call(stage);
      if (p?.catch) p.catch(native);
    } catch { native(); }
  };
  const icon = (btn, name, label) => {
    btn.querySelector('.material-symbols-sharp').textContent = name;
    btn.querySelector('.hud-lbl').textContent = label;
  };

  const playBtn = $('#playBtn');
  playBtn.onclick = togglePlay;
  $('#back10').onclick = () => seek(-10);
  $('#fwd10').onclick = () => seek(10);
  $('#nextBtn')?.addEventListener('click', playNext);
  $('#fullBtn').onclick = fullscreen;
  const muteBtn = $('#muteBtn');
  const volEl = $('#vol');
  muteBtn.onclick = () => { video.muted = !video.muted; };
  volEl.oninput = () => { video.muted = false; video.volume = +volEl.value; };
  const paintVolume = () => {
    const off = video.muted || video.volume === 0;
    icon(muteBtn, off ? 'volume_off' : 'volume_up', off ? 'Muted' : 'Sound');
    muteBtn.setAttribute('aria-label', off ? 'Unmute' : 'Mute');
    volEl.value = String(video.muted ? 0 : video.volume);
  };
  const paintPlay = () => {
    icon(playBtn, video.paused ? 'play_arrow' : 'pause', video.paused ? 'Play' : 'Pause');
    playBtn.setAttribute('aria-label', video.paused ? 'Play' : 'Pause');
  };
  video.addEventListener('play', paintPlay);
  video.addEventListener('pause', paintPlay);
  video.addEventListener('volumechange', paintVolume);
  const onFullscreen = () => {
    const on = (document.fullscreenElement || document.webkitFullscreenElement) === stage;
    icon($('#fullBtn'), on ? 'fullscreen_exit' : 'fullscreen', on ? 'Exit' : 'Full');
  };
  document.addEventListener('fullscreenchange', onFullscreen);
  document.addEventListener('webkitfullscreenchange', onFullscreen);

  const runtime = (item.RunTimeTicks || 0) / TICKS;
  const clockEl = $('#clock');
  const durEl = $('#dur');
  const chapName = $('#chapName');
  const paintClock = () => {
    const len = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : runtime;
    clockEl.textContent = hudTime(video.currentTime);
    durEl.textContent = len ? `/ ${hudTime(len)}` : '';
    const c = chapterAt(chapters, video.currentTime);
    chapName.textContent = c ? `CH.${String(c.index + 1).padStart(2, '0')} ${c.name}` : '';
  };
  video.addEventListener('timeupdate', paintClock);
  video.addEventListener('durationchange', paintClock);

  // Timeline pictures, when Jellyfin has made them for this version (its trickplay images).
  const thumbFor = t => {
    const info = trickplayPick(item.Trickplay, st.version);
    if (!info) return null;
    const tile = trickplayTile(info, t);
    const url = `${API}/Videos/${id}/Trickplay/${info.Width}/${tile.sheet}.jpg?${qs({ MediaSourceId: st.version, ApiKey: token })}`;
    return { ...tile, url };
  };
  hudSeek($('#seek'), {
    video, length: runtime, chapters, segments, thumb: thumbFor,
    onSeek: t => { video.currentTime = t; wake(); },
  });
  paintPlay();
  paintClock();

  // ---------- Casting (cast.js): a TV plays instead, with its own panel here ----------

  caster = castBindPlayer({
    item, next, video, stage, chapters, segments, thumb: thumbFor, osd, playNext, finished,
    panel: $('#castPanel'), button: $('#castBtn'), airplay: $('#airplayBtn'), note: $('#castNote'),
    now: () => ({ at: video.readyState > 0 ? video.currentTime : st.loadAt, version: st.version, audio: st.audio, sub: st.sub }),
    streams: () => st.source?.MediaStreams || [],
    grouped: () => groupStart != null || !!together?.active(),
    // The TV takes over: the play session here ends, and the video stops loading.
    pauseLocal: () => {
      if (st.away) return;
      if (video.currentSrc || hls) send('/Sessions/Playing/Stopped', body());
      st.away = true;
      video.pause();
      if (hls) { hls.destroy(); hls = null; }
      video.removeAttribute('src');
      video.load();
      stopStyled();
    },
    // Casting ended: play here again from 'at', paused, with the tracks chosen on the TV.
    back: (at, chosen = {}) => {
      st.away = false;
      if (chosen.audio != null) st.audio = chosen.audio;
      if (chosen.sub !== undefined) {
        st.sub = chosen.sub;
        st.burn = needsBurn((st.source?.MediaStreams || []).find(s => s.Index === chosen.sub));
      }
      video.autoplay = false;
      reload(at, { fresh: true });
    },
  });

  // ---------- Controls: hiding while the video plays ----------
  // Three seconds after the last move, tap, or key, while playing and no menu is open. Paused,
  // they stay. A tap on a hidden picture brings them back; otherwise a click on the picture plays
  // or pauses (and closes a menu first).

  let idleTimer = null;
  function wake() {
    stage.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (stopped || video.paused || menuOpen() || stage.querySelector('.hud-preview:not([hidden])')) return;
      stage.classList.add('idle');
    }, 3000);
  }
  stage.addEventListener('pointermove', wake);
  stage.addEventListener('pointerdown', wake);
  video.addEventListener('pause', wake);
  video.addEventListener('play', wake);
  video.addEventListener('click', e => {
    const wasIdle = stage.classList.contains('idle');
    if (menuOpen()) return closeMenu();
    if (wasIdle && e.pointerType === 'touch') return wake();
    togglePlay();
  });
  video.addEventListener('dblclick', fullscreen);
  wake();

  // ---------- Keyboard and remote ----------

  // Focus on one of the controls (not the timeline, whose arrows seek): the arrows move between
  // them, as on the rest of the site (remote.js leaves the player's keys to the player).
  const HUD_STOPS = 'button:not([disabled]):not([hidden]), a[href], input, [tabindex="0"]';
  const hudFocus = () => {
    const a = document.activeElement;
    return a && a !== video && stage.contains(a) && !a.closest('.hud-seek') ? a : null;
  };
  function hudMove(from, key) {
    const scope = menuOpen() && menu.contains(from) ? menu : stage;
    const items = [...scope.querySelectorAll(HUD_STOPS)].filter(n => n.offsetParent !== null && !n.closest('fieldset[disabled]'));
    nearest(from, items, key)?.focus();
  }

  const keys = {
    ' ': togglePlay,
    k: togglePlay,
    arrowleft: () => seek(-10),
    j: () => seek(-10),
    arrowright: () => seek(10),
    l: () => seek(10),
    arrowup: () => volume(0.1),
    arrowdown: () => volume(-0.1),
    m: () => { video.muted = !video.muted; osd(video.muted ? 'Muted' : 'Sound on'); },
    f: fullscreen,
    c: cycleSubs,
    '<': () => { const i = SPEEDS.indexOf(st.speed); if (i > 0) setSpeed(SPEEDS[i - 1]); },
    '>': () => { const i = SPEEDS.indexOf(st.speed); if (i < SPEEDS.length - 1) setSpeed(SPEEDS[i + 1]); },
    p: () => $('#pip').click(),
    '[': () => nudgeDelay(-0.5),
    ']': () => nudgeDelay(0.5),
    '\\': () => { st.delay = 0; applyAllDelays(); $('#delayOut').textContent = '0.0 s'; osd('Subtitles reset'); },
    i: () => infoBtn.click(),
    s: skip,
    n: next ? playNext : null,
    enter: () => playBtn.focus(),
  };
  // Capture phase, ahead of the rest of the site's keys.
  const onKey = e => {
    if (caster?.key(e)) return;   // the TV's keys while casting
    if (e.ctrlKey || e.metaKey || e.altKey || subDlg?.open) return;
    wake();
    const k = e.key.toLowerCase();
    const at = hudFocus();
    if (k === 'escape') {
      if (menuOpen()) { e.preventDefault(); e.stopPropagation(); closeMenu(); return; }
      if (at) { e.preventDefault(); at.blur(); }
      return;
    }
    if (at && (k.startsWith('arrow') || k === 'enter' || k === ' ')) {
      if (k === 'enter' || k === ' ') return;   // the focused button's own click
      if (at === volEl && (k === 'arrowleft' || k === 'arrowright')) return;   // the slider's own
      e.preventDefault();
      e.stopPropagation();
      hudMove(at, e.key);
      return;
    }
    if (e.target.closest('input, select, textarea')) return;
    const act = keys[k];
    if (!act || (e.key === ' ' && e.target.closest('button, a, summary'))) return;
    e.preventDefault();
    e.stopPropagation();
    act();
  };
  window.addEventListener('keydown', onKey, true);

  video.playbackRate = st.speed;
  const savedVolume = store.get('volume');
  if (typeof savedVolume === 'number') video.volume = savedVolume;
  video.addEventListener('volumechange', () => store.set('volume', video.volume));
  paintVolume();

  // Runs before the next page renders (see router.js).
  cleanup = () => {
    stopped = true;
    together?.teardown();
    const q = video.getVideoPlaybackQuality?.();
    if (q) linkPlayback('', { dropped: q.droppedVideoFrames, total: q.totalVideoFrames });
    clearInterval(timer);
    clearInterval(countdown);
    clearInterval(infoTimer);
    clearTimeout(osdTimer);
    clearTimeout(sleepTimer);
    clearTimeout(idleTimer);
    document.removeEventListener('fullscreenchange', onFullscreen);
    document.removeEventListener('webkitfullscreenchange', onFullscreen);
    window.removeEventListener('keydown', onKey, true);
    audioGraph?.ctx.close();
    // While a TV plays, it carries on and cast.js reports for it; this page's session ended then.
    caster?.detach();
    if (!st.away) {
      send('/Sessions/Playing/Stopped', body());
      // Stopping in the credits counts as watched for Jellyfin, so for AniList too.
      if (watchedEnough(pos(), (item.RunTimeTicks || 0) / TICKS || video.duration)) finished();
    }
    video.pause();
    if (hls) { hls.destroy(); hls = null; }
    video.removeAttribute('src');
    video.load();
    subDlg?.remove();
    stopStyled();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (document.webkitFullscreenElement) document.webkitExitFullscreen?.();
  };

  // With a TV connected already, the TV plays this (cast.js); otherwise it plays here.
  if (!caster.takeOver(startSec)) await play(startSec);
}

// JASSUB (styled subtitles) ships with wapa-box in vendor/jassub and loads the first time a
// styled track shows: about 4 MB, mostly the WebAssembly build of libass.
let jassubLoading = null;
function loadJassub() {
  if (window.JASSUB) return Promise.resolve();
  jassubLoading ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = new URL('vendor/jassub/jassub.umd.js', ASSET_BASE).href;
    s.onload = resolve;
    s.onerror = () => { jassubLoading = null; reject(new Error('Could not load the styled subtitle renderer.')); };
    document.head.appendChild(s);
  });
  return jassubLoading;
}

// hls.js is only needed for formats browsers can't play directly (such as MKV). Version 1.5.13
// ships with wapa-box in vendor/hls (Apache 2.0), so playback doesn't need the internet.
let hlsLoading = null;
function loadHls() {
  if (window.Hls) return Promise.resolve();
  hlsLoading ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = new URL('vendor/hls/hls.min.js', ASSET_BASE).href;
    s.onload = resolve;
    s.onerror = () => { hlsLoading = null; reject(new Error('Could not load the video player library.')); };
    document.head.appendChild(s);
  });
  return hlsLoading;
}
