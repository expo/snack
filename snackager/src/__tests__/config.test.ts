import { expect, it } from 'bun:test';
import process from 'node:process';

import { sentryConfig } from '../config';

it.each([
  {
    tier: 'production',
    variables: {
      NODE_ENV: 'production',
      SENTRY_DSN: 'https://dsn.example',
      SENTRY_ENVIRONMENT: 'production',
    },
    sentry: { dsn: 'https://dsn.example', environment: 'production' },
  },
  {
    tier: 'staging',
    variables: {
      NODE_ENV: 'production',
      SENTRY_DSN: 'https://dsn.example',
      SENTRY_ENVIRONMENT: 'staging',
    },
    sentry: { dsn: 'https://dsn.example', environment: 'staging' },
  },
  {
    tier: 'development, whatever the env files say',
    variables: {
      NODE_ENV: 'development',
      SENTRY_DSN: 'https://dsn.example',
      SENTRY_ENVIRONMENT: 'staging',
    },
    sentry: { dsn: 'https://dsn.example', environment: 'development' },
  },
])('reports to Sentry as $tier', ({ variables, sentry }) => {
  expect(sentryConfig(variables)).toEqual(sentry);
});

it.each([
  { when: 'without a DSN in development', variables: { NODE_ENV: 'development' } },
  { when: 'in tests', variables: { NODE_ENV: 'test', SENTRY_DSN: 'https://dsn.example' } },
  {
    when: 'when instrumentation is disabled',
    variables: {
      NODE_ENV: 'development',
      SENTRY_DSN: 'https://dsn.example',
      DISABLE_INSTRUMENTATION: '1',
    },
  },
])('does not report to Sentry $when', ({ variables }) => {
  expect(sentryConfig(variables)).toBeUndefined();
});

it('requires the tier on the cluster', () => {
  expect(() => sentryConfig({ NODE_ENV: 'production', SENTRY_DSN: 'https://dsn.example' })).toThrow(
    "environment variable SENTRY_ENVIRONMENT isn't specified",
  );
});

it('listens on the port PORT names, or on 3012 without it', () => {
  expect(loadConfig({ PORT: '8080' }).port).toBe(8080);
  expect(loadConfig({ PORT: undefined }).port).toBe(3012);
});

it('falls back to noop config values when invoked through cli.ts, and requires them without argv[1]', () => {
  const { argv, env } = process;
  try {
    process.argv = [argv[0], '/app/snackager/src/cli.ts'];
    expect(loadConfig({ NODE_ENV: 'production', S3_BUCKET: undefined }).s3.bucket).toBe('noop');
    process.argv = [argv[0]];
    expect(() => loadConfig({ NODE_ENV: 'production', IMPORT_SERVER_URL: undefined })).toThrow(
      "environment variable IMPORT_SERVER_URL isn't specified",
    );
  } finally {
    process.argv = argv;
    process.env = env;
  }
});

// Evaluate the config module again in an environment with these variables changed
function loadConfig(variables: NodeJS.ProcessEnv): typeof import('../config').default {
  process.env = { ...process.env, ...variables };
  for (const [name, value] of Object.entries(variables)) {
    if (value === undefined) {
      delete process.env[name];
    }
  }
  delete require.cache[require.resolve('../config')];
  return require('../config').default;
}
