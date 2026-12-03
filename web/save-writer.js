// Writes saved videos into the browser's private file storage, for web/js/saved.js. A worker can
// open a file with a sync access handle and write each piece in place as it arrives, so nothing
// big is held in memory and a cut-off file can be carried on. Each request is { id, op, ... } and
// gets { id, ... } back, or { id, error, name }:
//   open { handle }           -> { hid, size }   the file, and how much of it is there already
//   write { hid, at, bytes }  -> { n }           bytes written
//   truncate { hid, size }, flush { hid }, close { hid }
// Where the browser has no sync access handles, open answers NotSupportedError and saved.js
// writes with createWritable instead. (Older Safari returns promises from these calls, hence the awaits.)

const files = new Map();
let nextId = 0;

self.onmessage = async ({ data }) => {
  const { id, op } = data;
  try {
    let out = {};
    if (op === 'open') {
      if (typeof data.handle?.createSyncAccessHandle !== 'function') {
        throw Object.assign(new Error('unsupported'), { name: 'NotSupportedError' });
      }
      const h = await data.handle.createSyncAccessHandle();
      const hid = ++nextId;
      files.set(hid, h);
      out = { hid, size: await h.getSize() };
    } else {
      const h = files.get(data.hid);
      if (!h) throw new Error('That file is closed.');
      if (op === 'write') out = { n: await h.write(data.bytes, { at: data.at }) };
      else if (op === 'truncate') await h.truncate(data.size);
      else if (op === 'flush') await h.flush();
      else if (op === 'close') {
        files.delete(data.hid);
        await h.close();
      } else throw new Error(`Unknown request: ${op}`);
    }
    self.postMessage({ id, ...out });
  } catch (err) {
    self.postMessage({ id, error: err?.message || String(err), name: err?.name || 'Error' });
  }
};
