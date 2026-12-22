import path from 'node:path';
import process from 'node:process';
import { io as createSocketClient, type Socket } from 'socket.io-client';

const BINARY = path.resolve(import.meta.dirname, '..', 'build', 'snackpub');
const TIMEOUT_MS = 5000;

function withTimeout<T>(promise: Promise<T>, label: string, ms = TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function connectClient(url: string, clients: Socket[]): Promise<Socket> {
  const client = createSocketClient(url, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    timeout: TIMEOUT_MS,
  });
  clients.push(client);
  return new Promise((resolve, reject) => {
    client.once('connect', () => resolve(client));
    client.once('connect_error', reject);
  });
}

async function waitForLive(
  url: string,
  proc: ReturnType<typeof Bun.spawn>,
  stderr: ReadableStream<Uint8Array>,
): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      const errText = await new Response(stderr).text();
      throw new Error(`Snackpub exited early with code ${proc.exitCode}: ${errText}`);
    }
    try {
      const res = await fetch(`${url}/status/live`);
      if (res.status === 200) {
        return;
      }
    } catch {
      // Retry until the binary starts listening
    }
    await Bun.sleep(20);
  }
  throw new Error('Timed out waiting for compiled Snackpub binary to serve /status/live');
}

async function findFreePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);
  if (!port) {
    throw new Error('Failed to allocate ephemeral port');
  }
  return port;
}

async function main(): Promise<void> {
  // Verify production mode enforces REDIS_URL at runtime in the AOT binary
  const missingRedis = Bun.spawn([BINARY], {
    env: { ...Bun.env, NODE_ENV: 'production', PORT: '0', REDIS_URL: '' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  try {
    const missingExit = await withTimeout(missingRedis.exited, 'missing-REDIS_URL exit');
    const missingStderr = await new Response(missingRedis.stderr).text();
    if (missingExit === 0 || !missingStderr.includes('Redis must be configured')) {
      throw new Error(
        `Expected production binary without REDIS_URL to fail; exit=${missingExit}, stderr=${missingStderr}`,
      );
    }
  } finally {
    if (missingRedis.exitCode === null) {
      missingRedis.kill('SIGKILL');
      await missingRedis.exited;
    }
  }

  // Start the compiled binary in development mode (or against REDIS_URL if provided) and verify HTTP + Socket.IO + SIGTERM
  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = Bun.spawn([BINARY], {
    env: {
      ...Bun.env,
      NODE_ENV: Bun.env.REDIS_URL ? 'production' : 'development',
      PORT: String(port),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const clients: Socket[] = [];
  try {
    await waitForLive(baseUrl, proc, proc.stderr);
    const readyRes = await fetch(`${baseUrl}/status/ready`);
    const readyBody = await readyRes.text();
    if (readyRes.status !== 200 || readyBody !== 'Ready') {
      throw new Error(`Unexpected /status/ready: ${readyRes.status} ${readyBody}`);
    }

    const [c1, c2] = await Promise.all([
      connectClient(baseUrl, clients),
      connectClient(baseUrl, clients),
    ]);

    const joined = withTimeout(
      Promise.race([
        new Promise<{ channel: string; sender: string }>((resolve) => {
          c1.once('joinChannel', resolve);
        }),
        new Promise<{ channel: string; sender: string }>((resolve) => {
          c2.once('joinChannel', resolve);
        }),
      ]),
      'joinChannel broadcast',
    );
    const received = withTimeout(
      new Promise<{ channel: string; message: object; sender: string }>((resolve) => {
        c2.once('message', resolve);
      }),
      'message broadcast',
    );

    // Wait for either peer to observe the other's joinChannel so both sockets are guaranteed in the room
    c1.emit('subscribeChannel', { channel: 'smoke', sender: 'client-1' });
    c2.emit('subscribeChannel', { channel: 'smoke', sender: 'client-2' });
    const joinEvent = await joined;
    if (
      joinEvent.channel !== 'smoke' ||
      (joinEvent.sender !== 'client-1' && joinEvent.sender !== 'client-2')
    ) {
      throw new Error(`Unexpected joinChannel payload: ${JSON.stringify(joinEvent)}`);
    }

    c1.emit('message', { channel: 'smoke', message: { ok: true }, sender: 'client-1' });
    const msgEvent = await received;
    if (msgEvent.channel !== 'smoke' || (msgEvent.message as { ok?: boolean }).ok !== true) {
      throw new Error(`Unexpected message payload: ${JSON.stringify(msgEvent)}`);
    }

    c1.disconnect();
    c2.disconnect();

    proc.kill('SIGTERM');
    const exitCode = await withTimeout(proc.exited, 'SIGTERM exit');
    if (exitCode !== 0) {
      const stderr = await new Response(proc.stderr).text();
      throw new Error(`Expected clean SIGTERM exit 0; got ${exitCode}, stderr=${stderr}`);
    }
  } finally {
    for (const c of clients) {
      c.disconnect();
    }
    if (proc.exitCode === null) {
      proc.kill('SIGKILL');
      await proc.exited;
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
