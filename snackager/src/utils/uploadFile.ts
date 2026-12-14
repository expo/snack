import config from '../config';
import { s3, S3 } from '../external/aws';

export default async function uploadFile(
  key: string,
  body: Buffer,
  encoding: 'identity' | 'gzip' = 'identity',
): Promise<S3.ManagedUpload.SendData> {
  return s3
    .upload({
      Bucket: config.s3.bucket,
      Key: key,
      Body: body,
      ...(encoding === 'gzip' ? { ContentEncoding: 'gzip' } : {}),
      ACL: 'public-read',
      CacheControl: 'public, max-age=31536000',
    })
    .promise();
}
