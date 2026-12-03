// Casting from the player: Chromecast and Google TV through Google's Cast SDK (in Chrome and Edge,
// on computers and Android), and AirPlay to an Apple TV from Safari.
// The TV never gets the account's token. It plays from /cast/<link>/..., a link the sign-in
// service makes for one item and keeps for a few hours (POST /auth/cast/new); nginx checks every
// request with the service and sends Jellyfin the sign-in itself (see nginx.conf, /cast/).
// While a Chromecast plays, the player shows a panel ("Playing on <TV>") with its own controls,
// and watch progress keeps going to Jellyfin from here, even after leaving the player page.
// player.js calls castBindPlayer() once the page is drawn, and uses the few hooks it returns.
// The helpers at the top don't touch the page, so tests/cast.test.js runs them in node.

// Google's loader, which adds the Cast framework. The one script wapa-box loads from elsewhere;
// nginx's script-src allows its folders on www.gstatic.com and nothing else there.
const CAST_SDK = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
// What every Chromecast and Google TV plays: H.264 with AAC or MP3, at 1080p and 20 Mbps.
// Anything else is transcoded to HLS by Jellyfin, as for a browser.
const CAST_SUPPORT = { video: ['h264'], audio: ['aac', 'mp3'] };
const CAST_QUALITY = '1080p';
const CAST_REPORT_MS = 10000;      // watch progress to Jellyfin while the TV plays
const CAST_SDK_WAIT_MS = 10000;    // how long Google's code may take to load
// The player's keys that belong to the video on this screen (stopped while the TV plays):
// fullscreen, subtitle timing and cycling, speed, picture in picture, the info panel, skip.
const CAST_IDLE_KEYS = new Set(['f', 'c', '<', '>', 'p', '[', ']', '\\', 'i', 's']);

// Whether Google's Cast SDK can work in this browser: Chrome or Edge (or another Chromium) on a
// computer or Android, on a secure page (HTTPS, or this machine), and not the TV screen itself.
// Every browser on an iPhone or iPad is Safari underneath (AirPlay there).
function castCapable({ ua = '', brands = [], secure = false, tv = false } = {}) {
  if (!secure || tv || /iPhone|iPad|iPod/.test(ua)) return false;
  const chromium = brands.some(b => /Chromium|Google Chrome|Microsoft Edge/.test(b?.brand || '')) || /Chrome\/\d/.test(ua);
  return chromium && !/Firefox\//.test(ua);
}

// Jellyfin ids as the cast addresses write them: 32 lowercase hex digits, no dashes.
const castId = s => String(s ?? '').replace(/-/g, '').toLowerCase();
const CAST_GUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{32}/g;

// A /jf/ address as the TV loads it: the same path and options under the cast link, with any
// sign-in (ApiKey=) taken out, so a token can never ride along. null for anything else.
function castAddress(url, origin, link) {
  if (typeof url !== 'string' || !url.startsWith(API + '/') || !/^[0-9a-f]{32}$/.test(link || '')) return null;
  const at = url.indexOf('?');
  const path = (at < 0 ? url : url.slice(0, at)).slice(API.length).replace(CAST_GUID, castId);
  const keep = (at < 0 ? '' : url.slice(at + 1)).split('&').filter(p => p && !/^api_?key(=|$)/i.test(p));
  return `${origin}/cast/${link}${path}${keep.length ? `?${keep.join('&')}` : ''}`;
}

// What the TV plays for one choice of audio and subtitle, from a version Jellyfin offered for
// the cast profile (castPlaybackInfo): the file itself when the TV can decode it, else Jellyfin's
// HLS; the text subtitles as WebVTT side tracks the TV draws, and which one shows. A picture
// subtitle can only be burned into the picture, so it means HLS. Returns the addresses under the
// cast link, and what the progress reports need.
function castMedia({ itemId, source, playSessionId, deviceId, audio, sub, link, origin }) {
  const streams = source?.MediaStreams || [];
  const item = castId(itemId);
  const sourceId = castId(source?.Id || itemId);
  const chosen = streams.find(s => s.Type === 'Subtitle' && s.Index === sub) || null;
  const burn = !!chosen && !chosen.IsTextSubtitleStream;
  const info = sourceInfo(source);
  const directOK = !burn && !!source?.SupportsDirectPlay && (audio == null || audio === (source?.DefaultAudioStreamIndex ?? audio));
  const plan = planPlayback(CAST_QUALITY, { sourceBps: info.bitrate, sourceHeight: info.height, directOK });
  const common = { itemId: item, sourceId, playSessionId, deviceId, token: '' };
  const url = plan.direct ? directUrl(common)
    : hlsUrl({ ...common, level: plan.level, sourceHeight: info.height, audio, burnSub: burn ? sub : null });
  const tracks = streams.filter(s => s.Type === 'Subtitle' && s.IsTextSubtitleStream).map(s => ({
    id: s.Index + 1,      // the Cast SDK's track ids start at 1
    index: s.Index,
    name: trackName(s),
    language: s.Language || '',
    url: castAddress(`${API}/Videos/${item}/${sourceId}/Subtitles/${s.Index}/Stream.vtt`, origin, link),
  }));
  return {
    url: castAddress(url, origin, link),
    contentType: plan.direct ? 'video/mp4' : 'application/x-mpegURL',
    direct: plan.direct,
    label: plan.label,
    method: plan.direct ? 'DirectPlay' : 'Transcode',
    sourceId,
    audio: audio ?? null,
    sub: chosen ? sub : null,
    burn,
    tracks,
    active: chosen && !burn ? [sub + 1] : [],
    poster: castAddress(`${API}/Items/${item}/Images/Primary?maxHeight=720&quality=90`, origin, link),
  };
}

// A watch-progress report (Sessions/Playing, /Progress, /Stopped) for what the TV plays.
function castReport(now, position, paused) {
  return {
    ItemId: now.itemId,
    MediaSourceId: now.sourceId,
    PlaySessionId: now.playSessionId,
    PositionTicks: Math.floor(Math.max(0, position || 0) * TICKS),
    IsPaused: !!paused,
    CanSeek: true,
    PlayMethod: now.method,
    AudioStreamIndex: now.audio ?? undefined,
    SubtitleStreamIndex: now.sub ?? -1,
  };
}

// ---------- The TV, across player pages ----------

const castState = {
  sdk: null,         // Google's framework, once asked for (a promise)
  ctx: null,         // cast.framework.CastContext
  player: null,      // cast.framework.RemotePlayer: the TV's time, pause, volume
  ctl: null,         // its RemotePlayerController
  found: false,      // Chrome sees a Chromecast or Google TV on this network
  loads: 0,          // counts loads, so only the newest one carries on
  loading: false,    // a load is on its way to the TV
  now: null,         // what the TV plays: ids, link, method, streams, hooks (castPlay)
  timer: null,       // progress reports
  view: null,        // the open player page's side of it (castBindPlayer)
};

const castHeaders = () => ({ 'Content-Type': 'application/json', Authorization: authHeader(session?.token) });
const castPos = () => castState.player?.currentTime || 0;
const castSession = () => castState.ctx?.getCurrentSession() || null;
const castDevice = () => castSession()?.getCastDevice?.()?.friendlyName || 'the TV';

// From the sign-in service: whether this device is at home, and the HTTPS address a TV loads
// links from ('' while HTTPS is off). An older server without cast links: not at home, no base.
function castWhere() {
  return fetch('/auth/cast').then(r => (r.ok ? r.json() : null)).catch(() => null)
    .then(w => ({ home: w ? w.home !== false : true, base: typeof w?.base === 'string' ? w.base : '', known: !!w }));
}

async function castLinkNew(itemId) {
  const res = await fetch('/auth/cast/new', { method: 'POST', headers: castHeaders(), body: JSON.stringify({ ItemId: itemId }) })
    .catch(() => null);
  const data = await res?.json().catch(() => null);
  if (!res?.ok || !data?.id) {
    throw new Error(res && (res.status === 404 || res.status === 405)
      ?'This server has no cast links yet. Update wapa-box first.'
      : 'Could not make a link for the TV.');
  }
  return data;
}

// Ends one link, or every link this sign-in made. keepalive: it still goes out when the page
// is closing or signing out.
function castRevoke(id) {
  if (!session?.token) return;
  fetch('/auth/cast/revoke', { method: 'POST', keepalive: true, headers: castHeaders(), body: JSON.stringify(id ? { Id: id } : {}) })
    .catch(() => {});
}

// Google's code, loaded the first time a player opens in Chrome or Edge. The preview's stand-in
// (preview/mock.js) is there already, so nothing is loaded then.
function castLoadSdk() {
  castState.sdk ??= new Promise((resolve, reject) => {
    const ready = () => (globalThis.cast?.framework && globalThis.chrome?.cast ? resolve(globalThis.cast.framework) : reject(new Error('no framework')));
    if (globalThis.cast?.framework) return ready();
    const timer = setTimeout(() => reject(new Error('timed out')), CAST_SDK_WAIT_MS);
    globalThis.__onGCastApiAvailable = ok => { clearTimeout(timer); if (ok) ready(); else reject(new Error('not available')); };
    const s = document.createElement('script');
    s.src = CAST_SDK;
    s.onerror = () => { clearTimeout(timer); reject(new Error('blocked')); };
    document.head.appendChild(s);
  }).then(fw => { castSetup(fw); return fw; });
  return castState.sdk;
}

function castSetup(fw) {
  const s = castState;
  if (s.ctx) return;
  s.ctx = fw.CastContext.getInstance();
  s.ctx.setOptions({
    receiverApplicationId: globalThis.chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
    autoJoinPolicy: globalThis.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
  });
  s.player = new fw.RemotePlayer();
  s.ctl = new fw.RemotePlayerController(s.player);
  s.found = s.ctx.getCastState() !== fw.CastState.NO_DEVICES_AVAILABLE;
  s.ctx.addEventListener(fw.CastContextEventType.CAST_STATE_CHANGED, e => {
    s.found = e.castState !== fw.CastState.NO_DEVICES_AVAILABLE;
    castPaint();
  });
  s.ctx.addEventListener(fw.CastContextEventType.SESSION_STATE_CHANGED, e => {
    const S = fw.SessionState;
    if (e.sessionState === S.SESSION_RESUMED) castAdopt();
    if (e.sessionState === S.SESSION_ENDED) castFinish(s.now?.lastAt ?? castPos());
    castPaint();
  });
  s.ctl.addEventListener(fw.RemotePlayerEventType.ANY_CHANGE, castChanged);
}

// A session Chrome joined again on its own (a reload while the TV plays): carry on reporting,
// from what the load sent along with the media.
function castAdopt() {
  const s = castState;
  const c = castSession()?.getMediaSession?.()?.media?.customData;
  if (s.now || s.loading || !c?.wapa || !c.itemId || !c.playSessionId) return;
  s.now = {
    itemId: c.itemId, sourceId: c.sourceId, playSessionId: c.playSessionId, link: c.link, method: c.method,
    audio: c.audio ?? null, sub: c.sub ?? null, burn: !!c.burn, runtime: c.runtime || 0, streams: [], tracks: [],
    lastAt: castPos(), finished: null,
  };
  castTimer();
  const view = s.view;
  if (view && castId(view.item.Id) === castId(c.itemId)) castAttach(view);
}

// What the RemotePlayer says changed on the TV.
function castChanged({ field, value }) {
  const s = castState;
  const view = s.view?.on ? s.view : null;
  if (field === 'currentTime') {
    // Once the media is gone the time drops to 0: the last real time stays.
    if (s.now && !s.loading && s.player?.isMediaLoaded) s.now.lastAt = value;
    if (view) castTick(view);
  } else if (field === 'duration') {
    if (view) { castTick(view); view.remote.dispatchEvent(new Event('durationchange')); }
  } else if (field === 'isPaused') {
    if (s.now && !s.loading) send('/Sessions/Playing/Progress', castReport(s.now, castPos(), value));
    if (view) castPaintPanel(view);
  } else if (field === 'volumeLevel' || field === 'isMuted') {
    if (view) castPaintPanel(view);
  } else if (field === 'playerState') {
    if (value === 'IDLE') castIdle();
    if (view) castPaintPanel(view);
  } else if (field === 'mediaInfo') {
    // Something else was cast to the TV (another app, another phone): ours has ended.
    const c = value?.customData;
    if (s.now && !s.loading && value && c?.playSessionId !== s.now.playSessionId) castEnded('Something else is playing on the TV.');
  } else if (field === 'isConnected' && !value) {
    castFinish(s.now?.lastAt ?? castPos());
  }
}

// The TV stopped playing: the end, an error, or stopped from elsewhere (another phone, the
// TV's remote). A new load (ours or someone else's) is handled where it happens.
function castIdle() {
  const s = castState;
  const now = s.now;
  if (!now || s.loading) return;
  const IR = globalThis.chrome?.cast?.media?.IdleReason || {};
  const reason = castSession()?.getMediaSession?.()?.idleReason;
  const len = s.player?.duration || now.runtime;
  if (reason === (IR.FINISHED || 'FINISHED') || (!reason && len > 0 && now.lastAt >= len - 2)) {
    s.now = null;
    clearInterval(s.timer);
    castEnd(now, len || now.lastAt, true);
    const view = s.view?.on ? s.view : null;
    if (view) {
      view.lastAt = len || now.lastAt;
      if (view.next) castOfferNext(view); else castPaintPanel(view, 'Finished');
    }
    return;
  }
  if (reason === (IR.ERROR || 'ERROR')) castEnded("The TV couldn't play this. Stop, and try again from here.");
  else if (reason === (IR.CANCELLED || 'CANCELLED')) castEnded('Stopped on the TV.');
}

// Ours ended on the TV while the panel may still show (it says why, and Stop goes back).
function castEnded(why) {
  const s = castState;
  const now = s.now;
  if (!now) return;
  s.now = null;
  clearInterval(s.timer);
  castEnd(now, now.lastAt);
  const view = s.view?.on ? s.view : null;
  if (view) { view.lastAt = now.lastAt; castPaintPanel(view, why); }
}

// Reports the end of what the TV played, and ends its link. done: it played to the end.
function castEnd(now, at, done = false) {
  if (!session) return;
  send('/Sessions/Playing/Stopped', castReport(now, at, true));
  if (done) {
    send(`/Users/${session.userId}/PlayedItems/${now.itemId}`);
    dropLibraryIndex();
  }
  // Stopping in the credits counts as watched (anilist.js), as in the player.
  if (done || watchedEnough(at, now.runtime)) now.finished?.();
  castRevoke(now.link);
}

// The session is over (Stop, the TV went away, or Chrome's own cast menu): the player plays
// here again, from where the TV was.
function castFinish(at) {
  const s = castState;
  const now = s.now;
  s.now = null;
  s.loading = false;
  s.loads++;
  clearInterval(s.timer);
  if (now) castEnd(now, at);
  const view = s.view;
  if (view?.on) {
    castShow(view, false);
    view.back(now ? at : view.lastAt ?? at, view.chosen);
  }
  castPaint();
}

function castTimer() {
  clearInterval(castState.timer);
  castState.timer = setInterval(() => {
    const now = castState.now;
    if (now && !castState.loading && castState.player && !castState.player.isPaused) {
      send('/Sessions/Playing/Progress', castReport(now, castPos(), false));
    }
  }, CAST_REPORT_MS);
}

// Stop: the TV stops, and this device plays on from there.
function castStop() {
  const now = castState.now;
  const at = now ? (castState.player?.isMediaLoaded ? castPos() : now.lastAt) : castState.view?.lastAt ?? 0;
  castFinish(at);
  try { castState.ctx?.endCurrentSession(true); } catch {}
}

// Sign-out (core.js): report the end while still signed in, end every link, stop the TV.
function castReset() {
  const s = castState;
  if (s.now) castEnd(s.now, castPos());
  s.now = null;
  s.loads++;
  clearInterval(s.timer);
  castRevoke();
  try { s.ctx?.endCurrentSession(true); } catch {}
}

// ---------- Sending a video to the TV ----------

// Jellyfin's handshake for the TV: its own play session, with what a Chromecast plays.
function castPlaybackInfo(itemId, want) {
  return api(`/Items/${itemId}/PlaybackInfo`, {
    method: 'POST',
    track: false,      // leaving the page doesn't stop a load that's on its way
    body: {
      UserId: session.userId,
      DeviceProfile: deviceProfile(CAST_SUPPORT),
      MaxStreamingBitrate: levelById(CAST_QUALITY).mbps * 1e6,
      StartTimeTicks: Math.floor((want.at || 0) * TICKS),
      AudioStreamIndex: want.audio ?? undefined,
      MediaSourceId: want.version || undefined,
      AutoOpenLiveStream: true,
    },
  });
}

// The Cast SDK's load request: the address, its type, what the TV shows about it, the subtitle
// tracks, and (customData) what a page that joins the session later needs to carry on.
function castRequest(item, media, now, at, autoplay) {
  const M = globalThis.chrome.cast.media;
  const info = new M.MediaInfo(media.url, media.contentType);
  info.contentUrl = media.url;
  info.streamType = M.StreamType.BUFFERED;
  if (!media.direct) {   // Jellyfin's HLS pieces are MPEG-TS
    if (M.HlsSegmentFormat) info.hlsSegmentFormat = M.HlsSegmentFormat.TS;
    if (M.HlsVideoSegmentFormat) info.hlsVideoSegmentFormat = M.HlsVideoSegmentFormat.MPEG2_TS;
  }
  const ep = item.Type === 'Episode';
  const meta = ep ? new M.TvShowMediaMetadata() : new M.MovieMediaMetadata();
  meta.title = item.Name || '';
  if (ep) {
    meta.seriesTitle = item.SeriesName || '';
    meta.season = item.ParentIndexNumber;
    meta.episode = item.IndexNumber;
  } else if (item.ProductionYear) {
    meta.releaseDate = String(item.ProductionYear);
  }
  if (media.poster) meta.images = [new globalThis.chrome.cast.Image(media.poster)];
  info.metadata = meta;
  info.tracks = media.tracks.map(t => {
    const track = new M.Track(t.id, M.TrackType.TEXT);
    track.trackContentId = t.url;
    track.trackContentType = 'text/vtt';
    track.subtype = M.TextTrackType.SUBTITLES;
    track.name = t.name;
    if (t.language) track.language = t.language;
    return track;
  });
  info.customData = {
    wapa: 1, itemId: now.itemId, sourceId: now.sourceId, playSessionId: now.playSessionId, link: now.link,
    method: now.method, audio: now.audio, sub: now.sub, burn: media.burn, runtime: now.runtime,
  };
  const req = new M.LoadRequest(info);
  req.currentTime = at;
  req.autoplay = autoplay;
  req.activeTrackIds = media.active;
  return req;
}

// Sends this page's item to the TV at want.at: a new link, a play session for the TV, the
// load, and the first report. What played before (on the TV, or here) is reported as stopped.
async function castPlay(view, want) {
  const s = castState;
  const cs = castSession();
  if (!cs) return;
  const load = ++s.loads;
  const old = s.now;
  const oldAt = castPos();
  s.loading = true;
  view.lastAt = want.at || 0;
  view.pauseLocal();
  castShow(view, true);
  clearInterval(view.countdown);
  castQ(view, '[data-cast-next]').hidden = true;
  castPaintPanel(view, 'Connecting');
  let link = null;
  try {
    const [where, made] = await Promise.all([castWhere(), castLinkNew(view.item.Id)]);
    link = made;
    view.where = where;
    if (!link.base) throw new Error("A Chromecast needs wapa-box's HTTPS address, and this server has none. On the server: ./setup.sh https");
    const info = await castPlaybackInfo(view.item.Id, want);
    if (load !== s.loads) return castRevoke(link.id);
    const source = pickSource(info.MediaSources || [], want.version);
    const playSessionId = info.PlaySessionId || uuid();
    const media = castMedia({
      itemId: view.item.Id, source, playSessionId, deviceId: DEVICE_ID,
      audio: want.audio ?? source?.DefaultAudioStreamIndex ?? null, sub: want.sub, link: link.id, origin: link.base,
    });
    const now = {
      itemId: view.item.Id, sourceId: media.sourceId, playSessionId, link: link.id, method: media.method,
      audio: media.audio, sub: media.sub, burn: media.burn, runtime: (view.item.RunTimeTicks || 0) / TICKS,
      streams: source?.MediaStreams || [], tracks: media.tracks, label: media.label, lastAt: want.at || 0,
      finished: view.finished,
    };
    await cs.loadMedia(castRequest(view.item, media, now, want.at || 0, want.autoplay !== false));
    if (load !== s.loads) return;
    // What played before ends here, and its link with it: not sooner, as the TV played it
    // until the new load took over.
    if (old) castEnd(old, oldAt);
    s.now = now;
    s.loading = false;
    view.chosen = { audio: now.audio, sub: now.sub };
    send('/Sessions/Playing', castReport(now, want.at || 0, want.autoplay === false));
    castTimer();
    castLists(view);
    castPaintPanel(view);
  } catch (err) {
    if (load !== s.loads) return;
    s.loading = false;
    if (old && s.now === old) { castEnd(old, oldAt); s.now = null; }
    if (link) castRevoke(link.id);
    const msg = typeof err === 'string' ? `The TV said: ${err}` : err?.message || 'Casting failed.';
    castPaintPanel(view, msg, true);
  }
}

// ---------- The player page's side ----------

// Called by player.js once its page is drawn. o: item, next, video, stage, panel, button,
// airplay (buttons), note (the Cast row in the video menu), chapters, segments, thumb, osd,
// and the player's hooks: now() (time, version, audio, subtitle, paused), streams(),
// pauseLocal() (stop here, the TV takes over), back(at, chosen) (play here again, paused),
// playNext(), finished() (AniList), grouped() (watching together: no casting then).
function castBindPlayer(o) {
  const view = {
    ...o,
    on: false,             // the panel shows: the TV plays this page's item
    remote: castRemote(),  // the TV's time and length, for the timeline (hud.js)
    chosen: {},            // the audio and subtitle chosen on the TV, for when this device plays again
    lastAt: 0,
    where: null,
    airLink: null,         // AirPlay: a link made ahead, so the picker opens inside the click
    airplayOn: false,
    airplayFound: false,
    lastUrl: '',
    sdk: 'off',            // Google's code: off (not this browser), loading, ready, failed
    countdown: null,
    said: null,            // the panel's last note, once nothing plays (castPaintPanel)
  };
  castState.view = view;
  view.chromecast = castCapable({
    ua: navigator.userAgent, brands: navigator.userAgentData?.brands || [], secure: !!globalThis.isSecureContext, tv: tvOn(),
  });
  o.button.onclick = () => castStart(view);
  o.panel.addEventListener('click', e => castPanelClick(view, e));
  castWhere().then(w => { view.where = w; castPaint(); });
  const airplay = airplayBind(view);
  if (view.chromecast) {
    view.sdk = 'loading';
    castLoadSdk().then(() => {
      view.sdk = 'ready';
      if (castState.view !== view) return;
      castPaint();
      if (castState.now && castId(castState.now.itemId) === castId(view.item.Id) && castSession()) castAttach(view);
    }, () => { view.sdk = 'failed'; castPaint(); });
  }
  o.note.closest('[data-cast-box]').hidden = tvOn();
  if (!view.chromecast && !airplay) castPaint();
  return {
    active: () => view.on,
    key: e => castKey(view, e),
    src: url => airplaySrc(view, url),
    takeOver: at => castTakeOver(view, at),
    detach: () => castDetach(view),
  };
}

// A new player page while the TV is connected: the TV plays this item (or carries on with it).
// Returns true when the TV took it, so the player doesn't start here.
function castTakeOver(view, at) {
  if (!castSession() || view.grouped()) return false;
  if (castState.now && castId(castState.now.itemId) === castId(view.item.Id)) {
    castAttach(view);
    return true;
  }
  const want = view.now();
  castPlay(view, { at, version: want.version, audio: want.audio, sub: want.sub, autoplay: true });
  return true;
}

// The panel for what the TV plays already.
function castAttach(view) {
  const now = castState.now;
  view.pauseLocal();
  if (now && !now.streams.length) now.streams = view.streams();
  if (now && !now.finished) now.finished = view.finished;
  view.chosen = { audio: now?.audio ?? null, sub: now?.sub ?? null };
  castShow(view, true);
  castLists(view);
  castPaintPanel(view);
}

async function castStart(view) {
  if (view.grouped()) return view.osd('Leave watch together to cast');
  const s = castState;
  if (!s.ctx) return;
  if (!castSession()) {
    try {
      await s.ctx.requestSession();   // Chrome's list of TVs; closing it is the 'cancel' error
    } catch (err) {
      if (err !== 'cancel' && err?.code !== 'cancel') view.osd("Couldn't connect to the TV");
      return;
    }
  }
  if (castState.view !== view) return;
  castPlay(view, { ...view.now(), autoplay: true });
}

function castDetach(view) {
  clearInterval(view.countdown);
  if (view.airLink) castRevoke(view.airLink.id);
  view.on = false;
  if (castState.view === view) castState.view = null;
}

// The timeline's idea of a video, for hudSeek: the TV's time, length and pause.
function castRemote() {
  const r = new EventTarget();
  Object.assign(r, { currentTime: 0, duration: NaN, paused: true, buffered: { length: 0, end: () => 0 } });
  return r;
}

function castShow(view, on) {
  view.on = on;
  view.stage.classList.toggle('casting', on);
  view.panel.hidden = !on;
  if (!on) { clearInterval(view.countdown); return; }
  if (!view.panel.dataset.drawn) castDraw(view);
  castPaint();   // the Cast button gives way to the panel
}

const castBtn = (act, icon, label, attrs = '') =>
  `<button class="hud-btn" type="button" data-cast="${act}" ${attrs}><span class="material-symbols-sharp" aria-hidden="true">${icon}</span><span class="hud-lbl">${label}</span></button>`;

function castDraw(view) {
  const p = view.panel;
  p.dataset.drawn = '1';
  p.innerHTML = `
    <div class="cast-head">
      <span class="material-symbols-sharp" aria-hidden="true">cast_connected</span>
      <div class="cast-name"><span class="kicker">Playing on</span><b data-cast-device></b></div>
      <span class="cast-state" data-cast-state></span>
    </div>
    <div class="hud-readout">
      <span class="hud-clock" data-cast-clock>0:00</span><span class="hud-dur" data-cast-dur></span>
      <span class="hud-chap" data-cast-chap></span>
    </div>
    <div class="hud-seek" data-cast-seek></div>
    <div class="hud-btns">
      ${castBtn('play', 'pause', 'Pause', 'data-cast-play')}
      ${castBtn('back', 'replay_10', '10 s', 'aria-label="Back 10 seconds"')}
      ${castBtn('fwd', 'forward_10', '10 s', 'aria-label="Forward 10 seconds"')}
      ${view.next ? castBtn('next', 'skip_next', 'Next') : ''}
      <span class="hud-gap"></span>
      ${castBtn('quieter', 'volume_down', 'Vol −', 'aria-label="Quieter"')}
      ${castBtn('mute', 'volume_up', 'Sound', 'aria-label="Mute"')}
      ${castBtn('louder', 'volume_up', 'Vol +', 'aria-label="Louder"')}
      ${castBtn('stop', 'cancel_presentation', 'Stop', 'aria-label="Stop casting"')}
    </div>
    <div class="cast-lists">
      <div data-cast-subbox><h3>Subtitles</h3><fieldset data-cast-subs></fieldset></div>
      <div data-cast-audiobox><h3>Audio</h3><fieldset data-cast-audio></fieldset></div>
    </div>
    <p class="cast-note" data-cast-note hidden></p>
    <p class="error-text" data-cast-error role="alert" hidden></p>
    <div class="cast-next" data-cast-next hidden></div>`;
  hudSeek(p.querySelector('[data-cast-seek]'), {
    video: view.remote,
    length: (view.item.RunTimeTicks || 0) / TICKS,
    chapters: view.chapters,
    segments: view.segments,
    thumb: view.thumb,
    onSeek: t => castSeekTo(t),
  });
}

const castQ = (view, sel) => view.panel.querySelector(sel);

// The subtitle and audio lists, from the version the TV plays.
function castLists(view) {
  const now = castState.now;
  const streams = now?.streams?.length ? now.streams : view.streams();
  const subs = streams.filter(s => s.Type === 'Subtitle');
  const audio = streams.filter(s => s.Type === 'Audio');
  castQ(view, '[data-cast-subbox]').hidden = !subs.length;
  castQ(view, '[data-cast-audiobox]').hidden = audio.length < 2;
  hudList(castQ(view, '[data-cast-subs]'), [['', 'Off'], ...subs.map(s => [s.Index, trackName(s), s.IsTextSubtitleStream ? '' : 'burn-in'])],
    v => castPickSub(view, v === '' ? null : +v));
  hudList(castQ(view, '[data-cast-audio]'), audio.map(a => [a.Index, trackName(a)]), v => castPickAudio(view, +v));
  castQ(view, '[data-cast-subs]').value = view.chosen.sub == null ? '' : String(view.chosen.sub);
  castQ(view, '[data-cast-audio]').value = String(view.chosen.audio ?? '');
}

// Remembers a choice the way the player does: for the show, or as the default for films.
function castRemember(item, key, value) {
  if (item.Type === 'Episode' && item.SeriesId) rememberSeries(item.SeriesId, key, value);
  else setPref(key === 'audio' ? 'audioLang' : 'subLang', value);
}

// A text subtitle switches on the TV as it plays; a picture one (or leaving one) means the
// server burns it in, so the TV loads the video again from the same moment.
function castPickSub(view, index) {
  const now = castState.now;
  if (!now) return;
  const s = now.streams.find(x => x.Index === index) || null;
  castRemember(view.item, 'sub', s ? s.Language || '' : 'off');
  view.chosen = { ...view.chosen, sub: s ? index : null };
  if ((s && !s.IsTextSubtitleStream) || now.burn) {
    return castPlay(view, { at: castPos(), version: now.sourceId, audio: now.audio, sub: view.chosen.sub, autoplay: !castState.player?.isPaused });
  }
  now.sub = view.chosen.sub;
  const M = globalThis.chrome.cast.media;
  castSession()?.getMediaSession?.()?.editTracksInfo(new M.EditTracksInfoRequest(s ? [index + 1] : []),
    () => send('/Sessions/Playing/Progress', castReport(now, castPos(), castState.player?.isPaused)),
    () => view.osd("The TV didn't change the subtitles"));
}

function castPickAudio(view, index) {
  const now = castState.now;
  if (!now || index === now.audio) return;
  const s = now.streams.find(x => x.Index === index);
  castRemember(view.item, 'audio', s?.Language || '');
  view.chosen = { ...view.chosen, audio: index };
  castPlay(view, { at: castPos(), version: now.sourceId, audio: index, sub: now.sub, autoplay: !castState.player?.isPaused });
}

function castSeekTo(t) {
  const { player, ctl, now } = castState;
  if (!player || !ctl || !now) return;
  player.currentTime = Math.max(0, t);
  ctl.seek();
  now.lastAt = player.currentTime;
  send('/Sessions/Playing/Progress', castReport(now, player.currentTime, player.isPaused));
}

function castVolume(d) {
  const { player, ctl } = castState;
  if (!player || !ctl) return;
  if (player.isMuted) ctl.muteOrUnmute();
  player.volumeLevel = Math.max(0, Math.min(1, Math.round(((player.volumeLevel ?? 1) + d) * 10) / 10));
  ctl.setVolumeLevel();
  castState.view?.osd(`TV volume ${Math.round(player.volumeLevel * 100)}%`);
}

const castActs = view => ({
  play: () => castState.now && castState.ctl?.playOrPause(),
  back: () => castState.now && castSeekTo(castPos() - 10),
  fwd: () => castState.now && castSeekTo(Math.min(castState.player?.duration || Infinity, castPos() + 10)),
  next: () => view.next && view.playNext(),
  quieter: () => castVolume(-0.1),
  louder: () => castVolume(0.1),
  mute: () => castState.ctl?.muteOrUnmute(),
  stop: castStop,
});

function castPanelClick(view, e) {
  if (e.target.closest('[data-next]')) { clearInterval(view.countdown); view.playNext(); return; }
  if (e.target.closest('[data-cancel]')) { clearInterval(view.countdown); castQ(view, '[data-cast-next]').hidden = true; return; }
  const b = e.target.closest('[data-cast]');
  if (b) castActs(view)[b.dataset.cast]?.();
}

// The player's keys while the TV plays (player.js asks here first). Arrows and Enter on a
// focused control are left to the player, which moves focus with them.
function castKey(view, e) {
  if (!view.on || e.ctrlKey || e.metaKey || e.altKey) return false;
  const k = e.key.toLowerCase();
  if (k === 'escape' || k === 'tab' || e.target.closest?.('input, select, textarea')) return false;
  const at = document.activeElement;
  const onControl = at && at !== document.body && view.stage.contains(at) && !at.closest('.hud-seek');
  if (onControl && (k.startsWith('arrow') || k === 'enter' || k === ' ')) return false;
  const acts = castActs(view);
  const act = {
    ' ': acts.play, k: acts.play, arrowleft: acts.back, j: acts.back, arrowright: acts.fwd, l: acts.fwd,
    arrowup: acts.louder, arrowdown: acts.quieter, m: acts.mute, n: acts.next,
    enter: () => castQ(view, '[data-cast-play]')?.focus(),
  }[k];
  if (!act && !CAST_IDLE_KEYS.has(k)) return false;
  e.preventDefault();
  e.stopPropagation();
  act?.();
  return true;
}

// The time and the timeline, as the TV reports them.
function castTick(view) {
  const p = castState.player;
  const r = view.remote;
  r.currentTime = p?.currentTime || 0;
  r.duration = p?.duration > 0 ? p.duration : NaN;
  r.paused = !!p?.isPaused;
  r.dispatchEvent(new Event('timeupdate'));
  const len = r.duration > 0 ? r.duration : (view.item.RunTimeTicks || 0) / TICKS;
  castQ(view, '[data-cast-clock]').textContent = hudTime(r.currentTime);
  castQ(view, '[data-cast-dur]').textContent = len ? `/ ${hudTime(len)}` : '';
  const c = chapterAt(view.chapters, r.currentTime);
  castQ(view, '[data-cast-chap]').textContent = c ? `CH.${String(c.index + 1).padStart(2, '0')} ${c.name}` : '';
}

// The panel: the TV's name and state, the buttons, and a note or an error. note replaces the
// state line (Finished, why it ended); error: it's a failure. Once nothing plays, the last note
// stays while the TV's other news comes in.
function castPaintPanel(view, note = '', error = false) {
  if (!view.on) return;
  const s = castState;
  if (note) view.said = { note, error };
  else if (s.now || s.loading) view.said = null;
  else if (view.said) ({ note, error } = view.said);
  const p = s.player;
  const playing = !!s.now && !s.loading && !p?.isPaused;
  castQ(view, '[data-cast-device]').textContent = castDevice();
  const state = s.loading ? 'Connecting' : !s.now ? (note && !error ? note : 'Stopped')
    : p?.playerState === 'BUFFERING' ? 'Loading' : playing ? 'Playing' : 'Paused';
  castQ(view, '[data-cast-state]').textContent = error ? 'Trouble' : state;
  castQ(view, '[data-cast-state]').dataset.state = error ? 'Trouble' : state;
  const play = castQ(view, '[data-cast-play]');
  play.querySelector('.material-symbols-sharp').textContent = playing ? 'pause' : 'play_arrow';
  play.querySelector('.hud-lbl').textContent = playing ? 'Pause' : 'Play';
  play.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  const mute = castQ(view, '[data-cast="mute"]');
  mute.querySelector('.material-symbols-sharp').textContent = p?.isMuted ? 'volume_off' : 'volume_up';
  mute.querySelector('.hud-lbl').textContent = p?.isMuted ? 'Muted' : 'Sound';
  mute.setAttribute('aria-label', p?.isMuted ? 'Unmute' : 'Mute');
  for (const b of view.panel.querySelectorAll('[data-cast="play"], [data-cast="back"], [data-cast="fwd"]')) b.disabled = !s.now || s.loading;
  for (const f of view.panel.querySelectorAll('[data-cast-subs], [data-cast-audio]')) f.disabled = !s.now || s.loading;
  const err = castQ(view, '[data-cast-error]');
  err.textContent = error ? note : '';
  err.hidden = !error;
  const away = castQ(view, '[data-cast-note]');
  away.textContent = castAwayNote(view);
  away.hidden = !away.textContent;
  castTick(view);
}

const castAwayNote = view => (view.where && !view.where.home
  ? "You're away from home: the TV has to be on the same network as this device, and it loads the video from wapa-box's address over the internet."
  : '');

// When an episode ends on the TV: the next one there, with a countdown if autoplay is on.
function castOfferNext(view) {
  const next = view.next;
  const box = castQ(view, '[data-cast-next]');
  const auto = prefs().autoplayNext;
  let n = 10;
  box.innerHTML = `
    <span class="kicker">Up next${auto ? ' · <span data-count>10</span>s' : ''}</span>
    <span class="title">${esc(epCode(next))} · ${esc(next.Name)}</span>
    <span class="up-next-actions">
      <button class="btn btn-filled state" type="button" data-next>Play now</button>
      <button class="btn btn-tonal state" type="button" data-cancel>${auto ? 'Cancel' : 'Close'}</button>
    </span>`;
  box.hidden = false;
  castPaintPanel(view, 'Finished');
  clearInterval(view.countdown);
  if (!auto) return;
  view.countdown = setInterval(() => {
    n--;
    if (n > 0) box.querySelector('[data-count]').textContent = n;
    else { clearInterval(view.countdown); view.playNext(); }
  }, 1000);
}

// The Cast button (only when Chrome sees a TV), and the Cast row in the video menu, which says
// why there is no button when there isn't one.
function castPaint() {
  const view = castState.view;
  if (!view) return;
  const where = view.where;
  const ready = view.sdk === 'ready' && !!castState.ctx;
  view.button.hidden = !(ready && castState.found && where?.base) || view.on || view.grouped();
  const connected = !!castSession();
  view.button.querySelector('.material-symbols-sharp').textContent = connected ? 'cast_connected' : 'cast';
  view.button.setAttribute('aria-label', connected ? `Cast to ${castDevice()}` : 'Cast to a TV');
  let text;
  if (where && !where.known && (view.chromecast || view.airplayApi)) {
    text = "This wapa-box doesn't offer casting yet: update it.";
  } else if (view.chromecast) {
    if (where && !where.base) text = "Casting to a Chromecast needs wapa-box's HTTPS address. On the server: ./setup.sh https";
    else if (view.sdk === 'failed') text = "Google's Cast code didn't load (www.gstatic.com). Is it blocked here?";
    else if (view.sdk === 'loading' || !where) text = 'Looking for TVs…';
    else text = castState.found ? 'A Chromecast or Google TV is on this network: Cast is in the controls.'
      : 'No Chromecast or Google TV found on this network.';
  } else if (view.airplayApi) {
    text = view.airplayFound ? 'An AirPlay device is on this network: AirPlay is in the controls.' : 'No AirPlay device found on this network.';
  } else if (/Chrome\/|Edg\//.test(navigator.userAgent) && !globalThis.isSecureContext && where?.base) {
    text = `To cast to a Chromecast, open wapa-box at ${where.base}`;
  } else {
    text = 'Casting works from Chrome or Edge (Chromecast and Google TV) and from Safari (AirPlay).';
  }
  if (where && !where.home && (view.chromecast || view.airplayApi)) text += ' Away from home, the TV has to be on the same network as this device.';
  view.note.textContent = text;
}

// ---------- AirPlay (Safari) ----------
// Safari hands the video's address to the Apple TV, so before it does, the video switches to
// the same address under a cast link: no token reaches the Apple TV either. Subtitles drawn by
// this page (text and styled ones) stay here; burned-in ones go along in the picture.

function airplayBind(view) {
  const { video, airplay } = view;
  if (!airplay || !globalThis.WebKitPlaybackTargetAvailabilityEvent || !video.webkitShowPlaybackTargetPicker) return false;
  view.airplayApi = true;
  video.setAttribute('x-webkit-airplay', 'allow');
  video.addEventListener('webkitplaybacktargetavailabilitychanged', e => {
    view.airplayFound = e.availability === 'available';
    airplay.hidden = !view.airplayFound;
    if (view.airplayFound) airplayLink(view);
    castPaint();
  });
  // AirPlay chosen some other way (Control Center): switch to the link right away.
  video.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', () => {
    if (video.webkitCurrentPlaybackTargetIsWireless) airplaySwap(view);
  });
  airplay.onclick = () => {
    airplaySwap(view);
    video.webkitShowPlaybackTargetPicker();
  };
  castPaint();
  return true;
}

async function airplayLink(view) {
  if (view.airLink && view.airLink.until > Date.now() + 3600e3) return;
  try {
    const r = await castLinkNew(view.item.Id);
    if (view.airLink) castRevoke(view.airLink.id);
    view.airLink = { id: r.id, until: r.expires * 1000 };
  } catch {}
}

function airplaySwap(view) {
  if (view.airplayOn || !view.airLink || !view.lastUrl) return;
  const url = castAddress(view.lastUrl, location.origin, view.airLink.id);
  if (!url) return;
  view.airplayOn = true;
  const { video } = view;
  const at = video.currentTime;
  const playing = !video.paused;
  video.src = url;
  video.addEventListener('loadedmetadata', () => {
    video.currentTime = at;
    if (playing) video.play().catch(() => {});
  }, { once: true });
}

// player.js's attach() hook: once AirPlay is on, every address goes through the link.
function airplaySrc(view, url) {
  view.lastUrl = url;
  if (!view.airplayOn || !view.airLink) return url;
  return castAddress(url, location.origin, view.airLink.id) || url;
}
