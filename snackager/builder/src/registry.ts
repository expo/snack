import type { Writable } from 'node:stream';
import { createRegistry, PackageNotFoundError, type Pkg } from 'smolpm';

import { classifyInstallFailure } from './installFailure';
import { describeFailure, type Frame, maxJobBytes, MiB, writeFrame } from '../../shared/protocol';
import { registry as registryUrl } from '../../shared/settings';
import { PackageTooLargeError, UnbundleablePackageError } from '../../shared/errors';

// @expo/webpack-config@0.17.4 makes more than 1,197 lookups, and expo@59.0.5 makes 837 downloads
// because the install that adds webpack's missing modules downloads every package again
export const maxRequests = 4000;

// Only download tarballs from metadata this job resolved. Never accept a URL from the bundler.
export async function* serveRegistry(
  frames: AsyncIterable<Frame>,
  stdin: Writable,
  signal: AbortSignal,
): AsyncGenerator<Frame> {
  const registry = createRegistry({ url: registryUrl });
  const packages = new Map<string, Pkg>();
  const requests = new Set<Promise<void>>();
  const counts = { pkg: 0, tarball: 0 };
  // Stop downloads when the bundler's output ends, since it can no longer read the replies
  const finished = new AbortController();
  const replies = AbortSignal.any([signal, finished.signal]);
  let outputStarted = false;
  let bytes = 0;

  async function reply(id: number, type: string, name: string, spec: string): Promise<void> {
    try {
      if (type === 'pkg') {
        const pkg = await registry.pkg(name, spec);
        const data = Buffer.from(JSON.stringify({ ...pkg, optional: [...pkg.optional] }));
        if (data.length > maxJobBytes) {
          throw new Error('Package metadata exceeds 1 MiB.');
        }
        packages.set(pkg.name + '@' + pkg.version, pkg);
        await writeFrame(stdin, { type: 'chunk', id }, data);
      } else {
        const pkg = packages.get(name + '@' + spec);
        if (!pkg) {
          throw new Error('Requested a tarball before resolving its package.');
        }
        const url = new URL(pkg.dist.tarball);
        if (url.origin !== registryUrl && url.origin !== 'https://registry.npmjs.org') {
          throw new Error('Package tarball is outside the npm registry.');
        }
        const response = await fetch(url, { redirect: 'error', signal: replies });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          throw new Error(`Tarball download returned HTTP ${response.status}.`);
        }
        for await (const chunk of response.body) {
          bytes += chunk.length;
          if (bytes > 256 * MiB) {
            // A limit violation must abort the job even for an optional dependency
            stdin.destroy(
              new PackageTooLargeError(
                'Installing this package downloads more than 256 MiB of npm packages, the limit for one build. Try a smaller package. An older version may also fit.',
              ),
            );
            return;
          }
          for (let i = 0; i < chunk.length; i += MiB) {
            await writeFrame(stdin, { type: 'chunk', id }, Buffer.from(chunk.subarray(i, i + MiB)));
          }
        }
      }
      await writeFrame(stdin, { type: 'end', id });
    } catch (e) {
      if (!replies.aborted && !stdin.destroyed) {
        // The bundler knows whether it inferred the missing package from an import
        const failure = describeFailure(classifyInstallFailure(e));
        if (e instanceof PackageNotFoundError) {
          failure.packageName = e.packageName;
        }
        // Ignore a failed write when the bundler has stopped reading and its own result decides the build
        await writeFrame(stdin, { ...failure, id }).catch(() => {});
      }
    }
  }

  try {
    for await (const frame of frames) {
      const { type, id, name, spec } = frame.header;
      if (type !== 'pkg' && type !== 'tarball') {
        outputStarted = true;
        yield frame;
        continue;
      }
      if (outputStarted) {
        throw new Error('The bundler sent a registry request after its build output.');
      }
      if (
        frame.body.length ||
        typeof name !== 'string' ||
        !name ||
        name.length > 214 ||
        typeof spec !== 'string' ||
        spec.length > 512 ||
        typeof id !== 'number' ||
        !Number.isSafeInteger(id) ||
        id <= 0
      ) {
        throw new Error('The bundler sent an invalid registry request.');
      }
      if (++counts[type] > maxRequests) {
        throw new UnbundleablePackageError(
          `Installing this package takes more than ${maxRequests.toLocaleString('en-US')} ${
            type === 'pkg' ? 'package lookups' : 'package downloads'
          }, the limit for one build.`,
        );
      }
      // Limit concurrent transfers without serializing independent package lookups.
      if (requests.size >= 16) {
        await Promise.race(requests);
      }
      const task = reply(id, type, name, spec);
      requests.add(task);
      task.then(
        () => requests.delete(task),
        (e) => stdin.destroy(e),
      );
    }
  } finally {
    finished.abort();
  }
  await Promise.all(requests);
}
