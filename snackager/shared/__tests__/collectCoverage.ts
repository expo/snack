import { plugin } from 'bun';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export function collectCoverage(onFinish: (save: () => void) => void): void {
  if (!process.env.SNACKAGER_COVERAGE) {
    return;
  }
  const output =
    process.env.SNACKAGER_COVERAGE_DIR ?? path.resolve(__dirname, '../../coverage/istanbul');
  const { instrument, isSource } =
    require('../../scripts/instrument') as typeof import('../../scripts/instrument');
  plugin({
    name: 'istanbul',
    setup(build): void {
      // Synchronous loads also instrument modules that tests require after setting up mocks
      build.onLoad({ filter: /\.ts$/ }, ({ path: filename }) => {
        if (isSource(filename)) {
          return { contents: instrument(filename).code, loader: 'ts' };
        }
        return undefined;
      });
    },
  });
  onFinish(() => {
    fs.mkdirSync(output, { recursive: true });
    fs.writeFileSync(
      path.join(output, `${randomUUID()}.json`),
      JSON.stringify((globalThis as { __coverage__?: object }).__coverage__ ?? {}),
    );
  });
}
