import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import '../api/src/external/__mocks__/aws';
import config from '../api/src/config';

mock.module('../api/src/external/redis', () => ({ createRedisClient: mock() }));
const { default: createApp }: typeof import('../api/src/app') = require('../api/src/app');

let server: Bun.Server<undefined>;
let baseUrl: string;

beforeAll(() => {
  const app = createApp();
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    routes: app.routes,
    fetch: app.fetch,
  });
  baseUrl = server.url.origin;
});

afterAll(() => {
  server.stop(true);
});

it('loads the API entry point without webpack, smolpm, builder, or snack-sdk', () => {
  require('../api/src/index');
  const loaded = Object.keys(require.cache);
  for (const forbidden of [
    /[/\\]webpack[/\\]/,
    /[/\\]smolpm[/\\]/,
    /[/\\]snack-sdk[/\\]/,
    /[/\\]snackager[/\\]builder[/\\]/,
  ]) {
    expect(loaded.filter((entry) => forbidden.test(entry))).toEqual([]);
  }
});

describe('/status', () => {
  it('responds to health checks with open CORS headers', async () => {
    const response = await fetch(`${baseUrl}/status`);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('OK');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
  });
});

describe('/bundle', () => {
  it.each(['/bundle/%FF', '/bundle/fixture?platforms=ios,invalid'])(
    'forbids reusing the error for %s',
    async (pathname) => {
      const response = await fetch(`${baseUrl}${pathname}`);

      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
    },
  );

  it('rejects a raw /bundle/%2e%2e/unknown dot-segment escape with 400, CORS, and no-store', async () => {
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(server.port!, '127.0.0.1', () => {
        socket.end(
          `GET /bundle/%2e%2e/unknown HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
        );
      });
      const chunks: Buffer[] = [];
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      socket.on('error', reject);
    });

    expect(raw).toMatch(/^HTTP\/1\.1 400 /);
    expect(raw.toLowerCase()).toContain('cache-control: no-store');
    expect(raw.toLowerCase()).toContain('access-control-allow-origin: *');
  });
});

describe('/serve', () => {
  const originalTmpdir = config.tmpdir;
  let tmpdir: string;
  let directory: string;

  beforeAll(() => {
    tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-serve-'));
    directory = path.join(tmpdir, 'output');
    config.tmpdir = tmpdir;
    fs.mkdirSync(directory);
  });

  beforeEach(() => {
    process.env = { ...process.env };
    delete process.env.DEBUG_LOCAL_FILES;
  });

  afterAll(() => {
    config.tmpdir = originalTmpdir;
    fs.rmSync(tmpdir, { recursive: true, force: true });
  });

  it('serves local .json and .js files only when DEBUG_LOCAL_FILES is enabled', async () => {
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'expo' }));
    fs.writeFileSync(path.join(directory, 'test.js'), "console.log('test')");

    expect((await fetch(`${baseUrl}/serve`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/serve/package.json`)).status).toBe(404);

    process.env.DEBUG_LOCAL_FILES = 'true';

    const jsonResponse = await fetch(`${baseUrl}/serve/package.json`);
    expect(jsonResponse.status).toBe(200);
    expect(await jsonResponse.json()).toMatchObject({ name: 'expo' });

    const jsResponse = await fetch(`${baseUrl}/serve/test.js`);
    expect(jsResponse.status).toBe(200);
    expect(await jsResponse.text()).toBe("console.log('test')");
  });
});
