import process from 'node:process';
import { promisify } from 'node:util';
import { createGunzip, gzip } from 'node:zlib';

import { buildError, type Frame, maxOutputBytes, maxOutputFiles } from './protocol';

export type Artifact = {
  platform: string;
  path: string;
  body: Buffer;
  encoding: 'identity' | 'gzip';
};

export type BuildArtifacts = {
  files: Artifact[];
  sdkDependent: boolean;
};

const gzipAsync = promisify(gzip);

export async function encodeArtifact(file: Artifact, compress: boolean): Promise<Artifact> {
  if (compress && file.body.length && /\.(js|map)$/.test(file.path)) {
    const body = await gzipAsync(file.body, { level: 6 });
    if (body.length < file.body.length) {
      return { ...file, body, encoding: 'gzip' };
    }
  }
  return file;
}

// Hold all files until the sender reports success and closes the stream.
export async function receiveArtifacts(
  frames: AsyncIterable<Frame>,
  platforms: string[],
  source: 'bundler' | 'builder',
): Promise<BuildArtifacts> {
  const files: Artifact[] = [];
  const paths = new Set<string>();
  let transmitted = 0;
  let decoded = 0;
  let complete = false;
  let sdkDependent = false;
  let failure: Error | undefined;
  for await (const { header, body } of frames) {
    if (complete) {
      throw new Error('Unexpected data after the final build message.');
    }
    if ((header.type === 'done' || header.type === 'error') && !body.length) {
      if (header.type === 'done' && typeof header.sdkDependent !== 'boolean') {
        throw new Error(
          'The builder did not report whether the build depends on the SDK version. Send traffic to a Snackager builder that reports sdkDependent, then retry.',
        );
      }
      complete = true;
      if (header.type === 'done') {
        sdkDependent = header.sdkDependent as boolean;
      } else {
        failure = buildError(header);
      }
      continue;
    }
    const { platform, path } = header;
    const encoding = source === 'bundler' ? 'identity' : header.encoding;
    if (
      header.type !== 'file' ||
      typeof platform !== 'string' ||
      !platforms.includes(platform) ||
      typeof path !== 'string' ||
      !isSafePath(path) ||
      paths.has(platform + '/' + path) ||
      (source === 'bundler' && header.encoding !== undefined) ||
      (encoding !== 'identity' && encoding !== 'gzip') ||
      (encoding === 'gzip' && !/\.(js|map)$/.test(path))
    ) {
      throw new Error('Invalid or duplicate build artifact.');
    }
    paths.add(platform + '/' + path);
    transmitted += body.length;
    if (paths.size > maxOutputFiles || transmitted > maxOutputBytes) {
      throw new Error('Build output exceeds 2,000 files or 64 MiB.');
    }
    const contents = encoding === 'gzip' ? createGunzip().end(body) : [body];
    for await (const piece of contents) {
      decoded += piece.length;
      if (decoded > maxOutputBytes) {
        throw new Error('Decoded build output exceeds 64 MiB.');
      }
    }
    const file: Artifact = { platform, path, body, encoding };
    files.push(
      source === 'bundler' ? await encodeArtifact(file, process.env.SNACKAGER_GZIP === '1') : file,
    );
  }

  if (failure) {
    throw failure;
  }
  if (!complete || platforms.some((platform) => !paths.has(platform + '/bundle.js'))) {
    throw new Error('Incomplete build response. No artifacts were published.');
  }
  return { files, sdkDependent };
}

function isSafePath(path: string): boolean {
  return (
    Buffer.byteLength(path) <= 900 &&
    path
      .split('/')
      .every(
        (part) =>
          /^[A-Za-z0-9._@~+-]+$/.test(part) && part !== '.' && part !== '..' && part !== '.done',
      )
  );
}
