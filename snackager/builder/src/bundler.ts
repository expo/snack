import process from 'node:process';
import {
  InvalidPackageNameError,
  PackageNotFoundError,
  UnsupportedSpecifierError,
  type Pkg,
  type Registry,
} from 'smolpm';

import {
  buildError,
  describeFailure,
  maxJobBytes,
  readFrames,
  writeFrame,
} from '../../shared/protocol';
import { runBuild, type BuildJob } from './runBuild';
import { UnsupportedVersionPackageError } from '../../shared/errors';

type SerializedPackage = Omit<Pkg, 'optional'> & { optional: string[] };

async function main(): Promise<void> {
  // Keep stdout exclusively for the protocol, including while webpack runs plugins.
  console.log = console.error;
  console.info = console.error;
  const frames = readFrames(process.stdin, maxJobBytes);
  const first = await frames.next();
  if (first.done || first.value.header.type !== 'job') {
    throw new Error('Expected one build job on stdin.');
  }
  const job: BuildJob = JSON.parse(first.value.body.toString('utf8'));
  const pending = new Map<number, ReadableStreamDefaultController<Uint8Array>>();
  let nextId = 0;

  function request(
    type: 'pkg' | 'tarball',
    name: string,
    spec: string,
  ): ReadableStream<Uint8Array> {
    const id = ++nextId;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        pending.set(id, controller);
        return writeFrame(process.stdout, { type, name, spec, id });
      },
      cancel() {
        pending.delete(id);
      },
    });
  }

  const packages = new Map<string, Pkg>();
  // Ask the supervisor once per range, since smolpm looks up every range again in each install, such
  // as the one that adds webpack's missing modules
  const lookups = new Map<string, Promise<Pkg>>();
  async function lookUp(name: string, spec: string): Promise<Pkg> {
    const pkg = (await new Response(request('pkg', name, spec)).json()) as SerializedPackage;
    const key = pkg.name + '@' + pkg.version;
    if (!packages.has(key)) {
      packages.set(key, { ...pkg, optional: new Set(pkg.optional) });
    }
    return packages.get(key)!;
  }
  const registry: Registry = {
    async pkg(name, spec) {
      // Reject the names that smolpm's registry rejects but the supervisor's check of the request
      // would turn into a failed job
      if (!name || name.length > 214) {
        throw new InvalidPackageNameError(name);
      }
      const key = JSON.stringify([name, spec]);
      let lookup = lookups.get(key);
      if (!lookup) {
        lookup = lookUp(name, spec);
        lookups.set(key, lookup);
        // Ask again after a failure, as smolpm would without this cache
        lookup.catch(() => lookups.delete(key));
      }
      return lookup;
    },
    async tarball(pkg) {
      return request('tarball', pkg.name, pkg.version);
    },
  };

  async function readReplies(): Promise<never> {
    for await (const { header, body } of frames) {
      const id = Number(header.id);
      const stream = pending.get(id);
      if (!stream) {
        continue;
      }
      if (header.type === 'chunk') {
        stream.enqueue(body);
      } else {
        pending.delete(id);
        if (header.type === 'end') {
          stream.close();
        } else if (
          header.name === 'PackageNotFoundError' &&
          typeof header.packageName === 'string'
        ) {
          stream.error(new PackageNotFoundError(header.packageName));
        } else {
          stream.error(buildError(header));
        }
      }
    }
    throw new Error('The registry connection closed before the build finished.');
  }

  const { files, sdkDependent } = await Promise.race([runBuild(job, registry), readReplies()]);
  for (const { platform, path, body } of files) {
    await writeFrame(process.stdout, { type: 'file', platform, path }, body);
  }
  await writeFrame(process.stdout, { type: 'done', sdkDependent });
}

// Resolve with the exit code: 0 once the result or the failure is written, 1 if the failure cannot
// be written either
export function run(): Promise<number> {
  return main()
    .catch(async (e) => {
      const error =
        e instanceof UnsupportedSpecifierError ? new UnsupportedVersionPackageError(e.message) : e;
      await writeFrame(process.stdout, describeFailure(error));
    })
    .then(
      () => 0,
      () => 1,
    );
}

// Build only when run as a program, so that tests can import this module
if (require.main === module) {
  run().then((code) => process.exit(code));
}
