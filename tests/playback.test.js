// Unit tests for the playback helpers in web/js/playback.js. Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ctx = vm.createContext({ console, URLSearchParams, crypto: globalThis.crypto, performance });
for (const file of ['core.js', 'playback.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'web', 'js', file), 'utf8'), ctx, { filename: file });
}
const h = vm.runInContext(`({
  deviceProfile, budgetBps, planPlayback, hlsUrl, directUrl, chooseSubtitle, chooseAudio, trackName, clock, sameLang, sourceInfo,
  qualityTags, formatMbps, channelsLabel, pickSource, levelById, qualityName, QUALITY_LEVELS, MAX_BPS, DEFAULT_BPS, STALL_FLOOR_BPS, LANGS,
  DATA_SAVER_BPS,
})`, ctx);
const plain = x => JSON.parse(JSON.stringify(x));

const SUPPORT_WEB = { video: ['h264', 'hevc', 'vp9', 'av1'], audio: ['aac', 'mp3', 'opus', 'flac'] };

// A 4K HDR remux, as Jellyfin describes it: MKV, five audio channels, and four subtitle streams.
const REMUX = {
  Id: 'm1a', Container: 'mkv', Bitrate: 78e6, DefaultAudioStreamIndex: 1, SupportsDirectPlay: false,
  MediaStreams: [
    { Index: 0, Type: 'Video', Codec: 'hevc', Width: 3840, Height: 2160, VideoRangeType: 'HDR10' },
    { Index: 1, Type: 'Audio', Codec: 'ac3', Channels: 6, IsDefault: true },
    { Index: 2, Type: 'Audio', Codec: 'aac', Channels: 2, Language: 'ger' },
    { Index: 3, Type: 'Subtitle', Language: 'eng', IsTextSubtitleStream: true, IsDefault: true },
    { Index: 4, Type: 'Subtitle', Language: 'ger', IsTextSubtitleStream: true },
    { Index: 5, Type: 'Subtitle', Language: 'eng', IsTextSubtitleStream: false, IsForced: false },
  ],
};
// A 1080p web file that the browser can play as it is.
const WEB = {
  Id: 'm1b', Container: 'mp4', Bitrate: 9e6, SupportsDirectPlay: true,
  MediaStreams: [{ Index: 0, Type: 'Video', Codec: 'h264', Width: 1920, Height: 1080 }, { Index: 1, Type: 'Audio', Codec: 'aac', Channels: 2, IsDefault: true }],
};

test('device profile lists what the browser plays directly, and picture subtitles to encode', () => {
  const p = plain(h.deviceProfile(SUPPORT_WEB));
  const mp4 = p.DirectPlayProfiles.find(d => d.Container === 'mp4,m4v');
  const webm = p.DirectPlayProfiles.find(d => d.Container === 'webm');
  assert.equal(mp4.VideoCodec, 'h264,hevc,av1');   // vp9 is not offered in mp4
  assert.equal(webm.VideoCodec, 'vp9,av1');
  assert.equal(webm.AudioCodec, 'opus');
  assert.deepEqual(p.TranscodingProfiles[0].Protocol, 'hls');
  assert.ok(p.SubtitleProfiles.some(s => s.Format === 'pgssub' && s.Method === 'Encode'));
  assert.ok(p.SubtitleProfiles.some(s => s.Format === 'vtt' && s.Method === 'External'));
});

test('a browser with no WebM support gets no WebM profile', () => {
  const p = plain(h.deviceProfile({ video: ['h264'], audio: ['aac'] }));
  assert.equal(p.DirectPlayProfiles.length, 1);
  assert.equal(p.DirectPlayProfiles[0].Container, 'mp4,m4v');
});

test('budget is 75% of the measured speed, with a default, a cap, and a floor', () => {
  assert.equal(h.budgetBps(100e6, undefined), 75e6);
  assert.equal(h.budgetBps(0, undefined), h.DEFAULT_BPS);
  assert.equal(h.budgetBps(100e6, 20e6), 20e6);
  assert.equal(h.budgetBps(0.1e6, undefined), h.STALL_FLOOR_BPS);
});

test('Auto plays the file directly when it fits the budget', () => {
  const p = h.planPlayback('auto', { sourceBps: 9e6, sourceHeight: 1080, directOK: true, budgetBps: 75e6 });
  assert.equal(p.direct, true);
  assert.equal(p.label, 'Auto · direct play');
});

test('Auto transcodes a high-bitrate file to the best level the budget holds', () => {
  // A 78 Mbps remux, not playable as it is, on a 75 Mbps budget: 4K at 120 is too much, 1080p at 40 fits.
  const p = h.planPlayback('auto', { sourceBps: 78e6, sourceHeight: 2160, directOK: false, budgetBps: 75e6 });
  assert.equal(p.direct, false);
  assert.equal(p.level.id, '1080p-high');
  assert.equal(p.label, 'Auto · 1080p · 40 Mbps');
});

test('Auto goes to 4K when the connection can carry it', () => {
  const p = h.planPlayback('auto', { sourceBps: 78e6, sourceHeight: 2160, directOK: false, budgetBps: 200e6 });
  assert.equal(p.level.id, '2160p');
});

test('Auto never picks a level taller than the source', () => {
  const p = h.planPlayback('auto', { sourceBps: 0, sourceHeight: 720, directOK: false, budgetBps: 200e6 });
  assert.equal(p.level.id, '720p');
});

test('Auto with a direct-playable file over the budget transcodes instead', () => {
  const p = h.planPlayback('auto', { sourceBps: 78e6, sourceHeight: 2160, directOK: true, budgetBps: 60e6 });
  assert.equal(p.direct, false);
  assert.equal(p.level.id, '1080p-high');
});

test('a fixed level plays directly only when the file is no taller and no faster than it', () => {
  assert.equal(h.planPlayback('1080p', { sourceBps: 9e6, sourceHeight: 1080, directOK: true }).direct, true);
  assert.equal(h.planPlayback('720p', { sourceBps: 9e6, sourceHeight: 1080, directOK: true }).direct, false);
  assert.equal(h.planPlayback('1080p', { sourceBps: 78e6, sourceHeight: 2160, directOK: true }).direct, false);
  assert.equal(h.planPlayback('720p', { sourceBps: 9e6, sourceHeight: 1080, directOK: false }).level.id, '720p');
});

test('Maximum plays the original when it can, and otherwise transcodes at the ceiling', () => {
  const direct = h.planPlayback('max', { sourceBps: 78e6, sourceHeight: 2160, directOK: true });
  assert.equal(direct.direct, true);
  const transcode = h.planPlayback('max', { sourceBps: 78e6, sourceHeight: 2160, directOK: false });
  assert.equal(transcode.direct, false);
  assert.equal(transcode.level.mbps, h.MAX_BPS / 1e6);
  assert.equal(transcode.level.height, 2160);
});

test('an unknown bitrate still plays directly when the browser can', () => {
  assert.equal(h.planPlayback('auto', { sourceBps: 0, sourceHeight: 1080, directOK: true, budgetBps: 1e6 }).direct, true);
});

test('the transcode URL carries the level, audio, and burned-in subtitle', () => {
  const url = h.hlsUrl({ itemId: 'm1', sourceId: 'm1a', playSessionId: 'p1', deviceId: 'd1', token: 't',
    level: h.levelById('1080p'), sourceHeight: 2160, audio: 2, burnSub: 5 });
  const q = new URL(url, 'http://x').searchParams;
  assert.equal(url.startsWith('/jf/Videos/m1/master.m3u8?'), true);
  assert.equal(q.get('MaxHeight'), '1080');
  assert.equal(q.get('VideoBitRate'), '20000000');
  assert.equal(q.get('AudioStreamIndex'), '2');
  assert.equal(q.get('SubtitleStreamIndex'), '5');
  assert.equal(q.get('SubtitleMethod'), 'Encode');
  assert.equal(q.get('PlaySessionId'), 'p1');
  assert.equal(q.get('ApiKey'), 't');
});

test('the transcode URL leaves out subtitle and start settings it does not use', () => {
  const url = h.hlsUrl({ itemId: 'm1', sourceId: 'm1b', playSessionId: 'p1', deviceId: 'd1', token: 't',
    level: h.levelById('720p'), sourceHeight: 720, audio: undefined, burnSub: null });
  const q = new URL(url, 'http://x').searchParams;
  assert.equal(q.has('SubtitleStreamIndex'), false);
  assert.equal(q.has('SubtitleMethod'), false);
  assert.equal(q.has('AudioStreamIndex'), false);
  assert.equal(q.get('MaxHeight'), '720');
});

test('the transcode height never exceeds the source', () => {
  const url = h.hlsUrl({ itemId: 'm1', sourceId: 'x', playSessionId: 'p', deviceId: 'd', token: 't',
    level: h.levelById('2160p'), sourceHeight: 1080, audio: null, burnSub: null });
  assert.equal(new URL(url, 'http://x').searchParams.get('MaxHeight'), '1080');
});

test('the direct URL names the version and the play session', () => {
  const url = h.directUrl({ itemId: 'm1', sourceId: 'm1b', playSessionId: 'p9', deviceId: 'd1', token: 't' });
  const q = new URL(url, 'http://x').searchParams;
  assert.equal(url.startsWith('/jf/Videos/m1/stream?'), true);
  assert.equal(q.get('static'), 'true');
  assert.equal(q.get('MediaSourceId'), 'm1b');
  assert.equal(q.get('PlaySessionId'), 'p9');
});

test('language codes compare across ISO 639-2 variants', () => {
  assert.equal(h.sameLang('deu', 'ger'), true);
  assert.equal(h.sameLang('en', 'eng'), true);
  assert.equal(h.sameLang('fra', 'fre'), true);
  assert.equal(h.sameLang('', ''), false);
  assert.equal(h.sameLang('eng', 'ger'), false);
});

test('the subtitle choice follows the remembered language, then the file default', () => {
  const streams = REMUX.MediaStreams;
  assert.equal(h.chooseSubtitle(streams, ''), 3);           // the file's default: English
  assert.equal(h.chooseSubtitle(streams, 'ger'), 4);        // remembered German
  assert.equal(h.chooseSubtitle(streams, 'deu'), 4);        // the same language, another code
  assert.equal(h.chooseSubtitle(streams, 'off'), null);
  assert.equal(h.chooseSubtitle(streams, 'fre'), null);     // no French: subtitles stay off
});

test('a remembered language can pick a picture subtitle, which is then burned in', () => {
  const streams = [{ Index: 5, Type: 'Subtitle', Language: 'eng', IsTextSubtitleStream: false, IsDefault: true }];
  assert.equal(h.chooseSubtitle(streams, 'eng'), 5);
});

test('forced tracks are used only when nothing better is there', () => {
  const streams = [{ Index: 1, Type: 'Subtitle', Language: 'eng', IsForced: true, IsTextSubtitleStream: true }];
  assert.equal(h.chooseSubtitle(streams, ''), 1);
  assert.equal(h.chooseSubtitle([], ''), null);
});

test('source info reads resolution, HDR, audio, and subtitles from the streams', () => {
  const info = h.sourceInfo(REMUX);
  assert.equal(info.height, 2160);
  assert.equal(info.hdr, 'HDR10');
  assert.equal(info.channels, 6);
  assert.equal(info.subs, 3);
  assert.equal(info.bitrate, 78e6);
  assert.equal(info.container, 'MKV');
});

test('quality tags summarise a version', () => {
  assert.deepEqual(plain(h.qualityTags(h.sourceInfo(REMUX))), ['4K', 'HDR10', '5.1', 'Subs']);
  assert.deepEqual(plain(h.qualityTags(h.sourceInfo(WEB))), ['1080p']);
  assert.deepEqual(plain(h.qualityTags(h.sourceInfo(null))), []);
});

test('bitrate and channel labels', () => {
  assert.equal(h.formatMbps(78e6), '78.0 Mbps');
  assert.equal(h.formatMbps(1.5e6), '1.5 Mbps');
  assert.equal(h.channelsLabel(6), '5.1');
  assert.equal(h.channelsLabel(8), '7.1');
  assert.equal(h.channelsLabel(2), 'Stereo');
  assert.equal(h.channelsLabel(0), '');
});

test('the quality ladder runs from 4K at 120 Mbps down to 360p, highest first', () => {
  const mbps = h.QUALITY_LEVELS.map(l => l.mbps);
  assert.equal(h.QUALITY_LEVELS[0].id, '2160p');
  assert.equal(h.QUALITY_LEVELS[0].mbps, 120);
  assert.deepEqual([...mbps], [...mbps].sort((a, b) => b - a));
  assert.equal(h.qualityName('auto'), 'Auto');
  assert.equal(h.qualityName('max'), 'Maximum');
  assert.equal(h.qualityName('720p'), '720p · 8 Mbps');
});

test('the picked version falls back to the first one', () => {
  assert.equal(h.pickSource([REMUX, WEB], 'm1b').Id, 'm1b');
  assert.equal(h.pickSource([REMUX, WEB], 'nope').Id, 'm1a');
  assert.equal(h.pickSource([], 'x'), null);
});

test('subtitle language list has unique codes', () => {
  const codes = h.LANGS.map(([c]) => c);
  assert.equal(new Set(codes).size, codes.length);
});

test('audio: the language asked for, preferring its default track', () => {
  const streams = [
    { Index: 1, Type: 'Audio', Language: 'eng', IsDefault: true },
    { Index: 2, Type: 'Audio', Language: 'ger' },
    { Index: 3, Type: 'Audio', Language: 'ger', IsDefault: true },
  ];
  assert.equal(h.chooseAudio(streams, 'ger', null), 3);
  assert.equal(h.chooseAudio(streams, 'deu', null), 3);     // another code for German
  assert.equal(h.chooseAudio(streams, '', null), 1);        // no preference: the file's default
  assert.equal(h.chooseAudio(streams, 'fre', null), 1);     // not in the file: the default
  assert.equal(h.chooseAudio(streams, '', 2), 2);           // a fallback the caller already has
  assert.equal(h.chooseAudio([], 'ger', null), null);
});

test('subtitles: plain tracks beat hearing-impaired (SDH) ones in the same language', () => {
  const sdhFirst = [
    { Index: 1, Type: 'Subtitle', Language: 'eng', IsHearingImpaired: true, IsDefault: true, IsTextSubtitleStream: true },
    { Index: 2, Type: 'Subtitle', Language: 'eng', IsTextSubtitleStream: true },
  ];
  assert.equal(h.chooseSubtitle(sdhFirst, ''), 1);         // no plain default marked: the file's own default
  assert.equal(h.chooseSubtitle(sdhFirst, 'eng'), 2);       // asked for English: the plain track
  const sdhOnly = [{ Index: 4, Type: 'Subtitle', Language: 'eng', IsHearingImpaired: true, IsTextSubtitleStream: true }];
  assert.equal(h.chooseSubtitle(sdhOnly, 'eng'), 4);        // only SDH exists: use it
});

test('track names carry SDH and forced flags without repeating them', () => {
  assert.equal(h.trackName({ Index: 1, DisplayTitle: 'English', Language: 'eng' }), 'English');
  assert.equal(h.trackName({ Index: 2, DisplayTitle: 'English', IsHearingImpaired: true }), 'English · SDH');
  assert.equal(h.trackName({ Index: 3, DisplayTitle: 'English (SDH)', IsHearingImpaired: true }), 'English (SDH)');
  assert.equal(h.trackName({ Index: 4, Language: 'fre', IsForced: true }), 'fre · forced');
  assert.equal(h.trackName({ Index: 9 }), 'Track 9');
});

test('clock times for chapters and the sleep timer', () => {
  assert.equal(h.clock(0), '0:00');
  assert.equal(h.clock(65), '1:05');
  assert.equal(h.clock(3725), '1:02:05');
  assert.equal(h.clock(-3), '0:00');
  assert.equal(h.clock(59.9), '0:59');
});

test('data saver caps Auto at 8 Mbps', () => {
  assert.equal(h.DATA_SAVER_BPS, 8e6);
  assert.equal(h.budgetBps(200e6, h.DATA_SAVER_BPS), 8e6);
  const p = h.planPlayback('auto', { sourceBps: 78e6, sourceHeight: 2160, directOK: false, budgetBps: h.budgetBps(200e6, h.DATA_SAVER_BPS) });
  assert.equal(p.level.id, '720p');
});
