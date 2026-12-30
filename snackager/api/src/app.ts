import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import bundle from './bundle';
import config from './config';
import { trackShutdownWork } from './utils/shutdownWork';
import logger from '../../shared/logger';

export type SnackagerApp = {
  /* Handle one HTTP request */
  fetch: (req: Request) => Promise<Response>;
  /* Bun.serve routes that observe the unnormalized request path */
  routes: {
    '/bundle/*': (req: Request) => Promise<Response>;
  };
  /* Start listening on the configured port */
  start: () => Bun.Server<undefined>;
};

export default function createApp(): SnackagerApp {
  const handleRequest = async (req: Request, matchedBundleRoute: boolean): Promise<Response> => {
    const started = performance.now();
    const url = new URL(req.url);
    const pathAndQuery = url.pathname + url.search;
    let response: Response;
    try {
      response = await handle(req, url, matchedBundleRoute);
    } catch (e) {
      logger.error({ error: e, url: pathAndQuery }, 'unhandled request error');
      response = new Response('Internal Server Error', { status: 500 });
    }
    // Forbid reusing any /bundle answer unless its handler explicitly allowed it
    if (
      (matchedBundleRoute || url.pathname === '/bundle' || url.pathname.startsWith('/bundle/')) &&
      !response.headers.has('Cache-Control')
    ) {
      response.headers.set('Cache-Control', 'no-store');
    }
    addCorsHeaders(req, response);
    const finalResponse =
      req.method === 'HEAD'
        ? new Response(null, { status: response.status, headers: response.headers })
        : response;
    if (shouldCloseConnection(req)) {
      finalResponse.headers.set('Connection', 'close');
    }
    if (pathAndQuery !== '/status') {
      logger.info(
        {
          req: { method: req.method, url: pathAndQuery },
          res: { statusCode: finalResponse.status },
          duration: performance.now() - started,
        },
        'request finish',
      );
    }
    return finalResponse;
  };

  const fetch = (req: Request): Promise<Response> => handleRequest(req, false);
  const routes: SnackagerApp['routes'] = {
    '/bundle/*': (req: Request) => handleRequest(req, true),
  };

  const start = (): Bun.Server<undefined> => {
    const server = Bun.serve({
      port: config.port,
      // Google Load Balancing has an unconfigurable 10-minute keep-alive timeout; disable Bun's
      // idle timeout (which caps at 255 s) so the load balancer always closes idle connections first
      idleTimeout: 0,
      routes,
      fetch,
    });
    logger.info({ port: config.port }, 'ready');
    return server;
  };

  return { fetch, routes, start };
}

async function handle(req: Request, url: URL, matchedBundleRoute: boolean): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204 });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response('Not Found', { status: 404 });
  }
  // Bun.serve normalizes dot segments in req.url after matching routes; reject any /bundle/*
  // request whose normalized pathname escaped the /bundle/ prefix
  if (matchedBundleRoute && !url.pathname.startsWith('/bundle/')) {
    return new Response('Failed to parse request', { status: 400 });
  }
  if (url.pathname.startsWith('/bundle/')) {
    return trackShutdownWork(bundle(req));
  }
  if (url.pathname === '/git' || url.pathname === '/git/') {
    return new Response('Git imports have been temporarily disabled.', { status: 400 });
  }
  if (url.pathname === '/status' || url.pathname === '/status/') {
    return new Response('OK');
  }
  if (url.pathname === '/version' || url.pathname === '/version/') {
    return Response.json({ version: process.env.APP_VERSION ?? 'development' });
  }
  if (process.env.DEBUG_LOCAL_FILES && url.pathname.startsWith('/serve/')) {
    return serveLocalFile(url.pathname.slice('/serve/'.length));
  }
  return new Response('Not Found', { status: 404 });
}

function addCorsHeaders(req: Request, response: Response): void {
  response.headers.set('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') {
    response.headers.set('Access-Control-Allow-Methods', 'GET,HEAD,PUT,PATCH,POST,DELETE');
    response.headers.set('Vary', 'Access-Control-Request-Headers');
    const requestedHeaders = req.headers.get('access-control-request-headers');
    if (requestedHeaders) {
      response.headers.set('Access-Control-Allow-Headers', requestedHeaders);
    }
  }
}

// Closing while the peer is still sending a request body can reset the connection. Even GET, HEAD
// and OPTIONS can carry a framed body.
function shouldCloseConnection(req: Request): boolean {
  return (
    (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') &&
    !req.headers.has('content-length') &&
    !req.headers.has('transfer-encoding')
  );
}

async function serveLocalFile(encodedSubpath: string): Promise<Response> {
  let subpath: string;
  try {
    subpath = decodeURIComponent(encodedSubpath);
  } catch {
    return new Response('Bad Request', { status: 400 });
  }
  if (!subpath || subpath.includes('\0')) {
    return new Response('Not Found', { status: 404 });
  }
  try {
    const root = await fs.promises.realpath(path.resolve(config.tmpdir, 'output'));
    const candidate = path.resolve(root, subpath);
    if (!candidate.startsWith(root + path.sep)) {
      return new Response('Not Found', { status: 404 });
    }
    const realFilePath = await fs.promises.realpath(candidate);
    if (!realFilePath.startsWith(root + path.sep)) {
      return new Response('Not Found', { status: 404 });
    }
    const stat = await fs.promises.stat(realFilePath);
    if (!stat.isFile()) {
      return new Response('Not Found', { status: 404 });
    }
    return new Response(Bun.file(realFilePath));
  } catch {
    return new Response('Not Found', { status: 404 });
  }
}
