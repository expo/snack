import { createHash, type Hash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

import { BuildLimitError } from '@snack-bundler/shared';
import tarStream from 'tar-stream';

import { joinVirtual, type VfsStore } from './VfsStore.js';

export type TarballExtractLimits = {
  /** Max compressed tarball size in bytes (default: 100 MiB). */
  maxCompressedBytes: number;
  /** Max expanded package size in bytes (default: 100 MiB). */
  maxExpandedBytes: number;
  /** Max archive entries per tarball (default: 100,000). */
  maxEntries: number;
};

export const DEFAULT_TARBALL_LIMITS: TarballExtractLimits = {
  maxCompressedBytes: 100 * 1024 * 1024,
  maxExpandedBytes: 100 * 1024 * 1024,
  maxEntries: 100_000,
};

export type TarballIntegrity = {
  /** Subresource Integrity string from npm metadata (e.g. `sha512-...`). */
  integrity?: string;
  /** Legacy SHA-1 hex digest from npm metadata. */
  shasum?: string;
};

type IntegrityVerifier = {
  update(chunk: Uint8Array): void;
  verify(): void;
};

function createIntegrityVerifier(expected?: TarballIntegrity): IntegrityVerifier {
  if (expected?.integrity) {
    const match = /^(sha512|sha384|sha256)-([A-Za-z0-9+/=]+)$/.exec(expected.integrity.trim());
    if (match?.[1] && match[2]) {
      const algo = match[1];
      const expectedDigest = match[2];
      const hash: Hash = createHash(algo);
      return {
        update(chunk) {
          hash.update(chunk);
        },
        verify() {
          const actual = hash.digest('base64');
          if (actual !== expectedDigest) {
            throw new Error(`Tarball integrity mismatch (${algo})`);
          }
        },
      };
    }
  }

  if (expected?.shasum && /^[a-f0-9]{40}$/i.test(expected.shasum)) {
    const expectedHex = expected.shasum.toLowerCase();
    const hash: Hash = createHash('sha1');
    return {
      update(chunk) {
        hash.update(chunk);
      },
      verify() {
        const actual = hash.digest('hex');
        if (actual !== expectedHex) {
          throw new Error('Tarball shasum mismatch (sha1)');
        }
      },
    };
  }

  return {
    update() {},
    verify() {},
  };
}

function createByteLimiter(
  maxBytes: number,
  message: string,
  onChunk?: (chunk: Buffer) => void,
): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      if (seen > maxBytes) {
        callback(new BuildLimitError(message));
        return;
      }
      onChunk?.(chunk);
      callback(null, chunk);
    },
  });
}

/**
 * Validate and strip the leading top-level directory from a tar entry name.
 * Returns `null` if the entry is a root directory marker, or throws if unsafe.
 */
function sanitizeTarEntryPath(rawName: string): string | null {
  if (!rawName || rawName.includes('\0') || rawName.includes('\\')) {
    throw new Error(`Tarball contains unsafe entry path: ${JSON.stringify(rawName)}`);
  }
  if (rawName.startsWith('/')) {
    throw new Error(`Tarball contains absolute path: ${JSON.stringify(rawName)}`);
  }

  const rawParts = rawName.split('/').filter((part) => part !== '' && part !== '.');
  if (rawParts.some((part) => part === '..')) {
    throw new Error(`Tarball contains path traversal entry: ${JSON.stringify(rawName)}`);
  }

  // Standard npm tarballs wrap contents under a single top-level directory (usually `package/`).
  // If an entry has <= 1 segment (e.g. `package`), there is no relative file path inside it.
  if (rawParts.length <= 1) {
    return null;
  }

  return rawParts.slice(1).join('/');
}

/**
 * Stream-decompress and extract an npm `.tgz` tarball directly into an
 * in-memory `VfsStore` under `mountRoot`.
 *
 * Security invariants:
 * - Never writes to disk.
 * - Drops all non-regular entries (symlinks, hardlinks, FIFOs, devices, dirs).
 * - Rejects `..`, absolute paths, backslashes, and NUL bytes.
 * - Enforces hard compressed size, expanded size, and entry count caps.
 * - Verifies npm `dist.integrity` (SHA-512) or `dist.shasum` (SHA-1) when present.
 */
export async function extractTarballToVfs(options: {
  source: Readable | ReadableStream<Uint8Array> | Uint8Array;
  vfs: VfsStore;
  mountRoot: string;
  integrity?: TarballIntegrity;
  limits?: Partial<TarballExtractLimits>;
}): Promise<{ fileCount: number; expandedBytes: number }> {
  const limits: TarballExtractLimits = { ...DEFAULT_TARBALL_LIMITS, ...options.limits };
  const verifier = createIntegrityVerifier(options.integrity);

  const nodeReadable =
    options.source instanceof Uint8Array
      ? Readable.from([options.source])
      : options.source instanceof Readable
        ? options.source
        : Readable.fromWeb(options.source as unknown as import('node:stream/web').ReadableStream);

  let entries = 0;
  let fileCount = 0;
  let expandedBytes = 0;

  const extract = tarStream.extract();

  extract.on('entry', (header, stream, next) => {
    entries += 1;
    if (entries > limits.maxEntries) {
      stream.resume();
      next(new BuildLimitError(`Package archive exceeds the ${limits.maxEntries} entry limit.`));
      return;
    }

    // Security: strictly ignore symlinks, hardlinks, directories, devices, FIFOs.
    // Only regular files (`file`) are stored in the VFS.
    if (header.type !== 'file') {
      stream.resume();
      next();
      return;
    }

    let relativePath: string | null;
    try {
      relativePath = sanitizeTarEntryPath(header.name);
    } catch (err) {
      stream.resume();
      next(err as Error);
      return;
    }

    if (!relativePath) {
      stream.resume();
      next();
      return;
    }

    if (typeof header.size === 'number' && header.size > limits.maxExpandedBytes) {
      stream.resume();
      next(
        new BuildLimitError(
          `Package archive entry "${relativePath}" exceeds the ${Math.round(limits.maxExpandedBytes / (1024 * 1024))} MiB size limit.`,
        ),
      );
      return;
    }

    const chunks: Buffer[] = [];
    let fileBytes = 0;

    stream.on('data', (rawChunk: unknown) => {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
      fileBytes += chunk.length;
      expandedBytes += chunk.length;
      if (expandedBytes > limits.maxExpandedBytes) {
        stream.destroy(
          new BuildLimitError(
            `Package archive exceeds the ${Math.round(limits.maxExpandedBytes / (1024 * 1024))} MiB expanded size limit.`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    stream.on('error', (err) => {
      next(err);
    });

    stream.on('end', () => {
      try {
        const buffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, fileBytes);
        const targetPath = joinVirtual(options.mountRoot, relativePath!);
        options.vfs.writeFile(targetPath, buffer);
        fileCount += 1;
        next();
      } catch (err) {
        next(err as Error);
      }
    });
  });

  await pipeline(
    nodeReadable,
    createByteLimiter(
      limits.maxCompressedBytes,
      `Package archive exceeds the ${Math.round(limits.maxCompressedBytes / (1024 * 1024))} MiB download limit.`,
      (chunk) => verifier.update(chunk),
    ),
    createGunzip(),
    createByteLimiter(
      limits.maxExpandedBytes,
      `Package archive exceeds the ${Math.round(limits.maxExpandedBytes / (1024 * 1024))} MiB expanded size limit.`,
    ),
    extract,
  );

  verifier.verify();
  return { fileCount, expandedBytes };
}
