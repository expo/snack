import { expect, it, mock, spyOn } from 'bun:test';

import {
  PackageNotFoundError,
  PackageTooLargeError,
  UnbundleablePackageError,
  UnsupportedVersionPackageError,
} from '../../../../shared/errors';
import logger from '../../../../shared/logger';
import type { BundleRequest } from '../parseRequest';

const redisClient = {};
const fetchMetadata = mock();
const fetchManifest = mock();
const fetchBundle = mock();
mock.module('../../external/redis', () => ({ createRedisClient: () => redisClient }));
mock.module('../fetchMetadata', () => ({ default: fetchMetadata, fetchManifest }));
const answerWithinMs = 500;
mock.module('../fetchBundle', () => ({ default: fetchBundle, answerWithinMs }));
const { default: servePackage }: typeof import('../servePackage') = require('../servePackage');

const request: BundleRequest = {
  qualified: '@scope/fixture',
  scope: 'scope',
  id: 'fixture',
  tag: '^1.0.0',
  deep: 'lib',
  platforms: ['ios', 'web'],
  rebuild: false,
  bypassMetadataCache: true,
  versionSnackager: true,
  sdkVersion: '55.0.0',
};
const manifest = { name: '@scope/fixture', version: '1.1.0', peerDependencies: { react: '*' } };

function serve(): ReturnType<typeof servePackage> {
  fetchMetadata.mockResolvedValue({
    name: '@scope/fixture',
    'dist-tags': { latest: '1.1.0' },
    versions: ['1.0.0', '1.1.0'],
  });
  fetchManifest.mockResolvedValue(manifest);
  return servePackage(request);
}

it("builds the matching version with a deadline measured from the request's arrival", async () => {
  const now = spyOn(performance, 'now').mockReturnValue(1000);
  fetchManifest.mockImplementationOnce(async () => {
    now.mockReturnValue(1200);
    return manifest;
  });
  const answer = { name: '@scope/fixture/lib', version: '1.1.0', pending: true as const };
  fetchBundle.mockResolvedValue(answer);

  expect(await serve()).toBe(answer);
  const cache = { scope: 'scope', id: 'fixture', bypassCache: true, redisClient };
  expect(fetchMetadata).toHaveBeenCalledWith('@scope/fixture', cache);
  expect(fetchManifest).toHaveBeenCalledWith('@scope/fixture', '1.1.0', cache);
  expect(fetchBundle).toHaveBeenCalledWith({
    pkg: manifest,
    version: '1.1.0',
    deep: 'lib',
    platforms: ['ios', 'web'],
    rebuild: false,
    dependencies: { react: '*', '@scope/fixture': '1.1.0' },
    hash: '@scope~fixture~lib@1.1.0',
    latestHash: '@scope~fixture~lib@latest',
    versionSnackager: true,
    sdkVersion: '55.0.0',
    answerBy: 1000 + answerWithinMs,
    redisClient,
  });
});

it.each([
  {
    error: new PackageNotFoundError('Package "dependency" not found in the registry'),
    level: 'warn',
    message: 'package not found in the registry',
  },
  {
    error: new UnbundleablePackageError('Cannot resolve entry'),
    level: 'warn',
    message: 'package cannot be bundled for the Snack runtime',
  },
  {
    error: new UnsupportedVersionPackageError('Unsupported specifier'),
    level: 'warn',
    message: 'package has unsupported dependency version',
  },
  {
    error: new PackageTooLargeError('Import single fonts'),
    level: 'warn',
    message: 'package exceeds the build output limit',
  },
  {
    error: new Error('Upload failed'),
    level: 'error',
    message: 'unexpected error while serving package: Upload failed',
  },
  {
    error: 'socket hang up',
    level: 'error',
    message: 'unexpected error while serving package: socket hang up',
  },
] as const)('logs $error as $level and passes it on', async ({ error, level, message }) => {
  const log = spyOn(logger, level).mockImplementation(() => true);
  fetchBundle.mockRejectedValue(error);

  await expect(serve()).rejects.toBe(error);
  expect(log).toHaveBeenCalledWith({ pkg: manifest, error }, message);
});
