// SPDX-License-Identifier: Apache-2.0

// Which spaces count as team spaces, for the offer that reaches every one of them.

/** Whether a space is a team space: a space the listing does not resolve counts as one. */
export function teamSpacePredicate(
  listing: readonly { id: string; personal: boolean }[] | undefined,
): (spaceId: string) => boolean {
  const personal = new Set((listing ?? []).filter((space) => space.personal).map((s) => s.id));
  return (spaceId) => !personal.has(spaceId);
}
