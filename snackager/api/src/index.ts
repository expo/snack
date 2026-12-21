import * as Sentry from '@sentry/bun';
import process from 'node:process';
import nodeUtil from 'node:util';

import createApp from './app';
import config from './config';
import logger, { setLogFormat } from '../../shared/logger';

export function start(): void {
  if (process.env.NODE_ENV === 'development') {
    setLogFormat('bunyan');
  }

  console.log = (...args): void => {
    logger.info(nodeUtil.format('', ...args));
  };

  console.error = (...args): void => {
    logger.error(nodeUtil.format('', ...args));
  };

  console.warn = (...args): void => {
    logger.warn(nodeUtil.format('', ...args));
  };

  if (config.sentry) {
    Sentry.initWithoutDefaultIntegrations({
      dsn: config.sentry.dsn,
      environment: config.sentry.environment,
      release: process.env.APP_VERSION,
      enableRuntimeChannelInjection: false,
      traceLifecycle: 'static',
      integrations: [Sentry.onUncaughtExceptionIntegration()],
    });
  }

  createApp().start();
}

// Both Bun's TypeScript entry and the compiled CommonJS entry support this check
if (require.main === module) {
  start();
}
