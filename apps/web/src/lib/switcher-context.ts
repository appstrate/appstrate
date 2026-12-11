// SPDX-License-Identifier: Apache-2.0

/** The decisions of the organization/space switcher (`components/org-switcher.tsx`), apart from its markup. */

/** Whether the reader may create a space in an organization: `spaces:write`, an organization-level permission the org listing carries. */
export function mayCreateSpaceIn(
  orgs: readonly { id: string; permissions: readonly string[] }[],
  orgId: string | null,
): boolean {
  return !!orgs.find((org) => org.id === orgId)?.permissions.includes("spaces:write");
}
