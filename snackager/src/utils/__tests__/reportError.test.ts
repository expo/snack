import { expect, it, mock } from 'bun:test';

const captureException = mock();
const config: { sentry?: { dsn: string; environment: string } } = {
  sentry: { dsn: 'https://example.com', environment: 'staging' },
};
mock.module('raven', () => ({ default: { captureException } }));
mock.module('../../config', () => ({ default: config }));

const { default: reportError }: typeof import('../reportError') = require('../reportError');

it('names the environment, package and action, and groups failures by environment and kind', () => {
  const failure = new Error(
    'S3 did not say whether https://s3.example/fixture@1.0.0-ios/.done exists after 3 attempts (last: HTTP 503)',
  );
  reportError(failure, {
    action: 'build',
    package: 'fixture@1.0.0',
    platforms: ['ios', 'web'],
    extra: { handle: 'fixture@1.0.0' },
  });
  expect(captureException).toHaveBeenCalledWith(failure, {
    transaction: 'staging: building fixture@1.0.0 for ios, web',
    tags: { action: 'build', package: 'fixture@1.0.0', platforms: 'ios,web' },
    extra: { handle: 'fixture@1.0.0' },
    fingerprint: [
      'staging',
      'build',
      'Error',
      'S3 did not say whether <url> exists after <n> attempts (last: HTTP 503)',
    ],
  });
});

it('reports a thrown value that is not an error as one', () => {
  reportError('socket hang up', { action: 'serve', package: 'fixture@latest', platforms: ['ios'] });
  expect(captureException).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'Error', message: 'socket hang up' }),
    expect.objectContaining({ transaction: 'staging: serving fixture@latest for ios' }),
  );
});

it('reports nothing where Sentry is not configured', () => {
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
  expect(captureException).not.toHaveBeenCalled();
});
