import { PutObjectCommand, type PutObjectCommandOutput } from '@aws-sdk/client-s3';

import config from '../config';
import { s3 } from '../external/aws';

export default async function addS3Redirect(
  key: string,
  destination: string,
): Promise<PutObjectCommandOutput> {
  return s3.send(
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
