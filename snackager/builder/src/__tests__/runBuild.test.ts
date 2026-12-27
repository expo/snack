import { expect, it, mock } from 'bun:test';
import { UnsupportedSpecifierError } from 'smolpm';

import { PackageTooLargeError, UnsupportedVersionPackageError } from '../../../shared/errors';
import { mockRegistry } from '../utils/__tests__/helpers/mockRegistry';
import type { InstalledPackage } from '../utils/installDependencies';
import type { BuildJob } from '../runBuild';

const release = mock(async () => {});
const installed = {
  view: { release },
  cwd: '/root/node_modules/fixture',
} as unknown as InstalledPackage;
const installPackage = mock(async () => installed);
const packageBundleWithScope = mock();
mock.module('../utils/installPackage', () => ({ default: installPackage }));
mock.module('../utils/packageBundle', () => ({ packageBundleWithScope }));
const checkOutputSize = mock(async () => {});
mock.module('../utils/checkOutputSize', () => ({ default: checkOutputSize }));
const { runBuild }: typeof import('../runBuild') = require('../runBuild');

const job: BuildJob = {
  pkg: { name: 'fixture', version: '1.0.0' },
  platforms: ['ios', 'web'],
  externalDependencies: { react: '18.2.0' },
  base: 'https://example.com/fixture',
  versioned: true,
  noxcturnal: false,
};

it("installs the package from the registry given, bundles it, and lists each platform's files", async () => {
  packageBundleWithScope.mockResolvedValue({
    files: {
      ios: { 'bundle.js': Buffer.from('ios'), 'assets/icon.png': Buffer.from('icon') },
      web: { 'bundle.js': Buffer.from('web') },
    },
    sdkDependent: true,
  });
  const registry = mockRegistry({});
  expect(await runBuild(job, registry)).toEqual({
    files: [
      { platform: 'ios', path: 'bundle.js', body: Buffer.from('ios'), encoding: 'identity' },
      { platform: 'ios', path: 'assets/icon.png', body: Buffer.from('icon'), encoding: 'identity' },
      { platform: 'web', path: 'bundle.js', body: Buffer.from('web'), encoding: 'identity' },
    ],
    sdkDependent: true,
  });
  expect(installPackage).toHaveBeenCalledWith(job.pkg, { registry });
  expect(packageBundleWithScope).toHaveBeenCalledWith({ ...job, installed });
  expect(release).toHaveBeenCalledTimes(1);
});

it('releases the installed packages when bundling fails', async () => {
  packageBundleWithScope.mockRejectedValue(new Error('Bundling failed'));
  await expect(runBuild(job)).rejects.toThrow('Bundling failed');
  expect(installPackage).toHaveBeenCalledWith(job.pkg, { registry: undefined });
  expect(release).toHaveBeenCalledTimes(1);
});

it('fails when the check of the output fails', async () => {
  packageBundleWithScope.mockResolvedValue({
    files: { ios: { 'bundle.js': Buffer.from('ios') } },
    sdkDependent: false,
  });
  const failure = new PackageTooLargeError('Import single fonts');
  checkOutputSize.mockRejectedValueOnce(failure);
  await expect(runBuild(job)).rejects.toBe(failure);
  expect(checkOutputSize).toHaveBeenCalledWith(job, installed.cwd, [
    { platform: 'ios', path: 'bundle.js', body: Buffer.from('ios'), encoding: 'identity' },
  ]);
  expect(release).toHaveBeenCalledTimes(1);
});

it('converts unsupported specifiers from install or bundling to UnsupportedVersionPackageError and rethrows other errors', async () => {
  installPackage.mockRejectedValueOnce(
    new UnsupportedSpecifierError('fixture', 'dep', 'file:./local'),
  );
  await expect(runBuild(job)).rejects.toBeInstanceOf(UnsupportedVersionPackageError);

  installPackage.mockRejectedValueOnce(new Error('Registry unavailable'));
  await expect(runBuild(job)).rejects.toThrow('Registry unavailable');

  release.mockClear();
  packageBundleWithScope.mockRejectedValueOnce(
    new UnsupportedSpecifierError('missing-dependency', 'child', 'file:./child'),
  );
  await expect(runBuild(job)).rejects.toBeInstanceOf(UnsupportedVersionPackageError);
  expect(release).toHaveBeenCalledTimes(1);
});
