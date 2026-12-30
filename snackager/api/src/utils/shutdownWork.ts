const activeWork = new Set<Promise<unknown>>();

export function trackShutdownWork<T>(work: Promise<T>): Promise<T> {
  activeWork.add(work);
  const remove = (): void => {
    activeWork.delete(work);
  };
  // Attach both callbacks instead of `.finally()` so a rejection does not create an unhandled
  // rejection on a detached derived promise
  work.then(remove, remove);
  return work;
}

export async function waitForShutdownWork(): Promise<void> {
  // Loop because a handler finishing `startBuild` can register a background build while we wait
  while (activeWork.size > 0) {
    await Promise.allSettled([...activeWork]);
  }
}
