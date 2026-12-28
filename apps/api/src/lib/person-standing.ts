// SPDX-License-Identifier: Apache-2.0

/**
 * What a person may do in an organization right now, read for an act no request of theirs carries:
 * a run's tools, a message the platform opens. The same rules as a request's (`lib/reachable-spaces.ts`),
 * from the same functions.
 */

import type { OrgRole } from "@appstrate/core/permissions";
import type { SpaceRow } from "../services/space-lookup.ts";
import { getOrgMember } from "../services/organizations.ts";
import { listSpacesForPrincipal } from "../services/space-lookup.ts";
import { logger } from "./logger.ts";
import {
  effectivePermissions,
  orgPermissions,
  toScopeCeiling,
  type Permission,
} from "./permissions.ts";
import { spacePermissions, type SpaceRoleRef } from "./space-role.ts";
import {
  personaMemberships,
  personaOrgPermissions,
  validateViewAs,
  type ViewAsPersona,
} from "./view-as.ts";

export interface StandingSpace {
  space: SpaceRow;
  role: SpaceRoleRef;
  /** The person's own space; none under a preview, which acts as nobody. */
  personal: boolean;
  permissions: Set<Permission>;
}

export interface PersonStanding {
  /** The role they act with: the previewed one while a preview is on. */
  orgRole: OrgRole;
  persona: ViewAsPersona | undefined;
  orgPermissions: ReadonlySet<string>;
  spaces: StandingSpace[];
}

/**
 * `null`: no longer a member. A role preview (`viewAs`, as its request sent it) is judged again as
 * that request was: one no longer allowed is refused (it throws), never ignored.
 */
export async function personStanding(
  orgId: string,
  userId: string,
  opts: { viewAs?: string; permissions?: readonly string[] | null } = {},
): Promise<PersonStanding | null> {
  const member = await getOrgMember(orgId, userId);
  if (!member) return null;
  const persona = await validateViewAs({
    raw: opts.viewAs,
    orgId,
    realOrgRole: member.role,
    onDenial: (required) =>
      logger.warn("a run's role preview is no longer allowed", { orgId, userId, required }),
  });
  const orgRole = persona?.orgRole ?? member.role;
  const listed = await listSpacesForPrincipal(
    orgId,
    orgRole,
    userId,
    persona ? null : userId,
    personaMemberships(persona),
  );
  const orgHalf = personaOrgPermissions(orgPermissions(member.role), persona);
  const spaces = listed.flatMap(({ space, role }): StandingSpace[] =>
    role
      ? [
          {
            space,
            role,
            personal: !persona && space.ownerUserId === userId,
            permissions: effectivePermissions({
              orgPermissions: orgHalf,
              spacePermissions: spacePermissions(role),
              ...(opts.permissions ? { scopeCeiling: toScopeCeiling(opts.permissions) } : {}),
            }),
          },
        ]
      : [],
  );
  return { orgRole, persona, orgPermissions: orgHalf, spaces };
}
