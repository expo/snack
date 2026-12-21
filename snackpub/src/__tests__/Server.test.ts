import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { EventEmitter } from 'node:events';
import { io as createSocketClient, type Socket as ClientSocket } from 'socket.io-client';

import { startServerAsync, type SnackpubServer, type SnackpubServerOptions } from '../index';
import type { RedisClientType } from '../types';

type SubListener = (message: Buffer, channel: Buffer) => void;

class InMemoryRedisBus {
  readonly counts = new Map<string, number>();
  private readonly exactSubs = new Map<string, Set<SubListener>>();
  private readonly patternSubs = new Map<string, Set<SubListener>>();

  subscribe(channels: string | string[], listener: SubListener): void {
    const list = Array.isArray(channels) ? channels : [channels];
    for (const channel of list) {
      let set = this.exactSubs.get(channel);
      if (!set) {
        set = new Set();
        this.exactSubs.set(channel, set);
      }
      set.add(listener);
    }
  }

  pSubscribe(pattern: string, listener: SubListener): void {
    let set = this.patternSubs.get(pattern);
    if (!set) {
      set = new Set();
      this.patternSubs.set(pattern, set);
    }
    set.add(listener);
  }

  publish(channel: string, payload: string | Buffer): void {
    const msgBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const chBuf = Buffer.from(channel);
    for (const listener of this.exactSubs.get(channel) ?? []) {
      listener(msgBuf, chBuf);
    }
    for (const [pattern, listeners] of this.patternSubs) {
      const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
      if (channel.startsWith(prefix)) {
        for (const listener of listeners) {
          listener(msgBuf, chBuf);
        }
      }
    }
  }

  unsubscribeAll(listener: SubListener): void {
    for (const set of this.exactSubs.values()) {
      set.delete(listener);
    }
    for (const set of this.patternSubs.values()) {
      set.delete(listener);
    }
  }
}

class FakeRedisClient extends EventEmitter {
  isReady = false;
  quitCount = 0;
  private readonly ownListeners: SubListener[] = [];

  constructor(private readonly bus: InMemoryRedisBus) {
    super();
  }

  async connect(): Promise<void> {
    this.isReady = true;
  }

  duplicate(): FakeRedisClient {
    return new FakeRedisClient(this.bus);
  }

  async quit(): Promise<void> {
    this.quitCount += 1;
    this.isReady = false;
    for (const listener of this.ownListeners) {
      this.bus.unsubscribeAll(listener);
    }
    this.ownListeners.length = 0;
  }

  async pSubscribe(pattern: string, listener: SubListener): Promise<void> {
    this.ownListeners.push(listener);
    this.bus.pSubscribe(pattern, listener);
  }

  async subscribe(channels: string | string[], listener: SubListener): Promise<void> {
    this.ownListeners.push(listener);
    this.bus.subscribe(channels, listener);
  }

  async publish(channel: string, payload: string | Buffer): Promise<number> {
    this.bus.publish(channel, payload);
    return 1;
  }

  multi(): {
    incr: (key: string) => any;
    expire: (key: string, seconds: number) => any;
    exec: () => Promise<[number, number]>;
  } {
    let targetKey = '';
    const chain = {
      incr: (key: string) => {
        targetKey = key;
        return chain;
      },
      expire: () => chain,
      exec: async (): Promise<[number, number]> => {
        const next = (this.bus.counts.get(targetKey) ?? 0) + 1;
        this.bus.counts.set(targetKey, next);
        return [next, 1];
      },
    };
    return chain;
  }
}

const activeServers: SnackpubServer[] = [];
const activeClients: ClientSocket[] = [];

afterEach(async () => {
  while (activeClients.length > 0) {
    activeClients.pop()?.disconnect();
  }
  while (activeServers.length > 0) {
    await activeServers.pop()?.closeAsync();
  }
});

function createClientSocket(
  port: number,
  options: { transports?: string[]; extraHeaders?: Record<string, string> } = {},
): ClientSocket {
  const client = createSocketClient(`http://127.0.0.1:${port}`, {
    transports: options.transports ?? ['websocket'],
    forceNew: true,
    reconnection: false,
    extraHeaders: options.extraHeaders,
  });
  activeClients.push(client);
  return client;
}

function connectClient(
  port: number,
  options: { transports?: string[]; extraHeaders?: Record<string, string> } = {},
): Promise<ClientSocket> {
  const client = createClientSocket(port, options);
  return new Promise((resolve, reject) => {
    client.once('connect', () => resolve(client));
    client.once('connect_error', reject);
  });
}

function waitForEvent<T>(socket: ClientSocket, event: string): Promise<T> {
  return new Promise((resolve) => {
    socket.once(event, resolve);
  });
}

function waitForRoomJoin(server: SnackpubServer, expectedRoom: string): Promise<void> {
  return new Promise((resolve) => {
    const adapter = server.io.of('/').adapter;
    const onJoin = (room: string): void => {
      if (room === expectedRoom) {
        adapter.off('join-room', onJoin);
        resolve();
      }
    };
    adapter.on('join-room', onJoin);
  });
}

async function httpGet(port: number, path: string): Promise<{ status: number; body: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: res.status, body: await res.text() };
}

describe('Snackpub server', () => {
  it('requires REDIS_URL in production mode', async () => {
    await expect(
      startServerAsync({ port: 0, host: '127.0.0.1', nodeEnv: 'production' }),
    ).rejects.toThrow('Redis must be configured');
  });

  it('routes Socket.IO channel lifecycle over WebSocket and polling upgrade and wires HTTP health checks', async () => {
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const server = await startServerAsync({ port: 0, host: '127.0.0.1' });
      activeServers.push(server);

      const [live, c1, c2, unbound] = await Promise.all([
        httpGet(server.port, '/status/live'),
        connectClient(server.port, { transports: ['websocket'] }),
        connectClient(server.port, { transports: ['polling', 'websocket'] }),
        connectClient(server.port, { transports: ['websocket'] }),
      ]);
      expect(live).toEqual({ status: 200, body: 'Live' });
      // Every client (direct WebSocket and polling upgrade) must resolve loopback rather than UNKNOWN
      expect(logSpy.mock.calls).toEqual([
        ['New connection from 127.0.0.1'],
        ['New connection from 127.0.0.1'],
        ['New connection from 127.0.0.1'],
      ]);

      if (c2.io.engine.transport.name !== 'websocket') {
        await new Promise<void>((resolve) => {
          c2.io.engine.once('upgrade', () => resolve());
        });
      }
      expect(c2.io.engine.transport.name).toBe('websocket');

      // subscribeChannel -> joinChannel broadcast
      const c1JoinedRoom = waitForRoomJoin(server, 'snack-room');
      const c1GotJoin = waitForEvent<{ channel: string; sender: string }>(c1, 'joinChannel');
      c1.emit('subscribeChannel', { channel: 'snack-room', sender: 'device-1' });
      await c1JoinedRoom;
      c2.emit('subscribeChannel', { channel: 'snack-room', sender: 'device-2' });
      expect(await c1GotJoin).toEqual({ channel: 'snack-room', sender: 'device-2' });

      // message broadcast to peer only
      const c2GotMsg = waitForEvent<{ channel: string; message: object; sender: string }>(
        c2,
        'message',
      );
      c1.emit('message', { channel: 'snack-room', message: { ok: true }, sender: 'device-1' });
      expect(await c2GotMsg).toEqual({
        channel: 'snack-room',
        message: { ok: true },
        sender: 'device-1',
      });

      // unsubscribeChannel -> leaveChannel broadcast
      const c1GotLeave = waitForEvent<{ channel: string; sender: string }>(c1, 'leaveChannel');
      c2.emit('unsubscribeChannel', { channel: 'snack-room', sender: 'device-2' });
      expect(await c1GotLeave).toEqual({ channel: 'snack-room', sender: 'device-2' });

      // disconnecting broadcasts leaveChannel for subscribed rooms, and unbound socket is a no-op
      const c2RejoinedRoom = waitForRoomJoin(server, 'snack-room');
      const c2GotDisconnectLeave = waitForEvent<{ channel: string; sender: string }>(
        c2,
        'leaveChannel',
      );
      c2.emit('subscribeChannel', { channel: 'snack-room', sender: 'device-2' });
      await c2RejoinedRoom;

      unbound.disconnect();
      c1.disconnect();
      expect(await c2GotDisconnectLeave).toEqual({ channel: 'snack-room', sender: 'device-1' });
    } finally {
      logSpy.mockRestore();
    }
  });

  it('bridges rooms across servers via RedisAdapter, reflects Redis readiness, enforces rate limits, and shuts down when reconnect retries exhaust', async () => {
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const bus = new InMemoryRedisBus();
      let capturedReconnectStrategy: ((retries: number) => number | false) | undefined;

      const makeClient = (
        opts?: Parameters<NonNullable<SnackpubServerOptions['createRedisClient']>>[0],
      ): RedisClientType => {
        if (typeof opts?.socket?.reconnectStrategy === 'function') {
          capturedReconnectStrategy = opts.socket.reconnectStrategy as (
            retries: number,
          ) => number | false;
        }
        return new FakeRedisClient(bus) as unknown as RedisClientType;
      };

      const [serverA, serverB] = await Promise.all([
        startServerAsync({
          port: 0,
          host: '127.0.0.1',
          nodeEnv: 'production',
          redisURL: 'redis://in-memory.example:6379',
          redisReconnectMaxRetries: 2,
          redisReconnectRetryDelayMs: 50,
          terminateDisconnectDelayMs: 5,
          createRedisClient: makeClient,
        }),
        startServerAsync({
          port: 0,
          host: '127.0.0.1',
          redisURL: 'redis://in-memory.example:6379',
          createRedisClient: () => new FakeRedisClient(bus) as unknown as RedisClientType,
        }),
      ]);
      activeServers.push(serverA, serverB);

      const [clientA, clientB] = await Promise.all([
        connectClient(serverA.port, { extraHeaders: { 'cf-connecting-ip': '198.51.100.1' } }),
        connectClient(serverB.port, { extraHeaders: { 'cf-connecting-ip': '198.51.100.2' } }),
      ]);

      // Cross-server pub/sub over RedisAdapter
      const bJoinedRoom = waitForRoomJoin(serverB, 'cross-server');
      const bGotJoin = waitForEvent<{ channel: string; sender: string }>(clientB, 'joinChannel');
      const bGotMessage = waitForEvent<{ channel: string; message: object; sender: string }>(
        clientB,
        'message',
      );
      clientB.emit('subscribeChannel', { channel: 'cross-server', sender: 'dev-b' });
      await bJoinedRoom;

      clientA.emit('subscribeChannel', { channel: 'cross-server', sender: 'dev-a' });
      expect(await bGotJoin).toEqual({ channel: 'cross-server', sender: 'dev-a' });

      clientA.emit('message', {
        channel: 'cross-server',
        message: { hop: 'redis' },
        sender: 'dev-a',
      });
      expect(await bGotMessage).toEqual({
        channel: 'cross-server',
        message: { hop: 'redis' },
        sender: 'dev-a',
      });

      // Readiness endpoint tracks live Redis client state
      const pubA = serverA.redisClients[0] as unknown as FakeRedisClient;
      pubA.isReady = false;
      expect(await httpGet(serverA.port, '/status/ready')).toEqual({
        status: 503,
        body: 'Unready',
      });
      pubA.isReady = true;
      expect(await httpGet(serverA.port, '/status/ready')).toEqual({ status: 200, body: 'Ready' });

      // Remote-address rate limit: attach listeners before connecting so an immediate terminate is never missed
      const minuteBucket = Math.floor(Date.now() / 1000 / 60);
      for (const bucket of [minuteBucket, minuteBucket + 1]) {
        bus.counts.set(`snackpub:rate:remoteAddr:198.51.100.9:${bucket}`, 30);
      }
      const stubborn = createClientSocket(serverA.port, {
        extraHeaders: { 'cf-connecting-ip': '198.51.100.9' },
      });
      const [addrReason] = await new Promise<[string, string]>((resolve, reject) => {
        const onError = (e: Error): void => reject(e);
        stubborn.once('connect_error', onError);
        stubborn.once('connect', () => stubborn.off('connect_error', onError));
        Promise.all([
          waitForEvent<string>(stubborn, 'terminate'),
          waitForEvent<string>(stubborn, 'disconnect'),
        ]).then(resolve, reject);
      });
      expect(addrReason).toBe('Too many requests.');

      // Channel rate limit emits terminate and clears the fallback timer on disconnect
      for (const bucket of [minuteBucket, minuteBucket + 1]) {
        bus.counts.set(`snackpub:rate:channels:${clientA.id}:${bucket}`, 30);
      }
      const chanTerminate = waitForEvent<string>(clientA, 'terminate');
      clientA.emit('subscribeChannel', { channel: 'overflow-room', sender: 'dev-a' });
      expect(await chanTerminate).toBe('Too many channels.');
      clientA.disconnect();

      // Fresh client for message rate limit so the prior terminate timer cannot race it
      const msgClient = await connectClient(serverA.port, {
        extraHeaders: { 'cf-connecting-ip': '198.51.100.3' },
      });
      const msgBucket = Math.floor(Date.now() / 1000 / 60);
      for (const bucket of [msgBucket, msgBucket + 1]) {
        bus.counts.set(`snackpub:rate:messagesFairUsage:${msgClient.id}:${bucket}`, 6000);
      }
      const msgTerminate = waitForEvent<string>(msgClient, 'terminate');
      msgClient.emit('message', { channel: 'cross-server', message: { n: 1 }, sender: 'dev-msg' });
      expect(await msgTerminate).toBe('Too many messages.');
      msgClient.disconnect();

      // Redis error and reconnecting events are handled without throwing
      pubA.emit('error', new Error('transient'));
      pubA.emit('reconnecting');

      // Subscribe a fresh client on serverA so shutdown verifies disconnecting/leaveChannel broadcasts before Redis quits
      const shutdownClient = await connectClient(serverA.port, {
        extraHeaders: { 'cf-connecting-ip': '198.51.100.4' },
      });
      const shutdownJoined = waitForRoomJoin(serverA, 'cross-server');
      shutdownClient.emit('subscribeChannel', { channel: 'cross-server', sender: 'dev-shutdown' });
      await shutdownJoined;
      const bGotShutdownLeave = waitForEvent<{ channel: string; sender: string }>(
        clientB,
        'leaveChannel',
      );

      // Reconnect strategy returns delay below max retries, then false + idempotent shutdown at limit
      expect(capturedReconnectStrategy?.(1)).toBe(50);
      const quitDone = new Promise<void>((resolve) => {
        const origQuit = pubA.quit.bind(pubA);
        pubA.quit = async () => {
          await origQuit();
          resolve();
        };
      });
      expect(capturedReconnectStrategy?.(2)).toBe(false);
      await Promise.all([quitDone, serverA.closeAsync()]);
      expect(await bGotShutdownLeave).toEqual({ channel: 'cross-server', sender: 'dev-shutdown' });
      expect(pubA.quitCount).toBe(1);
      expect((serverA.redisClients[1] as unknown as FakeRedisClient).quitCount).toBe(1);
    } finally {
      logSpy.mockRestore();
    }
  });
});
