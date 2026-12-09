export class InvalidRequestError extends Error {
  override readonly name = 'InvalidRequestError';
}

export class PackageNotFoundError extends Error {
  override readonly name = 'PackageNotFoundError';
}

export class UnsupportedVersionPackageError extends Error {
  override readonly name = 'UnsupportedVersionPackageError';
}

export class UnbundleablePackageError extends Error {
  override readonly name = 'UnbundleablePackageError';
}

export class BuildLimitError extends Error {
  override readonly name = 'BuildLimitError';
}
