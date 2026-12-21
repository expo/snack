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
// eslint-disable-next-line bun:test/no-disabled-tests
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

describe('the Snack an import saves', () => {
  const repo = 'https://github.com/expo/snack.git';

  function importRepository(
    options: Parameters<typeof importAsync>[0],
    dependencies: Record<string, string> = {},
  ): Promise<string> {
    getGitSnackObj.mockResolvedValueOnce({
      files: {},
      dependencies,
      sdkVersion: '50.0.0',
      date: 'Wed Jan 1 12:00:00 2020 +0000',
    });
    Snack.mockImplementation(() => ({ saveAsync: async () => ({ id: 'test-snack' }) }));
    return importAsync(options);
  }

  it.each([
    { options: { repo }, subpath: undefined, name: 'github.com/expo/snack' },
    {
      options: { repo, subpath: '/', branch: 'main' },
      subpath: '/',
      name: 'github.com/expo/snack',
    },
    {
      options: { repo, subpath: '//apps/demo/', branch: 'master' },
      subpath: 'apps/demo',
      name: 'github.com/expo/snack:apps/demo',
    },
    {
      options: { repo, branch: 'feature/login' },
      subpath: undefined,
      name: 'github.com/expo/snack@feature/login',
    },
    { options: { repo: '/srv/repositories/demo' }, subpath: undefined, name: 'demo' },
  ])('names it $name and dates it by the commit', async ({ options, subpath, name }) => {
    expect(await importRepository(options)).toBe('test-snack');
    expect(getGitSnackObj).toHaveBeenLastCalledWith(
      options.repo,
      subpath,
      options.branch,
      undefined,
      undefined,
    );
    expect(Snack).toHaveBeenLastCalledWith(
      expect.objectContaining({ name, description: `${name} @ Jan 1, 2020` }),
    );
  });

  it("leaves out the SDK's core modules, which every Snack has", async () => {
    await importRepository(
      { repo },
      { react: '18.2.0', 'expo-constants': '~15.4.0', lodash: '^4.17.21' },
    );
    expect(Snack).toHaveBeenLastCalledWith(
      expect.objectContaining({
        dependencies: {
          'expo-constants': { version: '~15.4.0' },
          lodash: { version: '^4.17.21' },
        },
      }),
    );
  });
});
