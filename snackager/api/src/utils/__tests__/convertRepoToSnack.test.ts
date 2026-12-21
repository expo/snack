import { beforeEach, expect, it } from 'bun:test';
import fs from 'fs';

import {
  clone,
  getCurrentHash,
  getLatestCommitDate,
  getLatestHash,
  getCachedObj,
  mockCloneDirectory,
} from './helpers/git';
import { getGitSnackObj } from '../convertRepoToSnack';

let remove: ReturnType<typeof mockCloneDirectory>;
const commit = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const cached = { files: {}, dependencies: {}, sdkVersion: '', date: '' };

beforeEach(() => {
  remove = mockCloneDirectory();
  getCurrentHash.mockResolvedValue(commit);
  getCachedObj.mockResolvedValue(cached);
});

it('uses the resolved commit for cache keys and keeps the raw revision out of paths', async () => {
  const ref = '../outside';
  expect(await getGitSnackObj('https://github.com/expo/example', '/', '', ref)).toBe(cached);
  expect(clone).toHaveBeenCalledWith(
    'https://github.com/expo/example',
    '',
    ref,
    'clones/import-random/repository',
  );
  expect(getCurrentHash).toHaveBeenCalledWith('clones/import-random/repository');
  expect(getCachedObj).toHaveBeenCalledWith(
    `git-v2:github.com%2Fexpo%2Fexample:%2F@master!${commit}`,
  );
  expect(fs.promises.rm).toHaveBeenCalledWith('clones/import-random', {
    recursive: true,
    force: true,
  });
});

it('cleans up when resolution fails', async () => {
  getCurrentHash.mockRejectedValueOnce(new Error('invalid revision'));
  await expect(getGitSnackObj('https://github.com/expo/example', '/', '', 'bad')).rejects.toThrow(
    'invalid revision',
  );
  expect(getCachedObj).not.toHaveBeenCalled();
  expect(fs.promises.rm).toHaveBeenCalled();
});

it.each(['../outside', 'src/../outside', 'src/..\\outside'])(
  'rejects unsafe subpath %s before doing work',
  async (subpath) => {
    await expect(getGitSnackObj('https://github.com/expo/example', subpath)).rejects.toThrow(
      'must not be ".."',
    );
    expect(clone).not.toHaveBeenCalled();
    expect(getCachedObj).not.toHaveBeenCalled();
    expect(fs.promises.mkdir).not.toHaveBeenCalled();
  },
);

it('rejects a subpath given more than once, which a query string parses as a list', async () => {
  await expect(
    getGitSnackObj('https://github.com/expo/example', ['apps', 'demo'] as never),
  ).rejects.toThrow('must not be ".."');
  expect(fs.promises.mkdir).not.toHaveBeenCalled();
});

it('preserves the original error if cleanup fails', async () => {
  getCurrentHash.mockRejectedValueOnce(new Error('invalid revision'));
  remove.mockRejectedValueOnce(new Error('cleanup failed'));
  await expect(getGitSnackObj('https://github.com/expo/example', '/', '', 'bad')).rejects.toThrow(
    'invalid revision',
  );
});

it.each(['src/foo..bar', 'src/..hidden'])(
  'allows dots within a subpath component: %s',
  async (subpath) => {
    expect(await getGitSnackObj('https://github.com/expo/example', subpath, '', 'HEAD')).toBe(
      cached,
    );
    expect(getCachedObj).toHaveBeenCalled();
  },
);

it.each([
  ['Error getting latest hash', getLatestHash, 'latest'],
  ['Error cloning repo', clone, 'HEAD'],
  ['Error cloning repo', clone, 'latest'],
  ['Error resolving repo revision', getCurrentHash, 'HEAD'],
  ['Error getting repo date', getLatestCommitDate, 'latest'],
] as const)('preserves the cause when reporting "%s"', async (context, operation, revision) => {
  const cause = new Error('underlying failure');
  getLatestHash.mockResolvedValue(commit);
  operation.mockRejectedValueOnce(cause);
  await expect(
    getGitSnackObj('https://github.com/expo/example', '/', '', revision, true),
  ).rejects.toMatchObject({
    message: `${context}: underlying failure`,
    cause,
  });
});
