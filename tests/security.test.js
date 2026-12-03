// Unit tests for the helpers in web/js/security.js (QR drawing, codes, messages).
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { qrMatrix, qrSvg, quickCode, linkCode, linkUrl, setupUrl, setupToken, spacedCode, spacedKey, waitText, signInMessage, setupMessage, exemptSummary, QR_QUIET } = require('../web/js/security.js');

const URL_TEXT = 'http://wapa.local/#/link?code=123456';

// The 7x7 finder pattern every QR code has in three corners.
const FINDER = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'];
const block = (m, r0, c0) => FINDER.map((_, r) => m[r0 + r].slice(c0, c0 + 7).map(d => (d ? 1 : 0)).join(''));

test('the QR matrix is square with the three finder patterns', () => {
  const m = qrMatrix(URL_TEXT);
  const n = m.length;
  assert.ok(n >= 21 && (n - 17) % 4 === 0, `a valid size, got ${n}`);
  assert.ok(m.every(row => row.length === n));
  assert.deepEqual(block(m, 0, 0), FINDER);
  assert.deepEqual(block(m, 0, n - 7), FINDER);
  assert.deepEqual(block(m, n - 7, 0), FINDER);
  assert.notDeepEqual(qrMatrix(URL_TEXT), qrMatrix(URL_TEXT.replace('123456', '654321')), 'different text, different code');
});

test('a longer text gets a bigger code', () => {
  const uri = 'otpauth://totp/wapa-box:Test%20User?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=wapa-box';
  assert.ok(qrMatrix(uri).length > qrMatrix(URL_TEXT).length);
});

test('the SVG has a light quiet zone and draws every dark module once', () => {
  const m = qrMatrix(URL_TEXT);
  const size = m.length + QR_QUIET * 2;
  const svg = qrSvg(URL_TEXT, { light: '#e8e2d4', dark: '#070505' });
  assert.ok(svg.includes(`viewBox="0 0 ${size} ${size}"`));
  assert.ok(svg.includes(`<rect width="${size}" height="${size}" fill="#e8e2d4"/>`));
  assert.ok(svg.includes('fill="#070505"'));
  // Paint the path's runs back onto a grid and compare with the matrix.
  const grid = Array.from({ length: size }, () => Array(size).fill(false));
  let cells = 0;
  for (const [, x, y, w] of svg.matchAll(/M(\d+),(\d+)h(\d+)v1h-\d+z/g)) {
    for (let k = 0; k < +w; k++) { assert.equal(grid[+y][+x + k], false, 'no module drawn twice'); grid[+y][+x + k] = true; cells++; }
  }
  assert.equal(cells, m.flat().filter(Boolean).length);
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) {
    const inside = r >= QR_QUIET && c >= QR_QUIET && r < size - QR_QUIET && c < size - QR_QUIET;
    assert.equal(grid[r][c], inside ? m[r - QR_QUIET][c - QR_QUIET] : false, `module ${r},${c}`);
  }
  assert.ok(qrSvg(URL_TEXT).includes('fill="#ffffff"') && qrSvg(URL_TEXT).includes('fill="#000000"'), 'black on white by default');
});

test('Quick Connect codes: six digits, spaces allowed', () => {
  assert.equal(quickCode('123456'), '123456');
  assert.equal(quickCode(' 123 456 '), '123456');
  assert.equal(quickCode('123-456'), '123456');
  assert.equal(quickCode('12345'), '');
  assert.equal(quickCode('1234567'), '');
  assert.equal(quickCode('12345a'), '');
  assert.equal(quickCode('"><img>'), '');
  assert.equal(quickCode(null), '');
});

test('the link address and the code read back from it', () => {
  assert.equal(linkUrl('http://wapa.local/', '123456'), 'http://wapa.local/#/link?code=123456');
  assert.equal(linkUrl('https://tv.example/box/?login#/settings', '123456'), 'https://tv.example/box/#/link?code=123456');
  assert.equal(linkCode('code=123456'), '123456');
  assert.equal(linkCode('code=123%20456'), '123456');
  assert.equal(linkCode('code=abc'), '');
  assert.equal(linkCode('x=1&code=654321&userId=evil'), '654321');
  assert.equal(linkCode(''), '');
  assert.equal(linkCode(undefined), '');
});

test('codes and keys are grouped for reading', () => {
  assert.equal(spacedCode('123456'), '123 456');
  assert.equal(spacedKey('JBSWY3DPEHPK3PXP'), 'JBSW Y3DP EHPK 3PXP');
});

test('admins without two-factor are warned, nobody else', () => {
  const { adminWarning } = require('../web/js/security.js');
  assert.match(adminWarning({ enabled: false, recoveryLeft: 0, admin: true }), /Admin accounts should have two-factor/);
  assert.equal(adminWarning({ enabled: true, recoveryLeft: 10, admin: true }), '');
  assert.equal(adminWarning({ enabled: false, recoveryLeft: 0, admin: false }), '');
  assert.equal(adminWarning({ enabled: false, recoveryLeft: 0 }), '', 'an older sign-in service that does not say');
  assert.equal(adminWarning(null), '');
});

test('plain messages for what the sign-in service answers', () => {
  assert.equal(signInMessage({ code: 'bad_login' }), 'Wrong username or password.');
  assert.match(signInMessage({ code: 'bad_code' }), /didn't match/);
  assert.match(signInMessage({ code: 'slow_down', retryAfter: 300 }), /Wait 5 minutes/);
  assert.equal(signInMessage({ code: 'unreachable' }), 'Could not reach the server.');
  assert.equal(signInMessage(new Error('boom')), 'Could not reach the server.');
  assert.match(waitText(20), /Wait 20 seconds/);
  assert.match(waitText(60), /Wait a minute/);
  assert.match(waitText(601), /Wait 11 minutes/);
  assert.match(waitText(undefined), /Wait a minute/);
  assert.match(waitText('<b>'), /Wait a minute/);
});

test('two-factor from outside and HTTPS-only have their own messages', () => {
  assert.match(signInMessage({ code: 'twofactor_required' }), /outside your home network needs two-factor/);
  assert.match(signInMessage({ code: 'twofactor_required' }), /setup link/);
  assert.match(signInMessage({ code: 'https_required' }), /https:\/\//);
});

test('setup links: the address, and the token read back from it', () => {
  const token = 'Ab0_-'.repeat(8) + 'xyz';
  assert.equal(token.length, 43);
  assert.equal(setupUrl('https://wapa.example/?x=1#/settings', token), `https://wapa.example/#/setup/${token}`);
  assert.equal(setupToken(token), token);
  for (const bad of ['', 'short', token + 'a', token.slice(0, 42) + '%', token.slice(0, 42) + '/', null, undefined]) {
    assert.equal(setupToken(bad), '', String(bad));
  }
});

test('setup link messages: wrong, ran out, and used all read the same', () => {
  const msg = error => setupMessage({ status: 404, data: { error } });
  assert.match(msg('bad_link'), /isn't valid any more/);
  assert.match(setupMessage({ status: 400, data: { error: 'weak_password', minLength: 12 } }), /at least 12 characters/);
  assert.match(setupMessage({ data: { error: 'weak_password' } }), /at least 10 characters/);
  assert.match(msg('setup_unavailable'), /aren't working/);
  assert.match(msg('no_setup'), /Reload/);
  assert.match(msg('bad_code'), /didn't match/);
  assert.match(setupMessage({ status: 429, data: { error: 'slow_down', retryAfter: 120 } }), /Wait 2 minutes/);
  assert.match(msg('https_required'), /https:\/\//);
  assert.equal(setupMessage({ status: 0, data: null }), 'Could not reach the server.');
  assert.match(setupMessage({ status: 500, data: { error: 'server' } }), /didn't work/);
});

test('the exemptions line names every exempt account', () => {
  assert.match(exemptSummary([]), /^Every account needs two-factor/);
  assert.match(exemptSummary(['Ines']), /^Ines signs in from outside with a password alone\. .* once it has two-factor\.$/);
  assert.match(exemptSummary(['Ines', 'Kenji', 'Guest']), /^Ines, Kenji and Guest sign in from outside .* once they have two-factor\.$/);
});

test('the System page names who signs in without two-factor, never an admin', () => {
  const { exemptNames, exemptLine } = require('../web/js/security.js');
  const users = [
    { Id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', Name: 'Admin', Policy: { IsAdministrator: true } },
    { Id: 'BBBBBBBB-bbbb-bbbb-bbbb-bbbbbbbbbbbb', Name: 'Ines', Policy: { IsAdministrator: false } },
    { Id: 'c'.repeat(32), Name: 'Kenji', Policy: {} },
    { Id: 'd'.repeat(32), Name: 'Guest' },
  ];
  // The sign-in service's ids have no dashes; an exempt admin is ignored there, so isn't named here.
  const exempt = new Set(['a'.repeat(32), 'b'.repeat(32), 'd'.repeat(32), 'e'.repeat(32)]);
  assert.deepEqual(exemptNames(users, exempt), ['Ines', 'Guest']);
  assert.deepEqual(exemptNames(users, new Set()), []);
  assert.equal(exemptLine(['Ines', 'Guest']), 'Sign in without two-factor: Ines, Guest');
  assert.equal(exemptLine(['Ines']), 'Sign in without two-factor: Ines');
  assert.equal(exemptLine([]), 'Every account needs two-factor from outside.');
});

test('away from home: the System page and packages say why they wait, and how long they stay open', () => {
  const { remoteGate, remoteLeftText, remoteUnlockMessage } = require('../web/js/security.js');
  const away = { home: false, admin: true, super: true, twofactor: true, anySuper: true, left: 0 };
  assert.equal(remoteGate(null), null, 'an older install: the pages say it themselves');
  assert.equal(remoteGate({ ...away, home: true }), null, 'at home nothing changes');
  assert.equal(remoteGate({ ...away, admin: false }), null, 'not an admin: the pages say so');
  assert.match(remoteGate({ ...away, super: false }).title, /home only/);
  assert.equal(remoteGate({ ...away, super: false }).unlock, undefined);
  assert.equal(remoteGate({ ...away, twofactor: false }).link, true);
  const locked = remoteGate(away);
  assert.equal(locked.unlock, true);
  assert.match(locked.text, /20 minutes/);
  assert.equal(remoteGate({ ...away, left: 600 }), null, 'open now');
  assert.equal(remoteLeftText(1200), 'Open from outside for 20 more minutes');
  assert.equal(remoteLeftText(30), 'Open from outside for 1 more minute');
  assert.match(remoteUnlockMessage({ status: 401, data: { error: 'bad_login' } }), /password/);
  assert.match(remoteUnlockMessage({ status: 403, data: { error: 'bad_code' } }), /code/);
  assert.match(remoteUnlockMessage({ status: 429, data: { error: 'slow_down', retryAfter: 120 } }), /Wait 2 minutes/);
  assert.match(remoteUnlockMessage({ status: 0, data: null }), /reach/);
});
