import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { request as httpRequest, createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStaticHandler } from '../static.js';

// Raw request paths: fetch() would normalise "..", which is exactly what these tests must send.
function get(port, path, method = 'GET') {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path, method }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', reject);
    request.end();
  });
}

describe('static file server', () => {
  let root;
  let server;
  let port;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), 'steamguess-static-'));
    mkdirSync(join(root, 'dist/assets'), { recursive: true });
    mkdirSync(join(root, 'dist-other'));
    writeFileSync(join(root, 'dist/index.html'), 'INDEX');
    writeFileSync(join(root, 'dist/assets/app.js'), 'APP');
    writeFileSync(join(root, 'dist/games_demo.json'), '[]');
    writeFileSync(join(root, 'secret.txt'), 'SECRET');
    writeFileSync(join(root, 'dist-other/secret.txt'), 'SECRET');
    server = createServer(createStaticHandler(join(root, 'dist')));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  it('serves built files with their type and cache policy', async () => {
    const script = await get(port, '/assets/app.js');
    assert.equal(script.body, 'APP');
    assert.equal(script.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(script.headers['cache-control'], 'public, max-age=3600');
    const catalog = await get(port, '/games_demo.json');
    assert.equal(catalog.headers['cache-control'], 'no-store');
    const page = await get(port, '/');
    assert.equal(page.body, 'INDEX');
    assert.equal(page.headers['cache-control'], 'no-cache');
  });

  it('answers client routes and directories with the app shell', async () => {
    for (const path of ['/multiplayer', '/singleplayer?daily=1', '/assets', '/assets/missing.js']) {
      const response = await get(port, path);
      assert.equal(response.status, 200, path);
      assert.equal(response.body, 'INDEX', path);
    }
  });

  it('never serves files outside the build directory', async () => {
    for (const path of [
      '/../secret.txt',
      '/..%2fsecret.txt',
      '/..%2Fsecret.txt',
      '/%2e%2e/secret.txt',
      '/%2e%2e%2fsecret.txt',
      '/assets/..%2f..%2fsecret.txt',
      '/..%2fdist-other/secret.txt',
      '/..%5csecret.txt',
      '/..',
      '/..%2f',
    ]) {
      const response = await get(port, path);
      assert.notEqual(response.body, 'SECRET', path);
      assert.ok([200, 400].includes(response.status), `${path} -> ${response.status}`);
    }
  });

  it('rejects malformed percent-encoding', async () => {
    assert.equal((await get(port, '/%E0%A4%A')).status, 400);
  });

  it('answers HEAD without a body', async () => {
    const response = await get(port, '/assets/app.js', 'HEAD');
    assert.equal(response.status, 200);
    assert.equal(response.body, '');
  });
});
