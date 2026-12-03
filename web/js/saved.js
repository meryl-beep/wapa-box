// Saved on this device: a movie or episode kept in the browser's own private storage (the origin
// private file system), to watch with no connection. "Save to this device" on a movie's or an
// episode's page, "Save season" above a show's episodes, the Saved page (#/saved) with what's kept
// and what's still coming, and playback from the saved copy, whose progress goes to Jellyfin once
// the server can be reached again. One title saves at a time; the rest wait in line.
// The copy is the original file when this browser plays it as it is (Jellyfin decides, from the
// same device profile the player sends), or a smaller MP4 that Jellyfin makes for it. It's written
// as it arrives, by a worker (web/save-writer.js) where the browser has one for files, so a film
// never sits in memory, and an original that was cut off carries on from where it stopped. Text
// subtitles are kept as WebVTT, with the poster and a record (IndexedDB) of the title, show,
// season, episode, runtime and tracks. The sign-in goes in a header, never in an address.
// It needs a secure page (HTTPS, or localhost), as the browser keeps this storage only there.
// The pure helpers are unit tested in tests/saved.test.js; the rest in tests/e2e/saved.js.

// ---------- Choices and sizes (pure) ----------

// The smaller copies Jellyfin can make, highest first: H.264 and stereo AAC in an MP4.
const SAVE_LEVELS = [
  { id: '1080p', name: '1080p', height: 1080, bps: 8e6 },
  { id: '720p', name: '720p', height: 720, bps: 3e6 },
  { id: '480p', name: '480p', height: 480, bps: 1.5e6 },
];
const SAVE_FALLBACK = '720p';       // "original where it plays here" uses this where it doesn't
const SAVE_AUDIO_BPS = 192000;
const SAVE_MAX_SUBS = 12;           // text subtitles kept per title
const SAVE_BATCH = 1 << 20;         // bytes gathered before each write
const SAVE_HEAD = 512 * 1024;       // the start of a transcode, kept to fill in its length
const SAVE_DIR = 'wapa-saved';      // the folder in private storage, and the IndexedDB name

const saveBytes = (bps, sec) => (bps > 0 && sec > 0 ? Math.round((bps / 8) * sec) : 0);

// What one version can be saved as. The original file comes first where this browser plays it as
// it is, with its exact size; then the smaller copies no taller than the file (480p always) and no
// richer than it, with an estimate. A copy that wouldn't be smaller than a playable original is
// left out. Each: { id, name, size, exact, direct, height, bps }.
function saveChoices(source, runtimeSec) {
  const info = sourceInfo(source);
  const direct = !!source?.SupportsDirectPlay;
  const out = [];
  if (direct) {
    out.push({ id: 'original', name: 'Original file', size: source.Size || saveBytes(info.bitrate, runtimeSec),
      exact: !!source.Size, direct: true });
  }
  const tallest = Math.max(info.height, SAVE_LEVELS.at(-1).height);
  for (const l of SAVE_LEVELS) {
    if (info.height && l.height > tallest) continue;
    if (direct && info.bitrate && l.bps >= info.bitrate) continue;
    const bps = info.bitrate ? Math.min(l.bps, info.bitrate) : l.bps;
    out.push({ id: l.id, name: l.name, size: saveBytes(bps + SAVE_AUDIO_BPS, runtimeSec), exact: false, direct: false,
      height: info.height ? Math.min(l.height, info.height) : l.height, bps });
  }
  return out;
}

// The choice to start with: the last one picked, if this title has it; else the original when
// it's not much bigger than a 720p copy; else 720p (or the nearest).
function saveDefault(choices, last) {
  if (choices.some(c => c.id === last)) return last;
  const original = choices.find(c => c.id === 'original');
  const mid = choices.find(c => c.id === SAVE_FALLBACK) || choices.find(c => !c.direct);
  if (original && (!mid || original.size <= mid.size * 1.25)) return 'original';
  return (mid || original || choices[0])?.id ?? null;
}

const saveSizeText = c => (!c.size ? 'size not known' : c.exact ? bytes(c.size) : `about ${bytes(c.size)}`);

// A season's total for one quality: the files' own sizes for the original, else the estimate.
// known is false when an episode has nothing to go on.
function saveSeasonSize(episodes, quality) {
  let total = 0;
  let known = true;
  const level = SAVE_LEVELS.find(l => l.id === quality);
  for (const e of episodes) {
    const src = e.MediaSources?.[0];
    const sec = (e.RunTimeTicks || 0) / TICKS;
    const br = src ? sourceInfo(src).bitrate : 0;
    const n = level ? saveBytes(Math.min(level.bps, br || level.bps) + SAVE_AUDIO_BPS, sec) : src?.Size || saveBytes(br, sec);
    if (!n) known = false;
    total += n;
  }
  return { total, known };
}

// Jellyfin's MP4 transcode, made as it's fetched. No key in the address: the sign-in goes in the header.
function saveStreamUrl({ itemId, sourceId, playSessionId, deviceId, height, bps, audio, burnSub }) {
  return `${API}/Videos/${itemId}/stream.mp4?${qs({
    MediaSourceId: sourceId,
    DeviceId: deviceId,
    PlaySessionId: playSessionId,
    VideoCodec: 'h264',
    AudioCodec: 'aac',
    AudioChannels: 2,
    AudioBitRate: SAVE_AUDIO_BPS,
    MaxHeight: height,
    VideoBitRate: bps,
    AudioStreamIndex: audio,
    SubtitleStreamIndex: burnSub,
    SubtitleMethod: burnSub != null ? 'Encode' : '',
  })}`;
}

// The original file of one version (another version's source id is its own item's id).
const saveFileUrl = sourceId => `${API}/Items/${sourceId}/Download`;

// Where an answer's body starts and how long the whole file is: 206 with Content-Range carries on
// from a byte, 200 is the whole file from the start. total is null when the server doesn't say
// (a transcode). null for anything else.
function saveRange(status, contentRange, contentLength) {
  if (status === 206) {
    const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(String(contentRange || '').trim());
    return m ? { start: +m[1], total: m[3] === '*' ? null : +m[3] } : null;
  }
  if (status === 200) {
    const n = contentLength == null || contentLength === '' ? NaN : Number(contentLength);
    return { start: 0, total: Number.isFinite(n) && n >= 0 ? n : null };
  }
  return null;
}

// What to fetch for one title, from the version Jellyfin describes: the original or a copy, the
// audio, the subtitle shown (or burned in, for a picture subtitle, which only a copy can carry),
// and the text subtitles to keep. want is the dialog's { quality, version, audio, sub } (stream
// indexes; sub null is off), or a season's { quality, audioLang, subLang } (languages, picked per
// episode the way the player picks them).
function savePlanFor(want, source) {
  const streams = source?.MediaStreams || [];
  const info = sourceInfo(source);
  const audio = 'audio' in want ? want.audio : chooseAudio(streams, want.audioLang, null);
  const sub = 'sub' in want ? want.sub : chooseSubtitle(streams, want.subLang);
  const subStream = streams.find(s => s.Type === 'Subtitle' && s.Index === sub);
  const burn = !!subStream && !subStream.IsTextSubtitleStream;
  const directOK = !!source?.SupportsDirectPlay && !burn && (audio == null || audio === (source.DefaultAudioStreamIndex ?? audio));
  let level = null;
  if (!(want.quality === 'original' && directOK)) {
    const l = SAVE_LEVELS.find(x => x.id === want.quality) || SAVE_LEVELS.find(x => x.id === SAVE_FALLBACK);
    level = { id: l.id, height: info.height ? Math.min(l.height, info.height) : l.height,
      bps: info.bitrate ? Math.min(l.bps, info.bitrate) : l.bps };
  }
  const texts = streams.filter(s => s.Type === 'Subtitle' && s.IsTextSubtitleStream).slice(0, SAVE_MAX_SUBS);
  return {
    sourceId: source?.Id,
    direct: !level,
    level,
    mime: !level && /webm/i.test(source?.Container || '') ? 'video/webm' : 'video/mp4',
    audio: audio ?? null,
    sub: subStream && !burn ? sub : null,
    burn: burn ? sub : null,
    subs: texts.map(s => ({ index: s.Index, lang: s.Language || '', name: trackName(s), file: `sub-${s.Index}.vtt` })),
  };
}

// The record kept for a saved title (IndexedDB), with the details the Saved page and the player
// need with no server: the title, show, season, episode, runtime, and later the plan and files.
function saveRecord(userId, item, want) {
  return {
    key: `${userId}:${item.Id}`,
    user: userId,
    itemId: item.Id,
    type: item.Type,
    name: item.Name || '',
    series: item.SeriesName || '',
    seriesId: item.SeriesId || '',
    season: item.ParentIndexNumber ?? null,
    episode: item.IndexNumber ?? null,
    year: item.ProductionYear ?? null,
    runtime: (item.RunTimeTicks || 0) / TICKS,
    want,
    plan: null,          // what savePlanFor chose, when the save starts
    state: 'queued',     // queued, saving, paused, failed, done
    auto: false,         // paused because the server couldn't be reached: carries on by itself
    error: '',
    bytes: 0,            // bytes on this device so far
    total: 0,            // the file's length, when the server says (originals)
    size: 0,             // the finished file's length
    etag: '',
    modified: '',
    videoDone: false,
    subs: [],            // [{ index, lang, name, file }] kept as WebVTT
    poster: '',          // the poster's type, when there is one
    pos: 0,              // where it stopped, in seconds, watched here
    posAt: 0,            // when (this device's clock)
    played: false,
    pending: false,      // where it stopped hasn't reached Jellyfin yet
    playSession: '',
    queuedAt: Date.now(),
    doneAt: 0,
  };
}

const saveCode = r => `S${r.season ?? '?'}E${r.episode ?? '?'}`;
const saveTitle = r => (r.type === 'Episode' ? `${r.series} · ${saveCode(r)} · ${r.name}` : r.name);
// Shows by name, then season and episode; films by name.
const saveOrder = (a, b) => (a.series || a.name).localeCompare(b.series || b.name)
  || (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0) || a.name.localeCompare(b.name);
const saveQualityName = r => (!r.plan ? '' : r.plan.direct ? 'Original' : r.plan.level?.id || '');
// How far a save has come, in percent: from the file's length, or the estimate for a copy.
function savePct(r) {
  if (r.state === 'done') return 100;
  const of = r.total || r.plan?.expected || 0;
  return of ? Math.min(r.total ? 100 : 99, Math.floor((r.bytes / of) * 100)) : 0;
}

// What a saved file is, from its first bytes: WebM or MP4. '' when neither.
function saveSniff(b) {
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
  if (b.length >= 8 && String.fromCharCode(b[4], b[5], b[6], b[7]) === 'ftyp') return 'video/mp4';
  return '';
}

// Jellyfin writes its MP4 copies as it makes them, so the file's header says "length 0" (the
// durations in its moov box). They're filled in from the runtime once the file is complete, so the
// player knows the length from the start. Only fields that are 0 are touched. buf is the start of
// the file (a Uint8Array, changed in place). Returns how many fields were filled in.
function mp4Lengths(buf, seconds) {
  if (!(seconds > 0) || !buf?.length) return 0;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let filled = 0;
  let movieScale = 0;
  const type = at => String.fromCharCode(buf[at + 4], buf[at + 5], buf[at + 6], buf[at + 7]);
  // Calls fn(type, body, end) for each whole box in [from, to).
  const boxes = (from, to, fn) => {
    for (let at = from; at + 8 <= to;) {
      let size = dv.getUint32(at);
      let body = at + 8;
      if (size === 1) {
        if (at + 16 > to) return;
        size = Number(dv.getBigUint64(at + 8));
        body = at + 16;
      } else if (size === 0) {
        size = to - at;
      }
      if (size < body - at || at + size > to) return;   // cut off here, or not a box
      fn(type(at), body, at + size);
      at += size;
    }
  };
  // A duration field: 8 bytes in a version 1 box, 4 in version 0.
  const fill = (at, wide, value) => {
    if (wide) {
      if (at + 8 > buf.length || dv.getBigUint64(at) !== 0n) return;
      dv.setBigUint64(at, BigInt(value));
    } else {
      if (at + 4 > buf.length || dv.getUint32(at) !== 0) return;
      dv.setUint32(at, Math.min(value, 0xffffffff));
    }
    filled++;
  };
  boxes(0, buf.length, (t, b, end) => {
    if (t !== 'moov') return;
    boxes(b, end, (t2, b2) => {             // mvhd first: the others count in its timescale
      if (t2 !== 'mvhd') return;
      const v1 = buf[b2] === 1;
      movieScale = dv.getUint32(b2 + (v1 ? 20 : 12));
      if (movieScale) fill(b2 + (v1 ? 24 : 16), v1, Math.round(seconds * movieScale));
    });
    if (!movieScale) return;
    boxes(b, end, (t2, b2, end2) => {
      if (t2 === 'trak') {
        boxes(b2, end2, (t3, b3, end3) => {
          if (t3 === 'tkhd') {
            const v1 = buf[b3] === 1;
            fill(b3 + (v1 ? 28 : 20), v1, Math.round(seconds * movieScale));
          } else if (t3 === 'mdia') {
            boxes(b3, end3, (t4, b4) => {
              if (t4 !== 'mdhd') return;
              const v1 = buf[b4] === 1;
              const scale = dv.getUint32(b4 + (v1 ? 20 : 12));
              if (scale) fill(b4 + (v1 ? 24 : 16), v1, Math.round(seconds * scale));
            });
          }
        });
      } else if (t2 === 'mvex') {
        boxes(b2, end2, (t3, b3) => {
          if (t3 === 'mehd') fill(b3 + 4, buf[b3] === 1, Math.round(seconds * movieScale));
        });
      }
    });
  });
  return filled;
}

// A request that never got an answer (no connection, or the server is down): Chrome's "Failed to
// fetch" and "network error", Firefox's "NetworkError", Safari's "Load failed".
const savedNetFailure = err => err?.name === 'TypeError' && /fetch|network|load failed/i.test(err.message || '');
// Or nginx answered that Jellyfin can't be reached.
const saveUnreachable = err => savedNetFailure(err) || /^Server returned 50[234]$/.test(err?.message || '');

// ---------- Records (IndexedDB) ----------

const savedSupported = () => !!(globalThis.isSecureContext && globalThis.navigator?.storage?.getDirectory && globalThis.indexedDB);

let saveDbOpen = null;
function savedDb() {
  if (!saveDbOpen) {
    saveDbOpen = new Promise((resolve, reject) => {
      const req = indexedDB.open(SAVE_DIR, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('items', { keyPath: 'key' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    saveDbOpen.catch(() => { saveDbOpen = null; });
  }
  return saveDbOpen;
}

async function saveStore(mode, fn) {
  const db = await savedDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('items', mode);
    const req = fn(tx.objectStore('items'));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

// Every account's records, read once: key -> record. A save the tab closed on carries on.
let saveCache = null;
function savedLoad() {
  if (!saveCache) {
    saveCache = saveStore('readonly', s => s.getAll()).then(list => new Map((list || []).map(r => {
      if (r.state === 'saving') r.state = 'queued';
      return [r.key, r];
    })), () => new Map());
  }
  return saveCache;
}
const savedMine = async () => [...(await savedLoad()).values()].filter(r => r.user === session?.userId);
const savedGet = async id => (await savedLoad()).get(`${session?.userId}:${id}`) || null;
async function savedPut(rec) {
  (await savedLoad()).set(rec.key, rec);
  await saveStore('readwrite', s => s.put(rec));
}

// Pages follow saves through savedWatch(el, fn): fn(record) on each change, until el leaves the page.
const saveWatchers = new Set();
function savedWatch(el, fn) {
  const w = rec => { if (!el.isConnected) saveWatchers.delete(w); else fn(rec); };
  saveWatchers.add(w);
}
function savedChanged(rec, persist = false) {
  if (persist) savedPut(rec).catch(() => {});
  for (const w of [...saveWatchers]) {
    try { w(rec); } catch (err) { logError('saved', err.message); }
  }
  savedNav(false);
}

// ---------- Files (the origin private file system) ----------

// wapa-saved/<user>/<item>/: video, sub-<index>.vtt, poster.
async function savedFolder(rec, create = false) {
  const root = await navigator.storage.getDirectory();
  const top = await root.getDirectoryHandle(SAVE_DIR, { create });
  const mine = await top.getDirectoryHandle(rec.user, { create });
  return mine.getDirectoryHandle(rec.itemId, { create });
}
async function savedFileOf(rec, name) {
  return (await (await savedFolder(rec)).getFileHandle(name)).getFile();
}
async function savedRemoveFiles(rec) {
  try {
    const root = await navigator.storage.getDirectory();
    const mine = await (await root.getDirectoryHandle(SAVE_DIR)).getDirectoryHandle(rec.user);
    await mine.removeEntry(rec.itemId, { recursive: true });
  } catch {
    // already gone
  }
}

// Writes one file in place as it arrives: through the worker's sync access handle where the
// browser has one (Chrome, Edge, Firefox, Safari 16.4 and newer), otherwise with createWritable,
// which keeps what's written aside until it's closed. Either way: { size, write(bytes, at),
// truncate(n), flush(), close() }. The worker takes the bytes' buffer, so each write gets its own.
let saveWorker = null;      // the worker, or false where it can't be used
let saveWorkerSeq = 0;
const saveWorkerWait = new Map();
function saveWorkerStart() {
  if (saveWorker !== null) return saveWorker;
  try {
    saveWorker = new Worker(new URL('save-writer.js', ASSET_BASE));
    saveWorker.onmessage = ({ data }) => {
      const w = saveWorkerWait.get(data.id);
      if (!w) return;
      saveWorkerWait.delete(data.id);
      if (data.error) w.reject(Object.assign(new Error(data.error), { name: data.name || 'Error' }));
      else w.resolve(data);
    };
    saveWorker.onerror = e => {
      e.preventDefault?.();
      const err = Object.assign(new Error("The browser's file writer stopped."), { name: 'WriterGone' });
      for (const w of saveWorkerWait.values()) w.reject(err);
      saveWorkerWait.clear();
      saveWorker.terminate();
      saveWorker = false;
    };
  } catch {
    saveWorker = false;
  }
  return saveWorker;
}
function saveWorkerCall(msg, transfer = []) {
  return new Promise((resolve, reject) => {
    const id = ++saveWorkerSeq;
    saveWorkerWait.set(id, { resolve, reject });
    saveWorker.postMessage({ ...msg, id }, transfer);
  });
}
async function saveWriter(handle) {
  if (saveWorkerStart()) {
    try {
      const { hid, size } = await saveWorkerCall({ op: 'open', handle });
      return {
        size,
        write: async (bytes, at) => {
          const want = bytes.length;
          const { n } = await saveWorkerCall({ op: 'write', hid, at, bytes }, [bytes.buffer]);
          if (n !== want) throw new DOMException('Not all of it was written.', 'QuotaExceededError');
        },
        truncate: n => saveWorkerCall({ op: 'truncate', hid, size: n }),
        flush: () => saveWorkerCall({ op: 'flush', hid }),
        close: () => saveWorkerCall({ op: 'close', hid }),
      };
    } catch (err) {
      if (err.name !== 'NotSupportedError' && err.name !== 'WriterGone') throw err;
      if (err.name === 'NotSupportedError') saveWorker = false;
    }
  }
  if (!handle.createWritable) throw new Error("This browser can't save videos.");
  const size = (await handle.getFile()).size;
  const w = await handle.createWritable({ keepExistingData: true });
  return {
    size,
    write: (bytes, at) => w.write({ type: 'write', position: at, data: bytes }),
    truncate: n => w.truncate(n),
    flush: async () => {},
    close: () => w.close(),
  };
}
async function saveSmallFile(dir, name, blob) {
  const w = await saveWriter(await dir.getFileHandle(name, { create: true }));
  try {
    await w.truncate(0);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.length) await w.write(bytes, 0);
    await w.flush();
  } finally {
    await w.close();
  }
}

// Free room for this site, as the browser counts it. 0 when it won't say.
async function saveFree() {
  try {
    const { quota = 0, usage = 0 } = await navigator.storage.estimate();
    return Math.max(0, quota - usage);
  } catch {
    return 0;
  }
}

// ---------- The line of saves ----------

let saveJob = null;         // the title being saved: { key, ctl, why, done }
let savePumping = false;

// Starts the next waiting save of the signed-in account, unless one is running.
async function savePump() {
  if (saveJob || savePumping || !session || !savedSupported()) return;
  savePumping = true;
  try {
    const next = (await savedMine()).filter(r => r.state === 'queued').sort((a, b) => a.queuedAt - b.queuedAt)[0];
    if (!next) return;
    const job = { key: next.key, ctl: new AbortController(), why: '' };
    saveJob = job;
    job.done = saveRun(next, job).finally(() => {
      if (saveJob === job) saveJob = null;
      savePump();
    });
  } finally {
    savePumping = false;
  }
}

async function saveRun(rec, job) {
  const { signal } = job.ctl;
  rec.state = 'saving';
  rec.error = '';
  savedChanged(rec, true);
  try {
    if (!rec.videoDone) {
      // An original carries on with the same plan; anything else asks Jellyfin afresh.
      if (!rec.plan?.direct || !rec.bytes) rec.plan = await savePlan(rec, signal);
      await saveVideo(rec, job);
      rec.videoDone = true;
    }
    await saveExtras(rec, signal);
    Object.assign(rec, { state: 'done', doneAt: Date.now(), bytes: rec.size, total: rec.size, auto: false });
  } catch (err) {
    if (job.why === 'delete') return;       // savedDelete takes it from here
    if (job.why === 'pause') {
      rec.state = 'paused';
    } else if (job.why === 'signout') {
      rec.state = 'queued';
    } else if (saveUnreachable(err)) {
      Object.assign(rec, { state: 'paused', auto: true, error: "Can't reach the server. It carries on when the connection is back." });
    } else {
      rec.state = 'failed';
      rec.error = err.name === 'QuotaExceededError' ? 'This device is out of room for saved videos.' : err.message || String(err);
      logError('saved', rec.error, saveTitle(rec));
    }
  }
  savedChanged(rec, true);
}

// Jellyfin's view of the title now: its versions, whether this browser plays the file as it is,
// the file's size, and a play session for a transcode.
async function savePlan(rec, signal) {
  const info = await api(`/Items/${rec.itemId}/PlaybackInfo`, {
    method: 'POST',
    signal,
    body: {
      UserId: rec.user,
      DeviceProfile: deviceProfile(detectSupport()),
      MaxStreamingBitrate: MAX_BPS,
      MediaSourceId: rec.want.version || undefined,
      AutoOpenLiveStream: false,
    },
  });
  const source = pickSource(info.MediaSources || [], rec.want.version);
  if (!source) throw new Error('Jellyfin has no file for this title.');
  const plan = savePlanFor(rec.want, source);
  plan.playSessionId = info.PlaySessionId || uuid();
  plan.expected = plan.direct ? source.Size || saveBytes(sourceInfo(source).bitrate, rec.runtime)
    : saveBytes(plan.level.bps + SAVE_AUDIO_BPS, rec.runtime);
  return plan;
}

// The video, written as it arrives. An original carries on from the bytes already here (Range,
// with If-Range so a changed file starts over); a transcode starts from the beginning each time.
async function saveVideo(rec, job) {
  const { signal } = job.ctl;
  const plan = rec.plan;
  const dir = await savedFolder(rec, true);
  const w = await saveWriter(await dir.getFileHandle('video', { create: true }));
  let written = w.size;
  let parts = [];
  let partLen = 0;
  const head = plan.direct ? null : new Uint8Array(SAVE_HEAD);
  let headLen = 0;
  const writeParts = async () => {
    if (!partLen) return;
    const bytes = new Uint8Array(partLen);
    let o = 0;
    for (const p of parts) { bytes.set(p, o); o += p.length; }
    parts = [];
    partLen = 0;
    // Counted first: the worker takes the bytes' buffer, which leaves bytes empty here.
    const n = bytes.length;
    await w.write(bytes, written);
    written += n;
  };
  try {
    if ((!plan.direct && written) || (rec.total && written > rec.total)) { await w.truncate(0); written = 0; }
    if (plan.direct && rec.total && written === rec.total) { rec.size = written; return; }
    const headers = { Authorization: authHeader(session.token) };
    if (written) {
      headers.Range = `bytes=${written}-`;
      if (rec.etag || rec.modified) headers['If-Range'] = rec.etag || rec.modified;
    }
    const url = plan.direct ? saveFileUrl(plan.sourceId) : saveStreamUrl({
      itemId: rec.itemId, sourceId: plan.sourceId, playSessionId: plan.playSessionId, deviceId: DEVICE_ID,
      height: plan.level.height, bps: plan.level.bps, audio: plan.audio, burnSub: plan.burn,
    });
    const res = await fetch(url, { headers, signal });
    if (res.status === 416) {
      await w.truncate(0);
      written = 0;
      rec.etag = rec.modified = '';
      rec.total = 0;
      throw new Error('The file on the server changed. Try again to save it from the start.');
    }
    if (res.status === 401) throw new Error('Sign in again to save this.');
    if (res.status === 403) throw new Error("This account isn't allowed to download from the server.");
    if (!res.ok) throw new Error(`Server returned ${res.status}`);
    const range = saveRange(res.status, res.headers.get('Content-Range'), res.headers.get('Content-Length'));
    if (!range || (range.start && range.start !== written)) throw new Error("The server's answer doesn't fit what's already saved.");
    if (range.start !== written) { await w.truncate(0); written = 0; }   // the whole file again
    rec.etag = res.headers.get('ETag') || '';
    rec.modified = res.headers.get('Last-Modified') || '';
    rec.total = range.total || 0;
    rec.bytes = written;
    savedChanged(rec, true);

    const reader = res.body.getReader();
    const stop = () => reader.cancel().catch(() => {});
    signal.addEventListener('abort', stop, { once: true });
    let shown = 0;
    let kept = Date.now();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (signal.aborted) throw new DOMException('Stopped', 'AbortError');
        if (done) break;
        if (!session || session.userId !== rec.user) {   // signed out, or someone else signed in
          job.why = 'signout';
          job.ctl.abort();
          throw new DOMException('Signed out', 'AbortError');
        }
        if (head && headLen < head.length) {
          const n = Math.min(value.length, head.length - headLen);
          head.set(value.subarray(0, n), headLen);
          headLen += n;
        }
        parts.push(value);
        partLen += value.length;
        rec.bytes = written + partLen;
        if (partLen >= SAVE_BATCH) await writeParts();
        const now = Date.now();
        if (now - shown > 250) {
          shown = now;
          const persist = now - kept > 2000;
          if (persist) kept = now;
          savedChanged(rec, persist);
        }
      }
    } finally {
      signal.removeEventListener('abort', stop);
    }
    await writeParts();
    if (rec.total && written !== rec.total) throw new TypeError('network error: the file ended early');
    if (head && headLen) {
      const start = head.slice(0, headLen);
      if (mp4Lengths(start, rec.runtime)) await w.write(start, 0);
    }
    await w.flush();
    rec.size = written;
  } finally {
    // What arrived before a pause or a lost connection is kept, for an original to carry on from.
    await writeParts().catch(() => {});
    await w.flush().catch(() => {});
    await w.close().catch(() => {});
    rec.bytes = written;
  }
}

// Text subtitles as WebVTT, and the poster (the episode's own picture, else the show's).
async function saveExtras(rec, signal) {
  const dir = await savedFolder(rec, true);
  const headers = { Authorization: authHeader(session.token) };
  const get = async url => {
    try {
      const res = await fetch(url, { headers, signal });
      return res.ok ? res : null;
    } catch (err) {
      if (signal.aborted || saveUnreachable(err)) throw err;
      return null;
    }
  };
  const subs = [];
  for (const s of rec.plan.subs || []) {
    const res = await get(`${API}/Videos/${rec.itemId}/${rec.plan.sourceId}/Subtitles/${s.index}/Stream.vtt`);
    const text = res ? await res.text() : '';
    if (!/^﻿?WEBVTT/.test(text)) continue;
    await saveSmallFile(dir, s.file, new Blob([text], { type: 'text/vtt' }));
    subs.push(s);
  }
  rec.subs = subs;
  for (const id of [rec.itemId, rec.seriesId].filter(Boolean)) {
    const res = await get(`${API}/Items/${id}/Images/Primary?${qs({ maxHeight: 360, quality: 85 })}`);
    const blob = res ? await res.blob() : null;
    if (!blob?.size) continue;
    await saveSmallFile(dir, 'poster', blob);
    rec.poster = blob.type || 'image/jpeg';
    break;
  }
}

// Puts titles in line. A title already saved or on its way stays as it is; a failed one starts over.
async function savedQueue(items, want) {
  const map = await savedLoad();
  let added = 0;
  for (const [n, item] of items.entries()) {
    const key = `${session.userId}:${item.Id}`;
    const old = map.get(key);
    if (old && old.state !== 'failed') continue;
    if (old) await savedRemoveFiles(old);
    const rec = saveRecord(session.userId, item, want);
    rec.queuedAt += n;       // a season keeps its order
    await savedPut(rec);
    savedChanged(rec);
    added++;
  }
  // Asks the browser to keep this storage when space runs low (some browsers ask the person).
  navigator.storage.persist?.().catch(() => {});
  savePump();
  return added;
}

function savedPause(key) {
  if (saveJob?.key === key) {
    saveJob.why = 'pause';
    saveJob.ctl.abort();
    return;
  }
  savedLoad().then(map => {
    const rec = map.get(key);
    if (rec?.state !== 'queued') return;
    Object.assign(rec, { state: 'paused', auto: false });
    savedChanged(rec, true);
  });
}

async function savedResume(key) {
  const rec = (await savedLoad()).get(key);
  if (!rec || rec.state === 'done' || rec.state === 'saving') return;
  Object.assign(rec, { state: 'queued', auto: false, error: '' });
  savedChanged(rec, true);
  savePump();
}

// Removes a title, its files and its record, stopping its save first.
async function savedDelete(key) {
  const map = await savedLoad();
  const rec = map.get(key);
  if (!rec) return;
  if (saveJob?.key === key) {
    const job = saveJob;
    job.why = 'delete';
    job.ctl.abort();
    await job.done.catch(() => {});
  }
  await savedRemoveFiles(rec);
  map.delete(key);
  await saveStore('readwrite', s => s.delete(key)).catch(() => {});
  savedChanged({ key, user: rec.user, itemId: rec.itemId, state: 'gone' });
}

// ---------- Jellyfin's permission ----------

// Jellyfin's "Allow media downloading" for the signed-in account (Policy.EnableContentDownloading),
// asked once per sign-in. Saving is hidden without it; its download address refuses too.
let saveAllowedFor = null;   // { user, ok: Promise<boolean> }
function savedAllowed() {
  const user = session?.userId;
  if (!user) return Promise.resolve(false);
  if (saveAllowedFor?.user !== user) {
    const ok = api('/Users/Me', { track: false })
      .then(me => me?.Policy?.EnableContentDownloading !== false)
      .catch(() => { if (saveAllowedFor?.user === user) saveAllowedFor = null; return false; });
    saveAllowedFor = { user, ok };
  }
  return saveAllowedFor.ok;
}

// ---------- On title pages ----------

// "Save to this device" on a movie's or an episode's page, which then shows how the save is going.
// Hidden in TV mode, where this browser isn't the one that travels.
async function savedTitleButton(view, item) {
  if ((item.Type !== 'Movie' && item.Type !== 'Episode') || !savedSupported() || tvOn()) return;
  const [rec, allowed] = await Promise.all([savedGet(item.Id), savedAllowed()]);
  if (!allowed && !rec) return;
  const actions = view.querySelector('.hero-actions');
  if (!actions || !location.hash.includes(item.Id) || actions.querySelector('[data-save-title]')) return;
  actions.insertAdjacentHTML('beforeend', '<button class="btn btn-tonal state" type="button" data-save-title></button>');
  const b = actions.querySelector('[data-save-title]');
  const key = `${session.userId}:${item.Id}`;
  let state = rec?.state || '';
  const LOOK = {
    '': ['download', () => 'Save to this device'],
    queued: ['download', () => 'Waiting to save'],
    saving: ['download', r => `Saving · ${savePct(r)}%`],
    paused: ['pause', () => 'Saving paused'],
    failed: ['download', () => "Couldn't save · Try again"],
    done: ['check', () => 'Saved on this device'],
  };
  const draw = r => {
    if (r) state = r.state === 'gone' ? '' : r.state;
    const [icon, text] = LOOK[state] || LOOK[''];
    b.innerHTML = `<span class="material-symbols-sharp" aria-hidden="true">${icon}</span>${esc(text(r || rec || {}))}`;
    b.dataset.state = state || 'none';
  };
  draw(rec);
  savedWatch(b, r => { if (r.key === key) draw(r); });
  b.onclick = async () => {
    if (state && state !== 'failed') { location.hash = '#/saved'; return; }
    if (!(await savedAllowed())) { snackbar("This account isn't allowed to download from the server."); return; }
    try {
      await saveItemDialog(item);
    } catch (err) {
      if (err.name !== 'AbortError') snackbar(err.message);
    }
  };
}

// Above a season's episodes: "Save season", a line saying how many are here, and a mark on each
// saved episode's picture. Runs again each time a season's list is shown.
async function savedSeasonTools(view, seriesId, seasonId, episodes) {
  if (!episodes?.length || !savedSupported() || tvOn()) return;
  const allowed = await savedAllowed();
  const list = view.querySelector('#list');
  const first = list?.querySelector('a.list-item[href^="#/play/"]');
  if (!list || !location.hash.includes(seriesId) || first?.getAttribute('href') !== `#/play/${episodes[0].Id}`) return;
  let bar = view.querySelector('.saved-season');
  if (!bar) {
    list.insertAdjacentHTML('beforebegin', '<div class="saved-season"></div>');
    bar = view.querySelector('.saved-season');
  }
  bar.innerHTML = `
    ${allowed ? `<button class="btn btn-tonal state" type="button" data-save-season>
      <span class="material-symbols-sharp" aria-hidden="true">download</span>Save season</button>` : ''}
    <span class="support saved-season-note"></span>`;
  const ids = new Set(episodes.map(e => e.Id));
  const mark = async () => {
    const mine = (await savedMine()).filter(r => ids.has(r.itemId));
    const done = mine.filter(r => r.state === 'done').length;
    const going = mine.length - done;
    bar.querySelector('.saved-season-note').textContent = [
      done && `${done} of ${episodes.length} saved on this device`,
      going && `${going} on the way`,
    ].filter(Boolean).join(' · ');
    for (const a of list.querySelectorAll('a.list-item[href^="#/play/"]')) {
      const r = mine.find(x => `#/play/${x.itemId}` === a.getAttribute('href'));
      const thumb = a.querySelector('.list-thumb');
      let m = thumb?.querySelector('.saved-mark');
      if (!r) { m?.remove(); continue; }
      if (!m && thumb) {
        thumb.insertAdjacentHTML('beforeend', '<span class="saved-mark"><span class="material-symbols-sharp" aria-hidden="true"></span><span class="sr"></span></span>');
        m = thumb.querySelector('.saved-mark');
      }
      if (!m) continue;
      m.dataset.state = r.state === 'done' ? 'done' : 'going';
      m.firstElementChild.textContent = r.state === 'done' ? 'check' : 'download';
      m.lastElementChild.textContent = r.state === 'done' ? 'Saved on this device' : 'Saving to this device';
    }
  };
  await mark();
  savedWatch(bar, r => { if (r.state !== 'saving' || !list.querySelector('.saved-mark')) mark(); });
  bar.querySelector('[data-save-season]')?.addEventListener('click', () => {
    saveSeasonDialog(seriesId, seasonId, episodes).catch(err => { if (err.name !== 'AbortError') snackbar(err.message); });
  });
}

// ---------- The dialogs ----------

let saveDlg = null;
function saveDialogOpen(html) {
  if (!saveDlg) {
    saveDlg = document.createElement('dialog');
    saveDlg.className = 'request-dialog save-dialog';
    saveDlg.addEventListener('click', e => { if (e.target === saveDlg) saveDlg.close(); });
    document.body.append(saveDlg);
  }
  saveDlg.innerHTML = html;
  if (!saveDlg.open) saveDlg.showModal();
  return saveDlg.querySelector('form');
}
const SAVE_HEAD_HTML = '<div class="login-head" aria-hidden="true"><span>Save terminal</span><span>This device</span></div>';
const SAVE_ACTIONS_HTML = `
  <p class="error-text" role="alert"></p>
  <div class="actions">
    <button class="btn btn-filled state" type="submit" value="save">Save</button>
    <button class="btn btn-tonal state" value="close">Close</button>
  </div>`;

// One movie or episode: the version, the quality with the size of each, the audio and the
// subtitle to show. The tracks start as the player would pick them.
async function saveItemDialog(item) {
  busy(true);
  let info;
  let free;
  try {
    [info, free] = await Promise.all([
      api(`/Items/${item.Id}/PlaybackInfo`, {
        method: 'POST',
        track: false,
        body: { UserId: session.userId, DeviceProfile: deviceProfile(detectSupport()), MaxStreamingBitrate: MAX_BPS, AutoOpenLiveStream: false },
      }),
      saveFree(),
    ]);
  } finally {
    busy(false);
  }
  const sources = info?.MediaSources || [];
  if (!sources.length) throw new Error('Jellyfin has no file for this title.');
  const runtime = (item.RunTimeTicks || 0) / TICKS;
  const memory = key => (item.SeriesId && seriesMemory()[item.SeriesId]?.[key]) ?? prefs()[key === 'audio' ? 'audioLang' : 'subLang'];
  const pick = { source: sources[0], quality: '', audio: null, sub: null };
  let choices = [];
  const setSource = s => {
    const streams = s.MediaStreams || [];
    Object.assign(pick, { source: s, quality: '', audio: chooseAudio(streams, memory('audio'), null), sub: chooseSubtitle(streams, memory('sub')) });
  };
  const form = saveDialogOpen('<form method="dialog" class="request-panel save-panel"></form>');
  const notes = () => {
    const streams = pick.source.MediaStreams || [];
    const texts = Math.min(SAVE_MAX_SUBS, streams.filter(s => s.Type === 'Subtitle' && s.IsTextSubtitleStream).length);
    const chosen = choices.find(c => c.id === pick.quality);
    form.querySelector('.save-notes').innerHTML = [
      texts && (texts === 1 ? 'The text subtitle is saved too, to turn on or off while watching.'
        : `All ${texts} text subtitles are saved too, to turn on or off while watching.`),
      choices.some(c => c.off) && "The original file plays with its own default audio and can't carry a picture subtitle: a smaller copy can.",
      free && `Free on this device: ${bytes(free)}.${chosen?.size > free ? ' This may not fit.' : ''}`,
    ].filter(Boolean).map(t => `<p class="body-medium muted save-note">${esc(t)}</p>`).join('');
  };
  const draw = () => {
    const s = pick.source;
    const streams = s.MediaStreams || [];
    const audios = streams.filter(x => x.Type === 'Audio');
    const subs = streams.filter(x => x.Type === 'Subtitle');
    const subStream = subs.find(x => x.Index === pick.sub);
    const burn = !!subStream && !subStream.IsTextSubtitleStream;
    const ownAudio = pick.audio == null || pick.audio === (s.DefaultAudioStreamIndex ?? pick.audio);
    choices = saveChoices(s, runtime).map(c => ({ ...c, off: c.direct && (burn || !ownAudio) }));
    if (!choices.some(c => c.id === pick.quality && !c.off)) pick.quality = saveDefault(choices.filter(c => !c.off), store.get('saveQuality'));
    const name = item.Type === 'Episode' ? `${item.SeriesName} · ${epCode(item)}` : item.Name;
    const meta = [item.Type === 'Episode' ? item.Name : item.ProductionYear, minutesOf(item.RunTimeTicks) && `${minutesOf(item.RunTimeTicks)} min`];
    form.innerHTML = `
      ${SAVE_HEAD_HTML}
      <div class="request-text">
        <h2 class="headline-small">${esc(name)}</h2>
        <p class="support">${esc(meta.filter(Boolean).join(' · '))}</p>
      </div>
      ${sources.length > 1 ? `<label class="field"><span>Version</span><select class="pick" name="version">
        ${sources.map(x => `<option value="${esc(x.Id)}" ${x === s ? 'selected' : ''}>${esc(x.Name || x.Id)}</option>`).join('')}</select></label>` : ''}
      <fieldset class="seasons save-quality">
        <legend>Quality</legend>
        ${choices.map(c => `
          <label class="season ${c.off ? 'taken' : ''}">
            <input type="radio" name="quality" value="${c.id}" ${c.id === pick.quality ? 'checked' : ''} ${c.off ? 'disabled' : ''}>
            <span>${esc(c.name)}</span>
            <span class="support">${esc(saveSizeText(c))}</span>
          </label>`).join('')}
      </fieldset>
      ${audios.length > 1 ? `<label class="field"><span>Audio</span><select class="pick" name="audio">
        ${audios.map(x => `<option value="${x.Index}" ${x.Index === pick.audio ? 'selected' : ''}>${esc(trackName(x))}</option>`).join('')}</select></label>` : ''}
      ${subs.length ? `<label class="field"><span>Subtitles</span><select class="pick" name="sub">
        <option value="">Off</option>
        ${subs.map(x => `<option value="${x.Index}" ${x.Index === pick.sub ? 'selected' : ''}>${esc(trackName(x))}${x.IsTextSubtitleStream ? '' : ' · burned in'}</option>`).join('')}</select></label>` : ''}
      <div class="save-notes"></div>
      ${SAVE_ACTIONS_HTML}`;
    notes();
  };
  setSource(pick.source);
  draw();
  form.onchange = e => {
    const t = e.target;
    if (t.name === 'quality') { pick.quality = t.value; notes(); return; }
    if (t.name === 'version') setSource(sources.find(x => x.Id === t.value) || sources[0]);
    else if (t.name === 'audio') pick.audio = +t.value;
    else if (t.name === 'sub') pick.sub = t.value === '' ? null : +t.value;
    draw();
  };
  return new Promise(resolve => {
    form.onsubmit = async e => {
      if (e.submitter?.value !== 'save') return;
      e.preventDefault();
      if (!pick.quality) { form.querySelector('.error-text').textContent = 'Pick a quality.'; return; }
      store.set('saveQuality', pick.quality);
      try {
        await savedQueue([item], { quality: pick.quality, version: pick.source.Id, audio: pick.audio, sub: pick.sub });
      } catch (err) {
        form.querySelector('.error-text').textContent = err.message;
        return;
      }
      saveDlg.close();
      snackbar('Saving to this device. Follow it on the Saved page.');
      resolve(true);
    };
    saveDlg.onclose = () => resolve(false);
  });
}

// A season: which episodes (the ones not saved yet start ticked) and one quality for all, saved
// one after another. Each episode's audio and subtitle are the show's remembered languages.
async function saveSeasonDialog(seriesId, seasonId, shown) {
  busy(true);
  let eps;
  let free;
  try {
    [eps, free] = await Promise.all([
      api(`/Shows/${seriesId}/Episodes?${qs({ seasonId, UserId: session.userId, Fields: 'MediaSources' })}`, { track: false })
        .then(r => r?.Items || []),
      saveFree(),
    ]);
  } finally {
    busy(false);
  }
  if (!eps.length) eps = shown;
  const map = await savedLoad();
  const have = e => map.get(`${session.userId}:${e.Id}`);
  const levels = [{ id: 'original', name: 'Original where it plays here, else 720p' }, ...SAVE_LEVELS];
  const last = store.get('saveSeasonQuality');
  const quality = levels.some(l => l.id === last) ? last : SAVE_FALLBACK;
  const season = eps[0]?.SeasonName || `Season ${eps[0]?.ParentIndexNumber ?? ''}`;
  const form = saveDialogOpen(`
    <form method="dialog" class="request-panel save-panel">
      ${SAVE_HEAD_HTML}
      <div class="request-text">
        <h2 class="headline-small">${esc(eps[0]?.SeriesName || '')}</h2>
        <p class="support">${esc(season)} · saved one after another</p>
      </div>
      <fieldset class="seasons save-eps">
        <legend>Episodes</legend>
        ${eps.map(e => {
          const r = have(e);
          const taken = r && r.state !== 'failed';
          const note = taken ? (r.state === 'done' ? 'Saved' : 'On the way') : minutesOf(e.RunTimeTicks) ? `${minutesOf(e.RunTimeTicks)} min` : '';
          return `
            <label class="season ${taken ? 'taken' : ''}">
              <input type="checkbox" value="${esc(e.Id)}" ${taken ? 'disabled' : 'checked'}>
              <span>${esc(`${e.IndexNumber ?? '?'}. ${e.Name}`)}</span>
              <span class="support">${esc(note)}</span>
            </label>`;
        }).join('')}
      </fieldset>
      <fieldset class="seasons save-quality">
        <legend>Quality</legend>
        ${levels.map(l => `
          <label class="season">
            <input type="radio" name="quality" value="${l.id}" ${l.id === quality ? 'checked' : ''}>
            <span>${esc(l.name)}</span>
            <span class="support" data-size="${l.id}"></span>
          </label>`).join('')}
      </fieldset>
      <p class="body-medium muted save-note">Audio and subtitles: the languages last picked for this show, or the ones in Settings. Text subtitles are saved too.</p>
      <p class="body-medium muted save-note" data-free></p>
      ${SAVE_ACTIONS_HTML}
    </form>`);
  const picked = () => [...form.querySelectorAll('.save-eps input:checked')].map(i => eps.find(e => e.Id === i.value)).filter(Boolean);
  const sizes = () => {
    const list = picked();
    for (const l of levels) {
      const { total, known } = saveSeasonSize(list, l.id);
      form.querySelector(`[data-size="${l.id}"]`).textContent = !list.length ? '' : !total ? 'size not known' : `${known ? 'about' : 'at least'} ${bytes(total)}`;
    }
    const need = saveSeasonSize(list, form.querySelector('[name="quality"]:checked')?.value).total;
    form.querySelector('[data-free]').textContent = free ? `Free on this device: ${bytes(free)}.${need > free ? ' This may not fit.' : ''}` : '';
  };
  sizes();
  form.onchange = sizes;
  return new Promise(resolve => {
    form.onsubmit = async e => {
      if (e.submitter?.value !== 'save') return;
      e.preventDefault();
      const list = picked();
      if (!list.length) { form.querySelector('.error-text').textContent = 'Pick at least one episode.'; return; }
      const q = form.querySelector('[name="quality"]:checked')?.value || SAVE_FALLBACK;
      store.set('saveSeasonQuality', q);
      const mem = seriesMemory()[seriesId] || {};
      const p = prefs();
      let n;
      try {
        n = await savedQueue(list, { quality: q, audioLang: mem.audio ?? p.audioLang, subLang: mem.sub ?? p.subLang });
      } catch (err) {
        form.querySelector('.error-text').textContent = err.message;
        return;
      }
      saveDlg.close();
      snackbar(n === 1 ? 'Saving 1 episode to this device.' : `Saving ${n} episodes to this device, one after another.`);
      resolve(true);
    };
    saveDlg.onclose = () => resolve(false);
  });
}

// ---------- The Saved page ----------

const saveConfirm = (title, text, button) => sysConfirm(`
  <form method="dialog" class="request-panel sys-confirm">
    <div class="login-head" aria-hidden="true"><span>Save terminal</span><span>Confirm</span></div>
    <h2 class="headline-small">${esc(title)}</h2>
    <p class="body-medium">${esc(text)}</p>
    <div class="actions">
      <button class="btn btn-filled state" type="submit" value="yes">${esc(button)}</button>
      <button class="btn btn-tonal state" value="no">Cancel</button>
    </div>
  </form>`);

// What's on this device and what's on its way. Needs no server: everything here comes from this
// browser's own storage, so it's where the app opens when the server can't be reached.
async function savedPage(view) {
  const head = '<p class="kicker">// Field storage · This device</p><h1 class="headline-large">Saved</h1>';
  if (!savedSupported()) {
    view.innerHTML = `<div class="enter">${head}${emptyState('handheld', "This browser can't keep videos",
      'Saving to this device needs wapa-box on HTTPS and a current browser: Chrome, Edge, Firefox, or Safari.')}</div>`;
    return;
  }
  view.innerHTML = `
    <div class="enter saved-page">
      ${head}
      <p class="body-medium saved-status" id="saved-status"></p>
      <section class="section" id="saved-going" hidden>
        ${heading('Saving', 'download', 'Übertragung')}
        <div class="dl-list" id="saved-going-list"></div>
      </section>
      <section class="section">
        ${heading('On this device', 'handheld', 'Gespeichert')}
        <div class="list saved-list" id="saved-list"></div>
        <div class="actions" id="saved-actions" hidden>
          <button class="btn btn-tonal state" type="button" data-del-all>
            <span class="material-symbols-sharp" aria-hidden="true">delete_sweep</span>Delete all</button>
        </div>
      </section>
    </div>`;
  const root = view.querySelector('.saved-page');
  const posters = new Map();   // key -> the poster's blob: address
  const shownStates = new Map();
  const STATES = { saving: ['down', 'Saving'], queued: ['paused', 'Waiting'], paused: ['paused', 'Paused'], failed: ['error', 'Failed'] };

  const posterOf = async rec => {
    if (!rec.poster) return '';
    if (!posters.has(rec.key)) {
      try {
        const f = await savedFileOf(rec, 'poster');
        posters.set(rec.key, URL.createObjectURL(f.slice(0, f.size, rec.poster)));
      } catch {
        posters.set(rec.key, '');
      }
    }
    return posters.get(rec.key);
  };

  const status = async () => {
    const mine = await savedMine();
    const used = mine.reduce((n, r) => n + ((r.state === 'done' ? r.size : r.bytes) || 0), 0);
    const [free, kept] = await Promise.all([saveFree(), navigator.storage.persisted?.().catch(() => false)]);
    root.querySelector('#saved-status').textContent = [
      navigator.onLine === false && 'No connection: what is saved here still plays',
      `Saved here: ${bytes(used)}`,
      free && `free: ${bytes(free)}`,
      kept ? 'kept until you delete it' : 'the browser may clear it if the device runs out of room',
    ].filter(Boolean).join(' · ');
  };

  const updateGoing = (el, rec) => {
    const [state, label] = STATES[rec.state] || STATES.queued;
    const pct = savePct(rec);
    const of = rec.total || rec.plan?.expected || 0;
    el.dataset.state = state;
    el.querySelector('.dl-state').textContent = label;
    el.querySelector('.dl-name').textContent = saveTitle(rec);
    el.querySelector('.dl-name').title = saveTitle(rec);
    el.querySelector('.dl-pct').textContent = rec.total || !of ? `${pct}%` : `~${pct}%`;
    el.querySelector('.dl-fill').style.width = `${pct}%`;
    el.querySelector('.dl-meta').textContent = [
      rec.bytes || of ? `${bytes(rec.bytes)} of ${rec.total ? bytes(rec.total) : of ? `about ${bytes(of)}` : '?'}` : '',
      saveQualityName(rec),
      rec.error,
    ].filter(Boolean).join(' · ');
    const going = rec.state === 'saving' || rec.state === 'queued';
    const toggle = el.querySelector('[data-act="toggle"]');
    toggle.firstElementChild.textContent = going ? 'pause' : 'play_arrow';
    toggle.setAttribute('aria-label', `${going ? 'Pause' : 'Resume'} ${saveTitle(rec)}`);
    toggle.title = going ? 'Pause' : 'Resume';
    el.querySelector('[data-act="cancel"]').setAttribute('aria-label', `Cancel ${saveTitle(rec)}`);
  };
  const goingRow = rec => {
    const el = document.createElement('div');
    el.className = 'dl-row saved-going';
    el.dataset.key = rec.key;
    el.innerHTML = `
      <div class="dl-head"><span class="dl-state"></span><span class="dl-name"></span><span class="dl-pct"></span></div>
      <div class="dl-track"><div class="dl-fill"></div></div>
      <div class="dl-foot">
        <span class="dl-meta"></span>
        <span class="dl-acts">
          <button class="icon-btn state" type="button" data-act="toggle"><span class="material-symbols-sharp" aria-hidden="true"></span></button>
          <button class="icon-btn state" type="button" data-act="cancel" title="Cancel"><span class="material-symbols-sharp" aria-hidden="true">close</span></button>
        </span>
      </div>`;
    updateGoing(el, rec);
    return el;
  };
  const doneRow = (rec, poster) => {
    const pct = rec.runtime ? Math.round((rec.pos / rec.runtime) * 100) : 0;
    const meta = [rec.type === 'Episode' ? '' : rec.year, rec.runtime && `${Math.round(rec.runtime / 60)} min`, bytes(rec.size), saveQualityName(rec)];
    return `
      <div class="saved-item" data-key="${esc(rec.key)}">
        <a class="list-item state" href="#/play/${esc(rec.itemId)}">
          <div class="list-thumb saved-thumb" data-type="${esc(rec.type)}" ${poster ? `style="background-image:url('${poster}')"` : ''}>
            ${pct > 0 && !rec.played ? progressBar(pct) : ''}
            ${rec.played ? '<span class="badge"><span class="material-symbols-sharp" aria-hidden="true">check</span><span class="sr">Watched</span></span>' : ''}
          </div>
          <div class="list-text">
            <div class="title">${rec.type === 'Episode' ? `<span class="ep-num">${esc(saveCode(rec))}</span>${esc(rec.series)} · ` : ''}${esc(rec.name)}</div>
            <div class="meta">${esc(meta.filter(Boolean).join(' · '))}</div>
            ${rec.pending ? '<div class="support">Where you stopped goes to the server once it can be reached.</div>' : ''}
          </div>
        </a>
        <button class="icon-btn state" type="button" data-del="${esc(rec.key)}" title="Delete" aria-label="Delete ${esc(saveTitle(rec))}">
          <span class="material-symbols-sharp" aria-hidden="true">delete</span>
        </button>
      </div>`;
  };

  const draw = async () => {
    const mine = await savedMine();
    if (!root.isConnected) return;
    const going = mine.filter(r => r.state !== 'done').sort((a, b) => a.queuedAt - b.queuedAt);
    const done = mine.filter(r => r.state === 'done').sort(saveOrder);
    shownStates.clear();
    for (const r of mine) shownStates.set(r.key, r.state);
    root.querySelector('#saved-going').hidden = !going.length;
    root.querySelector('#saved-going-list').replaceChildren(...going.map(goingRow));
    const rows = await Promise.all(done.map(async r => doneRow(r, await posterOf(r))));
    if (!root.isConnected) return;
    root.querySelector('#saved-list').innerHTML = rows.length ? rows.join('')
      : emptyState('handheld', 'Nothing saved yet', 'On a movie or an episode, "Save to this device" keeps a copy here to watch with no connection. Above a show\'s episodes, "Save season" saves them one after another.');
    root.querySelector('#saved-actions').hidden = !done.length && !going.length;
    status();
  };
  let drawing = draw();
  await drawing;
  const redraw = () => { drawing = drawing.then(draw, draw); };
  savedWatch(root, rec => {
    const row = root.querySelector(`.saved-going[data-key="${CSS.escape(rec.key)}"]`);
    // A save on its way is updated in place, pausing included: drawing the list again would replace
    // its buttons under a finger (or a click) part way through.
    if (row && rec.state in STATES) { updateGoing(row, rec); shownStates.set(rec.key, rec.state); }
    else redraw();
  });

  root.addEventListener('click', async e => {
    const act = e.target.closest('[data-act]');
    const del = e.target.closest('[data-del]');
    const map = await savedLoad();
    if (act) {
      const rec = map.get(act.closest('[data-key]').dataset.key);
      if (!rec) return;
      if (act.dataset.act === 'toggle') {
        if (rec.state === 'saving' || rec.state === 'queued') savedPause(rec.key);
        else savedResume(rec.key);
      } else if (await saveConfirm(`Cancel ${saveTitle(rec)}?`, 'What has arrived so far is deleted from this device.', 'Cancel saving')) {
        await savedDelete(rec.key);
      }
    } else if (del) {
      const rec = map.get(del.dataset.del);
      if (rec && await saveConfirm(`Delete ${saveTitle(rec)}?`, `This frees ${bytes(rec.size)} on this device. It stays on the server, to save again any time.`, 'Delete')) {
        await savedDelete(rec.key);
        snackbar('Deleted from this device.');
      }
    } else if (e.target.closest('[data-del-all]')) {
      const mine = await savedMine();
      const size = mine.reduce((n, r) => n + ((r.state === 'done' ? r.size : r.bytes) || 0), 0);
      if (await saveConfirm('Delete everything saved here?', `${mine.length === 1 ? '1 title' : `${mine.length} titles`} (${bytes(size)}), and the saves on their way, are deleted from this device. They stay on the server.`, 'Delete all')) {
        for (const r of mine) await savedDelete(r.key);
        snackbar('Everything saved here is deleted.');
      }
    }
  });
  addEventListener('online', status);
  addEventListener('offline', status);
  cleanup = () => {
    removeEventListener('online', status);
    removeEventListener('offline', status);
    for (const u of posters.values()) if (u) URL.revokeObjectURL(u);
  };
}

// The menu's Saved entry: there once something is saved here or on its way. kick also starts
// waiting saves, tries again those that stopped for want of a server (at most once a minute),
// and sends where saved titles stopped.
let saveRetryAt = 0;
async function savedNav(kick = true) {
  const on = !!session && savedSupported() && !tvOn();
  const mine = on ? await savedMine() : [];
  const a = document.querySelector('[data-nav="saved"]');
  if (a) a.hidden = !on || (!mine.length && !location.hash.startsWith('#/saved'));
  if (!on || !kick) return;
  if (navigator.onLine !== false && Date.now() - saveRetryAt > 60e3) {
    saveRetryAt = Date.now();
    for (const r of mine) {
      if (r.state === 'paused' && r.auto) {
        r.state = 'queued';
        savedChanged(r, true);
      }
    }
  }
  savePump();
  savedSync();
}

// ---------- Playing a saved copy ----------

// The player's first question (player.js): is there a finished copy of this title here? Then it
// plays from this device, with or without a connection. Not in TV mode, not for watching together,
// and not when "Stream from the server" asked for the server's copy (?stream=1).
async function savedPlays(view, id, query) {
  if (!session || !savedSupported() || tvOn() || new URLSearchParams(query).has('stream')) return false;
  if (syncStartFor(id) != null) return false;
  const rec = await savedGet(id);
  if (rec?.state !== 'done') return false;
  try {
    await savedPlayer(view, rec, query);
  } catch (err) {
    if (err.name !== 'NotFoundError') throw err;
    // The browser cleared the files: forget the record and stream instead.
    await savedDelete(rec.key);
    return false;
  }
  return true;
}

// A plain player for the saved file and its subtitles. Where it stops is kept here and sent to
// Jellyfin when the server can be reached (savedSync); online, Jellyfin also sees it playing.
// It starts where it last stopped, here or on the server, whichever was later.
async function savedPlayer(view, rec, query) {
  const urls = [];
  const blobUrl = b => { const u = URL.createObjectURL(b); urls.push(u); return u; };
  let online = navigator.onLine !== false;
  let start;
  let src;
  const subs = [];
  try {
    const file = await savedFileOf(rec, 'video');
    const type = saveSniff(new Uint8Array(await file.slice(0, 16).arrayBuffer())) || rec.plan?.mime || 'video/mp4';
    src = blobUrl(file.slice(0, file.size, type));
    for (const s of rec.subs || []) {
      try {
        const f = await savedFileOf(rec, s.file);
        subs.push({ ...s, url: blobUrl(f.slice(0, f.size, 'text/vtt')) });
      } catch {
        // that subtitle is gone; the rest still show
      }
    }
    const startOver = new URLSearchParams(query).get('start') === '0';
    start = startOver || rec.played ? 0 : rec.pos || 0;
    if (online && !startOver) {
      const server = await Promise.race([soft(api(`/Users/${rec.user}/Items/${rec.itemId}`)), new Promise(r => setTimeout(r, 1500))]);
      if (server === null) online = false;
      const u = server?.UserData;
      if (u && (Date.parse(u.LastPlayedDate || '') || 0) > (rec.posAt || 0)) start = (u.PlaybackPositionTicks || 0) / TICKS;
    }
  } catch (err) {
    urls.forEach(u => URL.revokeObjectURL(u));
    throw err;
  }
  const title = saveTitle(rec);
  linkPlayback(rec.type === 'Episode' ? `${rec.series} ${saveCode(rec)}` : rec.name);
  view.innerHTML = `
    <div class="player enter saved-player">
      <div class="saved-bar">
        ${backButton}
        <div class="saved-heading">
          <span class="kicker">// Saved on this device</span>
          <div class="title">${esc(title)}</div>
        </div>
        <a class="btn btn-tonal state" href="#/play/${esc(rec.itemId)}?stream=1" data-stream ${online ? '' : 'hidden'}>
          <span class="material-symbols-sharp" aria-hidden="true">dns</span>Stream from the server</a>
      </div>
      <div class="player-stage">
        <video id="v" controls playsinline autoplay preload="auto" src="${src}">
          ${subs.map(s => `<track kind="subtitles" src="${s.url}" srclang="${esc(s.lang)}" label="${esc(s.name)}" data-index="${s.index}">`).join('')}
        </video>
      </div>
      <p class="body-medium muted saved-note">${online ? 'Playing the copy on this device.'
        : 'No connection: playing the copy on this device. Where you stop goes to the server later.'}</p>
    </div>`;
  const video = view.querySelector('#v');
  applyCueStyle(video, prefs());
  const tracks = () => [...video.querySelectorAll('track')];
  const showSub = idx => tracks().forEach(t => { t.track.mode = +t.dataset.index === idx ? 'showing' : 'disabled'; });
  showSub(rec.plan?.sub ?? null);
  video.addEventListener('loadedmetadata', () => {
    if (start > 1 && !(video.duration && start > video.duration - 5)) video.currentTime = start;
    showSub(rec.plan?.sub ?? null);
  }, { once: true });
  video.addEventListener('error', () => {
    view.querySelector('.saved-note').textContent = "This browser can't play the saved file. Stream it from the server, or delete it on the Saved page and save a smaller copy.";
  });

  const playSession = uuid();
  rec.playSession = playSession;
  let started = false;
  let moved = false;
  const live = () => navigator.onLine !== false;
  const shown = () => { const t = tracks().find(x => x.track.mode === 'showing'); return t ? +t.dataset.index : -1; };
  const body = () => ({
    ItemId: rec.itemId,
    MediaSourceId: rec.plan?.sourceId || rec.itemId,
    PlaySessionId: playSession,
    PositionTicks: Math.floor(video.currentTime * TICKS),
    IsPaused: video.paused,
    CanSeek: true,
    PlayMethod: 'DirectPlay',
    AudioStreamIndex: rec.plan?.audio ?? undefined,
    SubtitleStreamIndex: shown(),
  });
  // Keeps where it is, once it has played at all.
  const note = () => {
    if (!moved) return false;
    rec.pos = video.currentTime;
    rec.posAt = Date.now();
    rec.pending = true;
    if (watchedEnough(rec.pos, rec.runtime || video.duration)) rec.played = true;
    return true;
  };
  video.addEventListener('timeupdate', () => { if (video.currentTime > 0) moved = true; });
  video.addEventListener('playing', () => {
    if (!started && live()) { started = true; send('/Sessions/Playing', body()); }
  });
  video.addEventListener('pause', () => {
    if (note()) savedPut(rec).catch(() => {});
    if (started && live()) send('/Sessions/Playing/Progress', body());
  });
  video.addEventListener('ended', () => {
    moved = true;
    note();
    rec.played = true;
    savedPut(rec).catch(() => {});
  });
  const timer = setInterval(() => {
    if (video.paused) return;
    if (note()) savedPut(rec).catch(() => {});
    if (started && live()) send('/Sessions/Playing/Progress', body());
  }, 10e3);
  cleanup = () => {
    clearInterval(timer);
    note();
    if (rec.played) rec.pos = 0;
    video.pause();
    video.removeAttribute('src');
    video.load();
    urls.forEach(u => URL.revokeObjectURL(u));
    if (rec.pending) savedPut(rec).then(() => savedSync(), () => {});
  };
}

// Sends Jellyfin where saved titles stopped, watched with no connection: the place (as a stopped
// playback), and watched once past 90% (also to AniList, when linked). If the title was played
// somewhere else since, that place wins and this one is dropped.
let saveSyncing = null;
function savedSync() {
  if (saveSyncing || !session || globalThis.navigator?.onLine === false) return saveSyncing;
  const user = session.userId;
  saveSyncing = (async () => {
    for (const rec of (await savedMine()).filter(r => r.pending)) {
      if (session?.userId !== user) return;
      try {
        const server = await api(`/Users/${user}/Items/${rec.itemId}`, { track: false });
        const last = Date.parse(server?.UserData?.LastPlayedDate || '') || 0;
        if (last <= rec.posAt) {
          await api('/Sessions/Playing/Stopped', {
            method: 'POST',
            track: false,
            body: {
              ItemId: rec.itemId,
              MediaSourceId: rec.plan?.sourceId || rec.itemId,
              PlaySessionId: rec.playSession || uuid(),
              PositionTicks: Math.floor((rec.played ? 0 : rec.pos) * TICKS),
              IsPaused: true,
              CanSeek: true,
              PlayMethod: 'DirectPlay',
            },
          });
          if (rec.played) {
            await api(`/Users/${user}/PlayedItems/${rec.itemId}`, { method: 'POST', track: false });
            anilistWatched(rec.itemId);
          }
        }
      } catch (err) {
        if (saveUnreachable(err) || !session) return;      // later, when the server answers
        logError('saved', `Couldn't send where ${saveTitle(rec)} stopped: ${err.message}`);
      }
      rec.pending = false;
      await savedPut(rec).catch(() => {});
      savedChanged(rec);
    }
  })().finally(() => { saveSyncing = null; });
  return saveSyncing;
}

// The router's question when a page couldn't load (router.js): with no server, show what's saved
// here instead of an error. Only when something is saved, or the device says it's offline.
async function savedFallback(err, page) {
  if (page === 'saved' || !session || !savedSupported() || tvOn() || !saveUnreachable(err)) return false;
  const signal = activeSignal;
  const mine = await savedMine().catch(() => []);
  if (signal !== activeSignal) return true;      // navigated away meanwhile
  if (!mine.some(r => r.state === 'done') && navigator.onLine !== false) return false;
  snackbar("Can't reach the server. Here's what's saved on this device.");
  location.replace('#/saved');
  return true;
}

// ---------- Start ----------

if (savedSupported()) {
  // Saves that stopped when the connection went carry on when it's back.
  addEventListener('online', async () => {
    for (const r of await savedMine()) {
      if (r.state === 'paused' && r.auto) {
        r.state = 'queued';
        savedChanged(r, true);
      }
    }
    savePump();
    savedSync();
  });
}

// The service worker (web/sw.js) keeps the app's own files, so it opens with no connection.
if (globalThis.isSecureContext && globalThis.navigator?.serviceWorker) {
  addEventListener('load', () => {
    navigator.serviceWorker.register(new URL('sw.js', document.baseURI))
      .catch(err => logError('saved', `The offline copy of the app couldn't start: ${err.message}`));
  });
}
