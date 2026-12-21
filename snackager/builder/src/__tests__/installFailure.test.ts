import { expect, it } from 'bun:test';
import {
  InvalidPackageNameError,
  PackageNotFoundError,
  TarLimitError,
  UnsafeTarEntryError,
} from 'smolpm';

import { UnbundleablePackageError } from '../../../shared/errors';
import { classifyInstallFailure } from '../installFailure';

it.each([
  new UnsafeTarEntryError('Unsafe tar entry path: /etc/passwd'),
  new TarLimitError('Tar entry count exceeds the limit'),
  new InvalidPackageNameError('node_modules'),
])('turns $name into a package error that is not retried', (failure) => {
  const classified = classifyInstallFailure(failure);
  expect(classified).toBeInstanceOf(UnbundleablePackageError);
  expect(classified).toMatchObject({ message: failure.message, cause: failure, retryable: false });
});

it.each([new PackageNotFoundError('fixture'), new Error('socket hang up')])(
  'passes $name through unchanged',
  (failure) => {
    expect(classifyInstallFailure(failure)).toBe(failure);
  },
);
