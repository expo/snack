// Wait for work to settle or for the time to pass, whichever comes first. A failure before then
// rejects; a later one goes to onLateFailure, because the caller has already moved on.
export async function waitAtMost(
  work: Promise<void>,
  ms: number,
  onLateFailure: (e: unknown) => void,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise((resolve) => (timer = setTimeout(resolve, ms)));
  await Promise.race([work, elapsed]).finally(() => clearTimeout(timer));
  // Work that settled in time never calls this
  work.catch(onLateFailure);
}
