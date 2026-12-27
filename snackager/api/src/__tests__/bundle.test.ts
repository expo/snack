import { beforeEach, expect, it, mock } from 'bun:test';
import process from 'node:process';

import {
  CachedBuildError,
  PackageNotFoundError,
  PackageTooLargeError,
  UnbundleablePackageError,
  UnsupportedVersionPackageError,
} from '../../../shared/errors';

const servePackage = mock();
const reportError = mock();
mock.module('../utils/servePackage', () => ({ default: servePackage }));
mock.module('../utils/reportError', () => ({ default: reportError }));

const { default: bundle }: typeof import('../bundle') = require('../bundle');

beforeEach(() => {
  process.env = { ...process.env };
  delete process.env.DEBUG_LOCAL_FILES;
  servePackage.mockReset();
  reportError.mockReset();
});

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
  {
    error: new UnsupportedVersionPackageError('Unsupported specifier file:./local'),
    status: 422,
    hint: 'Unsupported specifier file:./local',
  },
  {
    error: new PackageTooLargeError('Import single fonts'),
    status: 422,
    hint: /^Import single fonts$/,
  },
])(
  'returns $status with guidance and no-store, skipping Sentry for $error.name',
  async ({ error, status, hint }) => {
    const response = await requestWithFailure(error);
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.text();
    expect(body).toContain(error.message);
    expect(body).toMatch(hint);
    expect(reportError).not.toHaveBeenCalled();
  },
);

it('reports unexpected errors to Sentry with package and subpath tags, and skips replayed build failures', async () => {
  const failure = new Error('ENOENT: no such file or directory');
  const response = await requestWithFailure(failure);
  expect(response.status).toBe(500);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.text()).toBe(failure.message);
  expect(reportError).toHaveBeenCalledWith(failure, {
    action: 'serve',
    package: 'fixture@1.0.0',
    platforms: ['ios'],
    extra: { url: '/bundle/fixture@1.0.0?platforms=ios' },
  });

  reportError.mockClear();
  servePackage.mockRejectedValueOnce(failure);
  await request('/bundle/fixture/lib/index@1.0.0?platforms=ios');
  expect(reportError).toHaveBeenCalledWith(failure, {
    action: 'serve',
    package: 'fixture/lib/index@1.0.0',
    platforms: ['ios'],
    extra: { url: '/bundle/fixture/lib/index@1.0.0?platforms=ios' },
  });

  reportError.mockClear();
  const replayed = new CachedBuildError('EPIPE: broken pipe, write');
  const replayedResponse = await requestWithFailure(replayed);
  expect(replayedResponse.status).toBe(500);
  expect(replayedResponse.headers.get('cache-control')).toBe('no-store');
  expect(await replayedResponse.text()).toBe(replayed.message);
  expect(reportError).not.toHaveBeenCalled();

  reportError.mockClear();
  servePackage.mockRejectedValueOnce('socket hang up');
  const stringFailureResponse = await request('/bundle/fixture@1.0.0?platforms=ios');
  expect(stringFailureResponse.status).toBe(500);
  expect(stringFailureResponse.headers.get('cache-control')).toBe('no-store');
  expect(await stringFailureResponse.text()).toBe('socket hang up');
  expect(reportError).toHaveBeenCalledWith('socket hang up', {
    action: 'serve',
    package: 'fixture@1.0.0',
    platforms: ['ios'],
    extra: { url: '/bundle/fixture@1.0.0?platforms=ios' },
  });
});

it('lets browsers and Cloudflare reuse a resolved bundle for 10 seconds, including encoded scopes', async () => {
  const payload = { name: '@scope/fixture', version: '1.0.0', handle: '@scope~fixture@1.0.0' };
  const response = await request('/bundle/@scope%2Ffixture@1.0.0?platforms=ios%2Candroid', payload);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('public, max-age=10, must-revalidate');
  expect(await response.json()).toEqual(payload);
  expect(servePackage).toHaveBeenCalledWith(
    expect.objectContaining({
      qualified: '@scope/fixture',
      scope: 'scope',
      id: 'fixture',
      tag: '1.0.0',
      platforms: ['ios', 'android'],
    }),
  );
});

it.each([
  {
    answer: 'a pending build',
    url: '/bundle/fixture@1.0.0?platforms=ios',
    result: { name: 'fixture', version: '1.0.0', pending: true },
    status: 200,
    debugLocalFiles: false,
  },
  {
    answer: 'a request that bypasses the metadata cache',
    url: '/bundle/fixture@1.0.0?platforms=ios&bypassCache=true',
    result: { name: 'fixture', version: '1.0.0', handle: 'fixture@1.0.0' },
    status: 200,
    debugLocalFiles: false,
  },
  {
    answer: 'a resolved rebuild request',
    url: '/bundle/fixture@1.0.0?platforms=ios&rebuild=true',
    result: { name: 'fixture', version: '1.0.0', handle: 'fixture@1.0.0' },
    status: 200,
    debugLocalFiles: true,
  },
  {
    answer: 'an invalid request',
    url: '/bundle/fixture?platforms=ios,invalid',
    result: undefined,
    status: 400,
    debugLocalFiles: false,
  },
  {
    answer: 'a malformed percent-escape',
    url: '/bundle/%FF',
    result: undefined,
    status: 400,
    debugLocalFiles: false,
  },
  {
    answer: 'an encoded query delimiter in the path',
    url: '/bundle/fixture/lib%3Fplatforms=ios@1.0.0',
    result: undefined,
    status: 400,
    debugLocalFiles: false,
  },
  {
    answer: 'an unsupported sdkVersion',
    url: '/bundle/fixture@1.0.0?sdkVersion=201.0.0',
    result: undefined,
    status: 400,
    debugLocalFiles: false,
  },
])('leaves the answer to $answer uncacheable', async ({ url, result, status, debugLocalFiles }) => {
  if (debugLocalFiles) {
    process.env.DEBUG_LOCAL_FILES = '1';
  }
  const response = await request(url, result);
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
});

function requestWithFailure(error: Error): Promise<Response> {
  servePackage.mockRejectedValueOnce(error);
  return request('/bundle/fixture@1.0.0?platforms=ios');
}

function request(url: string, result?: object): Promise<Response> {
  if (result) {
    servePackage.mockResolvedValueOnce(result);
  }
  return bundle(new Request(`http://localhost${url}`));
}
