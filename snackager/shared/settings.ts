import path from 'node:path';
import process from 'node:process';

export const registry = 'https://registry.yarnpkg.com';
export const tmpdir = path.join(process.env.TMPDIR ?? '/tmp', 'snackager');
