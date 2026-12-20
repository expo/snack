import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import fs from 'fs';
import os from 'node:os';
import process from 'node:process';
import path from 'path';
import supertest from 'supertest';

import '../external/__mocks__/aws';
import config from '../config';

mock.module('../external/redis', () => ({ createRedisClient: mock() }));
const { default: app }: typeof import('../app') = require('../app');

it('loads the API entry point without webpack', () => {
  require('../index');
  expect(require.resolve('webpack') in require.cache).toBe(false);
});

describe('/status', () => {
  it('responds to health checks with open CORS headers', async () => {
    const response = await supertest(app()).get('/status').send();

    expect(response.status).toBe(200);
    expect(response.text).toBe('OK');
    expect(response.get('access-control-allow-origin')).toBe('*');
  });
});

describe('/bundle', () => {
  it.each(['/bundle/%FF', '/bundle/fixture?platforms=ios,invalid'])(
    'forbids reusing the error for %s',
    async (url) => {
      const response = await supertest(app()).get(url).send();

      expect(response.status).toBe(400);
      expect(response.get('cache-control')).toBe('no-store');
    },
  );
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

  it('does not serve local files by default', async () => {
    const response = await supertest(app()).get('/serve').send();

    expect(response.status).toBe(404);
  });

  it('serves .json files with `DEBUG_LOCAL_FILES="true"`', async () => {
    process.env.DEBUG_LOCAL_FILES = 'true';
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'expo' }));

    const response = await supertest(app()).get('/serve/package.json').send();

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ name: 'expo' });
  });

  it('serves .js files with `DEBUG_LOCAL_FILES="true"`', async () => {
    process.env.DEBUG_LOCAL_FILES = 'true';
    fs.writeFileSync(path.join(directory, 'test.js'), "console.log('test')");

    const response = await supertest(app()).get('/serve/test.js').send();

    expect(response.status).toBe(200);
    expect(response.text).toBe("console.log('test')");
  });
});
