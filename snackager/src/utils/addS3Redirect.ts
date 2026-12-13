import config from '../config';
import { s3, S3 } from '../external/aws';

export default async function addS3Redirect(
  key: string,
  destination: string,
): Promise<S3.PutObjectOutput> {
  return s3
    .putObject({
      Bucket: config.s3.bucket,
      Key: key,
      Body: '',
      ACL: 'public-read',
      CacheControl: 'no-cache',
      WebsiteRedirectLocation: '/' + destination,
    })
    .promise();
}
