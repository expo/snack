import { beforeEach, expect, it, mock } from 'bun:test';
import fs from 'fs';
import path from 'path';

import {
  cacheObj,
  getCachedObj,
  getLatestCommitDate,
  getLatestHash,
  mockCloneDirectory,
} from './helpers/git';

const readFile = mock();
const readdirSync = mock();
const statSync = mock();
const fixtureFs = { ...fs, readFile, readdirSync, statSync };
mock.module('fs', () => ({ default: fixtureFs }));
const { getGitSnackObj }: typeof import('../convertRepoToSnack') = require('../convertRepoToSnack');

beforeEach(() => {
  mockCloneDirectory();
  getLatestHash.mockResolvedValue('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  getCachedObj.mockResolvedValue(undefined);
  getLatestCommitDate.mockResolvedValue('Wed Jan 1 12:00:00 2020 +0000');
});

function mockRepository(files: Record<string, string>): void {
  readFile.mockImplementation((filename, encoding, callback) => {
    const contents = files[path.basename(filename)];
    callback(contents === undefined ? new Error('File not found') : null, contents);
  });
  readdirSync.mockReturnValue(
    Object.keys(files).map((name) => ({ name, isFile: () => true, isDirectory: () => false })),
  );
  statSync.mockReturnValue({ size: 100 });
}

it('uses the Expo dependency instead of a conflicting app SDK version', async () => {
  mockRepository({
    'package.json': JSON.stringify({ dependencies: { expo: '~50.0.20' } }),
    'app.json': JSON.stringify({ expo: { sdkVersion: '22.0.0' } }),
  });

  const result = await getGitSnackObj('https://example.invalid/repo.git', '/', 'main', 'latest');

  expect(result.sdkVersion).toBe('50.0.0');
  expect(cacheObj).toHaveBeenCalledWith(result, expect.any(String));
});

it.each(['app.config.js', 'app.config.ts', 'plugin.js'])(
  'imports %s as source without loading Expo config',
  async (filename) => {
    const source = 'throw new Error("Config must not be evaluated");';
    mockRepository({
      'package.json': JSON.stringify({ dependencies: { expo: '~50.0.20' } }),
      'app.json': JSON.stringify({ expo: { sdkVersion: '22.0.0', plugins: ['./plugin.js'] } }),
      [filename]: source,
    });

    const result = await getGitSnackObj('https://example.invalid/repo.git', '/', 'main', 'latest');

    expect(result.sdkVersion).toBe('50.0.0');
    expect(result.files[filename]).toEqual({ type: 'CODE', contents: source });
  },
);
