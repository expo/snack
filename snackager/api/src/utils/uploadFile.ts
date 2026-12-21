import { PutObjectCommand, type PutObjectCommandOutput } from '@aws-sdk/client-s3';

import config from '../config';
import { s3 } from '../external/aws';

// Send each file in one PUT, which S3 accepts up to 5 GiB: the deployed builder limits a build's
// output to 64 MiB
export default async function uploadFile(
  key: string,
  body: Buffer,
  encoding: 'identity' | 'gzip' = 'identity',
): Promise<PutObjectCommandOutput> {
  return s3.send(
    new PutObjectCommand({
      Bucket: config.s3.bucket,
      Key: key,
      Body: body,
      ...(encoding === 'gzip' ? { ContentEncoding: 'gzip' } : {}),
      ACL: 'public-read',
      CacheControl: 'public, max-age=31536000',
    }),
  );
}
