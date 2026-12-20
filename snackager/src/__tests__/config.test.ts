import { expect, it } from 'bun:test';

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
