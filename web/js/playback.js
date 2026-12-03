// Playback: which codecs this browser can decode, the handshake with Jellyfin (PlaybackInfo),
// the quality choices (Auto, Maximum, and fixed levels from 1080p to 4K at 120 Mbps), and the
// bandwidth test Auto uses. The pure helpers are unit tested in tests/playback.test.js.

const MAX_BPS = 200e6;            // Maximum: the original file, or a transcode at this ceiling
const DEFAULT_BPS = 25e6;         // Auto's budget before a bandwidth test has run
const STALL_FLOOR_BPS = 1.5e6;    // Auto never steps below this

// Fixed levels, highest first. Levels taller than the source are hidden.
const QUALITY_LEVELS = [
  { id: '2160p', name: '4K · 120 Mbps', height: 2160, mbps: 120 },
  { id: '1080p-high', name: '1080p · 40 Mbps', height: 1080, mbps: 40 },
  { id: '1080p', name: '1080p · 20 Mbps', height: 1080, mbps: 20 },
  { id: '720p', name: '720p · 8 Mbps', height: 720, mbps: 8 },
  { id: '480p', name: '480p · 3 Mbps', height: 480, mbps: 3 },
  { id: '360p', name: '360p · 1.5 Mbps', height: 360, mbps: 1.5 },
];
const levelById = id => QUALITY_LEVELS.find(l => l.id === id) || null;
const QUALITY_CHOICES = [['auto', 'Auto'], ['max', 'Maximum'], ...QUALITY_LEVELS.map(l => [l.id, l.name])];
const qualityName = id => (QUALITY_CHOICES.find(([v]) => v === id) || [])[1] || id;

// Codecs this browser can decode, checked with canPlayType.
const CODEC_MIME = {
  h264: 'video/mp4; codecs="avc1.640028"',
  hevc: 'video/mp4; codecs="hvc1.1.6.L120.90"',
  av1: 'video/mp4; codecs="av01.0.08M.08"',
  vp9: 'video/webm; codecs="vp9"',
};
const AUDIO_MIME = {
  aac: 'audio/mp4; codecs="mp4a.40.2"',
  mp3: 'audio/mpeg',
  opus: 'audio/webm; codecs="opus"',
  flac: 'audio/flac',
  ac3: 'audio/mp4; codecs="ac-3"',
  eac3: 'audio/mp4; codecs="ec-3"',
};

// Languages offered for subtitles. Jellyfin's codes are ISO 639-2; canonLang maps the
// variants (deu and ger, fra and fre) to one spelling so they compare equal.
const LANGS = [['eng', 'English'], ['ger', 'German'], ['fre', 'French'], ['spa', 'Spanish'], ['ita', 'Italian'],
  ['por', 'Portuguese'], ['jpn', 'Japanese'], ['kor', 'Korean'], ['chi', 'Chinese'], ['rus', 'Russian'],
  ['dut', 'Dutch'], ['swe', 'Swedish'], ['pol', 'Polish']];
const LANG_CANON = { deu: 'ger', de: 'ger', fra: 'fre', fr: 'fre', zho: 'chi', zh: 'chi', nld: 'dut', nl: 'dut',
  en: 'eng', es: 'spa', it: 'ita', ja: 'jpn', pt: 'por', ru: 'rus', ko: 'kor', sv: 'swe', pl: 'pol' };
const canonLang = l => { const x = String(l || '').toLowerCase(); return LANG_CANON[x] || x; };
const sameLang = (a, b) => !!a && canonLang(a) === canonLang(b);
const SUB_CHOICES = [['', 'File default'], ['off', 'Off'], ...LANGS];

// Which codecs this browser can play. Runs once per page, in the browser only.
function detectSupport() {
  const v = document.createElement('video');
  const ok = mime => ['probably', 'maybe'].includes(v.canPlayType(mime));
  return {
    video: Object.keys(CODEC_MIME).filter(c => ok(CODEC_MIME[c])),
    audio: Object.keys(AUDIO_MIME).filter(c => ok(AUDIO_MIME[c])),
  };
}

// Jellyfin's DeviceProfile: what this browser plays directly (MP4 and WebM), and what the
// server should transcode to when it can't (HLS with H.264 and AAC, which every browser plays).
function deviceProfile(support, channels = 2) {
  const direct = [];
  const mp4 = support.video.filter(c => c !== 'vp9');
  if (mp4.length && support.audio.length) {
    direct.push({ Type: 'Video', Container: 'mp4,m4v', VideoCodec: mp4.join(','), AudioCodec: support.audio.join(',') });
  }
  const webm = support.video.filter(c => c === 'vp9' || c === 'av1');
  if (webm.length && support.audio.includes('opus')) {
    direct.push({ Type: 'Video', Container: 'webm', VideoCodec: webm.join(','), AudioCodec: 'opus' });
  }
  return {
    Name: 'wapa-box',
    MaxStaticBitrate: MAX_BPS,
    MusicStreamingTranscodingBitrate: 320000,
    DirectPlayProfiles: direct,
    TranscodingProfiles: [{
      Type: 'Video', Container: 'ts', Protocol: 'hls', VideoCodec: 'h264', AudioCodec: 'aac', Context: 'Streaming',
      MaxAudioChannels: String(channels), MinSegments: 1, SegmentLength: 6, BreakOnNonKeyFrames: true,
    }],
    ContainerProfiles: [],
    CodecProfiles: [],
    // Text subtitles load as WebVTT and are drawn by the browser. Picture subtitles (PGS,
    // VobSub) can only be drawn into the picture, so the server encodes them in.
    SubtitleProfiles: [
      { Format: 'vtt', Method: 'External' },
      { Format: 'srt', Method: 'External' },
      { Format: 'subrip', Method: 'External' },
      { Format: 'pgssub', Method: 'Encode' },
      { Format: 'dvdsub', Method: 'Encode' },
      { Format: 'dvbsub', Method: 'Encode' },
    ],
    ResponseProfiles: [],
  };
}

const pickSource = (sources, id) => sources.find(s => s.Id === id) || sources[0] || null;

// What a version looks like: resolution, HDR, codecs, bitrate, audio channels, subtitle count.
function sourceInfo(source) {
  const streams = source?.MediaStreams || [];
  const v = streams.find(s => s.Type === 'Video') || {};
  const a = streams.find(s => s.Type === 'Audio' && s.IsDefault) || streams.find(s => s.Type === 'Audio') || {};
  const range = v.VideoRangeType || v.VideoRange || '';
  return {
    width: v.Width || 0,
    height: v.Height || 0,
    codec: (v.Codec || '').toUpperCase(),
    bitrate: source?.Bitrate || v.BitRate || 0,
    hdr: range && range !== 'SDR' ? (/DOVI|Dolby/i.test(range) ? 'Dolby Vision' : range) : '',
    audioCodec: (a.Codec || '').toUpperCase(),
    channels: a.Channels || 0,
    subs: streams.filter(s => s.Type === 'Subtitle').length,
    container: (source?.Container || '').toUpperCase(),
    name: source?.Name || '',
  };
}

// Tags for the detail page: 4K, HDR, surround, subtitles.
function qualityTags(info) {
  const h = info.height;
  const tags = [h >= 2160 ? '4K' : h >= 1080 ? '1080p' : h >= 720 ? '720p' : h ? `${h}p` : '', info.hdr];
  if (info.channels >= 6) tags.push(info.channels >= 8 ? '7.1' : '5.1');
  if (info.subs) tags.push('Subs');
  return tags.filter(Boolean);
}

const formatMbps = bps => `${(bps / 1e6).toFixed(1)} Mbps`;

// Clock time for chapters and the sleep timer: 1:05, or 1:02:05 past an hour.
function clock(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const x = s % 60;
  const pad = n => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(x)}` : `${m}:${pad(x)}`;
}
const channelsLabel = n => (n >= 8 ? '7.1' : n >= 6 ? '5.1' : n === 2 ? 'Stereo' : n === 1 ? 'Mono' : '');

// Bits per second Auto may use: 75% of the measured speed, and never above a cap that
// stalls have lowered. Before a measurement, a fixed default.
function budgetBps(measured, cap) {
  const base = measured > 0 ? measured * 0.75 : DEFAULT_BPS;
  return Math.max(STALL_FLOOR_BPS, Math.min(base, cap ?? Infinity));
}

// How to play at one quality choice. choice is 'auto', 'max', or a level id.
// directOK: the server said the file can play as it is, with this audio and no burn-in.
// Returns { direct, level, label }. For a transcode, level says the height and bitrate.
function planPlayback(choice, ctx) {
  const { sourceBps = 0, sourceHeight = 0, directOK = false, budgetBps: budget = DEFAULT_BPS } = ctx;
  const cap = sourceHeight || 2160;
  if (choice === 'max') {
    if (directOK) return { direct: true, level: null, label: 'Direct play · original' };
    return { direct: false, level: { id: 'max', name: 'Original', height: cap, mbps: MAX_BPS / 1e6 }, label: 'Transcode · original' };
  }
  if (choice === 'auto') {
    if (directOK && (!sourceBps || sourceBps <= budget)) return { direct: true, level: null, label: 'Auto · direct play' };
    const level = QUALITY_LEVELS.find(l => l.height <= cap && l.mbps * 1e6 <= budget) || QUALITY_LEVELS[QUALITY_LEVELS.length - 1];
    return { direct: false, level, label: `Auto · ${level.name}` };
  }
  const level = levelById(choice) || levelById('1080p');
  const direct = directOK && (!sourceBps || sourceBps <= level.mbps * 1e6) && (!sourceHeight || sourceHeight <= level.height);
  return { direct, level, label: direct ? 'Direct play' : `Transcode · ${level.name}` };
}

// Jellyfin's HLS transcode for one level. The audio track and any burned-in subtitle are in the
// URL, so changing either means a new URL and a new play session.
function hlsUrl({ itemId, sourceId, playSessionId, deviceId, token, level, sourceHeight, audio, burnSub }) {
  const height = Math.min(level.height, sourceHeight || level.height);
  return `${API}/Videos/${itemId}/master.m3u8?${qs({
    MediaSourceId: sourceId,
    DeviceId: deviceId,
    PlaySessionId: playSessionId,
    VideoCodec: 'h264',
    AudioCodec: 'aac',
    AudioChannels: 2,
    AudioBitRate: 320000,
    MaxHeight: height,
    VideoBitRate: Math.round(level.mbps * 1e6),
    AudioStreamIndex: audio,
    SubtitleStreamIndex: burnSub,
    SubtitleMethod: burnSub != null ? 'Encode' : '',
    ApiKey: token,
  })}`;
}

function directUrl({ itemId, sourceId, playSessionId, deviceId, token }) {
  return `${API}/Videos/${itemId}/stream?${qs({
    static: true,
    MediaSourceId: sourceId,
    PlaySessionId: playSessionId,
    DeviceId: deviceId,
    ApiKey: token,
  })}`;
}

// The subtitle to turn on, given the stream list and the remembered language.
// want: '' (the file's own default), 'off', or a language code. Returns a stream index or null.
// Among tracks in the language, full subtitles beat forced ones, and plain beats hearing-impaired (SDH).
function chooseSubtitle(streams, want) {
  if (want === 'off') return null;
  const subs = (streams || []).filter(s => s.Type === 'Subtitle');
  if (want) {
    const match = subs.filter(s => sameLang(s.Language, want));
    const plain = match.filter(s => !s.IsForced && !s.IsHearingImpaired);
    const pick = plain.find(s => s.IsDefault) || plain[0] || match.find(s => !s.IsForced) || match[0];
    return pick ? pick.Index : null;
  }
  // The file's own default, plain before SDH; forced tracks only when nothing else is marked.
  const pick = subs.find(s => s.IsDefault && !s.IsForced && !s.IsHearingImpaired)
    || subs.find(s => s.IsDefault && !s.IsForced) || subs.find(s => s.IsForced);
  return pick ? pick.Index : null;
}

// The audio track to start with: the language asked for, else the file's default.
function chooseAudio(streams, want, fallback) {
  const audio = (streams || []).filter(s => s.Type === 'Audio');
  if (want) {
    const match = audio.find(s => sameLang(s.Language, want) && s.IsDefault) || audio.find(s => sameLang(s.Language, want));
    if (match) return match.Index;
  }
  return fallback ?? (audio.find(s => s.IsDefault) || audio[0] || {}).Index ?? null;
}

// Track names with the flags people look for: SDH, forced, commentary.
function trackName(s) {
  const flags = [s.IsHearingImpaired && 'SDH', s.IsForced && 'forced'].filter(Boolean);
  return [s.DisplayTitle || s.Title || s.Language || `Track ${s.Index}`, ...flags.filter(f => !(s.DisplayTitle || '').includes(f))].join(' · ');
}

// Last bandwidth test: bits per second and when it ran. Kept for five minutes.
let bandwidthCache = { bps: 0, at: 0 };

// Times how fast the server sends 2 MB, which is the speed Auto has to plan for.
// Returns the last good number (0 if none), so Auto falls back to its default.
async function measureBandwidth() {
  if (bandwidthCache.bps && Date.now() - bandwidthCache.at < 5 * 60e3) return bandwidthCache.bps;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const t0 = performance.now();
    const res = await fetch(`${API}/Playback/BitrateTest?${qs({ size: 2e6 })}`, {
      headers: { Authorization: authHeader(session?.token) },
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error(`BitrateTest ${res.status}`);
    const bytes = (await res.arrayBuffer()).byteLength;
    const secs = (performance.now() - t0) / 1000;
    bandwidthCache = { bps: (bytes * 8) / secs, at: Date.now() };
  } catch {
    // Keep the last good number, or none.
  } finally {
    clearTimeout(timer);
  }
  return bandwidthCache.bps;
}

// Subtitle look from Settings, applied to the video element (see the ::cue rules in components.css).
function applyCueStyle(video, p) {
  video.dataset.cueSize = p.cueSize;
  video.dataset.cueBg = p.cueBg;
  video.dataset.cueFont = p.cueFont;
  video.style.setProperty('--cue-color', p.cueColor);
}

// Auto's ceiling with data saver on, in bits per second.
const DATA_SAVER_BPS = 8e6;
