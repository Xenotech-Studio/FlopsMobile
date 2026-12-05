const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const path = require('node:path');
const { test } = require('node:test');
const { waitForMetro } = require('./run-app');

const root = path.resolve(__dirname, '..');

test('dev startup accepts its own Metro and rejects another project on the port', async () => {
  let project = root;
  const server = createServer((req, res) => {
    assert.equal(req.url, '/status');
    res.setHeader('X-React-Native-Project-Root', encodeURI(project));
    res.end('packager-status:running');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    assert.equal(await waitForMetro(port, 1000), true);
    project = path.dirname(root);
    await assert.rejects(waitForMetro(port, 1000), /另一个工作目录/);
  } finally {
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  }
});
