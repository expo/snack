import { afterAll, beforeAll, expect, it, mock } from 'bun:test';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { gzipSync } from 'node:zlib';

import { buildPackage } from '../api/src/utils/buildClient';
import { spyOnFetch } from '../shared/__tests__/helpers/spyOnFetch';
import type { Artifact } from '../shared/artifacts';
import { UnbundleablePackageError, UnsupportedVersionPackageError } from '../shared/errors';
import type { BuildJob } from '../shared/protocol';

const snackagerRoot = path.resolve(__dirname, '..');
const runBundler = mock();
mock.module(path.resolve(snackagerRoot, 'builder/src/runBundler.ts'), () => ({
  runBundler,
  sandbox: process.execPath,
}));
const { serve }: typeof import('../builder/src/supervisor') = require('../builder/src/supervisor');

const originalFetch = globalThis.fetch;
let server: ReturnType<typeof serve>;
let builderPort: number;

beforeAll(async () => {
  const previousPort = process.env.PORT;
  process.env.PORT = '0';
  try {
    server = serve();
  } finally {
    if (previousPort === undefined) {
      delete process.env.PORT;
    } else {
      process.env.PORT = previousPort;
    }
  }
  await new Promise<void>((resolve) => server.once('listening', resolve));
  builderPort = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

it('keeps API and builder package dependencies and static imports cleanly separated', () => {
  const apiPackage = JSON.parse(
    fs.readFileSync(path.join(snackagerRoot, 'api/package.json'), 'utf8'),
  ) as { dependencies: Record<string, string> };
  const builderPackage = JSON.parse(
    fs.readFileSync(path.join(snackagerRoot, 'builder/package.json'), 'utf8'),
  ) as { dependencies: Record<string, string> };

  expect(Object.keys(apiPackage.dependencies).sort()).toEqual([
    '@aws-sdk/client-s3',
    '@sentry/bun',
    'bunyan',
    'semver',
    'validate-npm-package-name',
  ]);
  for (const forbidden of ['@aws-sdk/client-s3', '@sentry/bun', 'snackager-api', 'snack-sdk']) {
    expect(builderPackage.dependencies[forbidden]).toBeUndefined();
  }

  for (const file of new Bun.Glob('**/*.ts').scanSync({
    cwd: path.join(snackagerRoot, 'builder/src'),
    absolute: true,
  })) {
    if (file.includes('__tests__')) {
      continue;
    }
    const source = fs.readFileSync(file, 'utf8');
    expect(source).not.toMatch(/from\s+['"][^'"]*api\/src/);
  }

  for (const file of new Bun.Glob('**/*.ts').scanSync({
    cwd: path.join(snackagerRoot, 'shared'),
    absolute: true,
  })) {
    if (file.includes('__tests__')) {
      continue;
    }
    const source = fs.readFileSync(file, 'utf8');
    expect(source).not.toMatch(/from\s+['"][^'"]*(?:api|builder)\//);
    expect(source).not.toMatch(/from\s+['"](?:smolpm|webpack)['"]/);
  }

  for (const file of new Bun.Glob('**/*.ts').scanSync({
    cwd: path.join(snackagerRoot, 'api/src'),
    absolute: true,
  })) {
    if (file.includes('__tests__')) {
      continue;
    }
    const source = fs.readFileSync(file, 'utf8');
    expect(source).not.toMatch(/from\s+['"][^'"]*builder\/src/);
    expect(source).not.toMatch(/from\s+['"](?:smolpm|webpack)['"]/);
  }
});

it('streams artifacts and typed errors over HTTP between API buildClient and builder supervisor', async () => {
  const builderUrl = 'https://snackager-builder-contract.run.app';
  process.env = { ...process.env, BUILDER_URL: builderUrl, NODE_ENV: 'production' };

  spyOnFetch().mockImplementation((input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('http://metadata.google.internal/')) {
      return Promise.resolve(new Response('test-id-token'));
    }
    if (url === `${builderUrl}/build`) {
      return originalFetch(`http://127.0.0.1:${builderPort}/build`, init);
    }
    return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
  });

  const job: BuildJob = {
    pkg: { name: 'fixture', version: '1.0.0' },
    platforms: ['ios', 'web'],
    externalDependencies: { react: '*' },
    base: 'https://cdn.example/fixture@1.0.0',
    scopedBase: 'https://cdn.example/fixture-sdk@1.0.0',
    versioned: true,
  };
  const body = gzipSync('console.log("ok")');
  const expected: Artifact[] = [
    { platform: 'ios', path: 'bundle.js', encoding: 'gzip', body },
    { platform: 'web', path: 'bundle.js', encoding: 'gzip', body },
  ];

  runBundler.mockResolvedValueOnce({ files: expected, sdkDependent: true });
  expect(await buildPackage(job)).toEqual({ files: expected, sdkDependent: true });
  expect(runBundler).toHaveBeenCalledWith(job, expect.any(AbortSignal));

  runBundler.mockRejectedValueOnce(
    new UnbundleablePackageError('Cannot resolve entry', { retryable: false }),
  );
  await expect(buildPackage(job)).rejects.toMatchObject({
    name: 'UnbundleablePackageError',
    message: 'Cannot resolve entry',
    retryable: false,
  });

  runBundler.mockRejectedValueOnce(new UnsupportedVersionPackageError('Unsupported specifier'));
  await expect(buildPackage(job)).rejects.toMatchObject({
    name: 'UnsupportedVersionPackageError',
    message: 'Unsupported specifier',
  });
});
