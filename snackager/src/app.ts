import bunyanMiddleware from 'bunyan-middleware';
import cors from 'cors';
import express, { Express } from 'express';
import path from 'path';

import bundle from './bundle';
import config from './config';
import git from './git';
import logger from './logger';

export type SnackagerExpressApp = Express & {
  /* Start the express app, listeing to the configured port */
  start: () => void;
};

export default function createApp(): SnackagerExpressApp {
  const app = express() as SnackagerExpressApp;

  app.use(
    bunyanMiddleware({
      filter: (req) => req.url === '/status',
      logger,
    }),
  );
  app.use(cors());

  // Forbid reusing a /bundle answer unless its handler allows it, including the errors Express sends
  // before the handler runs, such as for a malformed escape in the path
  app.use('/bundle', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.get('/bundle/*', bundle);

  app.get('/git', git);

  app.get('/status', (_req, res) => {
    // TODO check disk space, config values, etc
    res.send('OK');
  });

  app.get('/version', (_req, res) => {
    res.status(200);
    res.end(JSON.stringify({ version: process.env.APP_VERSION ?? 'development' }));
  });

  if (process.env.DEBUG_LOCAL_FILES) {
    app.use('/serve', express.static(path.join(config.tmpdir, 'output')));
  }

  app.start = () => {
    const server = app.listen(config.port, () => logger.info({ port: config.port }, `ready`));

    server.keepAliveTimeout =
      (10 * 60 + // Google Loadbalancing has an unconfigurable 10 minute timeout
        20) * // Make our timeout 20 seconds longer than that ([This is recommended](https://cloud.google.com/load-balancing/docs/https#timeouts_and_retries))
      1000; // Convert to milliseconds
  };

  return app;
}
