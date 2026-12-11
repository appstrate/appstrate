// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo } from "react";
import { useOrg } from "./use-org.ts";
import { useSpaces } from "./use-spaces.ts";
import type { SpaceGrant } from "../lib/package-permissions.ts";
import { useAddress, useCurrentSpaceId } from "./use-scope.ts";
import { grantsInRowSpace, isSpaceEnterable } from "../lib/space-lists.ts";
import type { OrgRole } from "@appstrate/shared-types";
import type { CorePermission } from "@appstrate/core/permissions";
import { hasFullOrgAccess } from "../lib/org-role.ts";

/** A permission string `can()` accepts. The open `string` arm keeps module-contributed strings callable (the SPA does not import module packages). */
export type GateablePermission = CorePermission | (string & {});

const ROLE_I18N_KEY: Record<OrgRole, string> = {
  owner: "orgSettings.roleOwner",
  admin: "orgSettings.roleAdmin",
  member: "orgSettings.roleMember",
  guest: "orgSettings.roleGuest",
};

export function roleI18nKey(role: OrgRole): string {
  return ROLE_I18N_KEY[role];
}

/**
 * Who may preview a role — the server's eligibility rule (`validateViewAs`). A role, not a
 * permission: "a preview only removes" holds only while the previewer outranks every persona.
 */
export function useCanPreviewRole(): boolean {
  return hasFullOrgAccess(usePermissions().orgRole);
}

/**
 * Permission gating for the UI (enforcement stays server-side). `can` answers over the org-level
 * effective set when no space is selected and the current space's effective set otherwise, both computed
 * server-side: never derive a permission from a role name. `orgRole` serves labels and the few
 * rules the server keys on the role ({@link hasFullOrgAccess}).
 */
export function usePermissions() {
  const { currentOrg } = useOrg();
  const address = useAddress();
  const spaceId = useCurrentSpaceId();
  const { data: spaces, isLoading: spacesLoading } = useSpaces();

  const space = spaces?.find((s) => s.id === spaceId) ?? null;
  const orgPermissions = currentOrg?.permissions;
  const spacePermissions = space?.permissions;
  const showsStudio = space?.shows_studio ?? false;

  const granted = useMemo(
    () => new Set<string>(spaceId ? spacePermissions : orgPermissions),
    [spaceId, orgPermissions, spacePermissions],
  );

  const can = useCallback((permission: GateablePermission) => granted.has(permission), [granted]);

  // `can` is `false` before the sets load, same as a denial: a gate that REFUSES on it must wait
  // for `ready`, or a reload flashes "no access". A Work page reading in a space (the address's, a
  // page's under « Tous les espaces », the chat's target) waits for it unless none is enterable;
  // « Tous les espaces » outside such a page, and the Organization and Account frames, read in
  // none: the organization's grants decide once the listing is known. A package sheet reads in a
  // space of its package, like a Work page.
  const work = address.frame === "studio" || address.frame === "chat" || !!spaceId;
  const enterableSpaceExists = spaces?.some(isSpaceEnterable) ?? false;
  const inSpace = !!spaceId || address.frame === "chat";
  const ready =
    !!currentOrg && (!work || (!spacesLoading && (!inSpace || !!space || !enterableSpaceExists)));

  return {
    can,
    /** The working space's role shows the Studio's screens. */
    showsStudio,
    ready,
    orgRole: currentOrg?.role ?? null,
    /** The current space is the caller's personal one (`teamSpaceOnly` routes are absent there). */
    inPersonalSpace: space?.personal ?? false,
  };
}

/**
 * The caller's standing in ONE named space (`maySetPackageActive`). Activation is judged in the
 * TARGET space and owning it is its own authorization — the working space cannot answer for another space. Works for a space the caller is not standing in; the server already unions the
 * org half into every row (`effectiveInSpace`). `undefined` (loading, no space, unreached) reads
 * as "not yet", never as a refusal.
 */
export function useSpaceGrant(spaceId: string | null | undefined): SpaceGrant | undefined {
  const { data: spaces } = useSpaces();
  const space = spaceId ? spaces?.find((s) => s.id === spaceId) : undefined;
  if (!space) return undefined;
  return {
    permissions: space.permissions,
    personal: space.personal,
    access: space.access,
  };
}

/** Whether `permission` holds in a row's space (`spaceId`; the working space's when absent). */
export function useRowSpaceGrants(): (spaceId: string | undefined, permission: string) => boolean {
  const { can } = usePermissions();
  const workingSpaceId = useCurrentSpaceId();
  const { data: spaces } = useSpaces();
  return useCallback(
    (spaceId, permission) => grantsInRowSpace(spaceId, workingSpaceId, can, spaces, permission),
    [can, workingSpaceId, spaces],
  );
}
