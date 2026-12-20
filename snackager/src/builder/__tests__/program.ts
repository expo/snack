import path from 'node:path';
import process from 'node:process';

export function startProgram(
  name: 'bundler' | 'supervisor',
  env = process.env,
): Bun.Subprocess<'pipe', 'pipe', 'pipe'> {
  return Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      '--preload',
      require.resolve('./fixtures/coverage'),
      path.join(__dirname, '..', name + '.ts'),
    ],
    { env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
  );
}
