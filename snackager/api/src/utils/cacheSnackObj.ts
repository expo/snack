import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import json5 from 'json5';

import config from '../config';
import { s3 } from '../external/aws';
import logger from '../../../shared/logger';
import { GitSnackObj } from '../../../shared/types';

export async function getCachedObj(filename: string): Promise<GitSnackObj | undefined> {
  let body: string | undefined;
  try {
    const response = await s3.send(
      new GetObjectCommand({
        Bucket: config.s3.imports_bucket,
        Key: filename,
      }),
    );
    body = await response.Body?.transformToString();
  } catch {
    return;
  }
  if (body === undefined) {
    return undefined;
  }
  return json5.parse(body);
}

export async function cacheObj(snackObj: GitSnackObj, filename: string): Promise<void> {
  try {
    await s3.send(
      new PutObjectCommand({
        Bucket: config.s3.imports_bucket,
        Key: filename,
        Body: json5.stringify(snackObj),
        CacheControl: 'private, no-store',
      }),
    );
  } catch (e) {
    logger.error({ e, filename, bucket: config.s3.imports_bucket }, 'unable to upload file to s3');
    throw new Error('CacheObj failure: ' + e.message, { cause: e });
  }
}

export async function removeFromCache(filename: string): Promise<void> {
  try {
    await s3.send(
      new DeleteObjectCommand({
        Bucket: config.s3.imports_bucket,
        Key: filename,
      }),
    );
  } catch {
    // Ignore error
  }
}
