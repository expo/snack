import type { NullableRedisClientType } from './types';

export function handleHttpRequest(
  req: Request,
  url: URL,
  redisClients: NullableRedisClientType[],
): Response {
  if (req.method !== 'GET' && req.method !== 'OPTIONS') {
    return new Response(null, { status: 405 });
  }

  if (url.pathname === '/status/live') {
    return new Response('Live', { status: 200 });
  }

  if (url.pathname === '/status/ready') {
    const ready = redisClients.every((redisClient) => redisClient?.isReady ?? true);
    return new Response(ready ? 'Ready' : 'Unready', { status: ready ? 200 : 503 });
  }

  return new Response(null, { status: 404 });
}
