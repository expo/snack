import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test';
import bunyan from 'bunyan';
import process from 'node:process';

import { spyOnFetch } from '../../../shared/__tests__/helpers/spyOnFetch';
import { setLogFormat, setLogLevel } from '../../../shared/logger';

mock.module('../external/redis', () => ({
  createRedisClient: () => ({ get: async () => null, set: async () => 'OK' }),
}));
const { default: createApp }: typeof import('../app') = require('../app');

beforeEach(() => {
  process.env = { ...process.env };
  delete process.env.SNACKAGER_BUNDLER;
  setLogFormat('google');
  setLogLevel(0);
});

afterEach(() => {
  setLogFormat('text');
  setLogLevel(bunyan.WARN);
});

const summary = { name: 'fixture', 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': {} } };
const notFound = (): Response => new Response(null, { status: 404 });

type Case = {
  name: string;
  // The registry's answers in turn: for the package's summary, then for the version's document
  registry: (() => Response | Promise<Response>)[];
  status: number;
  // The stream, severity and message of every record the request writes
  records: string[];
};

it.each<Case>([
  {
    name: 'a package that does not exist as information only',
    registry: [notFound],
    status: 404,
    records: ['stdout INFO fixture@ fetching metadata', 'stdout INFO --> GET /bundle/fixture 404'],
  },
  {
    name: 'a version that is gone as information only',
    registry: [() => Response.json(summary), notFound],
    status: 404,
    records: [
      'stdout INFO fixture@ fetching metadata',
      'stdout INFO fixture@1.0.0 fetching metadata',
      'stdout INFO --> GET /bundle/fixture 404',
    ],
  },
  {
    name: 'a registry failure as an error',
    registry: [() => new Response(null, { status: 503 })],
    status: 500,
    records: [
      'stdout INFO fixture@ fetching metadata',
      'stderr ERROR fixture@ error in fetching: Error: The registry answered HTTP 503 for https://registry.yarnpkg.com/fixture',
      'stderr ERROR --> GET /bundle/fixture 500',
    ],
  },
  {
    name: 'an unreachable registry as an error',
    registry: [() => Promise.reject(new TypeError('Unable to connect'))],
    status: 500,
    records: [
      'stdout INFO fixture@ fetching metadata',
      'stderr ERROR fixture@ error in fetching: TypeError: Unable to connect',
      'stderr ERROR --> GET /bundle/fixture 500',
    ],
  },
])('logs a request for $name', async ({ registry, status, records }) => {
  const fetch = spyOnFetch();
  for (const answer of registry) {
    fetch.mockImplementationOnce(async () => answer());
  }
  const written: string[] = [];
  for (const stream of ['stdout', 'stderr'] as const) {
    spyOn(process[stream], 'write').mockImplementation((chunk) => {
      const { severity, message } = JSON.parse(String(chunk));
      written.push(`${stream} ${severity} ${message.replace(/ \d+ms$/, '')}`);
      return true;
    });
  }

  const response = await createApp().fetch(new Request('http://localhost/bundle/fixture'));

  expect(response.status).toBe(status);
  expect(written).toEqual(records);
});
