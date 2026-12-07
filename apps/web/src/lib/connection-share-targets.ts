// SPDX-License-Identifier: Apache-2.0

/** The share editor's spaces: the shareable ones, then those already shared into that no longer are; the listing's form (with its tile) wins. */
export function connectionShareTargets<T extends { id: string }, L extends { id: string }>(
  listing: readonly L[] | undefined,
  shareable: readonly T[],
  shared: readonly T[],
): (L | T)[] {
  const listed = new Map((listing ?? []).map((space) => [space.id, space]));
  const sharedOnly = shared.filter((space) => !shareable.some((s) => s.id === space.id));
  return [...shareable, ...sharedOnly].map((space) => listed.get(space.id) ?? space);
}
