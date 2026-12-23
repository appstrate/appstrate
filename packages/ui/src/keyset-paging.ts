// SPDX-License-Identifier: Apache-2.0

/**
 * The key of a keyset-paged `useInfiniteQuery`: `[method, path, "paged", init]`. The
 * `[method, path]` prefix lets write invalidations reach it like any generated key; the marker
 * keeps it apart from a plain `$api.useQuery` on the same path, whose cache holds a different shape.
 */
export function pagedQueryKey<const P extends string, const I>(path: P, init: I) {
  return ["get", path, "paged", init] as const;
}

/**
 * The paging half of a keyset-paged `useInfiniteQuery`: the next page starts
 * after the last id seen (`startingAfter`), and a page without `hasMore` ends
 * the list. Spread into the query options; the caller keeps its key and fetch.
 */
export const keysetPaging = {
  initialPageParam: undefined as string | undefined,
  getNextPageParam: (last: { hasMore: boolean; data: readonly { id: string | number }[] }) =>
    last.hasMore ? last.data[last.data.length - 1]?.id.toString() : undefined,
};

/** Every row of a keyset-paged list, page after page. */
export async function readAllPages<T extends { id: string }>(
  readPage: (startingAfter: string | undefined) => Promise<{ data: T[]; hasMore: boolean }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (;;) {
    const { data, hasMore } = await readPage(rows[rows.length - 1]?.id);
    rows.push(...data);
    if (!hasMore || data.length === 0) return rows;
  }
}
