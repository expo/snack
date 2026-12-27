import {
  CachedBuildError,
  PackageNotFoundError,
  PackageTooLargeError,
  UnbundleablePackageError,
  UnsupportedVersionPackageError,
} from '../../shared/errors';
import parseRequest, { BundleRequest } from './utils/parseRequest';
import reportError from './utils/reportError';
import servePackage from './utils/servePackage';

// Let browsers and Cloudflare reuse a resolved answer for 10 seconds, which absorbs bursts of the
// same request, and not serve it once it's older. Every other answer keeps `no-store`: `pending`,
// an answer to a request that bypassed the metadata cache or ran a rebuild, and errors.
const resolvedCacheControl = 'public, max-age=10, must-revalidate';
const noStoreHeaders = { 'Cache-Control': 'no-store' };

export default async function bundle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const pathAndQuery = url.pathname + url.search;
  let request: BundleRequest;
  try {
    const decodedPath = decodeURIComponent(url.pathname).replace(/^\/bundle/, '');
    if (decodedPath.includes('?')) {
      throw new Error('Failed to parse request');
    }
    request = parseRequest(decodedPath + url.search);
  } catch (e) {
    return new Response(e.message, { status: 400, headers: noStoreHeaders });
  }

  try {
    const result = await servePackage(request);
    const cacheControl =
      !('pending' in result) && !request.rebuild && !request.bypassMetadataCache
        ? resolvedCacheControl
        : 'no-store';
    return Response.json(result, { headers: { 'Cache-Control': cacheControl } });
  } catch (e) {
    return toErrorResponse(e, request, pathAndQuery);
  }
}

function toErrorResponse(e: unknown, request: BundleRequest, pathAndQuery: string): Response {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof PackageNotFoundError) {
    return new Response(
      `${message}. The package name may be misspelled, the version may not exist, or the package may have been unpublished. Verify the package name and version on the npm registry.`,
      { status: 404, headers: noStoreHeaders },
    );
  }
  if (e instanceof UnbundleablePackageError) {
    return new Response(
      `${message}. This package cannot be bundled for the Snack runtime. Try another version, or a different package that supports the target platforms.`,
      { status: 422, headers: noStoreHeaders },
    );
  }
  if (e instanceof UnsupportedVersionPackageError || e instanceof PackageTooLargeError) {
    return new Response(message, { status: 422, headers: noStoreHeaders });
  }
  // Skip a replayed build failure, which the request that ran the build reported
  if (!(e instanceof CachedBuildError)) {
    reportError(e, {
      action: 'serve',
      package: `${request.qualified}${request.deep ? `/${request.deep}` : ''}@${request.tag}`,
      platforms: request.platforms,
      extra: { url: pathAndQuery },
    });
  }
  return new Response(message, { status: 500, headers: noStoreHeaders });
}
