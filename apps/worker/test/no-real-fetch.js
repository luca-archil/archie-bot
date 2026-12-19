import assert from 'node:assert/strict';

/**
 * Worker tests never fetch a real page. The real due step (STEPS) checks due watches with a real page fetcher, so a
 * watch a test leaves behind used to be fetched for real by a later test's worker: slow on CI, and while it was out the
 * due picker picked nothing else (PR 91). This gives every step maker a stand-in fetchPage that refuses at once and
 * records the address. Call check() after the worker has stopped: it fails the test that tried, by address. A test
 * that means to fetch passes its own fetchPage to its step.
 */
export function withoutRealFetch(makers) {
  const fetched = [];
  const refuse = async (url) => {
    fetched.push(String(url));
    throw new Error(`worker tests do not fetch real pages: ${url}`);
  };
  return {
    makers: makers.map((make) => (options) => make({ fetchPage: refuse, ...options })),
    check: () => assert.deepEqual(fetched, [], 'a worker test tried to fetch a real page; give its step a fetchPage stand-in'),
  };
}
