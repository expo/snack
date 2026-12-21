import type spawn from '@expo/spawn-async';
import { describe, expect, it, mock, setDefaultTimeout, spyOn } from 'bun:test';
import FormData from 'form-data';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SDKVersion, setSnackSDKFetch, SnackFiles } from 'snack-sdk';

import '../api/src/external/__mocks__/aws';

const spawnAsyncPath = require.resolve('@expo/spawn-async', {
  paths: [path.resolve(__dirname, '../api')],
});
const spawnAsyncModule: { default: typeof spawn } = require(spawnAsyncPath);
const spawnAsync = spawnAsyncModule.default ?? (spawnAsyncModule as unknown as typeof spawn);

// These fixtures use local repositories; only this test file permits the file transport.
mock.module(spawnAsyncPath, () => {
  return {
    default: (command: string, args: string[], options: any) =>
      spawnAsync(
        command,
        args,
        command === 'git' && options?.env?.GIT_ALLOW_PROTOCOL
          ? { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: 'file' } }
          : options,
      ),
  };
});

const { importAsync }: typeof import('../api/src/git') = require('../api/src/git');

const SAVE_ID = '7777771777';
const ASSET_URL = 'https://myuploadedasset.com/777';

// The main SDK version to use in testing,
// this should type-fail when needs upgrade.
const sdkVersion: SDKVersion = '50.0.0';

setDefaultTimeout(50000);

const mockedFetch = mock(
  async (url: string, options: { headers: Record<string, string>; body: unknown }) => {
    let json = {};
    if (url.endsWith('bundledNativeModules.json')) {
      json = {};
    } else if (url.endsWith('/save')) {
      options.body = JSON.parse(String(options.body));
      json = { id: SAVE_ID };
    } else if (url.endsWith('/uploadAsset')) {
      json = { url: ASSET_URL };
    }
    return {
      ok: true,
      status: 200,
      json: async () => json,
    };
  },
);

setSnackSDKFetch(mockedFetch as unknown as typeof globalThis.fetch);

describe('git', () => {
  it('uses the resolved commit ID for a revision containing slashes', async () => {
    const repoPath = await createRepo({ name: 'resolved-ref', sdkVersion });
    await spawnAsync('git', ['tag', 'release/example'], { cwd: repoPath });
    const { stdout } = await spawnAsync('git', ['rev-parse', 'HEAD'], { cwd: repoPath });
    const rename = spyOn(fs.promises, 'rename');
    try {
      expect(
        await importAsync({
          repo: repoPath,
          hash: 'refs/tags/release/example',
          noCache: true,
        }),
      ).toBe(SAVE_ID);
      expect(rename).toHaveBeenCalledWith(
        expect.stringMatching(/^clones\/import-[^/]+\/repository$/),
        expect.stringMatching(new RegExp(`/${stdout.trim()}$`)),
      );
      const destination = rename.mock.calls[0][1];
      expect(fs.existsSync(destination)).toBe(false);
    } finally {
      rename.mockRestore();
    }
  });

  it('isolates simultaneous imports of the same commit', async () => {
    const repo = await createRepo({ name: 'concurrent-import', sdkVersion });
    expect(
      await Promise.all([
        importAsync({ repo, noCache: true }),
        importAsync({ repo, noCache: true }),
      ]),
    ).toEqual([SAVE_ID, SAVE_ID]);
  });

  it('imports basic repository', async () => {
    const repoPath = await createRepo({
      name: 'test1',
      sdkVersion,
    });
    const id = await importAsync({
      repo: repoPath,
      noCache: true,
    });
    expect(id).toBe(SAVE_ID);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch.mock.calls[0]).toMatchSnapshot();
  });

  it('saves imports with the git account access token', async () => {
    const repoPath = await createRepo({
      name: 'test1',
      sdkVersion,
    });
    await importAsync({
      repo: repoPath,
      noCache: true,
    });
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch.mock.calls[0][1].headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-git-token',
    });
  });

  it('imports repository with no sdkVersion', async () => {
    const repoPath = await createRepo({
      name: 'test2',
      sdkVersion: undefined,
    });
    const id = await importAsync({
      repo: repoPath,
      noCache: true,
    });
    expect(id).toBe(SAVE_ID);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch.mock.calls[0]).toMatchSnapshot();
  });

  it('imports repository with too old sdkVersion', async () => {
    const repoPath = await createRepo({
      name: 'test3',
      sdkVersion: '22.0.0',
      dependencies: { expo: '~22.0.0', 'expo-asset': 'latest' },
    });
    const id = await importAsync({
      repo: repoPath,
      noCache: true,
    });
    expect(id).toBe(SAVE_ID);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch.mock.calls[0]).toMatchSnapshot();
  });

  it('imports repository without app.json', async () => {
    const repoPath = await createRepo({
      name: 'some-example',
      sdkVersion,
      appConfig: 'none',
    });
    const id = await importAsync({
      repo: repoPath,
      noCache: true,
    });
    expect(id).toBe(SAVE_ID);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch.mock.calls[0]).toMatchSnapshot();
  });

  it('imports repository with app.config.js', async () => {
    const repoPath = await createRepo({
      name: 'some-example',
      sdkVersion,
      appConfig: 'app.config.js',
    });
    const id = await importAsync({
      repo: repoPath,
      noCache: true,
    });
    expect(id).toBe(SAVE_ID);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch.mock.calls[0]).toMatchSnapshot();
  });

  it('imports repository with assets', async () => {
    const repoPath = await createRepo({
      name: 'some-example',
      sdkVersion,
      extraFiles: {
        'assets/image.png': {
          type: 'ASSET',
          contents: createAsset('image.png', 'hi'),
        },
      },
    });
    const id = await importAsync({
      repo: repoPath,
      noCache: true,
    });
    expect(id).toBe(SAVE_ID);
    expect(mockedFetch).toHaveBeenCalledTimes(2);
    expect(mockedFetch.mock.calls[0][0]).toMatchSnapshot();
    expect(mockedFetch.mock.calls[1]).toMatchSnapshot();
  });

  it('imports repository created with main branch', async () => {
    const repoPath = await createRepo({
      name: 'test1',
      sdkVersion,
      branch: 'main',
    });
    const id = await importAsync({
      repo: repoPath,
      noCache: true,
    });
    expect(id).toBe(SAVE_ID);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch.mock.calls[0]).toMatchSnapshot();
  });

  it('imports repository with custom branch', async () => {
    const repoPath = await createRepo({
      name: 'test1',
      sdkVersion,
      branch: 'feature-a',
    });
    const id = await importAsync({
      repo: repoPath,
      branch: 'feature-a',
      noCache: true,
    });
    expect(id).toBe(SAVE_ID);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
    expect(mockedFetch.mock.calls[0]).toMatchSnapshot();
  });

  it('fails to import repository with wrong branch', async () => {
    const repoPath = await createRepo({
      name: 'test1',
      sdkVersion,
      branch: 'feature-a',
    });
    await expect(
      importAsync({
        repo: repoPath,
        branch: 'feature-b',
        noCache: true,
      }),
    ).rejects.toThrow('No matching commit was found.');
  });

  it('ignores files under `node_modules`', async () => {
    const repoPath = await createRepo({
      name: 'test-node-modules',
      sdkVersion,
      branch: 'node-modules-filter',
      extraFiles: {
        'node_modules/some-module/index.js': {
          type: 'CODE',
          contents: 'console.log("Hello World");',
        },
        'project/node_modules/other-module/index.js': {
          type: 'CODE',
          contents: 'console.log("Hello World");',
        },
      },
    });
    const id = await importAsync({
      repo: repoPath,
      branch: 'node-modules-filter',
      noCache: true,
    });

    expect(id).toBe(SAVE_ID);
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    const requestOptions = mockedFetch.mock.calls[0][1];
    const requestCode = (requestOptions.body as { code: SnackFiles })?.code;

    expect(requestCode['node_modules/some-module/index.js']).toBeUndefined();
    expect(requestCode['project/node_modules/other-module/index.js']).toBeUndefined();
  });
});

async function createRepo(config: {
  name: string;
  sdkVersion: string | undefined;
  dependencies?: { [name: string]: string };
  appConfig?: 'app.json' | 'app.config.js' | 'none';
  extraFiles?: SnackFiles;
  branch?: string;
}): Promise<string> {
  const {
    name,
    sdkVersion,
    dependencies,
    appConfig = 'app.json',
    extraFiles = {},
    branch,
  } = config;
  const expoConfig = { name, sdkVersion };
  const files = {
    ...(appConfig === 'app.json' ? { 'app.json': JSON.stringify({ expo: expoConfig }) } : {}),
    ...(appConfig === 'app.config.js'
      ? { 'app.config.js': `export default ${JSON.stringify(expoConfig)};` }
      : {}),
    'App.js': `console.log('Hello World');`,
    ...extraFiles,
    'package.json': JSON.stringify({
      name,
      dependencies: dependencies ?? {
        'react-native': '0.68.2',
        expo: '~50.0.0',
        'expo-asset': 'latest',
      },
    }),
  };

  // Create project dir with files
  const workdir = path.join(
    fs.realpathSync(os.tmpdir()),
    'snackager',
    '__integration-tests__',
    'git',
    name,
  );
  try {
    await fs.promises.rm(workdir, { recursive: true, force: true });
  } catch {}
  fs.mkdirSync(workdir, { recursive: true });
  Object.keys(files).map((filename) => {
    const fullpath = path.join(workdir, filename);
    if (!fs.existsSync(path.dirname(fullpath))) {
      fs.mkdirSync(path.dirname(fullpath), { recursive: true });
    }
    fs.writeFileSync(fullpath, String(files[filename].contents ?? files[filename]));
  });

  // Convert it into a git repository
  const commitDate = '2020-01-01T12:00:00.000Z';
  await spawnAsync('git', ['init'], { cwd: workdir });
  await spawnAsync('git', ['add', '--all'], { cwd: workdir });
  await spawnAsync('git', ['config', 'user.email', 'ci@expo.com'], { cwd: workdir });
  await spawnAsync('git', ['config', 'user.name', 'CI'], { cwd: workdir });
  await spawnAsync('git', ['add', '--all'], { cwd: workdir });
  await spawnAsync('git', ['commit', '--date', commitDate, '--message', 'Initial'], {
    cwd: workdir,
    env: {
      ...process.env,
      GIT_COMMITTER_DATE: commitDate,
    },
  });

  // Rename branch afterwards. This approach works for git versions prior to 2.28
  // https://stackoverflow.com/a/42871621
  if (branch) {
    await spawnAsync('git', ['branch', '-m', branch], { cwd: workdir });
  }

  return workdir;
}

function createAsset(name: string, contents: string): any {
  const formData = new FormData();
  formData.append('asset', contents, name);
  return formData;
}
