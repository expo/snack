import { beforeEach, expect, it, mock, spyOn } from 'bun:test';
import process from 'node:process';
import { PassThrough } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';

import { spyOnFetch } from './helpers/spyOnFetch';
import { writeFrame } from '../../builder/protocol';
import type { BuildJob } from '../../builder/runBuild';

const runBuild = mock();
mock.module('../../builder/runBuild', () => ({ runBuild }));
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

it('uses the service URI as audience and keeps the exact encoded body', async () => {
  const body = gzipSync('hello');
  const stream = new PassThrough();
  await writeFrame(
    stream,
    { type: 'file', platform: 'ios', path: 'bundle.js', encoding: 'gzip' },
    body,
  );
  await writeFrame(stream, { type: 'done' });
  stream.end();
  const request = spyOn(global, 'fetch')
    .mockResolvedValueOnce(new Response('fixture'))
    .mockResolvedValueOnce(new Response(await buffer(stream)));
  expect(await buildPackage(job)).toEqual([
    { platform: 'ios', path: 'bundle.js', encoding: 'gzip', body },
  ]);
  expect(request).toHaveBeenCalledWith(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=' +
      encodeURIComponent(url),
    expect.objectContaining({ headers: { 'Metadata-Flavor': 'Google' } }),
  );
  expect(request).toHaveBeenCalledWith(
    url + '/build',
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      headers: expect.objectContaining({ Authorization: 'Bearer fixture' }),
    }),
  );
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
    .mockResolvedValueOnce(failure('builder', 429));
  await expect(buildPackage(job)).rejects.toThrow('metadata server returned HTTP 500');
  await expect(buildPackage(job)).rejects.toThrow('The Snackager builder returned HTTP 429');
  expect(cancelled).toEqual(['metadata server', 'builder']);
});
