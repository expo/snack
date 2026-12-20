import { afterAll } from 'bun:test';

import { collectCoverage } from './collectCoverage';

collectCoverage(afterAll);
