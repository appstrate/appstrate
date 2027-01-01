// SPDX-License-Identifier: Apache-2.0

/**
 * Map over `items` running at most `limit` callbacks concurrently, preserving
 * input order in the result. After a first rejection no new callback starts,
 * and it propagates once those in flight have settled: nothing still runs
 * behind a caller that rolls back partial work.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const failures: unknown[] = [];
  let nextIndex = 0;
  async function worker(): Promise<void> {
    while (failures.length === 0 && nextIndex < items.length) {
      const i = nextIndex++;
      try {
        results[i] = await fn(items[i]!, i);
      } catch (err) {
        failures.push(err);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failures.length > 0) throw failures[0];
  return results;
}
