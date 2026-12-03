// Unit tests for saving to a phone or tablet: the helpers in web/js/saved.js (the choices and
// their sizes, the addresses, what to fetch, the records, carrying on a cut-off file, filling in
// an MP4 copy's length) and the service worker's rules in web/sw.js (what it keeps, and that it
// never keeps Jellyfin's answers, the sign-in service or an address with a query string).
// The browser side is in tests/e2e/saved.js. Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const ctx = vm.createContext({ console, URLSearchParams, URL, crypto: globalThis.crypto, performance });
for (const file of ['core.js', 'playback.js', 'downloads.js', 'saved.js']) {
  vm.runInContext(read(`web/js/${file}`), ctx, { filename: file });
}
vm.runInContext('session = { token: "tok", userId: "u1", name: "Test" }', ctx);
const h = vm.runInContext(`({
  SAVE_LEVELS, SAVE_AUDIO_BPS, saveBytes, saveChoices, saveDefault, saveSizeText, saveSeasonSize, saveStreamUrl, saveFileUrl,
  saveRange, savePlanFor, saveRecord, saveTitle, saveOrder, saveQualityName, savePct, saveSniff, mp4Lengths,
  savedNetFailure, saveUnreachable, savedSupported,
})`, ctx);
const plain = x => JSON.parse(JSON.stringify(x));
const HOUR = 3600;

// Versions as Jellyfin's PlaybackInfo describes them (the mock's m1a and m1b).
const REMUX = {
  Id: 'm1a', Container: 'mkv', Bitrate: 78e6, Size: 51e9, DefaultAudioStreamIndex: 1, SupportsDirectPlay: false,
  MediaStreams: [
    { Index: 0, Type: 'Video', Codec: 'hevc', Width: 3840, Height: 2160 },
    { Index: 1, Type: 'Audio', Codec: 'ac3', Language: 'eng', Channels: 6, IsDefault: true },
    { Index: 2, Type: 'Audio', Codec: 'aac', Language: 'ger', Channels: 2 },
    { Index: 3, Type: 'Subtitle', Codec: 'subrip', Language: 'eng', DisplayTitle: 'English - SUBRIP', IsTextSubtitleStream: true },
    { Index: 4, Type: 'Subtitle', Codec: 'subrip', Language: 'ger', DisplayTitle: 'German - SUBRIP', IsTextSubtitleStream: true },
    { Index: 5, Type: 'Subtitle', Codec: 'pgssub', Language: 'eng', DisplayTitle: 'English - PGS', IsTextSubtitleStream: false },
  ],
};
const WEB = {
  Id: 'm1b', Container: 'mov,mp4,m4a,3gp,3g2,mj2', Bitrate: 9e6, Size: 5.94e9, DefaultAudioStreamIndex: 1, SupportsDirectPlay: true,
  MediaStreams: [
    { Index: 0, Type: 'Video', Codec: 'h264', Width: 1920, Height: 1080 },
    { Index: 1, Type: 'Audio', Codec: 'aac', Language: 'eng', Channels: 2, IsDefault: true },
    { Index: 2, Type: 'Subtitle', Codec: 'srt', Language: 'eng', DisplayTitle: 'English', IsTextSubtitleStream: true },
  ],
};

test('sizes come from the bitrate and the length', () => {
  assert.equal(h.saveBytes(8e6, HOUR), 3.6e9);
  assert.equal(h.saveBytes(0, HOUR), 0);
  assert.equal(h.saveBytes(3e6, 0), 0);
  assert.equal(h.saveSizeText({ size: 5.94e9, exact: true }), '5.9 GB');
  assert.equal(h.saveSizeText({ size: 2.16e9, exact: false }), 'about 2.2 GB');
  assert.equal(h.saveSizeText({ size: 0 }), 'size not known');
});

test('a file this browser can\'t play as it is offers only smaller copies, no taller than the file', () => {
  const c = plain(h.saveChoices(REMUX, 2 * HOUR));
  assert.deepEqual(c.map(x => x.id), ['1080p', '720p', '480p']);
  assert.ok(c.every(x => !x.direct && !x.exact));
  assert.equal(c[1].bps, 3e6);
  assert.equal(c[1].height, 720);
  assert.equal(c[1].size, h.saveBytes(3e6 + h.SAVE_AUDIO_BPS, 2 * HOUR));
  // A DVD rip (576p, 2 Mbps): only 480p, and never more bits than the file has.
  const dvd = { Container: 'mkv', Bitrate: 2e6, MediaStreams: [{ Type: 'Video', Height: 576 }] };
  assert.deepEqual(plain(h.saveChoices(dvd, HOUR)).map(x => [x.id, x.bps]), [['480p', 1.5e6]]);
  const lowRate = { Container: 'mkv', Bitrate: 2e6, MediaStreams: [{ Type: 'Video', Height: 1080 }] };
  assert.deepEqual(plain(h.saveChoices(lowRate, HOUR)).map(x => [x.id, x.bps]), [['1080p', 2e6], ['720p', 2e6], ['480p', 1.5e6]]);
});

test('a file it plays as it is comes first, with its exact size; copies no smaller than it are left out', () => {
  const c = plain(h.saveChoices(WEB, 88 * 60));
  assert.deepEqual(c.map(x => x.id), ['original', '1080p', '720p', '480p']);
  assert.deepEqual([c[0].size, c[0].exact, c[0].direct], [5.94e9, true, true]);
  const small = { Container: 'mp4', Bitrate: 2.5e6, SupportsDirectPlay: true, MediaStreams: [{ Type: 'Video', Height: 720 }] };
  assert.deepEqual(plain(h.saveChoices(small, HOUR)).map(x => x.id), ['original', '480p']);
  // No Size from the server: an estimate from the bitrate, marked as one.
  const unsized = { ...small, Size: undefined };
  assert.deepEqual(plain(h.saveChoices(unsized, HOUR))[0], { id: 'original', name: 'Original file', size: h.saveBytes(2.5e6, HOUR), exact: false, direct: true });
  // Nothing known about the picture: every level.
  assert.deepEqual(plain(h.saveChoices({ Container: 'mp4', MediaStreams: [] }, HOUR)).map(x => x.id), ['1080p', '720p', '480p']);
});

test('the starting choice: the last one picked, else the original when it isn\'t much bigger than 720p', () => {
  const web = h.saveChoices(WEB, 88 * 60);
  assert.equal(h.saveDefault(web, '480p'), '480p');
  assert.equal(h.saveDefault(web, 'nonsense'), '720p', '5.9 GB is far more than a 720p copy');
  const small = h.saveChoices({ Container: 'mp4', Bitrate: 3.2e6, Size: 2.2e9, SupportsDirectPlay: true, MediaStreams: [{ Type: 'Video', Height: 1080 }] }, 88 * 60);
  assert.equal(h.saveDefault(small, null), 'original');
  assert.equal(h.saveDefault(h.saveChoices(REMUX, HOUR), null), '720p');
  assert.equal(h.saveDefault(plain([{ id: 'original', size: 1, direct: true }]), null), 'original');
  assert.equal(h.saveDefault([], null), null);
});

test('a season\'s size adds up its episodes', () => {
  const ep = (size, br) => ({ RunTimeTicks: 30 * 60 * 1e7, MediaSources: [{ Size: size, Bitrate: br, MediaStreams: [] }] });
  assert.deepEqual(plain(h.saveSeasonSize([ep(1e9, 5e6), ep(2e9, 5e6)], 'original')), { total: 3e9, known: true });
  assert.deepEqual(plain(h.saveSeasonSize([ep(0, 5e6)], 'original')), { total: h.saveBytes(5e6, 1800), known: true });
  assert.deepEqual(plain(h.saveSeasonSize([ep(1e9, 2e6)], '720p')), { total: h.saveBytes(2e6 + h.SAVE_AUDIO_BPS, 1800), known: true });
  assert.deepEqual(plain(h.saveSeasonSize([{ RunTimeTicks: 0 }], '720p')), { total: 0, known: false });
});

test('the addresses carry no sign-in: it goes in the header', () => {
  const u = h.saveStreamUrl({ itemId: 'i1', sourceId: 's1', playSessionId: 'p1', deviceId: 'd1', height: 720, bps: 3e6, audio: 2, burnSub: null });
  assert.match(u, /^\/jf\/Videos\/i1\/stream\.mp4\?/);
  const q = new URL(u, 'https://box').searchParams;
  assert.deepEqual(Object.fromEntries(q), {
    MediaSourceId: 's1', DeviceId: 'd1', PlaySessionId: 'p1', VideoCodec: 'h264', AudioCodec: 'aac', AudioChannels: '2',
    AudioBitRate: '192000', MaxHeight: '720', VideoBitRate: '3000000', AudioStreamIndex: '2',
  });
  const burned = new URL(h.saveStreamUrl({ itemId: 'i1', sourceId: 's1', height: 1080, bps: 8e6, burnSub: 5 }), 'https://box').searchParams;
  assert.equal(burned.get('SubtitleStreamIndex'), '5');
  assert.equal(burned.get('SubtitleMethod'), 'Encode');
  assert.equal(h.saveFileUrl('m1b'), '/jf/Items/m1b/Download');
  assert.doesNotMatch(read('web/js/saved.js'), /ApiKey|api_key/, 'saved.js never puts the sign-in in an address');
});

test('an answer to a Range request says where the body starts and how long the file is', () => {
  assert.deepEqual(plain(h.saveRange(206, 'bytes 1048576-5999999/6000000', '4951424')), { start: 1048576, total: 6e6 });
  assert.deepEqual(plain(h.saveRange(206, 'bytes 10-19/*', '10')), { start: 10, total: null });
  assert.equal(h.saveRange(206, 'nonsense', '10'), null);
  assert.equal(h.saveRange(206, null, null), null);
  assert.deepEqual(plain(h.saveRange(200, null, '6000000')), { start: 0, total: 6e6 }, 'a 200 is the whole file again');
  assert.deepEqual(plain(h.saveRange(200, null, null)), { start: 0, total: null }, 'a transcode has no length');
  assert.deepEqual(plain(h.saveRange(200, null, '')), { start: 0, total: null });
  assert.equal(h.saveRange(416, 'bytes */6000000', '0'), null);
});

test('the plan: the original only with its own audio and no burned-in subtitle', () => {
  let p = plain(h.savePlanFor({ quality: 'original', version: 'm1b', audio: 1, sub: 2 }, WEB));
  assert.deepEqual([p.direct, p.level, p.mime, p.audio, p.sub, p.burn], [true, null, 'video/mp4', 1, 2, null]);
  assert.deepEqual(p.subs, [{ index: 2, lang: 'eng', name: 'English', file: 'sub-2.vtt' }]);
  // The German track of the remux, with English shown: a 720p copy, the audio in the address.
  p = plain(h.savePlanFor({ quality: '720p', audio: 2, sub: 3 }, REMUX));
  assert.deepEqual([p.direct, p.level, p.audio, p.sub, p.burn], [false, { id: '720p', height: 720, bps: 3e6 }, 2, 3, null]);
  assert.deepEqual(p.subs.map(s => s.file), ['sub-3.vtt', 'sub-4.vtt'], 'text subtitles only; the picture one can\'t be text');
  // A picture subtitle can only be burned into a copy, even when the original was asked for.
  p = plain(h.savePlanFor({ quality: 'original', audio: 1, sub: 5 }, { ...REMUX, SupportsDirectPlay: true }));
  assert.deepEqual([p.direct, p.level.id, p.sub, p.burn], [false, '720p', null, 5]);
  // Another audio than the file's own default also needs a copy.
  p = plain(h.savePlanFor({ quality: 'original', audio: 2, sub: null }, { ...REMUX, SupportsDirectPlay: true }));
  assert.deepEqual([p.direct, p.level.id], [false, '720p']);
  // A WebM original stays WebM.
  assert.equal(h.savePlanFor({ quality: 'original', audio: null, sub: null }, { ...WEB, Container: 'webm' }).mime, 'video/webm');
});

test('a season\'s plan picks each episode\'s tracks from the show\'s languages, as the player does', () => {
  const ep = {
    Id: 'e1', Container: 'mp4', SupportsDirectPlay: true, Bitrate: 4e6, DefaultAudioStreamIndex: 1,
    MediaStreams: [
      { Index: 0, Type: 'Video', Height: 1080 },
      { Index: 1, Type: 'Audio', Language: 'jpn', IsDefault: true },
      { Index: 2, Type: 'Audio', Language: 'eng' },
      { Index: 3, Type: 'Subtitle', Language: 'eng', IsTextSubtitleStream: true, IsDefault: true },
      { Index: 4, Type: 'Subtitle', Language: 'eng', IsTextSubtitleStream: true, IsForced: true },
    ],
  };
  let p = plain(h.savePlanFor({ quality: 'original', audioLang: 'jpn', subLang: 'eng' }, ep));
  assert.deepEqual([p.direct, p.audio, p.sub], [true, 1, 3]);
  p = plain(h.savePlanFor({ quality: 'original', audioLang: 'eng', subLang: 'off' }, ep));
  assert.deepEqual([p.direct, p.level.id, p.audio, p.sub], [false, '720p', 2, null], 'English audio needs a copy');
  p = plain(h.savePlanFor({ quality: '480p', audioLang: '', subLang: '' }, ep));
  assert.deepEqual([p.direct, p.level, p.audio, p.sub], [false, { id: '480p', height: 480, bps: 1.5e6 }, 1, 3]);
});

test('the record holds what the Saved page and the player need with no server', () => {
  const ep = { Id: 'e7', Type: 'Episode', Name: 'Fog Bell', SeriesName: 'Harbor Lights', SeriesId: 's1', ParentIndexNumber: 1, IndexNumber: 3, RunTimeTicks: 52 * 60 * 1e7 };
  const r = plain(h.saveRecord('u1', ep, { quality: '720p', audioLang: 'eng', subLang: '' }));
  assert.equal(r.key, 'u1:e7');
  assert.deepEqual([r.user, r.itemId, r.type, r.name, r.series, r.seriesId, r.season, r.episode, r.runtime],
    ['u1', 'e7', 'Episode', 'Fog Bell', 'Harbor Lights', 's1', 1, 3, 52 * 60]);
  assert.deepEqual([r.state, r.bytes, r.pending, r.played, r.plan], ['queued', 0, false, false, null]);
  assert.deepEqual(r.want, { quality: '720p', audioLang: 'eng', subLang: '' });
  assert.equal(h.saveTitle(r), 'Harbor Lights · S1E3 · Fog Bell');
  const film = plain(h.saveRecord('u1', { Id: 'm1', Type: 'Movie', Name: 'The Long Night', ProductionYear: 2024 }, {}));
  assert.deepEqual([h.saveTitle(film), film.year, film.season], ['The Long Night', 2024, null]);
  const list = [
    { ...r, series: 'Harbor Lights', season: 2, episode: 1, name: 'b' }, { ...film, name: 'Cold Orbit', series: '' },
    { ...r, series: 'Harbor Lights', season: 1, episode: 4, name: 'a' }, { ...film, name: 'Ashfall', series: '' },
  ];
  assert.deepEqual(list.sort(h.saveOrder).map(x => x.name), ['Ashfall', 'Cold Orbit', 'a', 'b']);
});

test('progress is a percentage of the file, or of the estimate for a copy', () => {
  assert.equal(h.savePct({ state: 'saving', bytes: 5e8, total: 1e9 }), 50);
  assert.equal(h.savePct({ state: 'saving', bytes: 5e8, total: 0, plan: { expected: 1e9 } }), 50);
  assert.equal(h.savePct({ state: 'saving', bytes: 2e9, total: 0, plan: { expected: 1e9 } }), 99, 'an estimate never says 100');
  assert.equal(h.savePct({ state: 'queued', bytes: 0, total: 0 }), 0);
  assert.equal(h.savePct({ state: 'done' }), 100);
  assert.equal(h.saveQualityName({ plan: { direct: true } }), 'Original');
  assert.equal(h.saveQualityName({ plan: { direct: false, level: { id: '720p' } } }), '720p');
});

test('a saved file is told apart by its first bytes', () => {
  assert.equal(h.saveSniff(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2])), 'video/webm');
  assert.equal(h.saveSniff(Uint8Array.from([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70])), 'video/mp4');
  assert.equal(h.saveSniff(Uint8Array.from([1, 2, 3])), '');
});

// A minimal MP4 start as Jellyfin's copies have it: ftyp, then moov with every length 0, then the
// first fragment, and an mdat that runs past what was kept.
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(8 + body.length), Buffer.from(type, 'latin1'), body]); };
const fullBox = (type, v, ...parts) => box(type, Buffer.from([v, 0, 0, 0]), ...parts);
function mp4Start({ v1 = false, movieDur = 0 } = {}) {
  const mvhd = v1 ? fullBox('mvhd', 1, u64(0), u64(0), u32(1000), u64(movieDur), Buffer.alloc(80))
    : fullBox('mvhd', 0, u32(0), u32(0), u32(1000), u32(movieDur), Buffer.alloc(80));
  const tkhd = v1 ? fullBox('tkhd', 1, u64(0), u64(0), u32(1), u32(0), u64(0), Buffer.alloc(60))
    : fullBox('tkhd', 0, u32(0), u32(0), u32(1), u32(0), u32(0), Buffer.alloc(60));
  const mdhd = fullBox('mdhd', 0, u32(0), u32(0), u32(90000), u32(0), Buffer.alloc(4));
  const moov = box('moov', mvhd, box('trak', tkhd, box('mdia', mdhd)), box('mvex', fullBox('mehd', 0, u32(0))));
  const mdat = Buffer.concat([u32(5e6), Buffer.from('mdat'), Buffer.alloc(100)]);
  return { file: Buffer.concat([box('ftyp', Buffer.from('isomiso2avc1mp41')), moov, box('moof', Buffer.alloc(16)), mdat]), moov };
}
const at = (buf, type) => buf.indexOf(Buffer.from(type, 'latin1')) + 4;   // a box's body

test("an MP4 copy's header gets its length from the runtime, and only fields that were 0", () => {
  const { file } = mp4Start();
  const buf = new Uint8Array(file);
  assert.equal(h.mp4Lengths(buf, 120), 4, 'movie, track, media and fragment lengths');
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  assert.equal(b.readUInt32BE(at(b, 'mvhd') + 16), 120000, 'in the movie\'s timescale (1000)');
  assert.equal(b.readUInt32BE(at(b, 'tkhd') + 20), 120000);
  assert.equal(b.readUInt32BE(at(b, 'mdhd') + 16), 120 * 90000, 'in the track\'s own timescale');
  assert.equal(b.readUInt32BE(at(b, 'mehd') + 4), 120000);
  assert.equal(h.mp4Lengths(buf, 120), 0, 'a second pass changes nothing');
  // A length that's already there stays.
  const kept = new Uint8Array(mp4Start({ movieDur: 5000 }).file);
  assert.equal(h.mp4Lengths(kept, 120), 3);
  assert.equal(Buffer.from(kept).readUInt32BE(at(Buffer.from(kept), 'mvhd') + 16), 5000);
  // Version 1 boxes have 8-byte times.
  const wide = new Uint8Array(mp4Start({ v1: true }).file);
  assert.equal(h.mp4Lengths(wide, 120), 4);
  const wb = Buffer.from(wide);
  assert.equal(wb.readBigUInt64BE(at(wb, 'mvhd') + 24), 120000n);
  assert.equal(wb.readBigUInt64BE(at(wb, 'tkhd') + 28), 120000n);
  // No runtime, not an MP4, or cut off in the middle of the moov: nothing changes, nothing breaks.
  assert.equal(h.mp4Lengths(new Uint8Array(mp4Start().file), 0), 0);
  assert.equal(h.mp4Lengths(new Uint8Array(64).fill(7), 120), 0);
  const cut = new Uint8Array(mp4Start().file.subarray(0, 60));
  assert.doesNotThrow(() => h.mp4Lengths(cut, 120));
  assert.equal(h.mp4Lengths(cut, 120), 0);
});

test('a lost connection is told apart from other errors, in each browser\'s words', () => {
  const te = m => Object.assign(new TypeError(m));
  assert.ok(h.savedNetFailure(te('Failed to fetch')));
  assert.ok(h.savedNetFailure(te('network error')));
  assert.ok(h.savedNetFailure(te('NetworkError when attempting to fetch resource.')));
  assert.ok(h.savedNetFailure(te('Load failed')));
  assert.ok(!h.savedNetFailure(te('x is not a function')));
  assert.ok(!h.savedNetFailure(new Error('Failed to fetch')));
  assert.ok(h.saveUnreachable(new Error('Server returned 502')), 'nginx up, Jellyfin down');
  assert.ok(h.saveUnreachable(new Error('Server returned 504')));
  assert.ok(!h.saveUnreachable(new Error('Server returned 500')));
  assert.equal(h.savedSupported(), false, 'outside a secure page, saving stays hidden');
});

// ---------- The service worker ----------

const swCtx = vm.createContext({ URL, console, self: { registration: { scope: 'https://box.example/' }, location: { href: 'https://box.example/sw.js' } } });
vm.runInContext(read('web/sw.js'), swCtx, { filename: 'sw.js' });
const sw = vm.runInContext('({ swKeeps, swIsPage, swFilesIn, swUrlsInCss, swScope, SW_CACHE })', swCtx);
const S = 'https://box.example/';

test('the service worker keeps only the app\'s own files: never Jellyfin, the sign-in, or an address with a query', () => {
  for (const f of ['js/core.js', 'css/skin.css', 'vendor/fonts/VT323-latin.woff2', 'icons/icon-192.png', 'icons/icon.svg',
    'manifest.webmanifest', 'save-writer.js', 'vendor/hls/hls.min.js', 'fonts/OpenDyslexic-Regular.woff2']) {
    assert.ok(sw.swKeeps(S + f, S), f);
  }
  for (const f of ['jf/Items/abc/Images/Primary', 'jf/Videos/abc/stream.mp4', 'jf/System/Info/Public', 'jf/web/main.js', 'JF/x.js',
    'auth/login', 'auth/cast/new', 'cast/abc/Videos/x/main.m3u8', 'seerr/api/v1/x.js', 'tr/view/list', 'status/disks.json', 'status/x.js',
    'nyaa/rss', 'seadex/entries', 'trace/search', 'airing/week', 'airing/cover/x.png', 'tv/state', 'games/x/box.png', 'emulatorjs/loader.js',
    'seerr-jobs/x.js', 'js/core.js?v=2', 'icons/icon.svg?ApiKey=secret', 'index.html', '', 'jf', 'vendor/jassub/jassub-worker.wasm']) {
    assert.ok(!sw.swKeeps(S + f, S), f || '(the page: kept as the page, not as a file)');
  }
  assert.ok(!sw.swKeeps('https://www.gstatic.com/cv/js/sender/v1/cast_sender.js', S), 'another site');
  assert.ok(!sw.swKeeps('http://box.example/js/core.js', S), 'another origin');
});

test('the page is the scope\'s folder or its index.html, with any query', () => {
  assert.ok(sw.swIsPage(S, S));
  assert.ok(sw.swIsPage(`${S}index.html`, S));
  assert.ok(sw.swIsPage(`${S}?tv`, S));
  assert.ok(!sw.swIsPage(`${S}games/play.html`, S));
  assert.ok(!sw.swIsPage(`${S}jf/web/index.html`, S));
  const P = 'https://box.example/preview/';
  assert.ok(sw.swIsPage(P, P));
  assert.ok(!sw.swIsPage(S, P));
  assert.equal(sw.swScope(), S);
});

test('on install it keeps the page, what the page loads, and the fonts the styles name', () => {
  const html = read('web/index.html');
  const files = sw.swFilesIn(html, S);
  for (const f of ['js/core.js', 'js/saved.js', 'js/router.js', 'css/fonts.css', 'css/skin.css', 'manifest.webmanifest', 'icons/icon.svg', 'vendor/qrcode/qrcode.js']) {
    assert.ok(files.includes(S + f), f);
  }
  assert.ok(files.every(f => sw.swKeeps(f, S)));
  assert.ok(!files.some(f => f.includes('#')), 'not the menu\'s #/ links');
  const fonts = sw.swUrlsInCss(read('web/css/fonts.css'), `${S}css/fonts.css`);
  assert.ok(fonts.includes(`${S}vendor/fonts/MaterialSymbolsSharp.woff2`));
  assert.ok(fonts.length >= 4 && fonts.every(f => f.endsWith('.woff2')));
  assert.deepEqual(plain(sw.swUrlsInCss('a { background: url("data:image/svg+xml,x"); } b { src: url(\'../jf/x.woff2\') }', `${S}css/a.css`)), []);
  // The preview's page loads the app from ../web/, outside its folder: kept too.
  const prev = sw.swFilesIn(read('preview/index.html'), 'https://box.example/preview/');
  assert.ok(prev.includes('https://box.example/web/js/saved.js'));
  assert.ok(prev.includes('https://box.example/preview/mock.js'));
});

test('the service worker and the writer stay inside the page\'s rules (no eval), and sit where they must', () => {
  for (const f of ['web/sw.js', 'web/save-writer.js']) {
    const code = read(f);
    assert.doesNotMatch(code, /\beval\(|new Function|importScripts\(\s*['"`]https?:/, f);
  }
  assert.match(read('preview/sw.js'), /importScripts\('\.\.\/web\/sw\.js'\)/);
  assert.match(read('web/js/saved.js'), /register\(new URL\('sw\.js', document\.baseURI\)\)/, 'registered from the page\'s folder, so it looks after the whole app');
  assert.match(read('web/js/saved.js'), /new Worker\(new URL\('save-writer\.js', ASSET_BASE\)\)/);
  // The worker never answers for Jellyfin or the sign-in: the same list as nginx's services.
  for (const p of ['jf', 'auth', 'cast', 'seerr', 'tr', 'nyaa', 'seadex', 'trace', 'airing', 'tv', 'status', 'games', 'emulatorjs']) {
    assert.match(read('web/sw.js'), new RegExp(`[(|]${p}[|)]`), p);
    assert.match(read('nginx.conf'), new RegExp(`location [=~^ ]*"?\\^?/${p}[/ ]`), `nginx has /${p}/`);
  }
  assert.match(sw.SW_CACHE, /^wapa-app-\d+$/);
});

test('the player asks saved.js first, and the menu, router and title pages know the Saved page', () => {
  assert.match(read('web/js/player.js'), /async function player\(view, id, query = ''\) \{\r?\n\s*\/\/[^\n]*\r?\n\s*if \(await savedPlays\(view, id, query\)\) return;/);
  for (const f of ['web/index.html', 'preview/index.html']) {
    assert.match(read(f), /<a class="nav-item" href="#\/saved" data-nav="saved" hidden>/, f);
    assert.match(read(f), /data-px="handheld"/, f);
  }
  const router = read('web/js/router.js');
  assert.match(router, /page === 'saved'\) await savedPage\(view\)/);
  assert.match(router, /if \(await savedFallback\(err, page\)\) return;/);
  assert.match(read('web/js/views.js'), /savedTitleButton\(view, i\)/);
  assert.match(read('web/js/views.js'), /savedSeasonTools\(view, id, sid, Items\)/);
});
