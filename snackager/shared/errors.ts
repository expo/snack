export class PackageNotFoundError extends Error {
  static {
    this.prototype.name = 'PackageNotFoundError';
  }
}

export class UnbundleablePackageError extends Error {
  readonly retryable: boolean;

  constructor(message: string, options?: ErrorOptions & { retryable?: boolean }) {
    super(message, options);
    this.retryable = options?.retryable ?? false;
  }

  static {
    this.prototype.name = 'UnbundleablePackageError';
  }
}

export class UnsupportedVersionPackageError extends Error {
  static {
    this.prototype.name = 'UnsupportedVersionPackageError';
  }
}

// A package that exceeds the limit on a build's downloads or output, with a message that says what
// to do instead
export class PackageTooLargeError extends Error {
  static {
    this.prototype.name = 'PackageTooLargeError';
  }
}

// A build failure that Redis recorded and replays to later requests. The request that ran the build
// reported it.
export class CachedBuildError extends Error {
  static {
    this.prototype.name = 'CachedBuildError';
  }
}

export function isPackageError(
  error: unknown,
): error is UnbundleablePackageError | UnsupportedVersionPackageError | PackageTooLargeError {
  return (
    error instanceof UnbundleablePackageError ||
    error instanceof UnsupportedVersionPackageError ||
    error instanceof PackageTooLargeError
  );
}
