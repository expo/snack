import { expect, it, mock } from 'bun:test';
import type { Request, Response } from 'express';

import { CachedBuildError, PackageNotFoundError, UnbundleablePackageError } from '../errors';

const servePackage = mock();
const captureException = mock();
mock.module('../utils/servePackage', () => ({ default: servePackage }));
mock.module('../config', () => ({
  default: { sentry: { dsn: 'https://example.com', environment: 'staging' } },
}));
mock.module('raven', () => ({ default: { captureException } }));

const { default: bundle }: typeof import('../bundle') = require('../bundle');

it.each([
  {
    error: new PackageNotFoundError('Package "nonexistent" not found in the registry'),
    status: 404,
    hint: 'Verify the package name and version',
  },
  {
    error: new UnbundleablePackageError('Cannot resolve module crypto'),
    status: 422,
    hint: 'cannot be bundled for the Snack runtime',
  },
])(
  'returns $status with guidance and skips Sentry for $error.name',
  async ({ error, status, hint }) => {
    const response = await requestWithFailure(error);
    expect(response.status).toHaveBeenCalledWith(status);
    expect(response.end).toHaveBeenCalledWith(expect.stringContaining(error.message));
    expect(response.end).toHaveBeenCalledWith(expect.stringContaining(hint));
    expect(captureException).not.toHaveBeenCalled();
    expect(response.setHeader).not.toHaveBeenCalled();
  },
);

it('reports unexpected errors to Sentry and returns 500', async () => {
  const failure = new Error('ENOENT: no such file or directory');
  const response = await requestWithFailure(failure);
  expect(response.status).toHaveBeenCalledWith(500);
  expect(response.end).toHaveBeenCalledWith(failure.message);
  expect(captureException).toHaveBeenCalledWith(
    failure,
    expect.objectContaining({
      transaction: 'staging: serving fixture@1.0.0 for ios',
      tags: { action: 'serve', package: 'fixture@1.0.0', platforms: 'ios' },
      extra: { url: '/bundle/fixture@1.0.0?platforms=ios' },
    }),
  );
  expect(response.setHeader).not.toHaveBeenCalled();
});

it('names the subpath of a deep import in the report', async () => {
  const failure = new Error('ENOENT: no such file or directory');
  servePackage.mockRejectedValueOnce(failure);
  await request('/bundle/fixture/lib/index@1.0.0?platforms=ios');
  expect(captureException).toHaveBeenCalledWith(
    failure,
    expect.objectContaining({
      tags: { action: 'serve', package: 'fixture/lib/index@1.0.0', platforms: 'ios' },
    }),
  );
});

it('answers a replayed build failure with 500 without reporting it again', async () => {
  const failure = new CachedBuildError('EPIPE: broken pipe, write');
  const response = await requestWithFailure(failure);
  expect(response.status).toHaveBeenCalledWith(500);
  expect(response.end).toHaveBeenCalledWith(failure.message);
  expect(captureException).not.toHaveBeenCalled();
});

it('lets browsers and Cloudflare reuse a resolved bundle for 10 seconds', async () => {
  const response = await request('/bundle/fixture@1.0.0?platforms=ios', {
    name: 'fixture',
    version: '1.0.0',
    handle: 'fixture@1.0.0',
  });
  expect(response.status).toHaveBeenCalledWith(200);
  expect(response.setHeader).toHaveBeenCalledWith(
    'Cache-Control',
    'public, max-age=10, must-revalidate',
  );
});

it.each([
  {
    answer: 'a pending build',
    url: '/bundle/fixture@1.0.0?platforms=ios',
    result: { name: 'fixture', version: '1.0.0', pending: true },
    status: 200,
  },
  {
    answer: 'a request that bypasses the metadata cache',
    url: '/bundle/fixture@1.0.0?platforms=ios&bypassCache=true',
    result: { name: 'fixture', version: '1.0.0', handle: 'fixture@1.0.0' },
    status: 200,
  },
  {
    answer: 'an invalid request',
    url: '/bundle/fixture?platforms=ios,invalid',
    result: undefined,
    status: 400,
  },
])('leaves the answer to $answer uncacheable', async ({ url, result, status }) => {
  const response = await request(url, result);
  expect(response.status).toHaveBeenCalledWith(status);
  expect(response.setHeader).not.toHaveBeenCalled();
});

type MockResponse = {
  setHeader: ReturnType<typeof mock>;
  status: ReturnType<typeof mock>;
  end: ReturnType<typeof mock>;
};

function requestWithFailure(error: Error): Promise<MockResponse> {
  servePackage.mockRejectedValueOnce(error);
  return request('/bundle/fixture@1.0.0?platforms=ios');
}

async function request(url: string, result?: object): Promise<MockResponse> {
  if (result) {
    servePackage.mockResolvedValueOnce(result);
  }
  const response = { setHeader: mock(), status: mock(), end: mock() };
  await bundle({ url } as Request, response as unknown as Response);
  return response;
}
