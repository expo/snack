import { expect, it, mock } from 'bun:test';

import { mockRegistry } from '../../utils/__tests__/helpers/mockRegistry';
import type { InstalledPackage } from '../../utils/installDependencies';
import type { BuildJob } from '../runBuild';

const release = mock(async () => {});
const installed = { view: { release } } as unknown as InstalledPackage;
const installPackage = mock(async () => installed);
const packageBundle = mock();
mock.module('../../utils/installPackage', () => ({ default: installPackage }));
mock.module('../../utils/packageBundle', () => ({ default: packageBundle }));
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
  packageBundle.mockResolvedValue({
    ios: { 'bundle.js': Buffer.from('ios'), 'assets/icon.png': Buffer.from('icon') },
    web: { 'bundle.js': Buffer.from('web') },
  });
  const registry = mockRegistry({});
  expect(await runBuild(job, registry)).toEqual([
    { platform: 'ios', path: 'bundle.js', body: Buffer.from('ios'), encoding: 'identity' },
    { platform: 'ios', path: 'assets/icon.png', body: Buffer.from('icon'), encoding: 'identity' },
    { platform: 'web', path: 'bundle.js', body: Buffer.from('web'), encoding: 'identity' },
  ]);
  expect(installPackage).toHaveBeenCalledWith(job.pkg, { registry });
  expect(packageBundle).toHaveBeenCalledWith({ ...job, installed });
  expect(release).toHaveBeenCalledTimes(1);
});

it('releases the installed packages when bundling fails', async () => {
  packageBundle.mockRejectedValue(new Error('Bundling failed'));
  await expect(runBuild(job)).rejects.toThrow('Bundling failed');
  expect(installPackage).toHaveBeenCalledWith(job.pkg, { registry: undefined });
  expect(release).toHaveBeenCalledTimes(1);
});
