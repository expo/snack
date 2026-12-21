import { afterEach, describe, expect, it, mock } from 'bun:test';
import net from 'node:net';
import process from 'node:process';

const mockConfig = { redis: { url: 'rediss://127.0.0.1:6379' } };
mock.module('../../config', () => ({ default: mockConfig }));
const { createRedisClient }: typeof import('../redis') = require('../redis');

const originalRedisClient = Bun.RedisClient;

afterEach(() => {
  Bun.RedisClient = originalRedisClient;
  mockConfig.redis.url = 'rediss://127.0.0.1:6379';
});

type FakeRedis = {
  get: ReturnType<typeof mock>;
  set: ReturnType<typeof mock>;
  send: ReturnType<typeof mock>;
  connect: ReturnType<typeof mock>;
  close: ReturnType<typeof mock>;
  onconnect: (() => void) | null;
  onclose: ((e?: Error) => void) | null;
};

function installFakeRedis(): { calls: unknown[][]; fake: FakeRedis } {
  const calls: unknown[][] = [];
  const fake: FakeRedis = {
    get: mock(async () => 'cached'),
    set: mock(async () => 'OK'),
    send: mock(async () => ['started']),
    connect: mock(async () => {}),
    close: mock(),
    onconnect: null,
    onclose: null,
  };
  Bun.RedisClient = function (...args: unknown[]): Bun.RedisClient {
    calls.push(args);
    return fake as unknown as Bun.RedisClient;
  } as unknown as typeof Bun.RedisClient;
  return { calls, fake };
}

it('passes bounded connection and retry defaults merged with caller options to Bun.RedisClient', async () => {
  const { calls, fake } = installFakeRedis();

  const custom = createRedisClient({ connectionTimeout: 500, maxRetries: 1 });
  const defaults = createRedisClient();

  expect(calls).toEqual([
    ['rediss://127.0.0.1:6379', { connectionTimeout: 500, maxRetries: 1 }],
    ['rediss://127.0.0.1:6379', { connectionTimeout: 1_000, maxRetries: 2 }],
  ]);

  expect(await custom.get('k')).toBe('cached');
  expect(await custom.set('k', 'v', 'EX', 60)).toBe('OK');
  expect(await custom.send('EVAL', ['return 1', 0])).toEqual(['started']);
  defaults.close();
  expect(fake.close).toHaveBeenCalledTimes(1);
});

it('reconnects once on demand after onclose, shares in-flight reconnects, and retries after a failed reconnect', async () => {
  const { fake } = installFakeRedis();
  const client = createRedisClient();

  // Normal connected state does not call connect()
  fake.onconnect?.();
  await client.get('a');
  expect(fake.connect).not.toHaveBeenCalled();

  // After retries are exhausted, onclose marks the client failed; a failed reconnect leaves it failed
  fake.onclose?.(new Error('Max reconnection attempts reached'));
  const down = new Error('Connection refused');
  fake.connect.mockRejectedValueOnce(down);
  await expect(client.send('EVAL', ['script', 0])).rejects.toBe(down);
  expect(fake.send).not.toHaveBeenCalled();

  // Once Redis recovers, concurrent callers share a single connect() and resume normal operations
  let releaseConnect!: () => void;
  fake.connect.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        releaseConnect = resolve;
      }),
  );
  const p1 = client.get('b');
  const p2 = client.set('c', '1', 'EX', 30);
  expect(fake.connect).toHaveBeenCalledTimes(2);
  releaseConnect();
  expect(await Promise.all([p1, p2])).toEqual(['cached', 'OK']);

  // Subsequent commands use the restored connection without calling connect() again
  await client.send('EVAL', ['script', 0]);
  expect(fake.connect).toHaveBeenCalledTimes(2);
});

const redisPort = process.env.SNACKAGER_TEST_REDIS_PORT;
const describeWithRedis = redisPort ? describe : describe.skip;

describeWithRedis('real Redis outage recovery', () => {
  it('fails fast while Redis refuses connections and recovers on demand once Redis returns', async () => {
    const sockets = new Set<net.Socket>();
    const makeProxy = (): net.Server =>
      net.createServer((downstream) => {
        const upstream = net.connect(Number(redisPort), '127.0.0.1');
        sockets.add(downstream);
        sockets.add(upstream);
        downstream.pipe(upstream);
        upstream.pipe(downstream);
        const cleanup = (): void => {
          sockets.delete(downstream);
          sockets.delete(upstream);
          downstream.destroy();
          upstream.destroy();
        };
        downstream.on('error', cleanup);
        upstream.on('error', cleanup);
        downstream.on('close', cleanup);
        upstream.on('close', cleanup);
      });

    let proxy = makeProxy();
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxy.address() as net.AddressInfo).port;
    mockConfig.redis.url = `redis://127.0.0.1:${proxyPort}`;
    const client = createRedisClient({ connectionTimeout: 500, maxRetries: 1 });
    try {
      expect(await client.send('PING', [])).toBe('PONG');

      // Tear down the proxy and all sockets so Bun.RedisClient exhausts its retries
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => proxy.close(() => resolve()));

      const started = performance.now();
      await expect(client.get('snackager/outage-check')).rejects.toThrow();
      await expect(client.send('EVAL', ['return 1', 0])).rejects.toThrow();
      expect(performance.now() - started).toBeLessThan(2_000);

      // Bring the proxy back on the same port; the existing client must recover automatically
      proxy = makeProxy();
      await new Promise<void>((resolve) => proxy.listen(proxyPort, '127.0.0.1', resolve));
      expect(await client.send('EVAL', ['return 42', 0])).toBe(42);
    } finally {
      client.close();
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});
