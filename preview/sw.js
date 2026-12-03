// The preview's service worker: the app's own (web/sw.js), looking after /preview/. The preview
// only registers it with localStorage mock:sw set (see mock.js); the browser tests do that.
importScripts('../web/sw.js');
