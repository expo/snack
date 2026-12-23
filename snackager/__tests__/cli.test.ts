import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { runProgram } from '../shared/__tests__/helpers/runProgram';
import config from '../api/src/config';
import logger from '../shared/logger';
import { spyOnFetch } from '../shared/__tests__/helpers/spyOnFetch';

const installPackage = mock();
const packageBundle = mock();
mock.module('../builder/src/utils/installPackage', () => ({ default: installPackage }));
mock.module('../builder/src/utils/packageBundle', () => ({ default: packageBundle }));
const { main }: typeof import('../cli') = require('../cli');

const { argv } = process;
const manifest = { name: 'fixture', version: '1.0.0', peerDependencies: { react: '*' } };
let root: string;
let release: ReturnType<typeof mock>;

beforeEach(() => {
  process.env = { ...process.env };
  delete process.env.DEBUG_LOCAL_FILES;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-cli-'));
  spyOn(os, 'tmpdir').mockReturnValue(root);
  spyOnFetch().mockImplementation(async (url) =>
    String(url) === `${config.registry}/fixture`
      ? Response.json({
          name: 'fixture',
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': {} },
        })
      : Response.json(manifest),
  );
  release = mock(async () => {});
  installPackage.mockResolvedValue({ view: { release } });
});

afterEach(() => {
  process.argv = argv;
  fs.rmSync(root, { recursive: true, force: true });
});

it('bundles the package for the requested platforms into a fresh directory with local files', async () => {
  const workdir = path.join(fs.realpathSync(root), 'fixture');
  fs.mkdirSync(workdir);
  fs.writeFileSync(path.join(workdir, 'stale.js'), '');
  packageBundle.mockResolvedValue({
    ios: { 'bundle.js': Buffer.from('require("react")'), 'assets/0a/icon.png': Buffer.from('PNG') },
  });
  const info = spyOn(logger, 'info').mockImplementation(() => true);
  process.argv = [argv[0], 'cli.js', 'fixture@1.0.0', 'ios'];

  await main();

  expect(process.env.DEBUG_LOCAL_FILES).toBe('1');
  expect(installPackage).toHaveBeenCalledWith(manifest);
  expect(packageBundle).toHaveBeenCalledWith({
    pkg: manifest,
    platforms: ['ios'],
    base: 'nonsense',
    deep: undefined,
    externalDependencies: { react: '*' },
    installed: { view: { release } },
  });
  expect(release).toHaveBeenCalledTimes(1);
  expect(fs.readdirSync(workdir).sort()).toEqual(['ios-assets', 'ios-bundle.js']);
  expect(fs.readFileSync(path.join(workdir, 'ios-bundle.js'), 'utf8')).toBe('require("react")');
  expect(fs.readFileSync(path.join(workdir, 'ios-assets', '0a', 'icon.png'), 'utf8')).toBe('PNG');
  expect(info).toHaveBeenCalledWith(
    { file: path.join(workdir, 'ios-bundle.js'), externals: ['react'], size: 16 },
    'wrote file to ios-bundle.js',
  );
});

it('bundles every platform without a platform argument and releases the install when bundling fails', async () => {
  packageBundle.mockRejectedValue(new Error('Cannot resolve entry'));
  process.argv = [argv[0], 'cli.js', 'fixture'];

  await expect(main()).rejects.toThrow('Cannot resolve entry');
  expect(packageBundle).toHaveBeenCalledWith(
    expect.objectContaining({ platforms: ['ios', 'android', 'web'] }),
  );
  expect(release).toHaveBeenCalledTimes(1);
});

it('requires a package spec', async () => {
  process.argv = [argv[0], 'cli.js'];
  await expect(main()).rejects.toThrow('failed to provide package spec');
  expect(installPackage).not.toHaveBeenCalled();
});

it('writes bunyan records and reports a failure when run as the program', async () => {
  const program = runProgram('cli.ts', ['Not A Package']);
  const [output, failure, code] = await Promise.all([
    new Response(program.stdout).text(),
    new Response(program.stderr).text(),
    program.exited,
  ]);
  const records = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(records).toContainEqual(expect.objectContaining({ msg: 'working on Not A Package' }));
  expect(failure).toContain("Module 'Not A Package' is not a valid package name");
  expect(code).toBe(0);
}, 10_000);
