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

// A build failure that Redis recorded and replays to later requests. The request that ran the build
// reported it.
export class CachedBuildError extends Error {
  static {
    this.prototype.name = 'CachedBuildError';
  }
}

export function isPackageError(
  error: unknown,
): error is UnbundleablePackageError | UnsupportedVersionPackageError {
  return (
    error instanceof UnbundleablePackageError || error instanceof UnsupportedVersionPackageError
  );
}
