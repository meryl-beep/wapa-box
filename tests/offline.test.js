// The app works without internet: fonts, icons, and hls.js ship in web/vendor. These checks keep
// it that way. Run with: node --test tests/*.test.js  (tests/e2e/offline.js checks it in a browser)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const ONLINE = /fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net|unpkg\.com|cdnjs\./;

test('the app and the preview load nothing from Google Fonts or a CDN', () => {
  const files = ['web/index.html', 'preview/index.html',
    ...fs.readdirSync(path.join(root, 'web/js')).map(f => `web/js/${f}`),
    ...fs.readdirSync(path.join(root, 'web/css')).map(f => `web/css/${f}`)];
  for (const f of files) assert.doesNotMatch(read(f), ONLINE, f);
});

// The one exception: Google's Cast SDK, which only Chrome and Edge load, and only when the player
// opens (web/js/cast.js). Casting needs it; playing here never does.
test("only cast.js names an outside script: Google's Cast loader, and nothing else there", () => {
  const files = ['web/index.html', 'preview/index.html',
    ...fs.readdirSync(path.join(root, 'web/js')).map(f => `web/js/${f}`),
    ...fs.readdirSync(path.join(root, 'web/css')).map(f => `web/css/${f}`)];
  const naming = files.filter(f => /gstatic\.com|googleapis\.com/.test(read(f)));
  assert.deepEqual(naming, ['web/js/cast.js']);
  const urls = read('web/js/cast.js').match(/https?:\/\/[^\s'"`)]+/g);
  assert.deepEqual(urls, ['https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1']);
  assert.doesNotMatch(read('web/index.html'), /<script[^>]+src="https?:/, 'the page itself loads no outside script');
});

test('both pages load the bundled fonts first', () => {
  assert.match(read('web/index.html'), /<link rel="stylesheet" href="css\/fonts\.css">\n  <link rel="stylesheet" href="css\/tokens\.css">/);
  assert.match(read('preview/index.html'), /<link rel="stylesheet" href="\.\.\/web\/css\/fonts\.css">/);
});

test('every font in fonts.css is there, with the families the styles use', () => {
  const css = read('web/css/fonts.css');
  const urls = [...css.matchAll(/url\("([^"]+)"\)/g)].map(m => m[1]);
  assert.ok(urls.length >= 3);
  for (const u of urls) {
    const file = path.join(root, 'web/css', u);
    assert.ok(fs.existsSync(file), u);
    assert.equal(fs.readFileSync(file).subarray(0, 4).toString(), 'wOF2', `${u} is a woff2 font`);
  }
  for (const family of ['Share Tech Mono', 'VT323', 'Material Symbols Sharp']) {
    assert.match(css, new RegExp(`font-family: "${family}";`), family);
  }
});

test('hls.js loads from vendor/hls', () => {
  assert.match(read('web/js/player.js'), /new URL\('vendor\/hls\/hls\.min\.js', ASSET_BASE\)/);
  assert.match(read('web/vendor/hls/hls.min.js'), /\.Hls=/);
});

test('bundled files keep their licenses', () => {
  for (const f of ['web/vendor/fonts/ShareTechMono-OFL.txt', 'web/vendor/fonts/VT323-OFL.txt']) {
    assert.match(read(f), /SIL Open Font License/, f);
  }
  for (const f of ['web/vendor/fonts/MaterialSymbols-LICENSE.txt', 'web/vendor/hls/LICENSE.txt']) {
    assert.match(read(f), /Apache License/, f);
  }
});
