import type { Writable } from 'node:stream';

import {
  PackageTooLargeError,
  UnbundleablePackageError,
  UnsupportedVersionPackageError,
} from './errors';
import type { Package } from './types';

export type BuildJob = {
  pkg: Package;
  deep?: string | null;
  platforms: string[];
  externalDependencies: Record<string, string | null>;
  base: string;
  // Asset URL base used if bundling reads SDK-specific native module versions
  scopedBase?: string;
  nativeModules?: Record<string, string> | null;
  versioned: boolean;
  // Set by runBundler from NOXCTURNAL_PACKAGES; callers leave it out
  noxcturnal?: boolean;
};

export const MiB = 1024 * 1024;
export const maxJobBytes = MiB;
export const maxOutputBytes = 64 * MiB;
export const maxOutputFiles = 2000;
const maxHeaderBytes = 64 * 1024;

export type Header = { type: string; [field: string]: unknown };
export type Frame = { header: Header; body: Buffer };
export type Bytes = AsyncIterable<Uint8Array>;

// A single write keeps concurrent registry replies from interleaving on stdin.
export function writeFrame(
  stream: Writable,
  header: Header,
  body: Buffer = Buffer.alloc(0),
): Promise<void> {
  const json = Buffer.from(JSON.stringify(header));
  if (json.length > maxHeaderBytes) {
    throw new Error('Build message header exceeds 64 KiB.');
  }
  const lengths = Buffer.alloc(8);
  lengths.writeUInt32BE(json.length);
  lengths.writeUInt32BE(body.length, 4);
  return new Promise((resolve, reject) => {
    stream.write(Buffer.concat([lengths, json, body]), (e) => (e ? reject(e) : resolve()));
  });
}

export async function* readFrames(input: Bytes, maxBodyBytes: number): AsyncGenerator<Frame> {
  const source = input[Symbol.asyncIterator]();
  let chunk: Uint8Array = new Uint8Array();
  async function read(size: number): Promise<Buffer> {
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      if (!chunk.length) {
        const next = await source.next();
        if (next.done) {
          throw new Error('Build stream ended inside a message.');
        }
        chunk = next.value;
      }
      const length = Math.min(size - offset, chunk.length);
      bytes.set(chunk.subarray(0, length), offset);
      offset += length;
      chunk = chunk.subarray(length);
    }
    return bytes;
  }

  try {
    while (true) {
      if (!chunk.length) {
        const next = await source.next();
        if (next.done) {
          return;
        }
        chunk = next.value;
        continue;
      }
      const lengths = await read(8);
      const headerSize = lengths.readUInt32BE();
      const bodySize = lengths.readUInt32BE(4);
      if (!headerSize || headerSize > maxHeaderBytes || bodySize > maxBodyBytes) {
        throw new Error('Build message exceeds the allowed size.');
      }
      const header = JSON.parse((await read(headerSize)).toString('utf8'));
      if (typeof header?.type !== 'string') {
        throw new Error('Missing build message type.');
      }
      yield { header, body: await read(bodySize) };
    }
  } finally {
    await source.return?.();
  }
}

export function describeFailure(e: unknown): Header {
  return {
    type: 'error',
    name: e instanceof Error ? e.name : 'Error',
    message: String(e instanceof Error ? e.message : e).slice(0, 8192),
    retryable: e instanceof UnbundleablePackageError && e.retryable,
  };
}

export function buildError(header: Header): Error {
  const message =
    typeof header.message === 'string' ? header.message.slice(0, 8192) : 'Build failed.';
  switch (header.name) {
    case 'UnbundleablePackageError':
      return new UnbundleablePackageError(message, { retryable: header.retryable !== false });
    case 'UnsupportedVersionPackageError':
      return new UnsupportedVersionPackageError(message);
    case 'PackageTooLargeError':
      return new PackageTooLargeError(message);
    default:
      return new Error(message);
  }
}
