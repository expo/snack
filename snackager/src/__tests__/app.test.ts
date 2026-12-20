import { afterAll, afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test';
import bunyan from 'bunyan';
import type { Request, Response } from 'express';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import supertest from 'supertest';

import logger, { setLogLevel } from '../logger';

const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-app-'));
const port = 4312;
mock.module('../config', () => ({ default: { port, tmpdir } }));
mock.module('../bundle', () => ({
  default: (_req: Request, res: Response) => res.end('bundle'),
}));
mock.module('../git', () => ({ default: (_req: Request, res: Response) => res.end('git') }));
const { default: createApp }: typeof import('../app') = require('../app');
const servers: Server[] = [];

beforeEach(() => {
  process.env = { ...process.env };
  delete process.env.APP_VERSION;
  delete process.env.DEBUG_LOCAL_FILES;
  delete process.env.SNACKAGER_BUNDLER;
});

afterAll(() => {
  fs.rmSync(tmpdir, { recursive: true, force: true });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server[Symbol.asyncDispose]()));
});

it('routes bundle and Git requests, forbidding reuse of a bundle answer', async () => {
  const app = await requestApp();
  const bundle = await app.get('/bundle/fixture@1.0.0').expect(200, 'bundle');
  expect(bundle.headers['cache-control']).toBe('no-store');
  const git = await app.get('/git?repo=https://github.com/expo/snack').expect(200, 'git');
  expect(git.headers['cache-control']).toBeUndefined();
});

it('answers health checks without logging them', async () => {
  setLogLevel(0);
  const lines: string[] = [];
  const versionLogged = Promise.withResolvers<void>();
  spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    if (String(chunk).includes('--> GET /version')) {
      versionLogged.resolve();
    }
    return true;
  });
  try {
    const app = await requestApp();
    await app.get('/status').expect(200, 'OK');
    await app.get('/version').expect(200);
    await versionLogged.promise;
  } finally {
    setLogLevel(bunyan.WARN);
  }
  expect(lines.filter((line) => line.includes('-->'))).toEqual([
    expect.stringMatching(/^INFO: --> GET \/version 200 \d+ms\n$/),
  ]);
});

it("answers the image's version, or development without one", async () => {
  const app = await requestApp();
  await app.get('/version').expect(200, JSON.stringify({ version: 'development' }));
  process.env.APP_VERSION = 'revision-1';
  await app.get('/version').expect(200, JSON.stringify({ version: 'revision-1' }));
});

it('serves built files from the output directory only when debugging with local files', async () => {
  const bundle = path.join(tmpdir, 'output', 'fixture@1.0.0-ios', 'bundle.js');
  fs.mkdirSync(path.dirname(bundle), { recursive: true });
  fs.writeFileSync(bundle, 'module.exports = 42;');

  const regular = await requestApp();
  await regular.get('/serve/fixture@1.0.0-ios/bundle.js').expect(404);
  process.env.DEBUG_LOCAL_FILES = '1';
  const debug = await requestApp();
  await debug.get('/serve/fixture@1.0.0-ios/bundle.js').expect(200, 'module.exports = 42;');
});

it('reports readiness when listening on the configured port and sets the keep-alive timeout', () => {
  const app = createApp();
  const server = createServer();
  const listen = spyOn(app, 'listen').mockReturnValue(server);
  const info = spyOn(logger, 'info');
  app.start();
  expect(listen).toHaveBeenCalledWith(port, expect.any(Function));
  expect(info).not.toHaveBeenCalled();
  const onListening = listen.mock.calls[0][1] as () => void;
  onListening();
  expect(info).toHaveBeenCalledWith({ port }, 'ready');
  expect(server.keepAliveTimeout).toBe(620_000);
});

async function requestApp(): Promise<ReturnType<typeof supertest>> {
  const server = createApp().listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return supertest(server);
}
