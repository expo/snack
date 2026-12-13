import { expect, it, mock } from 'bun:test';
import type { Request, Response } from 'express';

import { PackageNotFoundError, UnbundleablePackageError } from '../errors';

const servePackage = mock();
const captureException = mock();
mock.module('../utils/servePackage', () => ({ default: servePackage }));
mock.module('../config', () => ({ default: { sentry: { dsn: 'https://example.com' } } }));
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
  },
);

it('reports unexpected errors to Sentry and returns 500', async () => {
  const failure = new Error('ENOENT: no such file or directory');
  const response = await requestWithFailure(failure);
  expect(response.status).toHaveBeenCalledWith(500);
  expect(response.end).toHaveBeenCalledWith(failure.message);
  expect(captureException).toHaveBeenCalledWith(failure);
});

async function requestWithFailure(
  error: Error,
): Promise<{ status: ReturnType<typeof mock>; end: ReturnType<typeof mock> }> {
  servePackage.mockRejectedValueOnce(error);
  const response = { status: mock(), end: mock() };
  await bundle(
    { url: '/bundle/fixture@1.0.0?platforms=ios' } as Request,
    response as unknown as Response,
  );
  return response;
}
