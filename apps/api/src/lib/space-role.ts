// SPDX-License-Identifier: Apache-2.0

/**
 * Which role a principal holds in one space, and what it grants.
 *
 * Free of Hono and of the request pipeline on purpose: the SSE routes run
 * outside the pipeline and must share this implementation, not a second one.
 *
 * @see docs/architecture/RBAC_PERMISSIONS_SPEC.md §4
 */

import { and, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { DbOrTx } from "./db-helpers.ts";
import { ApiError } from "./errors.ts";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import {
  organizationMembers,
  organizations,
  spaceMembers,
  spaceRoles,
  spaces,
} from "@appstrate/db/schema";
import {
  ORG_ROLES_WITH_FULL_ACCESS,
  SPACE_ROLE_PRESETS,
  type OrgRole,
  type SpaceRolePreset,
  type SpaceVisibility,
} from "@appstrate/core/permissions";
import {
  knownSpaceLevelPermissions,
  orgPermissions,
  partitionSpacePermissions,
  hasFullAccess,
  presetPermissions,
  type Action,
  type Permission,
  type Resource,
} from "./permissions.ts";

export interface SpaceAccessRow {
  id: string;
  visibility: SpaceVisibility;
  defaultRole: SpaceRolePreset;
  /** Set on a personal space — the ONE member it belongs to (RBAC spec §3.6). */
  ownerUserId: string | null;
}

export interface CustomSpaceRole {
  id: string;
  key: string;
  name: string;
  permissions: readonly string[];
  /** Whether holders see the Studio (RBAC spec §3.3): a display attribute, not a permission. */
  showsStudio: boolean;
}

/** Two shapes, not one string: the DB stores presets under a CHECK and customs under an FK. */
export type SpaceRoleRef = (
  { kind: "preset"; preset: SpaceRolePreset } | { kind: "custom"; role: CustomSpaceRole }
) & { within?: readonly Permission[]; plus?: readonly Permission[] };

/** The preset an org default resolves to while none is stored. */
export const ADMIN_PRESET = "admin" as const satisfies SpaceRolePreset;

export const ADMIN_ROLE_REF: Readonly<SpaceRoleRef> = Object.freeze({
  kind: "preset",
  preset: ADMIN_PRESET,
});

/**
 * Granted on top of the role an owner holds in their own personal space short of `admin`, so
 * nothing they already own there becomes impossible to stop or remove (RBAC spec §3.6).
 */
export const PERSONAL_CAP_DELETE_PERMISSIONS: readonly Permission[] = [
  "agents:delete",
  "skills:delete",
  "integrations:delete",
  "schedules:delete",
];

/** `ref` with the personal-space floor added; `admin` already holds it. */
function withPersonalSpaceFloor(ref: SpaceRoleRef): SpaceRoleRef {
  if (ref.kind === "preset" && ref.preset === "admin") return ref;
  return { ...ref, plus: PERSONAL_CAP_DELETE_PERMISSIONS };
}

/**
 * A guest's share of `chosen`: within `operator` (a guest USES, never authors), then the floor. A
 * preset reaching all of `operator` is `operator` itself; a custom role stays itself (restricted
 * by `within`) so its `showsStudio` flag survives the cap.
 */
function guestPersonalRole(chosen: SpaceRoleRef): SpaceRoleRef {
  const operator = presetPermissions("operator");
  const granted = spacePermissions(chosen);
  const within = [...granted].filter((permission) => operator.has(permission));
  if (chosen.kind === "preset" && within.length === operator.size) {
    return withPersonalSpaceFloor({ kind: "preset", preset: "operator" });
  }
  if (within.length === granted.size) return withPersonalSpaceFloor(chosen);
  return withPersonalSpaceFloor({ ...chosen, within });
}

/** The org's custom personal-space default, aliased apart from an outer `space_roles` join. */
export const psr = alias(spaceRoles, "psr");

export const PERSONAL_SPACE_DEFAULT_COLUMNS = {
  storedPersonalSpaceRole: organizations.personalSpacePresetRole,
  personalDefaultRoleId: psr.id,
  personalDefaultKey: psr.key,
  personalDefaultName: psr.name,
  personalDefaultPermissions: psr.permissions,
  personalDefaultShowsStudio: psr.showsStudio,
} as const;

export const personalSpaceDefaultOn = eq(psr.id, organizations.personalSpaceRoleId);

export interface PersonalSpaceDefaultColumns {
  storedPersonalSpaceRole: SpaceRolePreset | null;
  personalDefaultRoleId: string | null;
  personalDefaultKey: string | null;
  personalDefaultName: string | null;
  personalDefaultPermissions: string[] | null;
  personalDefaultShowsStudio: boolean | null;
}

/** The org default, before the floor: the custom role, else the preset, else `admin`. */
export function personalSpaceDefaultRef(row: PersonalSpaceDefaultColumns): SpaceRoleRef {
  if (row.personalDefaultRoleId !== null) {
    return toRef({
      presetRole: null,
      customRoleId: row.personalDefaultRoleId,
      customKey: row.personalDefaultKey,
      customName: row.personalDefaultName,
      customPermissions: row.personalDefaultPermissions,
      customShowsStudio: row.personalDefaultShowsStudio,
    });
  }
  const stored = row.storedPersonalSpaceRole;
  return stored === null ? ADMIN_ROLE_REF : { kind: "preset", preset: stored };
}

/** What an owner holds in their own personal space once the role is chosen (override or default). */
function personalSpaceRoleOf(orgRole: "member" | "guest", chosen: SpaceRoleRef): SpaceRoleRef {
  return orgRole === "guest" ? guestPersonalRole(chosen) : withPersonalSpaceFloor(chosen);
}

/** What a member holds in their own personal space by the org default alone (RBAC spec §3.6). */
export function defaultPersonalSpaceRole(orgRole: OrgRole, orgDefault: SpaceRoleRef): SpaceRoleRef {
  if (hasFullAccess(orgRole)) return ADMIN_ROLE_REF;
  return personalSpaceRoleOf(orgRole, orgDefault);
}

export interface SpaceMemberRow {
  ref: SpaceRoleRef;
}

/**
 * `null` means no access. Callers turn that into 403 for `open`/`closed` and
 * 404 for `private` — a private space does not exist for someone not in it.
 *
 * `callerId` is the USER whose personal spaces are reachable, or `null` when
 * the principal is not one: an API key (pinned to a space, and its creator's
 * private drafts are not its business) or an end-user. Every caller passes it
 * explicitly — a default would silently hand a key its creator's personal space.
 *
 * `space` and `memberRow` MUST come from ONE statement, `orgRole` from the
 * request's admission (RBAC spec §4.4): read apart, they can pair states that
 * never coexisted and grant what neither did. Same for `personalDefault` (`null`: a team space).
 */
export function resolveSpaceRole(
  orgRole: OrgRole,
  space: SpaceAccessRow,
  memberRow: SpaceMemberRow | null,
  callerId: string | null,
  personalDefault: PersonalSpaceDefaultColumns | null,
): SpaceRoleRef | null {
  // FIRST LINE, before the org role: a personal space belongs to one member and
  // to nobody else (RBAC spec §3.6). An organization owner or admin gets
  // `null` here, and every caller renders that as 404 — converting it to a team
  // space (`POST /api/spaces/{id}/convert-to-team`) is the one way in, and it is
  // audited.
  //
  // The owner: `admin` for an org owner or admin, else their override or the org default.
  if (space.ownerUserId !== null) {
    if (space.ownerUserId !== callerId) return null;
    if (hasFullAccess(orgRole)) return ADMIN_ROLE_REF;
    if (!personalDefault) {
      throw new Error(
        `resolveSpaceRole: personal space '${space.id}' resolved without the org's personal-space default`,
      );
    }
    return personalSpaceRoleOf(
      orgRole,
      memberRow ? memberRow.ref : personalSpaceDefaultRef(personalDefault),
    );
  }
  // By org role, which is why an explicit row for them is refused at write.
  if (hasFullAccess(orgRole)) return ADMIN_ROLE_REF;
  // Explicit beats implicit: a `viewer` row in a `builder`-default open space
  // yields `viewer`.
  if (memberRow) return memberRow.ref;
  if (orgRole === "member" && space.visibility === "open") {
    return { kind: "preset", preset: space.defaultRole };
  }
  return null;
}

/**
 * A custom bundle is narrowed to what the running platform still understands
 * ({@link partitionSpacePermissions}), so a string that became unknown (module
 * unloaded) never reaches `Set.has`.
 *
 * A bundle whose every string became unknown grants nothing, and the holder
 * keeps an explicit membership that grants nothing: explicit beats implicit in
 * both directions, so it does NOT fall back to an open space's default role.
 * Falling back would hand someone MORE than their bundle names on the very
 * replica that understands it least.
 */
export function spacePermissions(ref: SpaceRoleRef | null): Set<Permission> {
  if (!ref) return new Set<Permission>();
  // (base ∩ within) ∪ plus.
  let granted: Set<Permission>;
  if (ref.kind === "preset") {
    granted = presetPermissions(ref.preset);
  } else {
    granted = partitionSpacePermissions(ref.role.permissions).granted;
  }
  if (ref.within) {
    const within = new Set(ref.within);
    granted = new Set([...granted].filter((permission) => within.has(permission)));
  }
  for (const permission of ref.plus ?? []) granted.add(permission);
  return granted;
}

/** The columns of a TEAM space row (a column or SQL of the outer query) the SQL twin reads. */
export interface TeamSpaceColumns {
  id: SQLWrapper;
  orgId: SQLWrapper;
  visibility: SQLWrapper;
  defaultRole: SQLWrapper;
}

/**
 * The SQL twin of `spacePermissions(resolveSpaceRole(orgRole, space, memberRow, userId, null))
 * .has(permission)` for a TEAM space, correlated on `userId` and `space`: an org owner or admin
 * holds `admin`; else an explicit `space_members` row decides alone (preset, or custom bundle);
 * else an org `member` of an `open` space holds its `default_role`. Pinned to the TS rule by
 * `space-permission-sql-parity.test.ts`.
 */
export function teamSpacePermissionSql(
  userId: SQLWrapper,
  space: TeamSpaceColumns,
  permission: Permission,
): SQL {
  const presets = SPACE_ROLE_PRESETS.filter((preset) => presetPermissions(preset).has(permission));
  const inPresets = (column: SQLWrapper): SQL =>
    presets.length === 0
      ? sql`false`
      : sql`${column} IN (${sql.join(
          presets.map((preset) => sql`${preset}`),
          sql`, `,
        )})`;
  const customGrants = knownSpaceLevelPermissions().has(permission)
    ? sql`${permission}::text = ANY(tsp_role.permissions)`
    : sql`false`;
  const fullAccess = sql.join(
    ORG_ROLES_WITH_FULL_ACCESS.map((role) => sql`${role}`),
    sql`, `,
  );
  return sql`(
    EXISTS (SELECT 1 FROM ${organizationMembers} tsp_org
      WHERE tsp_org.org_id = ${space.orgId} AND tsp_org.user_id = ${userId}
        AND tsp_org.role IN (${fullAccess}))
    OR CASE
      WHEN EXISTS (SELECT 1 FROM ${spaceMembers} tsp_row
        WHERE tsp_row.space_id = ${space.id} AND tsp_row.user_id = ${userId})
      THEN EXISTS (SELECT 1 FROM ${spaceMembers} tsp_row
        LEFT JOIN ${spaceRoles} tsp_role ON tsp_role.id = tsp_row.custom_role_id
        WHERE tsp_row.space_id = ${space.id} AND tsp_row.user_id = ${userId}
          AND (${inPresets(sql`tsp_row.preset_role`)} OR ${customGrants}))
      ELSE ${space.visibility} = 'open' AND ${inPresets(space.defaultRole)}
        AND EXISTS (SELECT 1 FROM ${organizationMembers} tsp_org
          WHERE tsp_org.org_id = ${space.orgId} AND tsp_org.user_id = ${userId}
            AND tsp_org.role = 'member')
    END)`;
}

/**
 * Whether the holder of `ref` sees the Studio in that space: every preset does, a custom role says
 * (`space_roles.shows_studio`, a display attribute, never a permission); no role, no Studio.
 */
export function spaceShowsStudio(ref: SpaceRoleRef | null): boolean {
  if (!ref) return false;
  return ref.kind === "preset" || ref.role.showsStudio;
}

/** One org custom role, share-locked until commit against `deleteSpaceRole`; 404 when none. */
export async function lockOrgSpaceRole(
  tx: DbOrTx,
  orgId: string,
  roleId: string,
  param?: string,
): Promise<CustomSpaceRole> {
  const [role] = await tx
    .select({
      id: spaceRoles.id,
      key: spaceRoles.key,
      name: spaceRoles.name,
      permissions: spaceRoles.permissions,
      showsStudio: spaceRoles.showsStudio,
    })
    .from(spaceRoles)
    .where(and(eq(spaceRoles.id, roleId), eq(spaceRoles.orgId, orgId)))
    .limit(1)
    .for("key share");
  if (!role) {
    throw new ApiError({
      status: 404,
      code: "not_found",
      title: "Not Found",
      detail: `Space role '${roleId}' not found in this organization`,
      ...(param ? { param } : {}),
    });
  }
  return role;
}

/** Explicit-membership projection; joined onto `spaces` via {@link membershipOn} (RBAC spec §4.4). */
export const MEMBERSHIP_COLUMNS = {
  presetRole: spaceMembers.presetRole,
  customRoleId: spaceMembers.customRoleId,
  customKey: spaceRoles.key,
  customName: spaceRoles.name,
  customPermissions: spaceRoles.permissions,
  customShowsStudio: spaceRoles.showsStudio,
} as const;

/** `spaces LEFT JOIN space_members ON` this — `null` joins nothing (a principal with no rows). */
export function membershipOn(userId: string | null) {
  return and(
    eq(spaceMembers.spaceId, spaces.id),
    userId === null ? sql`false` : eq(spaceMembers.userId, userId),
  );
}

export const customRoleOn = eq(spaceRoles.id, spaceMembers.customRoleId);

/**
 * One indexed lookup on the composite PK, custom role joined in the same query.
 *
 * `executor` takes an open transaction handle so a caller that must read the
 * row and write it in one go does not read it on a second connection.
 */
export async function loadSpaceMember(
  spaceId: string,
  userId: string,
  executor: Pick<typeof db, "select"> = db,
): Promise<SpaceMemberRow | null> {
  const [row] = await executor
    .select(MEMBERSHIP_COLUMNS)
    .from(spaceMembers)
    .leftJoin(spaceRoles, customRoleOn)
    .where(and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, userId)))
    .limit(1);

  return row ? { ref: toRef(row) } : null;
}

/**
 * The org members who hold `resource:action` in the space, each resolved exactly as their own
 * request would be ({@link resolveSpaceRole}): a personal space yields its owner alone, a
 * private or closed one only its members.
 */
export async function listSpacePermissionHolders<R extends Resource>(
  spaceId: string,
  resource: R,
  action: Action<R>,
): Promise<string[]> {
  const wanted = `${resource}:${action}` as Permission;
  const rows = await db
    .select({
      space: {
        id: spaces.id,
        visibility: spaces.visibility,
        defaultRole: spaces.defaultRole,
        ownerUserId: spaces.ownerUserId,
      },
      userId: organizationMembers.userId,
      orgRole: organizationMembers.role,
      ...PERSONAL_SPACE_DEFAULT_COLUMNS,
      ...MEMBERSHIP_COLUMNS,
    })
    .from(spaces)
    .innerJoin(organizations, eq(organizations.id, spaces.orgId))
    .leftJoin(psr, personalSpaceDefaultOn)
    .innerJoin(organizationMembers, eq(organizationMembers.orgId, spaces.orgId))
    .leftJoin(
      spaceMembers,
      and(eq(spaceMembers.spaceId, spaces.id), eq(spaceMembers.userId, organizationMembers.userId)),
    )
    .leftJoin(spaceRoles, customRoleOn)
    .where(eq(spaces.id, spaceId));

  return rows
    .filter((row) =>
      spacePermissions(
        resolveSpaceRole(row.orgRole, row.space, memberFromJoin(row), row.userId, row),
      ).has(wanted),
    )
    .map((row) => row.userId);
}

/** The members of the organization whose org role grants `resource:action` (an org-level permission). */
export async function listOrgPermissionHolders<R extends Resource>(
  orgId: string,
  resource: R,
  action: Action<R>,
): Promise<string[]> {
  const wanted = `${resource}:${action}` as Permission;
  const rows = await db
    .select({ userId: organizationMembers.userId, role: organizationMembers.role })
    .from(organizationMembers)
    .where(eq(organizationMembers.orgId, orgId));
  return rows.filter((row) => orgPermissions(row.role).has(wanted)).map((row) => row.userId);
}

/** Shape every explicit-membership query shares. */
export interface MembershipColumns {
  presetRole: SpaceRolePreset | null;
  customRoleId: string | null;
  customKey: string | null;
  customName: string | null;
  customPermissions: string[] | null;
  customShowsStudio: boolean | null;
}

/** The `num_nonnulls` CHECK and the FK are what the assertions rest on. */
function toRef(row: MembershipColumns): SpaceRoleRef {
  if (row.presetRole) return { kind: "preset", preset: row.presetRole };
  return {
    kind: "custom",
    role: {
      id: row.customRoleId!,
      key: row.customKey!,
      name: row.customName!,
      permissions: row.customPermissions!,
      showsStudio: row.customShowsStudio!,
    },
  };
}

/** The row a `LEFT JOIN` found, or `null` — the `num_nonnulls` CHECK sets one role column on a real row. */
export function memberFromJoin(row: MembershipColumns): SpaceMemberRow | null {
  return row.presetRole !== null || row.customRoleId !== null ? { ref: toRef(row) } : null;
}

/** A role as every response serves it: the reference (`{ preset_role }` | `{ custom_role_id }`) plus its display `name`. */
export function toSpaceRoleReference(
  ref: SpaceRoleRef,
): ({ preset_role: SpaceRolePreset } | { custom_role_id: string }) & { name: string } {
  return ref.kind === "preset"
    ? { preset_role: ref.preset, name: ref.preset }
    : { custom_role_id: ref.role.id, name: ref.role.name };
}
