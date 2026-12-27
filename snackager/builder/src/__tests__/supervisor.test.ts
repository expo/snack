import { afterEach, expect, it, mock, spyOn, type Mock } from 'bun:test';
import { Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import process from 'node:process';

import { startProgram } from './program';
import { UnbundleablePackageError } from '../../../shared/errors';
import type { Artifact, BuildArtifacts } from '../../../shared/artifacts';
import { maxJobBytes, maxOutputBytes, readFrames, type Frame } from '../../../shared/protocol';
import type { BuildJob } from '../runBuild';

const sandbox = '/usr/local/gcp/bin/sandbox';
const fs: typeof import('node:fs') = require('node:fs');

// Find the sandbox launcher, which test machines lack
const accessSync = mock();
mock.module('node:fs', () => ({ ...fs, accessSync }));
const runBundler = mock<(job: BuildJob, signal: AbortSignal) => Promise<BuildArtifacts>>();
mock.module('../runBundler', () => ({ runBundler, sandbox }));
const { serve }: typeof import('../supervisor') = require('../supervisor');

const job: BuildJob = {
  pkg: { name: 'fixture', version: '1.0.0' },
  deep: 'build/esm',
  platforms: ['ios', 'android', 'web'],
  externalDependencies: { react: '18.2.0' },
  base: 'https://example.com/fixture',
  versioned: true,
};
const listen = Server.prototype.listen as (this: Server, port: number, host: string) => Server;
const servers: Server[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

it('refuses to start without an executable sandbox launcher', () => {
  const missing = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
  accessSync.mockImplementationOnce(() => {
    throw missing;
  });
  const requested = recordListen();
  expect(serve).toThrow(
    expect.objectContaining({
      message:
        'The Cloud Run sandbox launcher is missing or not executable. Enable sandbox_launcher on this container.',
      cause: missing,
    }),
  );
  expect(accessSync).toHaveBeenCalledWith(sandbox, fs.constants.X_OK);
  expect(requested).toEqual([]);
});

it('listens on every interface at PORT, or at 8080 without PORT', async () => {
  process.env = { ...process.env };
  delete process.env.PORT;
  expect((await start()).requested).toEqual([8080, '0.0.0.0']);
  process.env = { ...process.env, PORT: '9000' };
  expect((await start()).requested).toEqual([9000, '0.0.0.0']);
});

it.each([
  { method: 'GET', path: '/build' },
  { method: 'POST', path: '/' },
])('answers $method $path with 404', async ({ method, path }) => {
  const { url } = await start();
  const response = await fetch(url + path, { method, body: method === 'POST' ? '{}' : undefined });
  expect(response.status).toBe(404);
  expect(runBundler).not.toHaveBeenCalled();
});

it('accepts a job of up to 1 MiB and refuses a larger one with 413', async () => {
  runBundler.mockResolvedValue({ files: [], sdkDependent: false });
  const { url } = await start();
  const body = JSON.stringify(job);
  const largest = body.padEnd(maxJobBytes);
  expect((await post(url, largest)).status).toBe(200);
  expect((await post(url, largest + ' ')).status).toBe(413);
  expect(runBundler).toHaveBeenCalledTimes(1);
});

it.each([
  { problem: 'is not JSON', body: '{' },
  { problem: 'is null', body: 'null' },
  {
    problem: 'names an invalid package',
    body: { ...job, pkg: { name: '.fixture', version: '1.0.0' } },
  },
  {
    problem: 'has an invalid version',
    body: { ...job, pkg: { name: 'fixture', version: 'latest' } },
  },
  { problem: 'has no asset base', body: { ...job, base: undefined } },
  { problem: 'has a scoped asset base that is not a string', body: { ...job, scopedBase: 1 } },
  { problem: 'has a deep path that is not a string', body: { ...job, deep: 1 } },
  { problem: 'has a deep path with a backslash', body: { ...job, deep: 'build\\esm' } },
  { problem: 'has a deep path out of the package', body: { ...job, deep: 'build/../..' } },
  { problem: 'has a deep path with a current-directory segment', body: { ...job, deep: './esm' } },
  { problem: 'has a deep path with an empty segment', body: { ...job, deep: 'build//esm' } },
  { problem: 'has platforms that are not a list', body: { ...job, platforms: 'ios' } },
  { problem: 'has no platforms', body: { ...job, platforms: [] } },
  {
    problem: 'has more than three platforms',
    body: { ...job, platforms: [...job.platforms, 'ios'] },
  },
  { problem: 'has an unknown platform', body: { ...job, platforms: ['ios', 'windows'] } },
  { problem: 'repeats a platform', body: { ...job, platforms: ['ios', 'ios'] } },
  { problem: 'has no versioned flag', body: { ...job, versioned: 'true' } },
  { problem: 'has null external dependencies', body: { ...job, externalDependencies: null } },
  {
    problem: 'has external dependencies that are not an object',
    body: { ...job, externalDependencies: 'react' },
  },
])('answers a job that $problem with 400', async ({ body }) => {
  const { url } = await start();
  const response = await post(url, typeof body === 'string' ? body : JSON.stringify(body));
  expect(response.status).toBe(400);
  expect(await response.text()).toBe('Invalid build request.');
  expect(runBundler).not.toHaveBeenCalled();
});

it('streams the files of a job with their encodings, then a done message', async () => {
  const files: Artifact[] = [
    { platform: 'ios', path: 'bundle.js', body: Buffer.from('gzipped'), encoding: 'gzip' },
    { platform: 'web', path: 'assets/icon.png', body: Buffer.from('icon'), encoding: 'identity' },
  ];
  runBundler.mockResolvedValue({ files, sdkDependent: true });
  const { url } = await start();
  const response = await post(
    url,
    JSON.stringify({ ...job, scopedBase: 'https://example.com/scoped' }),
  );
  expect(response.headers.get('content-type')).toBe('application/octet-stream');
  expect(await messages(response)).toEqual([
    ...files.map(({ body, ...header }) => ({ header: { type: 'file', ...header }, body })),
    { header: { type: 'done', sdkDependent: true }, body: Buffer.alloc(0) },
  ]);
  expect(runBundler).toHaveBeenCalledWith(
    { ...job, scopedBase: 'https://example.com/scoped' },
    expect.any(AbortSignal),
  );
});

it.each([undefined, null])('accepts a job whose deep path is %p', async (deep) => {
  runBundler.mockResolvedValue({ files: [], sdkDependent: false });
  const { url } = await start();
  expect((await post(url, JSON.stringify({ ...job, deep }))).status).toBe(200);
  expect(runBundler).toHaveBeenCalledTimes(1);
});

it('reports a failed build as an error message', async () => {
  runBundler.mockRejectedValue(new UnbundleablePackageError('Bundling ran out of memory'));
  const { url } = await start();
  const response = await post(url, JSON.stringify(job));
  expect(response.status).toBe(200);
  expect(await messages(response)).toEqual([
    {
      header: {
        type: 'error',
        name: 'UnbundleablePackageError',
        message: 'Bundling ran out of memory',
        retryable: false,
      },
      body: Buffer.alloc(0),
    },
  ]);
});

it('stops the build when the client goes away, and writes nothing more', async () => {
  let building!: Promise<BuildArtifacts>;
  const started = Promise.withResolvers<AbortSignal>();
  runBundler.mockImplementation((_job, signal) => {
    started.resolve(signal);
    building = new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('The build was stopped.')));
    });
    return building;
  });
  const { url, server } = await start();
  let write: Mock<ServerResponse['write']> | undefined;
  server.on('request', (_request, response: ServerResponse) => {
    write = spyOn(response, 'write');
  });
  const client = new AbortController();
  const request = post(url, JSON.stringify(job), client.signal);
  const signal = await started.promise;
  client.abort();
  await expect(request).rejects.toThrow();
  // The supervisor's handler awaited the build first, so it has run to its end when this resumes
  await building.catch(() => {});
  expect(signal.aborted).toBe(true);
  expect(write).not.toHaveBeenCalled();
});

it('drops the connection when even the failure cannot be written', async () => {
  // A name this long makes the failure's header too large to write
  const failure = new Error('Unwritable');
  failure.name = 'x'.repeat(64 * 1024);
  runBundler.mockRejectedValue(failure);
  const { url } = await start();
  await expect(post(url, JSON.stringify(job))).rejects.toThrow();
});

it('checks the launcher and port when started as a program', async () => {
  // An invalid port also ends startup on hosts that have the launcher
  const supervisor = startProgram('supervisor', { ...process.env, PORT: '-1' });
  expect(await supervisor.exited).toBe(1);
  expect(await new Response(supervisor.stderr).text()).toMatch(
    /The Cloud Run sandbox launcher is missing or not executable\.|ERR_SOCKET_BAD_PORT/,
  );
});

// Serve on a free loopback port in place of the port and host that the supervisor asks for, which
// are recorded
async function start(): Promise<{ url: string; requested: unknown[]; server: Server }> {
  const requested = recordListen();
  const server = serve();
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requested,
    server,
  };
}

function recordListen(): unknown[] {
  const requested: unknown[] = [];
  spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
    requested.push(...args);
    return listen.call(this, 0, '127.0.0.1');
  } as never);
  return requested;
}

function post(url: string, body: string, signal?: AbortSignal): Promise<Response> {
  return fetch(url + '/build', { method: 'POST', body, signal });
}

async function messages(response: Response): Promise<Frame[]> {
  return Array.fromAsync(readFrames(response.body!, maxOutputBytes));
}
