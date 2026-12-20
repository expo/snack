import { spawn, type Subprocess } from 'bun';
import path from 'node:path';
import process from 'node:process';

const root = path.resolve(__dirname, '../../..');

export function runProgram(
  file: string,
  args: string[] = [],
  env: Record<string, string> = {},
): Subprocess<'ignore', 'pipe', 'pipe'> {
  return spawn(
    [
      process.execPath,
      '--no-env-file',
      '--preload',
      path.join(__dirname, 'programCoverage.ts'),
      path.join(root, file),
      ...args,
    ],
    {
      cwd: root,
      env: {
        NODE_ENV: 'test',
        SNACKAGER_COVERAGE: process.env.SNACKAGER_COVERAGE,
        SNACKAGER_COVERAGE_DIR: process.env.SNACKAGER_COVERAGE_DIR,
        ...env,
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 5000,
      killSignal: 'SIGKILL',
    },
  );
}
