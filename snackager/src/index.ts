import raven from 'raven';
import nodeUtil from 'util';

import createApp from './app';
import config from './config';
import logger, { setLogFormat } from './logger';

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
    raven
      .config(config.sentry.dsn, {
        environment: config.sentry.environment,
        release: process.env.APP_VERSION,
      })
      .install();
  }

  createApp().start();
}

// Both Bun's TypeScript entry and the compiled CommonJS entry support this check
if (require.main === module) {
  start();
}
