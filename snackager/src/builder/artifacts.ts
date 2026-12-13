import { buildError, type Frame, maxOutputBytes } from './protocol';

export type Artifact = {
  platform: string;
  path: string;
  body: Buffer;
  encoding: 'identity';
};

// Hold all files until the sender reports success and closes the stream.
export async function receiveArtifacts(
  frames: AsyncIterable<Frame>,
  platforms: string[],
): Promise<Artifact[]> {
  const files: Artifact[] = [];
  const paths = new Set<string>();
  let transmitted = 0;
  let complete = false;
  let failure: Error | undefined;
  for await (const { header, body } of frames) {
    if (complete) {
      throw new Error('Unexpected data after the final build message.');
    }
    if ((header.type === 'done' || header.type === 'error') && !body.length) {
      complete = true;
      failure = header.type === 'error' ? buildError(header) : undefined;
      continue;
    }
    const { platform, path } = header;
    if (
      header.type !== 'file' ||
      typeof platform !== 'string' ||
      !platforms.includes(platform) ||
      typeof path !== 'string' ||
      !isSafePath(path) ||
      paths.has(platform + '/' + path) ||
      header.encoding !== undefined
    ) {
      throw new Error('Invalid or duplicate build artifact.');
    }
    paths.add(platform + '/' + path);
    transmitted += body.length;
    if (paths.size > 2000 || transmitted > maxOutputBytes) {
      throw new Error('Build output exceeds 2,000 files or 64 MiB.');
    }
    files.push({ platform, path, body, encoding: 'identity' });
  }

  if (failure) {
    throw failure;
  }
  if (!complete || platforms.some((platform) => !paths.has(platform + '/bundle.js'))) {
    throw new Error('Incomplete build response. No artifacts were published.');
  }
  return files;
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
