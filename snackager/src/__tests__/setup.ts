import { afterEach, mock } from 'bun:test';
import bunyan from 'bunyan';
import process from 'node:process';

import { setLogFormat, setLogLevel } from '../logger';

setLogFormat('text');
setLogLevel(bunyan.WARN);

const env = process.env;
afterEach(() => {
  process.env = env;
  mock.restore();
  mock.clearAllMocks();
});
