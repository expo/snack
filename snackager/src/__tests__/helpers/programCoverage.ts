import process from 'node:process';

import { collectCoverage } from '../collectCoverage';

collectCoverage((write) => {
  // Flush the server's counters when its test stops it after the readiness message
  process.on('SIGTERM', () => process.exit(143));
  process.on('exit', write);
});
