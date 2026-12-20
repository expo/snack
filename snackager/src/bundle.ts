import { Request, Response } from 'express';
import querystring from 'node:querystring';

import {
  CachedBuildError,
  PackageNotFoundError,
  UnbundleablePackageError,
  UnsupportedVersionPackageError,
} from './errors';
import parseRequest, { BundleRequest } from './utils/parseRequest';
import reportError from './utils/reportError';
import servePackage from './utils/servePackage';

// Let browsers and Cloudflare reuse a resolved answer for 10 seconds, which absorbs bursts of the
// same request, and not serve it once it's older. Every other answer keeps the app's `no-store`:
// `pending`, an answer to a request that bypassed the metadata cache or ran a rebuild, and errors.
const resolvedCacheControl = 'public, max-age=10, must-revalidate';

export default async function bundle(req: Request, res: Response): Promise<void> {
  let request: BundleRequest;
  try {
    request = parseRequest(querystring.unescape(req.url).replace(/^\/bundle/, ''));
  } catch (e) {
    res.status(400);
    res.end(e.message);
    return;
  }

  try {
    const result = await servePackage(request);
    if (!('pending' in result) && !request.rebuild && !request.bypassMetadataCache) {
      res.setHeader('Cache-Control', resolvedCacheControl);
    }
    res.status(200);
    res.end(JSON.stringify(result));
  } catch (e) {
    if (e instanceof PackageNotFoundError) {
      res.status(404);
      res.end(
        `${e.message}. The package name may be misspelled, the version may not exist, or the package may have been unpublished. Verify the package name and version on the npm registry.`,
      );
    } else if (e instanceof UnbundleablePackageError) {
      res.status(422);
      res.end(
        `${e.message}. This package cannot be bundled for the Snack runtime. Try another version, or a different package that supports the target platforms.`,
      );
    } else if (e instanceof UnsupportedVersionPackageError) {
      res.status(422);
      res.end(e.message);
    } else {
      // Skip a replayed build failure, which the request that ran the build reported
      if (!(e instanceof CachedBuildError)) {
        reportError(e, {
          action: 'serve',
          package: `${request.qualified}${request.deep ? `/${request.deep}` : ''}@${request.tag}`,
          platforms: request.platforms,
          extra: { url: req.url },
        });
      }
      res.status(500);
      res.end(e.message);
    }
  }
}
