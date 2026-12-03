// A port nothing is listening on, chosen by the operating system. The test files run side by
// side, so a port picked at random could already be another test's server: the request then
// reaches the wrong one and the test fails for no reason of its own.
const net = require('node:net');

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.unref();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

module.exports = { freePort };
