import { once } from 'events';
import { createServer, Server, ServerResponse } from 'http';
import Koa from 'koa';
import net, { AddressInfo } from 'net';
import { PassThrough } from 'stream';
import { promisify } from 'util';

import { closeServerAsync, endConnectionsAfterNextResponse } from '../httpServerShutdown';

// More than Node reads ahead when nothing consumes the body
const REST_OF_UPLOAD = 'x'.repeat(256 * 1024);

const servers: Server[] = [];
const uploadSockets: net.Socket[] = [];

afterEach(async () => {
  jest.useRealTimers();
  for (const socket of uploadSockets.splice(0)) {
    socket.destroy();
  }
  for (const server of servers.splice(0)) {
    (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    await closeServerAsync(server);
  }
});

describe('endConnectionsAfterNextResponse', () => {
  it.each([
    ['throws', '/error', '500 Internal Server Error', 'Internal Server Error'],
    ['calls `writeHead` itself', '/write-head', '200 OK', 'done'],
  ])('ends the connection after a handler that %s', async (_handler, path, status, body) => {
    const { server, port } = await startServerAsync();
    endConnectionsAfterNextResponse(server);
    endConnectionsAfterNextResponse(server);

    const response = await openConnection(port, path).received;
    expect(response).toContain(`HTTP/1.1 ${status}\r\n`);
    expect(response).toContain('\r\nConnection: close\r\n');
    expect(response.endsWith(`\r\n\r\n${body}`)).toBe(true);
  });

  it('answers one more request on a connection that is already open', async () => {
    const { server, port, streamStarted, finishStream } = await startServerAsync();
    const { socket, received } = openConnection(port, '/stream');
    const firstResponse = await streamStarted;

    endConnectionsAfterNextResponse(server);
    finishStream();
    await once(firstResponse, 'finish');
    socket.write(formatRequest('/body'));

    const [, secondResponse] = (await received).split(/(?=HTTP\/1\.1 )/);
    expect(secondResponse).toContain('HTTP/1.1 200 OK\r\n');
    expect(secondResponse).toContain('\r\nConnection: close\r\n');
    expect(secondResponse).toMatch(/\r\n\r\ndone$/);
  });

  it.each([
    ['does not read the body', '/body'],
    ['stops reading a piped body and sets `Connection: close` itself', '/too-large'],
  ])('receives the rest of an upload after a handler that %s', async (_handler, path) => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    const { server, port } = await startServerAsync();
    endConnectionsAfterNextResponse(server);
    const isRequestComplete = new Promise<boolean>((resolve) => {
      server.once('request', (request) => {
        request.socket.once('close', () => {
          resolve(request.complete);
        });
      });
    });

    const { socket, received } = openUpload(port, path);
    const response = await received;
    expect(response).toContain('HTTP/1.1 200 OK\r\n');
    expect(response).toContain('\r\nConnection: close\r\n');
    expect(response).toMatch(/\r\n\r\ndone$/);
    socket.end(REST_OF_UPLOAD);

    expect(await isRequestComplete).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('closes a connection 2 seconds after the response if the client does not', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    const { server, port } = await startServerAsync();
    endConnectionsAfterNextResponse(server);
    await openUpload(port, '/body').received;

    jest.advanceTimersByTime(1_999);
    expect(await countConnectionsAsync(server)).toBe(1);
    jest.advanceTimersByTime(1);
    expect(await countConnectionsAsync(server)).toBe(0);
  });

  it('ignores an HTTP/1.1 request that arrives after the response', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    const { server, port } = await startServerAsync();
    endConnectionsAfterNextResponse(server);
    const paths: (string | undefined)[] = [];
    const closed = new Promise<void>((resolve) => {
      server.on('request', (request) => {
        paths.push(request.url);
        request.socket.once('close', resolve);
      });
    });

    const { socket, received } = openUpload(port, '/body');
    await received;
    socket.end(REST_OF_UPLOAD + formatRequest('/error'));
    await closed;

    expect(paths).toEqual(['/body']);
  });
});

describe('closeServerAsync', () => {
  it('finishes a partial header fragment sent before shutdown without cutting its timeout short', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    const { server, port } = await startServerAsync();
    endConnectionsAfterNextResponse(server);

    const serverSocketReady = new Promise<net.Socket>((resolve) => {
      server.once('connection', resolve);
    });
    const socket = net.connect({ host: '127.0.0.1', port });
    uploadSockets.push(socket);
    await once(socket, 'connect');
    const serverSocket = await serverSocketReady;
    const fragmentRead = once(serverSocket, 'data');
    socket.write('GET /body HTTP/1.1\r\nHost: local');
    await fragmentRead;

    const closed = closeServerAsync(server);
    jest.advanceTimersByTime(5_000);
    expect((serverSocket as net.Socket & { timeout?: number }).timeout).toBeGreaterThanOrEqual(
      server.timeout
    );

    const received = readUntilEndAsync(socket);
    socket.write('host\r\n\r\n');

    const response = await received;
    expect(response).toContain('HTTP/1.1 200 OK\r\n');
    expect(response).toContain('\r\nConnection: close\r\n');
    expect(response).toMatch(/\r\n\r\ndone$/);
    await closed;
  });

  it('drains an active response on shutdown', async () => {
    const { server, port, streamStarted, finishStream } = await startServerAsync();
    endConnectionsAfterNextResponse(server);
    const { received } = openConnection(port, '/stream');
    await streamStarted;

    const closed = closeServerAsync(server);
    finishStream();

    const response = await received;
    expect(response).toContain('\r\nConnection: close\r\n');
    expect(response).toMatch(/\r\n\r\ndone$/);
    await closed;
  });

  it('resolves when the server never listened', async () => {
    await closeServerAsync(createServer());
  });
});

async function startServerAsync(): Promise<{
  server: Server;
  port: number;
  streamStarted: Promise<ServerResponse>;
  finishStream: () => void;
}> {
  let resolveStreamStarted!: (res: ServerResponse) => void;
  const streamStarted = new Promise<ServerResponse>((resolve) => {
    resolveStreamStarted = resolve;
  });
  let finishStream!: () => void;
  const streamReleased = new Promise<void>((resolve) => {
    finishStream = resolve;
  });
  const app = new Koa();
  app.silent = true;
  app.use(async (ctx) => {
    if (ctx.path === '/body') {
      ctx.body = 'done';
      return;
    }
    if (ctx.path === '/too-large') {
      ctx.req.pipe(new PassThrough({ highWaterMark: 1 }));
      await once(ctx.req, 'data');
      ctx.set('Connection', 'close');
      ctx.body = 'done';
      return;
    }
    if (ctx.path === '/error') {
      throw new Error('The handler failed');
    }
    ctx.respond = false;
    ctx.res.writeHead(200, { 'Content-Length': '4' });
    if (ctx.path === '/stream') {
      ctx.res.write('do');
      resolveStreamStarted(ctx.res);
      await streamReleased;
      ctx.res.end('ne');
      return;
    }
    ctx.res.end('done');
  });

  const server = createServer(app.callback());
  servers.push(server);
  server.timeout = 30_000;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    server,
    port: (server.address() as AddressInfo).port,
    streamStarted,
    finishStream,
  };
}

function openConnection(
  port: number,
  path: string
): { socket: net.Socket; received: Promise<string> } {
  const socket = net.connect({ host: '127.0.0.1', port });
  uploadSockets.push(socket);
  socket.write(formatRequest(path));
  return { socket, received: readUntilEndAsync(socket) };
}

function openUpload(port: number, path: string): { socket: net.Socket; received: Promise<string> } {
  const socket = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true });
  uploadSockets.push(socket);
  const start = 'start of the ';
  const length = start.length + REST_OF_UPLOAD.length;
  socket.write(
    `POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${length}\r\n\r\n${start}`
  );
  return { socket, received: readUntilEndAsync(socket) };
}

function readUntilEndAsync(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    stream.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.once('error', reject);
  });
}

async function countConnectionsAsync(server: Server): Promise<number> {
  return await promisify(server.getConnections.bind(server))();
}

function formatRequest(path: string): string {
  return `GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`;
}
