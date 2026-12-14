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
