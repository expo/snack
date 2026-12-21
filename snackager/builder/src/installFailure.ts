import { InvalidPackageNameError, TarLimitError, UnsafeTarEntryError } from 'smolpm';

import { UnbundleablePackageError } from '../../shared/errors';

// Turn the install failures that recur for the same name or archive into package errors, which
// Snackager caches for a day: smolpm rejected a tarball's contents or a package name under a fixed
// rule. Other errors pass through unchanged. Registry 404s remain retryable because a publish can
// take time to propagate, even for names shared with Node.js built-ins.
export function classifyInstallFailure(e: unknown): unknown {
  if (
    e instanceof UnsafeTarEntryError ||
    e instanceof TarLimitError ||
    e instanceof InvalidPackageNameError
  ) {
    return new UnbundleablePackageError(e.message, { cause: e, retryable: false });
  }
  return e;
}
