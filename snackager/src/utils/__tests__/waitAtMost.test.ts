import { expect, it, mock } from 'bun:test';

import { waitAtMost } from '../waitAtMost';

it('returns when the work settles first and passes on its failure', async () => {
  const onLateFailure = mock();
  await waitAtMost(Promise.resolve(), 60_000, onLateFailure);
  const failure = new Error('Redis is unavailable');
  await expect(waitAtMost(Promise.reject(failure), 60_000, onLateFailure)).rejects.toBe(failure);
  expect(onLateFailure).not.toHaveBeenCalled();
});

it('returns once the time passes and reports a later failure without rejecting', async () => {
  let fail!: (e: unknown) => void;
  const work = new Promise<void>((_, reject) => (fail = reject));
  const onLateFailure = mock();
  await waitAtMost(work, 10, onLateFailure);
  expect(onLateFailure).not.toHaveBeenCalled();
  const failure = new Error('Redis is unavailable');
  fail(failure);
  // waitAtMost attached its handler first, so it has run once this one runs
  await work.catch(() => {});
  expect(onLateFailure).toHaveBeenCalledWith(failure);
});
