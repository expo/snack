const { S3Client } = require('@aws-sdk/client-s3');

/** @param {import('@aws-sdk/client-s3').S3ClientConfig} options */
function createS3Client(options) {
  return new S3Client({
    ...options,
    // Time out idle sockets so a stalled upload can retry or report failure to the build
    requestHandler: { socketTimeout: 120_000 },
    // Send each body at once on a pooled connection. From 2 MiB the SDK otherwise waits for S3's
    // `100 Continue` on a connection of its own.
    expectContinueHeader: false,
  });
}

module.exports = { createS3Client };
