import fs from 'fs';
import path from 'path';
import semver from 'semver';
import type { Pkg, Registry } from 'smolpm';
import { gzipSync } from 'zlib';

export const BABEL_RUNTIME_VERSION = require('@babel/runtime/package.json').version as string;

type MockPackage = {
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

export function mockRegistry(packages: Record<string, MockPackage>): Registry {
  const entries: Record<string, MockPackage> = {
    '@babel/runtime': { version: BABEL_RUNTIME_VERSION },
    ...packages,
  };
  const resolved = new Map<string, Pkg>();
  for (const [name, entry] of Object.entries(entries)) {
    resolved.set(name, {
      name,
      version: entry.version ?? '1.0.0',
      deps: entry.dependencies ?? {},
      peers: {},
      optional: new Set(),
      dist: { tarball: `https://registry.example/${name}.tgz` },
    });
  }
  return {
    async pkg(name, spec) {
      const pkg = resolved.get(name);
      if (!pkg || !semver.satisfies(pkg.version, spec)) {
        throw new Error(`No registry fixture for ${name}@${spec}`);
      }
      return pkg;
    },
    async tarball({ name, version }) {
      const { files, ...manifest } = entries[name];
      const data = makeTgz({
        'package.json': JSON.stringify({ name, ...manifest, version }),
        ...files,
      });
      return new ReadableStream({
        start(controller) {
          controller.enqueue(data);
          controller.close();
        },
      });
    },
  };
}
