import * as Sentry from '@sentry/bun';
import { afterAll, beforeAll, beforeEach, expect, it, mock } from 'bun:test';

type SentryEvent = {
  transaction?: string;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  fingerprint?: string[];
  environment?: string;
  release?: string;
  exception?: {
    values?: { type?: string; value?: string; stacktrace?: { frames?: unknown[] } }[];
  };
};

const events: SentryEvent[] = [];
const config: { sentry?: { dsn: string; environment: string } } = {
  sentry: { dsn: 'https://key@sentry.example/1', environment: 'staging' },
};
mock.module('../../config', () => ({ default: config }));

const { default: reportError }: typeof import('../reportError') = require('../reportError');

beforeAll(() => {
  Sentry.initWithoutDefaultIntegrations({
    dsn: 'https://key@sentry.example/1',
    environment: 'staging',
    release: 'revision-1',
    enableRuntimeChannelInjection: false,
    traceLifecycle: 'static',
    integrations: [],
    // Capture serialized envelopes in memory so the real SDK never opens a socket
    transport: () =>
      Sentry.createTransport(
        {
          recordDroppedEvent: () => {},
        },
        async (request) => {
          const text =
            typeof request.body === 'string'
              ? request.body
              : new TextDecoder().decode(request.body);
          for (const line of text.trim().split('\n')) {
            const parsed = JSON.parse(line) as SentryEvent;
            if (parsed.exception) {
              events.push(parsed);
            }
          }
          return { statusCode: 200 };
        },
      ),
  });
});

beforeEach(() => {
  events.length = 0;
});

afterAll(async () => {
  await Sentry.close();
});

it('names the environment, package and action, groups failures, and isolates consecutive events', async () => {
  const failure = new Error(
    'S3 did not say whether https://s3.example/fixture@1.0.0-ios/.done exists after 3 attempts (last: HTTP 503)',
  );
  reportError(failure, {
    action: 'build',
    package: 'fixture@1.0.0',
    platforms: ['ios', 'web'],
    extra: { handle: 'fixture@1.0.0' },
  });
  reportError('socket hang up', {
    action: 'serve',
    package: 'fixture@latest',
    platforms: ['ios'],
  });
  await Sentry.flush(2000);

  expect(events).toHaveLength(2);
  expect(events[0]).toMatchObject({
    transaction: 'staging: building fixture@1.0.0 for ios, web',
    tags: { action: 'build', package: 'fixture@1.0.0', platforms: 'ios,web' },
    extra: { handle: 'fixture@1.0.0' },
    fingerprint: [
      'staging',
      'build',
      'Error',
      'S3 did not say whether <url> exists after <n> attempts (last: HTTP 503)',
    ],
    environment: 'staging',
    release: 'revision-1',
  });
  expect(events[0].exception?.values?.[0]).toMatchObject({
    type: 'Error',
    value: failure.message,
  });
  expect(events[0].exception?.values?.[0]?.stacktrace?.frames?.length).toBeGreaterThan(0);

  expect(events[1]).toMatchObject({
    transaction: 'staging: serving fixture@latest for ios',
    tags: { action: 'serve', package: 'fixture@latest', platforms: 'ios' },
    fingerprint: ['staging', 'serve', 'Error', 'socket hang up'],
    environment: 'staging',
    release: 'revision-1',
  });
  expect(events[1].extra).toBeUndefined();
  expect(events[1].exception?.values?.[0]).toMatchObject({
    type: 'Error',
    value: 'socket hang up',
  });
});

it('reports nothing where Sentry is not configured', async () => {
  const { sentry } = config;
  delete config.sentry;
  try {
    reportError(new Error('Upload failed'), {
      action: 'build',
      package: 'fixture@1.0.0',
      platforms: ['ios'],
    });
  } finally {
    config.sentry = sentry;
  }
  await Sentry.flush(2000);
  expect(events).toHaveLength(0);
});
