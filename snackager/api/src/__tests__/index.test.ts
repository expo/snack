import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test';
import bunyan from 'bunyan';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

import { runProgram } from '../../../shared/__tests__/helpers/runProgram';
import logger, { setLogFormat } from '../../../shared/logger';
import { trackShutdownWork } from '../utils/shutdownWork';

const startApp = mock();
const closeSentry = mock(async () => true);
const initWithoutDefaultIntegrations = mock();
const uncaughtExceptionIntegration = { name: 'OnUncaughtException' };
const onUncaughtExceptionIntegration = mock(() => uncaughtExceptionIntegration);
const config: { sentry?: { dsn: string; environment: string } } = {};
mock.module('../app', () => ({ default: () => ({ start: startApp }) }));
mock.module('../config', () => ({ default: config }));
mock.module('@sentry/bun', () => ({
  close: closeSentry,
  initWithoutDefaultIntegrations,
  onUncaughtExceptionIntegration,
}));
const { registerShutdownHandlers, start }: typeof import('../index') = require('../index');

const { log, error, warn } = console;

beforeEach(() => {
  process.env = { ...process.env, NODE_ENV: 'test', APP_VERSION: 'revision-1' };
  delete config.sentry;
  startApp.mockReset();
  closeSentry.mockClear();
  initWithoutDefaultIntegrations.mockReset();
  onUncaughtExceptionIntegration.mockClear();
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
  expect(initWithoutDefaultIntegrations).not.toHaveBeenCalled();

  config.sentry = { dsn: 'https://key@dsn.example/1', environment: 'staging' };
  start();
  expect(onUncaughtExceptionIntegration).toHaveBeenCalledTimes(1);
  expect(initWithoutDefaultIntegrations).toHaveBeenCalledWith({
    dsn: 'https://key@dsn.example/1',
    environment: 'staging',
    release: 'revision-1',
    enableRuntimeChannelInjection: false,
    traceLifecycle: 'static',
    integrations: [uncaughtExceptionIntegration],
  });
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
  const program = runProgram('api/src/index.ts', [], {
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
    const exitCode = await program.exited;
    for (const socket of sockets) {
      socket.destroy();
    }
    redis.close();
    expect(exitCode).toBe(0);
  }
}, 10_000);

it('drains HTTP, active bundle work, and Sentry in order and survives repeated signals', async () => {
  const steps: string[] = [];
  const stopStarted = Promise.withResolvers<void>();
  const releaseStop = Promise.withResolvers<void>();
  const releaseInitialWork = Promise.withResolvers<void>();
  const releaseFollowUpWork = Promise.withResolvers<void>();
  const sentryStarted = Promise.withResolvers<void>();
  const releaseSentry = Promise.withResolvers<void>();

  trackShutdownWork(
    releaseInitialWork.promise.then(() => {
      steps.push('work-1-done');
      // Register follow-up work (like `runBuildAsync` started during `startBuild`) while draining
      trackShutdownWork(
        releaseFollowUpWork.promise.then(() => {
          steps.push('work-2-done');
        }),
      );
    }),
  );

  const stop = mock(async () => {
    stopStarted.resolve();
    await releaseStop.promise;
    steps.push('stop-done');
  });
  closeSentry.mockImplementation(async () => {
    steps.push('sentry-start');
    sentryStarted.resolve();
    await releaseSentry.promise;
    steps.push('sentry-done');
    return true;
  });
  const exited = Promise.withResolvers<number>();
  const exit = mock((code: number) => {
    steps.push(`exit:${code}`);
    exited.resolve(code);
  });
  const unregister = registerShutdownHandlers(() => ({ stop }), exit);
  try {
    process.emit('SIGTERM', 'SIGTERM');
    await stopStarted.promise;
    process.emit('SIGTERM', 'SIGTERM');
    process.emit('SIGINT', 'SIGINT');

    releaseStop.resolve();
    await Promise.resolve();
    expect(closeSentry).not.toHaveBeenCalled();

    releaseInitialWork.resolve();
    await Promise.resolve();
    expect(closeSentry).not.toHaveBeenCalled();

    releaseFollowUpWork.resolve();
    await sentryStarted.promise;
    expect(exit).not.toHaveBeenCalled();

    releaseSentry.resolve();
    expect(await exited.promise).toBe(0);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith(false);
    expect(closeSentry).toHaveBeenCalledTimes(1);
    expect(closeSentry).toHaveBeenCalledWith(2_000);
    expect(steps).toEqual([
      'stop-done',
      'work-1-done',
      'work-2-done',
      'sentry-start',
      'sentry-done',
      'exit:0',
    ]);
  } finally {
    unregister();
    closeSentry.mockImplementation(async () => true);
  }
});

it('flushes Sentry and exits when signaled before the server is assigned', async () => {
  const exited = Promise.withResolvers<number>();
  const exit = mock((code: number) => exited.resolve(code));
  const unregister = registerShutdownHandlers(() => null, exit);
  try {
    process.emit('SIGINT', 'SIGINT');
    expect(await exited.promise).toBe(0);
    expect(closeSentry).toHaveBeenCalledWith(2_000);
  } finally {
    unregister();
  }
});

it('installs only OnUncaughtException and reports fatal rejections to a local Sentry receiver', async () => {
  const received: { level?: string; environment?: string; release?: string; value?: string }[] = [];
  const sentryServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const body = await req.text();
      for (const line of body.trim().split('\n')) {
        const parsed = JSON.parse(line) as {
          level?: string;
          environment?: string;
          release?: string;
          exception?: { values?: { value?: string }[] };
        };
        if (parsed.exception) {
          received.push({
            level: parsed.level,
            environment: parsed.environment,
            release: parsed.release,
            value: parsed.exception.values?.[0]?.value,
          });
        }
      }
      return new Response('{}', { status: 200 });
    },
  });
  const sockets = new Set<net.Socket>();
  const redis = net.createServer((socket) => sockets.add(socket));
  await new Promise<void>((resolve) => redis.listen(0, '127.0.0.1', resolve));
  const { port: redisPort } = redis.address() as net.AddressInfo;

  try {
    const proc = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        '--unhandled-rejections=throw',
        '-e',
        `import * as Sentry from '@sentry/bun';
         import { start } from './src/index.ts';
         start();
         const names = Sentry.getClient()?.getOptions().integrations.map((i) => i.name) ?? [];
         process.stdout.write('INTEGRATIONS:' + JSON.stringify(names) + '\\n');
         Promise.reject(new Error('fatal rejection'));`,
      ],
      {
        cwd: path.resolve(__dirname, '../..'),
        env: {
          NODE_ENV: 'production',
          PORT: '0',
          REDIS_URL: `redis://127.0.0.1:${redisPort}`,
          IMPORT_SERVER_URL: 'https://import.example',
          AWS_ACCESS_KEY_ID: 'test-key',
          AWS_SECRET_ACCESS_KEY: 'test-secret',
          S3_BUCKET: 'test-bucket',
          IMPORTS_S3_BUCKET: 'test-imports-bucket',
          S3_REGION: 'us-east-1',
          CLOUDFRONT_URL: 'https://cdn.example',
          API_SERVER_URL: 'https://api.example',
          EXPO_GIT_TOKEN: 'test-token',
          SENTRY_DSN: `http://public@127.0.0.1:${sentryServer.port}/42`,
          SENTRY_ENVIRONMENT: 'staging',
          APP_VERSION: 'revision-1',
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 5000,
        killSignal: 'SIGKILL',
      },
    );
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(stdout).toContain('INTEGRATIONS:["OnUncaughtException"]');
    expect(exitCode).toBe(1);
    expect(received).toEqual([
      {
        level: 'fatal',
        environment: 'staging',
        release: 'revision-1',
        value: 'fatal rejection',
      },
    ]);
  } finally {
    sentryServer.stop(true);
    for (const socket of sockets) {
      socket.destroy();
    }
    redis.close();
  }
}, 10_000);
