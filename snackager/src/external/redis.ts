import config from '../config';

export type RedisClient = {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string, ex: 'EX', seconds: number) => Promise<'OK'>;
  send: (command: string, args: readonly (string | number)[]) => Promise<any>;
  close: () => void;
};
export type RedisOptions = Bun.RedisOptions;

// Bound connection and retry latency so metadata and pending checks fall back well within the
// 50-second request budget when Redis is unreachable; recovery happens on the next request.
const defaultOptions: RedisOptions = {
  connectionTimeout: 1_000,
  maxRetries: 2,
};

export function createRedisClient(options: RedisOptions = {}): RedisClient {
  const client = new Bun.RedisClient(config.redis.url, { ...defaultOptions, ...options });
  let failed = false;
  let reconnecting: Promise<void> | null = null;

  client.onconnect = (): void => {
    failed = false;
  };
  client.onclose = (): void => {
    failed = true;
  };

  async function ensureConnected(): Promise<void> {
    if (!failed) {
      return;
    }
    // Share one reconnect attempt across concurrent callers; never replay an in-flight command
    if (!reconnecting) {
      reconnecting = client
        .connect()
        .then(() => {
          failed = false;
        })
        .finally(() => {
          reconnecting = null;
        });
    }
    await reconnecting;
  }

  return {
    async get(key: string): Promise<string | null> {
      await ensureConnected();
      return client.get(key);
    },
    async set(key: string, value: string, ex: 'EX', seconds: number): Promise<'OK'> {
      await ensureConnected();
      return client.set(key, value, ex, seconds);
    },
    async send(command: string, args: readonly (string | number)[]): Promise<any> {
      await ensureConnected();
      return client.send(command, args);
    },
    close(): void {
      client.close();
    },
  };
}
