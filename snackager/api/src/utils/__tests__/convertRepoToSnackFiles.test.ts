import { afterEach, beforeEach, expect, it, type Mock, mock, spyOn } from 'bun:test';
import type FormData from 'form-data';
import fs from 'fs';
import { PassThrough } from 'node:stream';
import { text } from 'node:stream/consumers';
import os from 'os';
import path from 'path';

import {
  cacheObj,
  clone,
  getCachedObj,
  getCurrentHash,
  getLatestCommitDate,
  getLatestHash,
  Snack,
} from './helpers/git';
import { getGitSnackObj } from '../convertRepoToSnack';

const commit = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const date = 'Wed Jan 1 12:00:00 2020 +0000';
const mebibyte = 1024 * 1024;
const mkdtemp = fs.promises.mkdtemp;
let root: string;
let upload: Mock<(multipart: string) => Promise<string>>;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-files-'));
  spyOn<{ mkdtemp(prefix: string): Promise<string> }, 'mkdtemp'>(
    fs.promises,
    'mkdtemp',
  ).mockImplementation(() =>
    mkdtemp(path.join(root, 'import-')).then((dirname) => path.relative(process.cwd(), dirname)),
  );
  getLatestHash.mockResolvedValue(commit);
  getCurrentHash.mockResolvedValue(commit);
  getLatestCommitDate.mockResolvedValue(date);
  getCachedObj.mockResolvedValue(undefined);
  upload = mock(async () => 'https://snack-code-uploads.example/icon.png');
  Snack.mockImplementation(() => ({
    uploadAssetAsync: async (form: FormData): Promise<string> => {
      const body = new PassThrough();
      form.on('error', (e) => body.destroy(e)).pipe(body);
      return upload(await text(body));
    },
  }));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

// Clone a repository with these files, each a string or a size in bytes
function cloneRepository(files: Record<string, string | number>): void {
  clone.mockImplementation(async (_repo, _branch, _hash, dirname) => {
    for (const [name, contents] of Object.entries(files)) {
      const filename = path.join(dirname, name);
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      if (typeof contents === 'number') {
        fs.writeFileSync(filename, '');
        fs.truncateSync(filename, contents);
      } else {
        fs.writeFileSync(filename, contents);
      }
    }
  });
}

it('imports code and uploads assets, skipping hidden files, the manifest, installed packages and files over 10 MiB', async () => {
  cloneRepository({
    'package.json': '{"name":"demo"}',
    'App.js': 'export default 42;',
    LICENSE: 'MIT',
    'src/screens/Home.tsx': 'export {};',
    'assets/icon.png': 'PNG',
    '.eslintrc.js': 'module.exports = {};',
    '.github/workflows/ci.yml': 'on: push',
    'node_modules/lodash/index.js': 'module.exports = {};',
    'src/node_modules/local/index.js': 'module.exports = {};',
    'data/limit.json': 10 * mebibyte,
    'data/oversized.json': 10 * mebibyte + 1,
  });

  const result = await getGitSnackObj('https://github.com/expo/example', '/', '', 'latest', true);

  expect(result).toEqual({
    files: {
      'App.js': { type: 'CODE', contents: 'export default 42;' },
      LICENSE: { type: 'CODE', contents: 'MIT' },
      'src/screens/Home.tsx': { type: 'CODE', contents: 'export {};' },
      'assets/icon.png': { type: 'ASSET', contents: 'https://snack-code-uploads.example/icon.png' },
      'data/limit.json': { type: 'CODE', contents: expect.any(String) },
    },
    dependencies: {},
    sdkVersion: null,
    date,
  });
  expect(result.files['data/limit.json'].contents).toHaveLength(10 * mebibyte);
  expect(upload).toHaveBeenCalledTimes(1);
  const [[multipart]] = upload.mock.calls;
  expect(multipart).toContain('name="asset"; filename="icon.png"');
  expect(multipart).toContain('\r\n\r\nPNG\r\n');
});

it('reports an asset that fails to upload and removes the clone', async () => {
  cloneRepository({ 'package.json': '{}', 'assets/icon.png': 'PNG' });
  upload.mockRejectedValue(new Error('Upload failed'));

  await expect(
    getGitSnackObj('https://github.com/expo/example', '/', '', 'latest', true),
  ).rejects.toThrow('Error generating snackObj: Error parsing files: Upload failed');
  expect(fs.readdirSync(root)).toEqual([]);
});

it('imports a requested revision from its first clone and caches it under the resolved commit', async () => {
  cloneRepository({ 'package.json': '{"dependencies":{"expo":"~50.0.20"}}', 'App.js': '' });

  const result = await getGitSnackObj('https://github.com/expo/example', undefined, 'main', 'v1');

  expect(result).toMatchObject({ dependencies: { expo: '~50.0.20' }, sdkVersion: '50.0.0' });
  expect(clone.mock.calls).toEqual([
    ['https://github.com/expo/example', 'main', 'v1', expect.stringMatching(/repository$/)],
  ]);
  const temporaryPath = path.dirname(clone.mock.calls[0][3]);
  expect(getCurrentHash).toHaveBeenCalledWith(path.join(temporaryPath, 'repository'));
  expect(getLatestCommitDate).toHaveBeenCalledWith(path.join(temporaryPath, commit));
  expect(cacheObj).toHaveBeenCalledWith(
    result,
    `git-v2:github.com%2Fexpo%2Fexample:%2F@main!${commit}`,
  );
});
