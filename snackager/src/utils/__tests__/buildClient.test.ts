import { beforeEach, expect, it, mock, spyOn } from 'bun:test';
import { GoogleAuth, IdTokenClient } from 'google-auth-library';
import process from 'node:process';
import { PassThrough } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';

import { writeFrame } from '../../builder/protocol';
import type { BuildJob } from '../../builder/runBuild';

const runBuild = mock();
const runWorker = mock();
mock.module('../../builder/runBuild', () => ({ runBuild }));
mock.module('../../builder/runWorker', () => ({ runWorker }));
const { buildPackage }: typeof import('../buildClient') = require('../buildClient');

const url = 'https://snackager-builder-test.run.app';
const job: BuildJob = {
  pkg: { name: 'fixture', version: '1.0.0', dist: { shasum: '', tarball: '' } },
  platforms: ['ios'],
  base: 'https://example.com/fixture',
  versioned: true,
  externalDependencies: {},
};

beforeEach(() => {
  process.env = {
    ...process.env,
    BUILDER_URL: url,
    BUILDER_PACKAGES: 'fixture',
  };
  delete process.env.SNACKAGER_BUILD_RUNTIME;
  const client = new IdTokenClient({
    targetAudience: url,
    idTokenProvider: { fetchIdToken: async () => 'fixture' },
  });
  spyOn(client, 'getRequestHeaders').mockResolvedValue({ Authorization: 'Bearer fixture' });
  spyOn(GoogleAuth.prototype, 'getIdTokenClient').mockResolvedValue(client);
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
  const request = spyOn(global, 'fetch').mockResolvedValue(new Response(await buffer(stream)));
  expect(await buildPackage(job)).toEqual([
    { platform: 'ios', path: 'bundle.js', encoding: 'gzip', body },
  ]);
  expect(GoogleAuth.prototype.getIdTokenClient).toHaveBeenCalledWith(url);
  expect(request).toHaveBeenCalledWith(
    url + '/build',
    expect.objectContaining({
      method: 'POST',
      redirect: 'error',
      headers: expect.objectContaining({ Authorization: 'Bearer fixture' }),
    }),
  );
});

it('leaves traffic local until packages are selected', async () => {
  delete process.env.BUILDER_PACKAGES;
  runBuild.mockResolvedValue([]);
  await buildPackage(job);
  expect(runBuild).toHaveBeenCalledWith(job);
  expect(GoogleAuth.prototype.getIdTokenClient).not.toHaveBeenCalled();
});

it('never retries a failed remote build in the API pod', async () => {
  process.env.BUILDER_PACKAGES = '*';
  process.env.SNACKAGER_BUILD_RUNTIME = 'bun';
  spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
  await expect(buildPackage(job)).rejects.toThrow('503');
  expect(runBuild).not.toHaveBeenCalled();
  expect(runWorker).not.toHaveBeenCalled();
});
