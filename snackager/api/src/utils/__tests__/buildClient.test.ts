import { beforeEach, expect, it, mock, spyOn } from 'bun:test';
import path from 'node:path';
import process from 'node:process';
import { PassThrough } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';

import { spyOnFetch } from '../../../../shared/__tests__/helpers/spyOnFetch';
import logger from '../../../../shared/logger';
import { type BuildJob, writeFrame } from '../../../../shared/protocol';

const runBuild = mock();
mock.module(path.resolve(__dirname, '../../../../builder/src/runBuild.ts'), () => ({ runBuild }));
const sleep = mock<typeof import('node:timers/promises').setTimeout>();
mock.module('node:timers/promises', () => ({ setTimeout: sleep }));
const { buildPackage }: typeof import('../buildClient') = require('../buildClient');

const url = 'https://snackager-builder-test.run.app';
const job: BuildJob = {
  pkg: { name: 'fixture', version: '1.0.0' },
  platforms: ['ios'],
  base: 'https://example.com/fixture',
  versioned: true,
  externalDependencies: {},
};

beforeEach(() => {
  process.env = { ...process.env, BUILDER_URL: url, NODE_ENV: 'test' };
});

it('retries Cloud Run refusals with the same job and deadline', async () => {
  const timeout = spyOn(AbortSignal, 'timeout');
  const warn = spyOn(logger, 'warn').mockReturnValue(undefined);
  const body = gzipSync('hello');
  const stream = new PassThrough();
  await writeFrame(
    stream,
    { type: 'file', platform: 'ios', path: 'bundle.js', encoding: 'gzip' },
    body,
  );
  await writeFrame(stream, { type: 'done' });
  stream.end();
  const request = spyOnFetch()
    .mockResolvedValueOnce(new Response('fixture'))
    .mockResolvedValueOnce(
      new Response(
        'The request was aborted after waiting too long for an available instance. Additional troubleshooting documentation can be found at: https://cloud.google.com/run/docs/troubleshooting#abort-request',
        { status: 500 },
      ),
    )
    .mockResolvedValueOnce(
      new Response('The request was aborted because there was no available instance.', {
        status: 500,
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(new Response(await buffer(stream)));
  expect(await buildPackage(job)).toEqual([
    { platform: 'ios', path: 'bundle.js', encoding: 'gzip', body },
  ]);
  expect(request).toHaveBeenNthCalledWith(
    1,
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=' +
      encodeURIComponent(url),
    expect.objectContaining({ headers: { 'Metadata-Flavor': 'Google' } }),
  );
  expect(timeout.mock.calls).toEqual([[10_000], [360_000]]);
  const deadline = timeout.mock.results[1].value;
  expect(request).toHaveBeenCalledTimes(5);
  for (const [input, init] of request.mock.calls.slice(1)) {
    expect(input).toBe(url + '/build');
    expect(deadline).toBe(init?.signal);
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
      body: JSON.stringify(job),
    });
  }
  expect(warn).toHaveBeenCalledTimes(3);
  expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([1_000, 2_000, 4_000]);
  for (const [, , options] of sleep.mock.calls) {
    expect(deadline).toBe(options?.signal);
  }
});

it('builds in this process without a Snackager builder URL', async () => {
  delete process.env.BUILDER_URL;
  runBuild.mockResolvedValue([]);
  const request = spyOn(global, 'fetch');
  await buildPackage(job);
  expect(runBuild).toHaveBeenCalledWith(job);
  expect(request).not.toHaveBeenCalled();
});

it('refuses to build in a deployed Snackager API without a Snackager builder URL', async () => {
  delete process.env.BUILDER_URL;
  process.env.NODE_ENV = 'production';
  const request = spyOn(global, 'fetch');
  await expect(buildPackage(job)).rejects.toThrow('BUILDER_URL is not set');
  expect(runBuild).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it('never builds in the Snackager API pod when the token or the remote build fails', async () => {
  const request = spyOn(global, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response('fixture'))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(buildPackage(job)).rejects.toThrow('metadata server returned HTTP 404');
  expect(request).toHaveBeenCalledTimes(1);
  await expect(buildPackage(job)).rejects.toThrow('The Snackager builder returned HTTP 503');
  expect(runBuild).not.toHaveBeenCalled();
});

it.each([
  'http://snackager-builder-test.run.app',
  'https://builder.example.com',
  `${url}/`,
  `${url}/build`,
])('refuses a BUILDER_URL that is not a Cloud Run service URI: %s', async (builderUrl) => {
  process.env.BUILDER_URL = builderUrl;
  const request = spyOnFetch();
  await expect(buildPackage(job)).rejects.toThrow(
    'Set BUILDER_URL to the Cloud Run service URI without a path.',
  );
  expect(request).not.toHaveBeenCalled();
  expect(runBuild).not.toHaveBeenCalled();
});

it('cancels the body of a failed answer, which frees its connection', async () => {
  const cancelled: string[] = [];
  const failure = (name: string, status: number): Response =>
    new Response(
      new ReadableStream({
        cancel(): void {
          cancelled.push(name);
        },
      }),
      { status },
    );
  spyOnFetch()
    .mockResolvedValueOnce(failure('metadata server', 500))
    .mockResolvedValueOnce(new Response('fixture'))
    .mockResolvedValueOnce(failure('builder', 503));
  await expect(buildPackage(job)).rejects.toThrow('metadata server returned HTTP 500');
  await expect(buildPackage(job)).rejects.toThrow('The Snackager builder returned HTTP 503');
  expect(cancelled).toEqual(['metadata server', 'builder']);
});

it('gives up on a build that Cloud Run turns away after the last retry', async () => {
  spyOn(logger, 'warn').mockReturnValue(undefined);
  const request = spyOnFetch().mockResolvedValueOnce(new Response('fixture'));
  for (let attempt = 0; attempt < 5; attempt++) {
    request.mockResolvedValueOnce(new Response(null, { status: 429 }));
  }
  await expect(buildPackage(job)).rejects.toThrow('The Snackager builder returned HTTP 429');
  expect(request).toHaveBeenCalledTimes(6);
  expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([1_000, 2_000, 4_000, 8_000]);
});

it.each([
  'While handling this request, the container instance was found to be using too much memory and was terminated.',
  'An available instance failed while processing the request.',
])('propagates other HTTP 500 errors: %s', async (message) => {
  const request = spyOnFetch()
    .mockResolvedValueOnce(new Response('fixture'))
    .mockResolvedValueOnce(new Response(message, { status: 500 }));
  await expect(buildPackage(job)).rejects.toThrow('The Snackager builder returned HTTP 500');
  expect(request).toHaveBeenCalledTimes(2);
  expect(sleep).not.toHaveBeenCalled();
});
