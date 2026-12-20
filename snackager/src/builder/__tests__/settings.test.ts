import { expect, it } from 'bun:test';
import process from 'node:process';

it('keeps its files in TMPDIR, or in /tmp without TMPDIR', () => {
  process.env = { ...process.env, TMPDIR: '/private/var/scratch' };
  expect(load().tmpdir).toBe('/private/var/scratch/snackager');
  delete process.env.TMPDIR;
  expect(load().tmpdir).toBe('/tmp/snackager');
});

// Load the module again, since it reads TMPDIR as it loads
function load(): typeof import('../settings') {
  delete require.cache[require.resolve('../settings')];
  return require('../settings');
}
