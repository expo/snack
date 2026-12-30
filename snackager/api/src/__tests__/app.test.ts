import { afterAll, beforeEach, expect, it, mock, spyOn } from 'bun:test';
import bunyan from 'bunyan';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import logger, { setLogLevel } from '../../../shared/logger';

const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-app-'));
const port = 4312;
const bundle = mock();
mock.module('../config', () => ({ default: { port, tmpdir } }));
mock.module('../bundle', () => ({ default: bundle }));
const { default: createApp }: typeof import('../app') = require('../app');

beforeEach(() => {
  process.env = { ...process.env };
  delete process.env.APP_VERSION;
  delete process.env.DEBUG_LOCAL_FILES;
  delete process.env.SNACKAGER_BUNDLER;
  bundle.mockReset();
  bundle.mockImplementation(async () => new Response('bundle'));
});

afterAll(() => {
  fs.rmSync(tmpdir, { recursive: true, force: true });
});

function request(pathname: string, init?: RequestInit): Promise<Response> {
  return createApp().fetch(new Request(`http://localhost${pathname}`, init));
}

it('routes /bundle/*, /git, /status, /version (with optional trailing slashes), HEAD, and unknown routes with CORS', async () => {
  const app = createApp();
  const bundleDefault = await app.routes['/bundle/*'](
    new Request('http://localhost/bundle/fixture@1.0.0'),
  );
  expect(bundleDefault.status).toBe(200);
  expect(await bundleDefault.text()).toBe('bundle');
  expect(bundleDefault.headers.get('cache-control')).toBe('no-store');
  expect(bundleDefault.headers.get('access-control-allow-origin')).toBe('*');

  bundle.mockResolvedValueOnce(
    new Response('cached', { headers: { 'Cache-Control': 'public, max-age=10' } }),
  );
  const bundleCached = await request('/bundle/fixture@1.0.0');
  expect(bundleCached.headers.get('cache-control')).toBe('public, max-age=10');

  const bundleRoot = await request('/bundle');
  expect(bundleRoot.status).toBe(404);
  expect(bundleRoot.headers.get('cache-control')).toBe('no-store');

  // When Bun.serve normalizes dot segments out of /bundle/*, the matched bundle route still rejects with 400 + no-store
  const escapedBundle = await app.routes['/bundle/*'](new Request('http://localhost/unknown'));
  expect(escapedBundle.status).toBe(400);
  expect(escapedBundle.headers.get('cache-control')).toBe('no-store');
  expect(escapedBundle.headers.get('access-control-allow-origin')).toBe('*');

  for (const gitPath of ['/git?repo=https://github.com/expo/snack', '/git/']) {
    const gitResponse = await request(gitPath);
    expect(gitResponse.status).toBe(400);
    expect(await gitResponse.text()).toBe('Git imports have been temporarily disabled.');
    expect(gitResponse.headers.get('cache-control')).toBeNull();
  }

  for (const statusPath of ['/status', '/status/']) {
    const statusHead = await request(statusPath, { method: 'HEAD' });
    expect(statusHead.status).toBe(200);
    expect(await statusHead.text()).toBe('');
    expect(statusHead.headers.get('access-control-allow-origin')).toBe('*');
  }

  const defaultVersion = await request('/version');
  expect(defaultVersion.status).toBe(200);
  expect(await defaultVersion.json()).toEqual({ version: 'development' });

  process.env.APP_VERSION = 'revision-1';
  const releaseVersion = await request('/version/');
  expect(releaseVersion.status).toBe(200);
  expect(await releaseVersion.json()).toEqual({ version: 'revision-1' });

  const post = await request('/status', { method: 'POST' });
  expect(post.status).toBe(404);
  expect(post.headers.get('access-control-allow-origin')).toBe('*');

  const missing = await request('/unknown');
  expect(missing.status).toBe(404);
  expect(missing.headers.get('access-control-allow-origin')).toBe('*');
});

it('answers CORS preflight OPTIONS requests with and without requested headers', async () => {
  const bare = await request('/bundle/fixture@1.0.0', { method: 'OPTIONS' });
  expect(bare.status).toBe(204);
  expect(bare.headers.get('access-control-allow-origin')).toBe('*');
  expect(bare.headers.get('access-control-allow-methods')).toBe('GET,HEAD,PUT,PATCH,POST,DELETE');
  expect(bare.headers.get('vary')).toBe('Access-Control-Request-Headers');
  expect(bare.headers.get('access-control-allow-headers')).toBeNull();

  const withHeaders = await request('/bundle/fixture@1.0.0', {
    method: 'OPTIONS',
    headers: { 'Access-Control-Request-Headers': 'Content-Type, X-Test' },
  });
  expect(withHeaders.status).toBe(204);
  expect(withHeaders.headers.get('access-control-allow-headers')).toBe('Content-Type, X-Test');
});

it('logs requests other than /status and logs unhandled handler errors as 500 with no-store', async () => {
  setLogLevel(0);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const logError = spyOn(logger, 'error');
  spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  const boom = new Error('boom');
  try {
    expect((await request('/status')).status).toBe(200);
    expect((await request('/version')).status).toBe(200);
    bundle.mockRejectedValueOnce(boom);
    const failed = await request('/bundle/crash@1.0.0');
    expect(failed.status).toBe(500);
    expect(failed.headers.get('cache-control')).toBe('no-store');
    expect(failed.headers.get('access-control-allow-origin')).toBe('*');
  } finally {
    setLogLevel(bunyan.WARN);
  }
  expect(logError).toHaveBeenCalledWith(
    { error: boom, url: '/bundle/crash@1.0.0' },
    'unhandled request error',
  );
  expect(stdout.filter((line) => line.includes('-->'))).toEqual([
    expect.stringMatching(/^INFO: --> GET \/version 200 \d+ms\n$/),
  ]);
  expect(stderr.filter((line) => line.includes('-->'))).toEqual([
    expect.stringMatching(/^ERROR: --> GET \/bundle\/crash@1\.0\.0 500 \d+ms\n$/),
  ]);
});

it('serves built files from /serve only with DEBUG_LOCAL_FILES and blocks invalid, outside, or symlinked paths', async () => {
  const outputDir = path.join(tmpdir, 'output');
  const bundleFile = path.join(outputDir, 'fixture@1.0.0-ios', 'bundle.js');
  const outsideDir = path.join(tmpdir, 'outside');
  const outsideFile = path.join(outsideDir, 'secret.txt');
  fs.mkdirSync(path.dirname(bundleFile), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(bundleFile, 'module.exports = 42;');
  fs.writeFileSync(outsideFile, 'secret');
  fs.symlinkSync(outsideFile, path.join(outputDir, 'file-link.txt'));
  fs.symlinkSync(outsideDir, path.join(outputDir, 'dir-link'));

  expect((await request('/serve/fixture@1.0.0-ios/bundle.js')).status).toBe(404);

  process.env.DEBUG_LOCAL_FILES = '1';
  const ok = await request('/serve/fixture@1.0.0-ios/bundle.js');
  expect(ok.status).toBe(200);
  expect(await ok.text()).toBe('module.exports = 42;');

  // Edge cases: empty subpath, malformed escape, null byte, traversal, symlinks, directory, missing file
  expect((await request('/serve/')).status).toBe(404);
  expect((await request('/serve/%FF')).status).toBe(400);
  expect((await request('/serve/file%00.js')).status).toBe(404);
  expect((await request('/serve/..%2foutside/secret.txt')).status).toBe(404);
  expect((await request('/serve/%2e%2e/outside/secret.txt')).status).toBe(404);
  expect((await request('/serve/file-link.txt')).status).toBe(404);
  expect((await request('/serve/dir-link/secret.txt')).status).toBe(404);
  expect((await request('/serve/fixture@1.0.0-ios')).status).toBe(404);
  expect((await request('/serve/missing.js')).status).toBe(404);
});

it('starts Bun.serve on the configured port with routes and idleTimeout disabled and logs ready', () => {
  const app = createApp();
  const fakeServer = { port } as Bun.Server<undefined>;
  const serve = spyOn(Bun, 'serve').mockReturnValue(fakeServer);
  const info = spyOn(logger, 'info');

  const server = app.start();

  expect(server).toBe(fakeServer);
  expect(serve).toHaveBeenCalledWith({
    port,
    idleTimeout: 0,
    routes: app.routes,
    fetch: app.fetch,
  });
  expect(info).toHaveBeenCalledWith({ port }, 'ready');
});

it('sets Connection: close only for unframed GET, HEAD, and OPTIONS requests', async () => {
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    const response = await request('/status', { method });
    expect(response.headers.get('connection')).toBe('close');
  }

  expect((await request('/status', { method: 'POST' })).headers.get('connection')).toBeNull();
  expect(
    (await request('/status', { headers: { 'Content-Length': '10' } })).headers.get('connection'),
  ).toBeNull();
  expect(
    (await request('/status', { headers: { 'Transfer-Encoding': 'chunked' } })).headers.get(
      'connection',
    ),
  ).toBeNull();
});
