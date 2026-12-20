import { afterEach, beforeEach, expect, it } from 'bun:test';
import fs from 'fs';
import path from 'path';

import { FixturePackage } from '../../utils/__tests__/helpers/fixturePackage';
import resolvePackageFile from '../resolvePackageFile';

let fixture: FixturePackage;

beforeEach(() => {
  fixture = new FixturePackage();
});

afterEach(() => {
  fixture.remove();
});

it('returns the real path of a file or folder inside the package', () => {
  fixture.write('lib/index.js', '');
  fs.symlinkSync(path.join(fixture.root, 'lib'), path.join(fixture.root, 'linked'));
  expect(resolvePackageFile(fixture.root, path.join(fixture.root, 'linked/index.js'))).toBe(
    path.join(fixture.root, 'lib/index.js'),
  );
  expect(resolvePackageFile(fixture.root, fixture.root)).toBe(fixture.root);
  // A name that starts with two dots is still inside the package
  fixture.write('..data', '');
  expect(resolvePackageFile(fixture.root, path.join(fixture.root, '..data'))).toBe(
    path.join(fixture.root, '..data'),
  );
});

it.each(['parent folder', 'sibling', 'symlink'])('rejects a %s of the package', (kind) => {
  const parent = path.dirname(fixture.root);
  let filename = parent;
  if (kind === 'sibling') {
    filename = path.join(parent, path.basename(fixture.root) + '-sibling');
    fs.mkdirSync(filename);
  } else if (kind === 'symlink') {
    filename = path.join(fixture.root, 'parent');
    fs.symlinkSync(parent, filename);
  }
  try {
    expect(() => resolvePackageFile(fixture.root, filename)).toThrow(
      'Package files must remain inside the package directory.',
    );
  } finally {
    if (kind === 'sibling') {
      fs.rmdirSync(filename);
    }
  }
});
