import { PutObjectCommand } from '@aws-sdk/client-s3';
import path from 'node:path';
import process from 'node:process';
import { gunzipSync } from 'node:zlib';

import uploadFile from './uploadFile';
import type { Artifact } from '../../../shared/artifacts';
import config from '../config';
import { s3 } from '../external/aws';

export async function publishBundle(
  files: Artifact[],
  handle: string,
  latestHandle?: string | null,
): Promise<void> {
  const local = process.env.DEBUG_LOCAL_FILES;
  const platforms = new Set(files.map((file) => file.platform));
  const write = async (file: Artifact): Promise<void> => {
    const key = `${handle}-${file.platform}/${file.path}`;
    if (local) {
      const filename = path.join(config.tmpdir, 'output', key);
      await Bun.write(filename, file.encoding === 'gzip' ? gunzipSync(file.body) : file.body);
    } else {
      await uploadFile(key, file.body, file.encoding);
    }
  };
  // Write each bundle.js after the files it loads, which can be in another platform's folder. If an
  // overlapping build has already marked a platform complete, its new bundle.js is public at once.
  const isBundle = (file: Artifact): boolean => file.path === 'bundle.js';
  await finishWrites(files.filter((file) => !isBundle(file)).map(write));
  await finishWrites(files.filter(isBundle).map(write));

  for (const platform of platforms) {
    const prefix = handle + '-' + platform;
    if (local) {
      await Bun.write(path.join(config.tmpdir, 'output', prefix, '.done'), '');
      continue;
    }
    if (latestHandle) {
      const latest = latestHandle + '-' + platform;
      await addS3Redirect(latest + '/bundle.js', prefix + '/bundle.js');
      await addS3Redirect(latest + '/.done', prefix + '/.done');
    }
    await uploadFile(prefix + '/.done', Buffer.alloc(0));
  }
}

async function addS3Redirect(key: string, destination: string): Promise<void> {
  await s3.send(
    new PutObjectCommand({
      Bucket: config.s3.bucket,
      Key: key,
      // Give the SDK a measurable body so it sets Content-Length to zero
      Body: Buffer.alloc(0),
      ACL: 'public-read',
      CacheControl: 'no-cache',
      WebsiteRedirectLocation: '/' + destination,
    }),
  );
}

// Hold the Redis claim until all writes settle, even when one fails early.
async function finishWrites(writes: Promise<void>[]): Promise<void> {
  const results = await Promise.allSettled(writes);
  for (const result of results) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
}
