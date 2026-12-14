import { expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { mockRegistry } from './helpers/mockRegistry';
import installDependencies from '../installDependencies';
import installPackage from '../installPackage';

it('installs newly discovered peer or subpath dependencies into the smolpm view', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snackager-deps-'));
  let installed: Awaited<ReturnType<typeof installPackage>> | undefined;
  try {
    const registry = mockRegistry({
      fixture: { files: { 'index.js': 'module.exports = "fixture";' } },
      '@scope/peer': { files: { 'index.js': 'module.exports = "peer";' } },
    });

    installed = await installPackage({ name: 'fixture', version: '1.0.0' }, { registry, storeDir });
    const prevMountRoot = installed.mountRoot;

    const view = await installDependencies(
      { name: 'fixture', version: '1.0.0' } as any,
      installed,
      {
        '@scope/peer': '1.0.0',
      },
    );

    expect(view).toBe(installed.view);
    expect(installed.mountRoot.startsWith('/__smolpm__/')).toBe(true);
    expect(installed.mountRoot).not.toBe(prevMountRoot);
    expect(installed.cwd).toBe(path.posix.join(installed.mountRoot, 'node_modules/fixture'));
    expect(() =>
      fs.readFileSync(path.join(prevMountRoot, 'node_modules/fixture/package.json'), 'utf8'),
    ).toThrow(/ENOENT/);
    expect(fs.readFileSync(path.join(installed.cwd, 'index.js'), 'utf8')).toBe(
      'module.exports = "fixture";',
    );
    expect(
      fs.readFileSync(path.join(installed.mountRoot, 'node_modules/@scope/peer/index.js'), 'utf8'),
    ).toBe('module.exports = "peer";');
  } finally {
    await installed?.view.release();
    await fs.promises.rm(storeDir, { recursive: true, force: true });
  }
});
