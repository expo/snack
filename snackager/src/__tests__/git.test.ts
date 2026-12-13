import { describe, expect, it, mock } from 'bun:test';

const sdk = { ...require('snack-sdk') } as typeof import('snack-sdk');
const { defaultConfig } = sdk;
const Snack = mock();
const getGitSnackObj = mock();
mock.module('snack-sdk', () => ({ ...sdk, Snack }));
mock.module('../utils/convertRepoToSnack', () => ({ getGitSnackObj }));
const { default: git, importAsync }: typeof import('../git') = require('../git');

it('rejects all requests while git imports are disabled', async () => {
  const res = { status: mock(), end: mock() };
  const repo = 'https://github.com/expo/snack.git';
  await git({ url: `/git?${new URLSearchParams({ repo })}` } as any, res as any);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(res.end).toHaveBeenCalledWith('Git imports have been temporarily disabled.');
  expect(getGitSnackObj).not.toHaveBeenCalled();
});

// TODO: re-enable when git imports are enabled again, see `src/git.ts`
describe.skip('/git request handler', () => {
  it.each([
    'http://github.com/expo/snack',
    'git@github.com:expo/snack.git',
    '/tmp/repo',
    'ext::command',
    'https::github.com/expo/snack',
    'https://',
    '',
  ])('rejects non-HTTPS repository %s before importing', async (repo) => {
    const res = { status: mock(), end: mock() };
    await git({ url: `/git?${new URLSearchParams({ repo })}` } as any, res as any);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(getGitSnackObj).not.toHaveBeenCalled();
  });

  it('accepts an HTTPS GitHub repository', async () => {
    getGitSnackObj.mockRejectedValueOnce(new Error('stop after validation'));
    const res = { status: mock(), end: mock() };
    const repo = 'https://github.com/expo/snack.git';
    await git({ url: `/git?${new URLSearchParams({ repo })}` } as any, res as any);
    expect(getGitSnackObj).toHaveBeenCalledWith(repo, undefined, undefined, undefined, false);
  });

  it.each([
    'subpath=src/../outside',
    'branch=main&branch=other',
    'hash=a&hash=b',
    'subpath=a&subpath=b',
  ])('rejects invalid query parameters: %s', async (query) => {
    const res = { status: mock(), end: mock() };
    await git({ url: `/git?repo=https://github.com/expo/snack&${query}` } as any, res as any);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(getGitSnackObj).not.toHaveBeenCalled();
  });
});

it.each([
  [null, defaultConfig.sdkVersion],
  ['22.0.0', defaultConfig.sdkVersion],
  ['50.0.0', '50.0.0'],
])(
  'applies the supported SDK check to detected version "%p"',
  async (sdkVersion, expectedVersion) => {
    getGitSnackObj.mockResolvedValueOnce({
      files: {},
      dependencies: {},
      sdkVersion,
      date: 'Wed Jan 1 12:00:00 2020 +0000',
    });
    const saveAsync = mock().mockResolvedValue({ id: 'test-snack' });
    Snack.mockImplementation(() => ({ saveAsync }));

    expect(await importAsync({ repo: 'https://example.invalid/repo.git' })).toBe('test-snack');
    expect(Snack).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sdkVersion: expectedVersion,
      }),
    );
  },
);
