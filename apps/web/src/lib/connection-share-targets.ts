// SPDX-License-Identifier: Apache-2.0

/**
 * The spaces a connection's share editor offers: the shareable ones, then those it is already
 * shared into that are not shareable any more, one entry each. A space the listing holds is
 * replaced by its listed form (it draws its tile); the others keep the row's own name.
 */
export function connectionShareTargets<T extends { id: string }, L extends { id: string }>(
  listing: readonly L[] | undefined,
  shareable: readonly T[],
  shared: readonly T[],
): (L | T)[] {
  const listed = new Map((listing ?? []).map((space) => [space.id, space]));
  const sharedOnly = shared.filter((space) => !shareable.some((s) => s.id === space.id));
  return [...shareable, ...sharedOnly].map((space) => listed.get(space.id) ?? space);
}
