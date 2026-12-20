import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test';
import bunyan from 'bunyan';
import net from 'node:net';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

import { runProgram } from './helpers/runProgram';
import logger, { setLogFormat } from '../logger';

const startApp = mock();
const install = mock();
const ravenConfig = mock(() => ({ install }));
const config: { sentry?: { dsn: string; environment: string } } = {};
mock.module('../app', () => ({ default: () => ({ start: startApp }) }));
mock.module('../config', () => ({ default: config }));
mock.module('raven', () => ({ default: { config: ravenConfig } }));
const { start }: typeof import('../index') = require('../index');

const { log, error, warn } = console;

beforeEach(() => {
  process.env = { ...process.env, NODE_ENV: 'test', APP_VERSION: 'revision-1' };
  delete config.sentry;
});

afterEach(() => {
  Object.assign(console, { log, error, warn });
  setLogFormat('text');
});

it('starts the app and writes console output to the log', () => {
  const info = spyOn(logger, 'info').mockImplementation(() => true);
  const logError = spyOn(logger, 'error').mockImplementation(() => true);
  const logWarning = spyOn(logger, 'warn').mockImplementation(() => true);

  start();
  console.log('listening on', 3012);
  console.error('failed:', new Error('Upload failed'));
  console.warn('%s is deprecated', 'BUILDER_URL');

  expect(startApp).toHaveBeenCalledTimes(1);
  expect(info).toHaveBeenCalledWith(' listening on 3012');
  expect(logError).toHaveBeenCalledWith(expect.stringMatching(/^ failed: Error: Upload failed\n/));
  expect(logWarning).toHaveBeenCalledWith(' %s is deprecated BUILDER_URL');
});

it("reports to Sentry with the tier and the image's revision where it is configured", () => {
  start();
  expect(ravenConfig).not.toHaveBeenCalled();

  config.sentry = { dsn: 'https://dsn.example', environment: 'staging' };
  start();
  expect(ravenConfig).toHaveBeenCalledWith('https://dsn.example', {
    environment: 'staging',
    release: 'revision-1',
  });
  expect(install).toHaveBeenCalledTimes(1);
});

it('writes bunyan records in development, for its formatter', () => {
  const written: string[] = [];
  spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  start();
  logger.warn('Retrying');
  process.env.NODE_ENV = 'development';
  start();
  logger.warn('Retrying');
  expect(written[0]).toBe('WARN: Retrying\n');
  expect(JSON.parse(written[1])).toMatchObject({ level: bunyan.WARN, msg: 'Retrying' });
});

it('starts the server when run as the program', async () => {
  // A Redis server that accepts connections and never answers, so the clients raise no errors
  const sockets = new Set<net.Socket>();
  const redis = net.createServer((socket) => sockets.add(socket));
  await new Promise<void>((resolve) => redis.listen(0, '127.0.0.1', resolve));
  const { port } = redis.address() as net.AddressInfo;
  const program = runProgram('src/index.ts', [], {
    PORT: '0',
    REDIS_URL: `redis://127.0.0.1:${port}`,
  });
  const errors = new Response(program.stderr).text();
  try {
    const lines = createInterface({ input: Readable.from(program.stdout) });
    for await (const line of lines) {
      if (line.includes('"ready"')) {
        expect(JSON.parse(line)).toMatchObject({ level: bunyan.INFO, port: 0, message: 'ready' });
        return;
      }
    }
    throw new Error(`The server exited before logging readiness. Stderr: ${await errors}`);
  } finally {
    program.kill('SIGTERM');
    await program.exited;
    for (const socket of sockets) {
      socket.destroy();
    }
    redis.close();
  }
}, 10_000);
