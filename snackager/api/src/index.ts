import * as Sentry from '@sentry/bun';
import process from 'node:process';
import nodeUtil from 'node:util';

import createApp from './app';
import config from './config';
import { waitForShutdownWork } from './utils/shutdownWork';
import logger, { setLogFormat } from '../../shared/logger';

export function start(): Bun.Server<undefined> {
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

  return createApp().start();
}

export function registerShutdownHandlers(
  getServer: () => Pick<Bun.Server<undefined>, 'stop'> | null,
  exit: (code: number) => void = process.exit,
): () => void {
  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    void (async () => {
      try {
        await getServer()?.stop(false);
        await waitForShutdownWork();
        await Sentry.close(2_000);
      } finally {
        exit(0);
      }
    })();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return () => {
    process.off('SIGTERM', shutdown);
    process.off('SIGINT', shutdown);
  };
}

// Both Bun's TypeScript entry and the compiled CommonJS entry support this check
if (require.main === module) {
  let server: Bun.Server<undefined> | null = null;
  // Register before start() logs readiness. A supervisor can signal the process as soon as it sees
  // that log.
  registerShutdownHandlers(() => server);
  server = start();
}
