import { once } from 'events';
import http, { Server } from 'http';
import Koa from 'koa';
import { AddressInfo } from 'net';
import { URL } from 'url';
import zlib from 'zlib';

import { proxyWebPlayer } from '../proxyWebPlayer';

const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('proxyWebPlayer', () => {
  it.each([
    ['smaller than its gzip payload', '<html><body>hello</body></html>'],
    ['larger than its gzip payload', `<html><body>${'snack '.repeat(600)}</body></html>`],
  ])(
    'streams gzipped HTML without framing mismatch and strips Connection-nominated headers (%s)',
    async (_label, html) => {
      const compressed = zlib.gzipSync(Buffer.from(html, 'utf8'));
      const receivedRequestHeaders: http.IncomingHttpHeaders[] = [];

      const origin = http.createServer((req, res) => {
        receivedRequestHeaders.push({ ...req.headers });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Encoding': 'gzip',
          'Content-Length': String(compressed.length),
          Connection: 'close, X-Trace-Hop',
          'Keep-Alive': 'timeout=5',
          'X-Trace-Hop': 'origin',
          'X-Keep': 'yes',
        });
        res.end(compressed);
      });
      servers.push(origin);
      origin.listen(0, '127.0.0.1');
      await once(origin, 'listening');
      const originPort = (origin.address() as AddressInfo).port;

      const app = new Koa();
      app.use(async (ctx) => {
        await proxyWebPlayer(ctx, new URL(`http://127.0.0.1:${originPort}/index.html`), false);
      });
      const proxy = http.createServer(app.callback());
      servers.push(proxy);
      proxy.keepAliveTimeout = 620_000;
      proxy.listen(0, '127.0.0.1');
      await once(proxy, 'listening');
      const proxyPort = (proxy.address() as AddressInfo).port;

      const agent = new http.Agent({ keepAlive: true });
      try {
        const result = await new Promise<{
          statusCode?: number;
          headers: http.IncomingHttpHeaders;
          body: Buffer;
        }>((resolve, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port: proxyPort,
              path: '/web-player/39/index.html',
              agent,
              headers: {
                'Accept-Encoding': 'gzip',
                Connection: 'keep-alive, X-Req-Hop',
                'X-Req-Hop': 'client',
                'X-Req-Keep': 'present',
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (chunk: Buffer) => chunks.push(chunk));
              res.on('end', () =>
                resolve({
                  statusCode: res.statusCode,
                  headers: res.headers,
                  body: Buffer.concat(chunks),
                })
              );
              res.on('error', reject);
            }
          );
          req.on('error', reject);
          req.end();
        });

        expect(result.statusCode).toBe(200);
        expect(result.headers['content-encoding']).toBe('gzip');
        expect(result.headers['content-length']).toBe(String(compressed.length));
        expect(result.headers.connection).toBe('keep-alive');
        // Node sets Keep-Alive from the proxy's 620 s timeout rather than copying the origin's 5 s
        expect(result.headers['keep-alive']).toBe('timeout=620');
        expect(result.headers['x-trace-hop']).toBeUndefined();
        expect(result.headers['x-keep']).toBe('yes');
        expect(zlib.gunzipSync(result.body).toString('utf8')).toBe(html);

        expect(receivedRequestHeaders).toHaveLength(1);
        expect(receivedRequestHeaders[0]['x-req-hop']).toBeUndefined();
        expect(receivedRequestHeaders[0]['x-req-keep']).toBe('present');
      } finally {
        agent.destroy();
      }
    }
  );
});
