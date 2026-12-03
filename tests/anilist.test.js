// Unit tests for the helpers in web/js/anilist.js (the AniList link and "finished" check).
// Run with: node --test tests/*.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { anilistAuthUrl, anilistToken, watchedEnough } = require('../web/js/anilist.js');

const TOKEN = `eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.${'a1B2'.repeat(150)}.sig-nature_x`;

test('the AniList link asks for a token for the household client', () => {
  const url = new URL(anilistAuthUrl('12345'));
  assert.equal(url.origin + url.pathname, 'https://anilist.co/api/v2/oauth/authorize');
  assert.equal(url.searchParams.get('client_id'), '12345');
  assert.equal(url.searchParams.get('response_type'), 'token');
  assert.equal(url.searchParams.get('redirect_uri'), null, 'the client has the PIN address registered');
});

test('a pasted code is cleaned up', () => {
  assert.equal(anilistToken(TOKEN), TOKEN);
  assert.equal(anilistToken(`  ${TOKEN}\n`), TOKEN, 'spaces around');
  assert.equal(anilistToken(`${TOKEN.slice(0, 300)}\n${TOKEN.slice(300)}`), TOKEN, 'a line break from a narrow text box');
  assert.equal(anilistToken(`https://anilist.co/api/v2/oauth/pin#access_token=${TOKEN}&token_type=Bearer&expires_in=31536000`), TOKEN,
    'the whole address');
});

test('what cannot be a code is refused', () => {
  for (const bad of ['', '   ', 'short', null, undefined, 'not a token: <script>', `${TOKEN}"`, 'x'.repeat(5000),
    'https://anilist.co/api/v2/oauth/pin#access_token=%E0%A4%A']) {
    assert.equal(anilistToken(bad), '', String(bad).slice(0, 40));
  }
});

test('stopping in the credits counts as finished, earlier does not', () => {
  assert.equal(watchedEnough(1440, 1440), true);
  assert.equal(watchedEnough(1300, 1440), true, '90% in');
  assert.equal(watchedEnough(1290, 1440), false);
  assert.equal(watchedEnough(0, 1440), false);
  assert.equal(watchedEnough(100, 0), false, 'no length known');
  assert.equal(watchedEnough(100, NaN), false);
});
