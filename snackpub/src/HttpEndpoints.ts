import type http from 'node:http';

import type { NullableRedisClientType } from './types';

export function createHttpEndpointsListener(
  redisClients: NullableRedisClientType[],
): http.RequestListener {
  return (req: http.IncomingMessage, res: http.ServerResponse): void => {
    if (req.method != null && req.method !== 'GET' && req.method !== 'OPTIONS') {
      res.writeHead(405);
      res.end();
      return;
    }

    if (req.url === '/status/live') {
      res.writeHead(200);
      res.end('Live');
      return;
    }

    if (req.url === '/status/ready') {
      const ready = redisClients.every((redisClient) => redisClient?.isReady ?? true);
      res.writeHead(ready ? 200 : 503);
      res.end(ready ? 'Ready' : 'Unready');
      return;
    }

    res.writeHead(404);
    res.end();
  };
}
