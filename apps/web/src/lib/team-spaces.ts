// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a space of the library is a team space: any personal space is not, the reader's own or
 * an orphaned one an administrator is shown. A space the listing does not resolve counts as a team
 * space (the library names it, the listing is only richer).
 */
export function teamSpacePredicate(
  listing: readonly { id: string; personal: boolean }[] | undefined,
): (spaceId: string) => boolean {
  const personal = new Set((listing ?? []).filter((space) => space.personal).map((s) => s.id));
  return (spaceId) => !personal.has(spaceId);
}
