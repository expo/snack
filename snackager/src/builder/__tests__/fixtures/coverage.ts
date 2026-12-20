import process from 'node:process';

import { collectCoverage } from '../../../__tests__/collectCoverage';

collectCoverage((save) => process.on('exit', save));
