import process from 'node:process';

import { collectCoverage } from '../collectCoverage';

collectCoverage((write) => {
  // Let the program finish its own shutdown. When only this preload listens, exit explicitly so
  // the exit hook writes coverage.
  process.on('SIGTERM', () => {
    if (process.listenerCount('SIGTERM') === 1) {
      process.exit(143);
    }
  });
  process.on('exit', write);
});
