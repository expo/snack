import { beforeEach, describe, expect, it, mock } from 'bun:test';
import path from 'path';

const spawnAsync = mock();
mock.module('@expo/spawn-async', () => ({ default: spawnAsync }));
const {
  clone,
  getLatestHash,
  getLatestCommitDate,
  getCurrentHash,
}: typeof import('../clone') = require('../clone');

const repository = 'https://github.com/expo/expo.git';
const hash = '16a0b90a55d887c84ca793bdc52b6a526ff1420b';
const directory = '/tmp/repository';
const cwd = path.join(process.cwd(), directory);

beforeEach(() => {
  spawnAsync.mockReset().mockResolvedValue({ stdout: '' });
});

describe('clone', () => {
  it('clones repository with default branch', async () => {
    await clone(repository, undefined, '', directory);
    expect(spawnAsync).toHaveBeenCalledWith(
      'git',
      ['clone', '--single-branch', '--', repository, directory],
      expect.objectContaining({ env: expect.objectContaining({ GIT_ALLOW_PROTOCOL: 'https' }) }),
    );
  });

  it('clones repository with custom branch', async () => {
    await clone(repository, 'main', '', directory);
    expect(spawnAsync).toHaveBeenCalledWith(
      'git',
      ['clone', '--branch', 'main', '--', repository, directory],
      expect.objectContaining({ env: expect.objectContaining({ GIT_ALLOW_PROTOCOL: 'https' }) }),
    );
  });

  it.each([hash, 'refs/tags/v1.0.0', '--orphan=unexpected'])(
    'passes %s unchanged as the checkout reference',
    async (ref) => {
      await clone(repository, 'main', ref, directory);
      expect(spawnAsync.mock.calls[1]).toEqual([
        'git',
        ['checkout', '--detach', '--end-of-options', ref, '--'],
        { cwd, env: expect.objectContaining({ GIT_ALLOW_PROTOCOL: 'https' }) },
      ]);
      expect(spawnAsync).toHaveBeenCalledTimes(2);
    },
  );

  it('reports a repository or branch error when cloning fails', async () => {
    const cause = new Error('git clone failed');
    spawnAsync.mockRejectedValueOnce(cause);
    await expect(clone(repository, undefined, '', directory)).rejects.toMatchObject({
      message:
        'Unable to clone the repository. Check the repository URL, access permissions, and branch name.',
      cause,
    });
  });

  it.each([false, true])(
    'reports a checkout error and attempts cleanup (cleanup fails: %p)',
    async (cleanupFails) => {
      const cause = new Error('git checkout failed');
      spawnAsync.mockResolvedValueOnce({}).mockRejectedValueOnce(cause);
      if (cleanupFails) {
        spawnAsync.mockRejectedValueOnce(new Error('cleanup failed'));
      }
      await expect(clone(repository, 'main', 'missing-ref', directory)).rejects.toMatchObject({
        message:
          'Unable to check out the requested revision. Use a commit, branch, or tag that exists in the repository.',
        cause,
      });
      expect(spawnAsync.mock.calls[2]).toEqual(['rm', ['-rf', '--', directory]]);
    },
  );
});

describe('getLatestHash', () => {
  it('returns latest hash from git remote', async () => {
    spawnAsync.mockResolvedValue({ stdout: `${hash}\trefs/heads/main` });
    expect(await getLatestHash(repository, '')).toBe(hash);
    expect(spawnAsync).toHaveBeenCalledWith(
      'git',
      ['ls-remote', '--', repository, 'HEAD'],
      expect.objectContaining({ env: expect.objectContaining({ GIT_ALLOW_PROTOCOL: 'https' }) }),
    );
  });

  it('returns latest hash for custom branch', async () => {
    spawnAsync.mockResolvedValue({ stdout: `${hash}\trefs/heads/feature-a` });
    expect(await getLatestHash(repository, 'feature-a')).toBe(hash);
    expect(spawnAsync).toHaveBeenCalledWith(
      'git',
      ['ls-remote', '--', repository, 'feature-a'],
      expect.objectContaining({ env: expect.objectContaining({ GIT_ALLOW_PROTOCOL: 'https' }) }),
    );
  });
});

describe('remote hash validation', () => {
  it('accepts a SHA-256 object ID', async () => {
    const objectId = 'a'.repeat(64);
    spawnAsync.mockResolvedValueOnce({ stdout: `${objectId}\tHEAD\n` });
    expect(await getLatestHash(repository, '')).toBe(objectId);
  });

  it('uses the first matching remote ref', async () => {
    spawnAsync.mockResolvedValueOnce({
      stdout: `${hash}\trefs/heads/main\n${'b'.repeat(40)}\trefs/tags/main\n`,
    });
    expect(await getLatestHash(repository, 'main')).toBe(hash);
  });

  it.each(['', '\n'])('reports a missing ref for empty output %p', async (stdout) => {
    spawnAsync.mockResolvedValueOnce({ stdout });
    await expect(getLatestHash(repository, 'missing')).rejects.toThrow(
      'No matching commit was found. Check the branch or tag name and that the repository is not empty.',
    );
  });

  it.each([
    '--orphan=unexpected',
    'HEAD',
    'abc123',
    'z'.repeat(40),
    'a'.repeat(41),
    'a'.repeat(63),
    'a'.repeat(65),
    `${hash} extra`,
  ])('rejects an invalid remote object ID: %s', async (value) => {
    spawnAsync.mockResolvedValueOnce({ stdout: `${value}\tHEAD\n` });
    await expect(getLatestHash(repository, '')).rejects.toThrow(
      'The repository returned an invalid commit ID.',
    );
  });

  it('preserves the cause of a repository lookup failure', async () => {
    const cause = new Error('git ls-remote failed');
    spawnAsync.mockRejectedValueOnce(cause);
    await expect(getLatestHash(repository, '')).rejects.toMatchObject({
      message: 'Unable to read the repository. Check the repository URL and access permissions.',
      cause,
    });
  });
});

describe('getLatestCommitDate', () => {
  const timestamp = 'Thu Nov 5 06:27:50 2020 -0500';

  it('returns latest git timestamp', async () => {
    spawnAsync.mockResolvedValue({ stdout: timestamp });
    expect(await getLatestCommitDate(directory)).toBe(timestamp);
    expect(spawnAsync).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['log', '-1']),
      expect.objectContaining({ cwd }),
    );
  });
});

describe('untrusted Git arguments', () => {
  const optionLikeRepository = '--upload-pack=unexpected-command';

  it.each([undefined, '--upload-pack=unexpected-command'])(
    'keeps the repository after the option boundary when cloning branch %p',
    async (branch) => {
      await clone(optionLikeRepository, branch, '', directory);
      expect(spawnAsync).toHaveBeenCalledWith(
        'git',
        branch
          ? ['clone', '--branch', branch, '--', optionLikeRepository, directory]
          : ['clone', '--single-branch', '--', optionLikeRepository, directory],
        expect.any(Object),
      );
    },
  );

  it('keeps option-like repository and branch values after the ls-remote option boundary', async () => {
    const branch = '--upload-pack=unexpected-command';
    spawnAsync.mockResolvedValueOnce({ stdout: `${hash}\tHEAD` });
    expect(await getLatestHash(optionLikeRepository, branch)).toBe(hash);
    expect(spawnAsync).toHaveBeenCalledWith(
      'git',
      ['ls-remote', '--', optionLikeRepository, branch || 'HEAD'],
      expect.any(Object),
    );
  });
});

describe('getCurrentHash', () => {
  it('reads the checked out commit ID', async () => {
    spawnAsync.mockResolvedValueOnce({ stdout: `${hash}\n` });
    expect(await getCurrentHash(directory)).toBe(hash);
    expect(spawnAsync).toHaveBeenCalledWith('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
      cwd,
      env: expect.objectContaining({ GIT_ALLOW_PROTOCOL: 'https' }),
    });
  });
  it('rejects output that cannot be used as a commit ID', async () => {
    spawnAsync.mockResolvedValueOnce({ stdout: '../outside' });
    await expect(getCurrentHash(directory)).rejects.toThrow('invalid commit ID');
  });
});
