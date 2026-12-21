import process from 'node:process';

import { collectCoverage } from '../../../../shared/__tests__/collectCoverage';

collectCoverage((save) => process.on('exit', save));
