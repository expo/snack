import fs from 'fs';
import http from 'http';
import path from 'path';
import { gzipSync } from 'zlib';

export const BABEL_RUNTIME_VERSION = require('@babel/runtime/package.json').version as string;

export type MockPackage = {
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  files?: Record<string, string>;
};

export async function removeReadOnlyDir(dir: string): Promise<void> {
  const chmodDirs = async (current: string): Promise<void> => {
    try {
      await fs.promises.chmod(current, 0o700);
      const entries = await fs.promises.readdir(current, { withFileTypes: true });
      await Promise.all(
        entries.filter((e) => e.isDirectory()).map((e) => chmodDirs(path.join(current, e.name))),
      );
    } catch {}
  };
  await chmodDirs(dir);
  await fs.promises.rm(dir, { recursive: true, force: true });
}

function tarEntry(name: string, body: string): Buffer {
  const data = Buffer.from(body, 'utf8');
  const header = Buffer.alloc(512, 0);
  Buffer.from(name).copy(header, 0);
  Buffer.from('0000644\0').copy(header, 100);
  Buffer.from('0000000\x000000000\x00').copy(header, 108);
  Buffer.from(`${data.length.toString(8).padStart(11, '0')}\0`).copy(header, 124);
  Buffer.from('00000000000\0').copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  Buffer.from('ustar\0').copy(header, 257);
  Buffer.from('00').copy(header, 263);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `).copy(header, 148);
  const pad = (512 - (data.length % 512)) % 512;
  return Buffer.concat([header, data, Buffer.alloc(pad, 0)]);
}

function makeTgz(files: Record<string, string>): Buffer {
  const blocks = Object.entries(files).map(([name, body]) => tarEntry(`package/${name}`, body));
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024, 0)]));
}

export async function serveRegistry(
  pkgs: Record<string, MockPackage>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const entries: Record<string, MockPackage> = {
    '@babel/runtime': { version: BABEL_RUNTIME_VERSION },
    ...pkgs,
  };
  const manifests = new Map<string, { version: string; manifest: Record<string, unknown> }>();
  const tarballs = new Map<string, Buffer>();

  for (const [name, pkg] of Object.entries(entries)) {
    const version = pkg.version ?? '1.0.0';
    const manifest: Record<string, unknown> = {
      name,
      version,
      ...(pkg.dependencies && { dependencies: pkg.dependencies }),
      ...(pkg.devDependencies && { devDependencies: pkg.devDependencies }),
      ...(pkg.scripts && { scripts: pkg.scripts }),
    };
    manifests.set(name, { version, manifest });
    tarballs.set(
      `/${encodeURIComponent(name)}/-/${version}.tgz`,
      makeTgz({ 'package.json': JSON.stringify(manifest), ...pkg.files }),
    );
  }

  let baseUrl = '';
  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?')[0];
    const tgz = tarballs.get(pathname);
    if (tgz) {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(tgz.length),
      });
      res.end(tgz);
      return;
    }

    const name = decodeURIComponent(pathname.slice(1));
    const entry = manifests.get(name);
    if (!entry) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    const { version, manifest } = entry;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        name,
        'dist-tags': { latest: version },
        versions: {
          [version]: {
            ...manifest,
            dist: { tarball: `${baseUrl}/${encodeURIComponent(name)}/-/${version}.tgz` },
          },
        },
      }),
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Expected TCP server address');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    url: baseUrl,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
