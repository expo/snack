import { type Mock, spyOn } from 'bun:test';

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

// Spy on the global fetch with a type that a plain async function satisfies, since Bun's type for
// fetch also has a `preconnect` method. A call the test did not stub fails rather than reach the
// network.
export function spyOnFetch(): Mock<Fetch> {
  const fetch = spyOn(globalThis, 'fetch') as unknown as Mock<Fetch>;
  return fetch.mockRejectedValue(
    new Error('Unexpected fetch: stub the responses this test expects.'),
  );
}
