import { createS3Client } from './createS3Client.js';
import config from '../config';

export const s3 = createS3Client({
  region: config.s3.region,
  credentials: { accessKeyId: config.aws.access_key, secretAccessKey: config.aws.secret_key },
});
