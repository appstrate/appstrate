// SPDX-License-Identifier: Apache-2.0

import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import type { InferSelectModel } from "drizzle-orm";
import { z } from "zod";
import { db } from "@appstrate/db/client";
import {
  chatSessions,
  files,
  integrationConnections,
  integrationConnectionShares,
  organizations,
  packages,
  runs,
  spaceMembers,
  spaceRoles,
  spaces,
  uploads,
} from "@appstrate/db/schema";
import { conflict, invalidRequest, notFound } from "../lib/errors.ts";
import { prefixedId } from "@appstrate/db/ids";
import { lockOrganizationRow, scopedWhere, type DbOrTx, type Tx } from "../lib/db-helpers.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { enqueueStorageDeletion, type StorageDeletionJobInput } from "./storage-deletion.ts";
import { decrementOrgFileBytes, storageKeyToDeletionJob } from "./files.ts";
import { runWorkspaceDeletionJobs } from "./run-workspace-storage.ts";
import { packageStorageDeletionJobs } from "./package-storage-deletion.ts";
import { isPlacedElsewhere } from "./package-placement.ts";
import { retractPersonalOffersFromConvertedSpace } from "./package-org-offers.ts";
import { removeScheduleJobs } from "./scheduler.ts";
import { countInProgressRuns } from "./state/runs.ts";
import {
  nothingUnshared,
  unshareConnectionsOfOwnersWithoutAccess,
  type ConnectionShare,
} from "./space-members.ts";
import { DEFAULT_SPACE_NAME, ensurePersonalSpace } from "@appstrate/db/provision-org";
import type { OrgRole, SpaceRolePreset, SpaceVisibility } from "@appstrate/core/permissions";
import { hasFullAccess } from "../lib/permissions.ts";
import {
  customRoleOn,
  MEMBERSHIP_COLUMNS,
  memberFromJoin,
  membershipOn,
  PERSONAL_SPACE_DEFAULT_COLUMNS,
  personalSpaceDefaultOn,
  psr,
  resolveSpaceRole,
  type SpaceMemberRow,
  type SpaceRoleRef,
} from "../lib/space-role.ts";

import {
  shareConnectionsWithNewSpace,
  recordAllTeamSpacesShares,
} from "./connection-all-team-spaces-shares.ts";

type SpaceRow = InferSelectModel<typeof spaces>;

// `.strictObject`, not `.object`: `settings` is written as a TOTAL replacement
// (`updateSpace` below), so a stripped unknown key is not ignored — it erases
// the stored value. A snake_case spelling of `allowedRedirectDomains` has to be
// a 400, never a silent wipe of the configured domain list.
export const spaceSettingsSchema = z.strictObject({
  allowedRedirectDomains: z.array(z.string()).max(20).optional(),
});

type SpaceSettings = z.infer<typeof spaceSettingsSchema>;

/**
 * Every space of `orgId` the caller reaches, with their role in each (RBAC spec
 * §6.3): spaces and the caller's rows in one statement (§4.4), then
 * `isSpaceVisibleTo` filters. `overlay` replaces the caller's own rows (role
 * preview, `lib/view-as.ts`).
 */
export async function listSpacesForPrincipal(
  orgId: string,
  orgRole: OrgRole,
  userId: string,
  personalOwnerId: string | null,
  overlay?: ReadonlyMap<string, SpaceMemberRow>,
): Promise<Array<{ space: SpaceRow; role: SpaceRoleRef | null }>> {
  const administersOrg = hasFullAccess(orgRole);
  const rows = await listVisibleSpaces(
    orgId,
    personalOwnerId,
    administersOrg,
    overlay ? null : userId,
  );
  const out: Array<{ space: SpaceRow; role: SpaceRoleRef | null }> = [];
  for (const row of rows) {
    const { space } = row;
    const member = overlay ? (overlay.get(space.id) ?? null) : memberFromJoin(row);
    const role = resolveSpaceRole(orgRole, space, member, personalOwnerId, row);
    if (!isSpaceVisibleTo(orgRole, space, role)) continue;
    out.push({ space, role });
  }
  return out;
}

/**
 * May this caller know that this space exists? (RBAC spec §6.3.) ONE function
 * for the listing and `GET /api/spaces/:id`, so a by-id read can never be more
 * permissive than the listing. Own role: visible. Otherwise only a `closed`
 * space to a `member` (so they can ask); `private` is invisible and a `guest`
 * sees only what it was explicitly added to.
 *
 * One exception, and it is the whole administrative surface of §3.6: an
 * ORPHANED personal space — its owner left the organization — is listed to
 * owners and admins with `access: "none"`, because somebody has to decide
 * whether to convert it or sweep it before the 30-day window closes. A LIVE
 * personal space stays invisible to them.
 */
export function isSpaceVisibleTo(
  orgRole: OrgRole,
  space: { visibility: SpaceVisibility; ownerUserId: string | null; orphanedAt: Date | null },
  role: SpaceRoleRef | null,
): boolean {
  if (role) return true;
  if (space.ownerUserId !== null) {
    return space.orphanedAt !== null && hasFullAccess(orgRole);
  }
  return orgRole === "member" && space.visibility === "closed";
}

/** Create a new space for an organization. */
export async function createSpace(
  orgId: string,
  params: { name: string; settings?: SpaceSettings; isDefault?: boolean },
  createdBy?: string,
) {
  const id = prefixedId("spc");
  const result = await db.transaction(async (tx) => {
    await lockOrganizationRow(tx, orgId);
    const [space] = await tx
      .insert(spaces)
      .values({
        id,
        orgId,
        name: params.name,
        isDefault: params.isDefault ?? false,
        settings: params.settings ?? {},
        createdBy: createdBy ?? null,
      })
      .returning();

    const added = await shareConnectionsWithNewSpace(tx, orgId, id);
    return { space: space!, added };
  });
  await recordAllTeamSpacesShares(orgId, id, result.added);
  return result.space;
}

/**
 * Create the default space for an organization.
 * Returns the existing default if one already exists (idempotent).
 */
export async function createDefaultSpace(orgId: string, createdBy?: string) {
  const existing = await db
    .select()
    .from(spaces)
    .where(scopedWhere(spaces, { orgId, extra: [eq(spaces.isDefault, true)] }))
    .limit(1);

  if (existing[0]) return existing[0];

  return createSpace(orgId, { name: DEFAULT_SPACE_NAME, isDefault: true }, createdBy);
}

/**
 * The spaces of `orgId` this principal may be SHOWN, narrowed in SQL.
 *
 * The personal-space half of §6.3 is a `WHERE` clause rather than a TS filter
 * because there is one personal space per member: filtering afterwards would
 * make every listing grow with the organization's headcount. Three disjuncts,
 * exactly the three ways a space can be shown (§3.6):
 *
 *   - a team space (`owner_user_id IS NULL`) — the ordinary case, still filtered
 *     by {@link isSpaceVisibleTo} for `closed` / `private`;
 *   - the caller's OWN personal space;
 *   - an ORPHANED personal space, to an organization owner or admin, who has to
 *     decide whether to convert or sweep it.
 *
 * NOT exported, and there is deliberately no unfiltered variant: a request path
 * that wanted "all spaces of the org" would be reading somebody's private
 * drafts. The sweeper reads its own narrower query
 * ({@link listSweepablePersonalSpaces}) and org deletion goes through the FK
 * cascade.
 */
async function listVisibleSpaces(
  orgId: string,
  personalOwnerId: string | null,
  administersOrg: boolean,
  /** `null` joins no row: a preview's overlay replaces them. */
  userId: string | null,
) {
  return db
    .select({
      space: spaces,
      ...MEMBERSHIP_COLUMNS,
      ...PERSONAL_SPACE_DEFAULT_COLUMNS,
    })
    .from(spaces)
    .innerJoin(organizations, eq(organizations.id, spaces.orgId))
    .leftJoin(psr, personalSpaceDefaultOn)
    .leftJoin(spaceMembers, membershipOn(userId))
    .leftJoin(spaceRoles, customRoleOn)
    .where(
      and(
        eq(spaces.orgId, orgId),
        or(
          isNull(spaces.ownerUserId),
          personalOwnerId === null ? undefined : eq(spaces.ownerUserId, personalOwnerId),
          administersOrg ? isNotNull(spaces.orphanedAt) : undefined,
        ),
      ),
    )
    .orderBy(...spaceListingOrder());
}

/**
 * The order of a space listing: default, then personal, then team spaces, each
 * oldest first. Display order only — the SPA picks by kind (`enterableSpaceId`).
 * The package indexes name a package's spaces in it too (`activeSpaceIds`).
 */
export function spaceListingOrder() {
  return [
    desc(spaces.isDefault),
    asc(isNull(spaces.ownerUserId)),
    asc(spaces.createdAt),
    asc(spaces.id),
  ];
}

/** Get a single space by ID, verifying org ownership. Throws 404 if not found. */
export async function getSpace(orgId: string, spaceId: string) {
  const [space] = await db
    .select()
    .from(spaces)
    .where(scopedWhere(spaces, { orgId, extra: [eq(spaces.id, spaceId)] }))
    .limit(1);

  // Worded exactly as `assertSpaceInScope` below and as `requireSpaceFromParam`
  // / `applySpacePermissions`: the four administrative routes reading this
  // function also 404 on a space they may not see, and two different sentences
  // would tell the caller which of the two it was — i.e. that the id exists
  // (RBAC spec §3.6).
  if (!space) throw notFound(`Space '${spaceId}' not found in this organization`);
  return space;
}

/** Verify a space id belongs to the current org-scoped request. */
export async function assertSpaceInScope(scope: SpaceScope): Promise<void> {
  const [space] = await db
    .select({ id: spaces.id })
    .from(spaces)
    .where(
      scopedWhere(spaces, {
        orgId: scope.orgId,
        extra: [eq(spaces.id, scope.spaceId)],
      }),
    )
    .limit(1);

  if (!space) {
    throw notFound(`Space '${scope.spaceId}' not found in this organization`);
  }
}

/**
 * Update a space. Throws 404 if not found. `judged` is the row the request was
 * authorized on (`c.get("space")`): a `visibility` / `default_role` change is
 * written only while the row still holds both, else 409 `space_access_changed`
 * (RBAC spec §4.4). Returns the connection shares a close withdrew, for the audit, and the
 * schedules that disabled, whose jobs the caller removes.
 */
export async function updateSpace(
  orgId: string,
  spaceId: string,
  params: {
    name?: string;
    settings?: SpaceSettings;
    visibility?: SpaceVisibility;
    defaultRole?: SpaceRolePreset;
    icon?: string | null;
    color?: string | null;
    credentialProxyOpen?: boolean;
  },
  judged: Pick<SpaceRow, "visibility" | "defaultRole" | "ownerUserId" | "isDefault">,
) {
  const changesAccess = params.visibility !== undefined || params.defaultRole !== undefined;
  const changesAppearance = params.icon !== undefined || params.color !== undefined;
  const changesProxy = params.credentialProxyOpen !== undefined;
  // A personal space is `private` with one member by construction; there is no
  // visibility to choose and no implicit member to give a default role to
  // (RBAC spec §3.6), nor an icon or colour to set, nor a credential proxy to close
  // against its one member, who decides alone what they call. `name` stays editable, and
  // `is_default` is not a field of this route at all. The access rules are DB
  // CHECKs too, but a named 4xx beats a 23514.
  if ((changesAccess || changesAppearance || changesProxy) && judged.ownerUserId !== null) {
    throw conflict(
      "personal_space_immutable",
      "A personal space is always private, has no implicit members, no icon or colour of its own and keeps its credential proxy open: only its name can be changed.",
    );
  }
  if (params.visibility !== undefined && params.visibility !== "open" && judged.isDefault) {
    throw invalidRequest(
      "The default space must stay open — every org member lands there.",
      "visibility",
    );
  }
  const { space, unshared } = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(spaces)
      .set({
        ...(params.name !== undefined && { name: params.name }),
        ...(params.settings !== undefined && { settings: params.settings }),
        ...(params.visibility !== undefined && { visibility: params.visibility }),
        ...(params.defaultRole !== undefined && { defaultRole: params.defaultRole }),
        ...(params.icon !== undefined && { icon: params.icon }),
        ...(params.color !== undefined && { color: params.color }),
        ...(params.credentialProxyOpen !== undefined && {
          credentialProxyOpen: params.credentialProxyOpen,
        }),
        updatedAt: new Date(),
      })
      .where(
        scopedWhere(spaces, {
          orgId,
          extra: [
            eq(spaces.id, spaceId),
            changesAccess ? eq(spaces.visibility, judged.visibility) : undefined,
            changesAccess ? eq(spaces.defaultRole, judged.defaultRole) : undefined,
          ],
        }),
      )
      .returning();
    // Closing an open space ends every implicit member's access. The UPDATE above holds the
    // space row lock a removal or a share waits on (`lockSpaceRow`, space-members.ts).
    const unshared =
      updated && changesAccess
        ? await unshareConnectionsOfOwnersWithoutAccess(tx, { orgId, spaceId })
        : nothingUnshared();
    return { space: updated, unshared };
  });

  if (space) {
    return {
      space,
      unsharedShares: unshared.shares,
      disabledScheduleIds: unshared.disabledScheduleIds,
    };
  }
  if (changesAccess) {
    await getSpace(orgId, spaceId); // 404 when it is gone rather than changed
    throw conflict(
      "space_access_changed",
      "The space's visibility or default role changed while this request was being handled. Reload it and retry.",
    );
  }
  throw notFound("Space not found");
}

/**
 * The refusal that keeps a personal space out of the administrative surface,
 * worded ONCE: {@link assertSpaceAdminAct} raises it for the route and
 * {@link deleteSpace} raises it again under the row lock, and a caller reading
 * two different sentences for the same rule would be reading a bug.
 */
function personalSpaceNotDeletable() {
  return conflict(
    "personal_space_not_deletable",
    "A personal space is deleted by offboarding, once its owner has left the organization. " +
      "Convert it to a team space to keep its contents.",
  );
}

/** The refusal every space deletion shares: the run cascade must not fire under a live container. */
function spaceHasActiveRuns() {
  return conflict(
    "space_has_active_runs",
    "Cannot delete this space while runs are in progress. Cancel them or wait for them to finish.",
  );
}

/**
 * Delete a space. Throws 404 if not found, 409 if it is the default space, the
 * home of any package (RBAC spec §6.9) or if it is a personal space and the
 * caller is not the sweeper (§3.6).
 *
 * `actor` is what separates `DELETE /api/spaces/{id}` from the offboarding
 * routine: a personal space is not an administrative object, and its owner
 * cannot delete it either (`spaces:delete` is org-level). It goes away when
 * its owner leaves and the 30-day window closes —
 * {@link emptyAndDeletePersonalSpace} — or after an admin converted it to a
 * team space.
 *
 * `tx` joins an OPEN transaction instead of opening one, the shape
 * `provisionMember(tx, …)` uses: {@link emptyAndDeletePersonalSpace} passes it
 * so emptying and deleting are one atomic act. Every other caller omits it and
 * gets its own — a non-transactional handle would run the
 * enumerate-enqueue-delete sequence unatomically.
 *
 * Returns the connection shares the space held, which the cascade drops, for the caller's audit.
 */
export async function deleteSpace(
  orgId: string,
  spaceId: string,
  actor: "request" | "sweeper" = "request",
  tx?: DbOrTx,
): Promise<{ removedShares: ConnectionShare[] }> {
  if (tx) return deleteSpaceInTx(tx, orgId, spaceId, actor);
  return db.transaction(async (inner) => deleteSpaceInTx(inner, orgId, spaceId, actor));
}

async function deleteSpaceInTx(
  tx: DbOrTx,
  orgId: string,
  spaceId: string,
  actor: "request" | "sweeper",
): Promise<{ removedShares: ConnectionShare[] }> {
  // Use the same org-first lock order as file/upload writes, then lock the
  // parent space before enumerating its children. The parent lock
  // prevents a concurrent FK insert from being cascade-deleted without a
  // matching outbox job. Re-taking a lock this transaction already holds is
  // free, so the sweeper's own preamble does not have to skip it.
  const [org] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1)
    .for("update");
  if (!org) throw notFound("Space not found");

  const [space] = await tx
    .select({
      id: spaces.id,
      isDefault: spaces.isDefault,
      ownerUserId: spaces.ownerUserId,
    })
    .from(spaces)
    .where(scopedWhere(spaces, { orgId, extra: [eq(spaces.id, spaceId)] }))
    .limit(1)
    .for("update");
  if (!space) throw notFound("Space not found");
  if (space.isDefault) {
    throw conflict(
      "default_space_not_deletable",
      "The default space cannot be deleted: every organization member lands there.",
    );
  }
  if (space.ownerUserId !== null && actor !== "sweeper") {
    throw personalSpaceNotDeletable();
  }

  // Same rule as organization deletion, and the SAME predicate
  // (`countInProgressRuns`): this delete cascade-drops `runs`/`run_logs`, so
  // performing it while a run is executing rips the rows out from under a
  // live container — the run then writes to a row that is gone, and its
  // workspace objects are enqueued for deletion mid-flight. For EVERY actor,
  // the sweeper included: an orphaned space with a live run is a state to
  // wait out, and the sweeper logs the refusal and retries next pass.
  if ((await countInProgressRuns(tx, { orgId, spaceId })) > 0) {
    throw spaceHasActiveRuns();
  }

  // A homed package's write authority IS this space (`packages.home_space_id`,
  // `ON DELETE RESTRICT`), so the row cannot follow the space out. Re-homing
  // it here would silently widen or narrow who may edit it, and deleting it
  // would destroy a catalog entry other spaces are running. Name the packages
  // and let the caller move them: `PUT /api/packages/{scope}/{name}/home`.
  // Inline shadow rows never appear here on their own: they carry no home at
  // all, so a run in this space cannot make it undeletable.
  const homed = await tx
    .select({ id: packages.id })
    .from(packages)
    .where(and(eq(packages.orgId, orgId), eq(packages.homeSpaceId, spaceId)))
    .orderBy(asc(packages.id));
  if (homed.length > 0) {
    throw conflict(
      "space_homes_packages",
      `Cannot delete this space: it is the home of ${homed.length} package(s) — ${homed
        .map((row) => row.id)
        .join(", ")}.`,
      { packages: homed.map((row) => row.id) },
    );
  }

  // A conversation originating in this space outlives it: its origin is not an owner. It is
  // detached here (the FK has no delete action), and its limit, which needs an origin
  // (`chat_sessions_restricted_needs_space`), falls in the same statement. What it holds in
  // this space leaves with the space, like any file here; what it holds elsewhere stays with it.
  await tx
    .update(chatSessions)
    .set({ spaceId: null, restricted: false })
    .where(and(eq(chatSessions.orgId, orgId), eq(chatSessions.spaceId, spaceId)));

  // An OAuth client's home is this space (`home_space_id`, `ON DELETE RESTRICT`): one serving
  // other spaces moves to the default space, one serving none goes, with its connections.
  const { rehomeOrDeleteClientsOf } = await import("./integration-connections.ts");
  await rehomeOrDeleteClientsOf(tx as Tx, orgId, spaceId);

  const docRows = await tx
    .select({ storageKey: files.storageKey, size: files.size })
    .from(files)
    .where(eq(files.spaceId, spaceId));
  const uploadRows = await tx
    .select({ storageKey: uploads.storageKey })
    .from(uploads)
    .where(eq(uploads.spaceId, spaceId));
  const runRows = await tx.select({ id: runs.id }).from(runs).where(eq(runs.spaceId, spaceId));

  const storageJobs: StorageDeletionJobInput[] = [];
  for (const r of [...docRows, ...uploadRows]) {
    const job = storageKeyToDeletionJob(r.storageKey, "space_deleted");
    if (job) storageJobs.push(job);
  }
  for (const r of runRows) {
    storageJobs.push(...runWorkspaceDeletionJobs(r.id, "space_deleted"));
  }
  // No package artifacts to enumerate here. A package this space HOMED made
  // the delete a 409 above, so what the cascade still drops is only the
  // `space_packages` join rows of packages homed elsewhere — the
  // `agent-packages` / `library-packages` objects stay owned by the org and
  // are purged by `deleteOrganization`.
  await enqueueStorageDeletion(tx, storageJobs);

  const bytes = docRows.reduce((sum, row) => sum + row.size, 0);
  if (bytes > 0) await decrementOrgFileBytes(tx, orgId, bytes);

  // The shares are rows with an FK to this space, so the delete below cascades them. They are read
  // first for the caller's audit, and their connections are bumped under the same id-ordered row
  // locks an access loss takes, so the realtime refresh reaches the owners.
  const removedShares = await tx
    .select({
      connectionId: integrationConnectionShares.connectionId,
      spaceId: integrationConnectionShares.spaceId,
    })
    .from(integrationConnectionShares)
    .where(eq(integrationConnectionShares.spaceId, spaceId))
    .orderBy(asc(integrationConnectionShares.connectionId));
  if (removedShares.length > 0) {
    const connectionIds = [...new Set(removedShares.map((share) => share.connectionId))];
    await tx
      .select({ id: integrationConnections.id })
      .from(integrationConnections)
      .where(inArray(integrationConnections.id, connectionIds))
      .orderBy(asc(integrationConnections.id))
      .for("update");
    await tx
      .update(integrationConnections)
      .set({ updatedAt: new Date() })
      .where(inArray(integrationConnections.id, connectionIds));
  }

  const deleted = await tx
    .delete(spaces)
    .where(scopedWhere(spaces, { orgId, extra: [eq(spaces.id, spaceId)] }))
    .returning({ id: spaces.id });
  if (deleted.length === 0) throw notFound("Space not found");
  return { removedShares };
}

// ─── Personal spaces: the two administrative acts and the sweeper ───────
//
// A personal space is not an administrative object: owners and admins neither
// read nor write one (RBAC spec §3.6). What is left to them is a TRANSFER —
// convert it to an ordinary team space — and, once its owner has left the
// organization and the window has closed, its removal. Both are audited by
// their routes.

/** The three administrative acts a space id can be pointed at (RBAC spec §3.6). */
export type SpaceAdminAct = "delete" | "convert-to-team" | "sweep";

/**
 * 404, 409, or proceed — the ONE decision behind `DELETE /api/spaces/{id}`,
 * `convert-to-team` and `sweep-now`.
 *
 * One function because all three answer the same question: a 409 naming a LIVE
 * personal space that is not the caller's is an existence ORACLE. It confirms
 * that a given id is somebody's private workspace to a principal for whom, on
 * every other route, that space does not exist (§3.6). The rule, in order:
 *
 *   - a TEAM space: `delete` proceeds (that is the ordinary deletion), while
 *     the two personal-space acts are a 409 `space_not_personal`. A team space
 *     is visible to every owner and admin, so naming it discloses nothing.
 *   - a personal space the caller OWNS: a 409, with the act's own code. They
 *     can see the space, so the reason is not a disclosure — and refusing by
 *     name is what tells them the space goes away through offboarding.
 *   - a personal space that is ORPHANED, to an owner or admin: proceed. Such a
 *     space is already listed to them (`isSpaceVisibleTo`) precisely so they
 *     can convert or sweep it, so there is nothing left to withhold. `delete`
 *     is still refused: `sweep-now` is the route that empties it first.
 *   - anything else — a live personal space that is not the caller's: **404**.
 *
 * `delete` therefore never returns "proceed" for a personal space at all; the
 * sweeper reaches {@link deleteSpace} directly with `actor: "sweeper"`.
 *
 * `caller.userId` is the principal's PERSONAL-SPACE identity
 * (`callerPersonalOwnerId`), not simply the authenticated user: `null` for a
 * delegate or a role preview, which own no personal space. The key CREATOR's id
 * would make a key answer a named 409 on a space it 404s on everywhere else —
 * the oracle this function exists to close.
 */
export function assertSpaceAdminAct(
  space: { id: string; ownerUserId: string | null; orphanedAt: Date | null },
  caller: { userId: string | null; orgRole: OrgRole },
  act: SpaceAdminAct,
): void {
  if (space.ownerUserId === null) {
    if (act === "delete") return;
    throw conflict(
      "space_not_personal",
      act === "convert-to-team"
        ? "This space is already a team space."
        : "Only a personal space is swept; this is a team space.",
    );
  }

  const isOwner = caller.userId !== null && space.ownerUserId === caller.userId;
  const administersOrg = hasFullAccess(caller.orgRole);
  if (!isOwner && !(space.orphanedAt !== null && administersOrg)) {
    throw notFound(`Space '${space.id}' not found in this organization`);
  }

  if (act === "delete") throw personalSpaceNotDeletable();
  if (space.orphanedAt === null) {
    // Its owner is still a member of the organization, so this is their live
    // private workspace. Only reachable for the owner themselves — anybody
    // else got the 404 above.
    throw conflict(
      "personal_space_not_orphaned",
      "This personal space still has an owner in the organization.",
    );
  }
}

/**
 * The personal space `userId` owns in `orgId`, provisioned if missing — its own
 * transaction, because there is nothing else to commit with it; the membership
 * doors call `ensurePersonalSpace` inside theirs instead.
 *
 * `userId` is the CALLER for the lazy repair `GET /api/spaces` performs, and
 * ANOTHER MEMBER when a share is resolved to its recipient's space — the same
 * act on the same row. A member who has not opened the dashboard since the
 * feature shipped has no space yet, and refusing the share would make sharing
 * depend on the recipient having logged in first. The sharer never learns the
 * id: `POST …/shares` renders such a target as its OWNER (RBAC spec §6.10).
 *
 * Provisioning is for the paths that GRANT something. A path that WITHDRAWS one
 * must not create a space to then find nothing in it — those read
 * {@link findPersonalSpace} instead.
 *
 * Membership is rechecked under a lock: the caller's earlier check may have
 * preceded a concurrent removal.
 */
export async function ensurePersonalSpaceFor(orgId: string, userId: string): Promise<SpaceRow> {
  return db.transaction(async (tx) => {
    const space = await ensurePersonalSpace(tx, orgId, userId);
    if (!space) throw notFound("Organization member not found");
    return space;
  });
}

/**
 * The personal space `userId` owns in `orgId`, or `null` — a pure READ, and the
 * counterpart {@link ensurePersonalSpaceFor} must not be used for.
 *
 * `DELETE …/shares/{spaceId}` is the caller: revoking a share that was never
 * made must not be the act that brings the recipient's space into existence,
 * and provisioning one there wrote a row on the way to a 404.
 */
export async function findPersonalSpace(orgId: string, userId: string): Promise<SpaceRow | null> {
  const [space] = await db
    .select()
    .from(spaces)
    .where(and(eq(spaces.orgId, orgId), eq(spaces.ownerUserId, userId)))
    .limit(1);
  return space ?? null;
}

/**
 * Stamp the offboarding window on the personal space(s) `userId` owns in
 * `orgId`. Called inside `removeMember`'s transaction, so leaving the
 * organization and starting the clock commit together.
 *
 * @returns the space ids stamped — the audit trail of the removal.
 */
export async function orphanPersonalSpaces(
  tx: DbOrTx,
  orgId: string,
  userId: string,
): Promise<string[]> {
  const stamped = await tx
    .update(spaces)
    .set({ orphanedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(spaces.orgId, orgId),
        eq(spaces.ownerUserId, userId),
        // Already stamped means an earlier removal started the clock and a
        // re-join never cleared it; restarting it would extend the window.
        isNull(spaces.orphanedAt),
      ),
    )
    .returning({ id: spaces.id });
  return stamped.map((row) => row.id);
}

/**
 * Turn an ORPHANED personal space into an ordinary team space: `owner_user_id`
 * and `orphaned_at` go, `visibility` stays `private` (nothing about the
 * contents became less private), and no `space_members` row is written — the
 * former owner has left the organization, and only an orphaned space can be
 * converted, so there is never a standing to preserve.
 *
 * Only orphaned. This is the transfer that keeps what a DEPARTING member built,
 * and the ONLY way an administrator reaches what is inside a personal space —
 * which is why the route audits it. Accepting a LIVE one would be an
 * administrative takeover of an active member's private workspace, which §3.6
 * exists to refuse.
 *
 * A team space is outside the reach of an offer that takes no team space
 * (`all_team_spaces = false`, RBAC spec §6.10), so the space loses what stood on
 * such an offer, in the same transaction (`retractPersonalOffersFromConvertedSpace`);
 * a real share and a system package's own row stay.
 *
 * The 404-vs-409 decision belongs to {@link assertSpaceAdminAct}, which the
 * route applies first; the refusals here are the in-transaction backstop, taken
 * under the row lock.
 *
 * @throws 404 when the space is not in `orgId`; 409 when it is a team space or
 *   still has an owner in the organization.
 */
export async function convertPersonalSpaceToTeam(
  orgId: string,
  spaceId: string,
): Promise<SpaceRow> {
  const result = await db.transaction(async (tx) => {
    await lockOrganizationRow(tx, orgId);
    const [current] = await tx
      .select({
        id: spaces.id,
        ownerUserId: spaces.ownerUserId,
        orphanedAt: spaces.orphanedAt,
      })
      .from(spaces)
      .where(scopedWhere(spaces, { orgId, extra: [eq(spaces.id, spaceId)] }))
      .limit(1)
      .for("update");
    if (!current) throw notFound("Space not found");
    if (current.ownerUserId === null) {
      throw conflict("space_not_personal", "This space is already a team space.");
    }
    if (current.orphanedAt === null) {
      throw conflict(
        "personal_space_not_orphaned",
        "This personal space still has an owner in the organization.",
      );
    }

    const [space] = await tx
      .update(spaces)
      .set({ ownerUserId: null, orphanedAt: null, updatedAt: new Date() })
      .where(eq(spaces.id, spaceId))
      .returning();
    const disabledScheduleIds = await retractPersonalOffersFromConvertedSpace(tx, orgId, spaceId);
    const added = await shareConnectionsWithNewSpace(tx, orgId, spaceId);
    return { space: space!, added, disabledScheduleIds };
  });
  await removeScheduleJobs(result.disabledScheduleIds);
  await recordAllTeamSpacesShares(orgId, spaceId, result.added);
  return result.space;
}

/** How long an orphaned personal space is kept before the sweeper empties it. */
export const PERSONAL_SPACE_GRACE_DAYS = 30;

/** Orphaned personal spaces whose window has closed. */
export async function listSweepablePersonalSpaces(now = new Date()) {
  const cutoff = new Date(now.getTime() - PERSONAL_SPACE_GRACE_DAYS * 86_400_000);
  return db
    .select({ id: spaces.id, orgId: spaces.orgId, ownerUserId: spaces.ownerUserId })
    .from(spaces)
    .where(and(isNotNull(spaces.ownerUserId), lt(spaces.orphanedAt, cutoff)))
    .orderBy(asc(spaces.orphanedAt));
}

/**
 * Empty a personal space of the packages it HOMES and then delete it.
 *
 * A homed package's write authority is this space (§6.9), so it cannot follow
 * the space out and `deleteSpace` refuses while one exists. The question is
 * PLACED ELSEWHERE ({@link isPlacedElsewhere}, `services/package-placement.ts`).
 * The home is the placement that is leaving, so it is excluded rather than
 * consulted:
 *
 *   - yes → re-homed to the organization's DEFAULT space, where a package that
 *     belongs to no team lives. Every other space keeps the `space_packages`
 *     row that places it there, so nothing else is written: each keeps the
 *     package on every page, and its schedules keep firing.
 *
 *     What this HANDS OVER is deliberate: the package — draft included —
 *     becomes readable and writable from the default space, under its own
 *     `<type>:read` / `<type>:write`. That is what "an organization package with
 *     no team" means; the alternative is a package nobody can author, the state
 *     `packages_org_package_has_home` refuses.
 *   - no → deleted, with its published artifacts enqueued for physical removal.
 *     It was placed in that one space and nowhere else, so it was private to a
 *     person who is gone.
 *
 *     A row switched off counts as a placement here, like everywhere else —
 *     asking for `enabled` instead would destroy a published package its author
 *     had shared with a colleague who had not switched it on yet. "Switched on"
 *     is nobody's axis: Drive splits a departing user's files on SHARED versus
 *     not, Figma keeps a shared draft readable by everyone it was shared with,
 *     and n8n makes transfer-or-delete an operator's choice.
 *
 * ONE transaction, and every refusal comes BEFORE the first package mutation.
 * Both are load-bearing: `deleteSpace` can still refuse (a run went in flight),
 * and emptying the packages separately would leave the drafts deleted and the
 * space standing — the loss the 30-day window exists to prevent. The listing
 * that selected this space is a separate read, so a `convert-to-team` can commit
 * in between; the row is re-read `FOR UPDATE` and both facts re-asserted under
 * the lock, or the sweep would empty the TEAM space that conversion just saved.
 * Lock order is the org row then the space row, as {@link deleteSpace} takes it.
 *
 * @throws 404 when the space is not in `orgId`; 409 `space_not_personal`,
 *   `personal_space_not_orphaned`, `space_has_active_runs` or
 *   `organization_has_no_default_space` — the sweeper logs the refusal and
 *   retries on the next pass.
 */
export async function emptyAndDeletePersonalSpace(
  orgId: string,
  spaceId: string,
): Promise<{
  counts: { rehomedPackages: number; deletedPackages: number };
  removedShares: ConnectionShare[];
}> {
  return db.transaction(async (tx) => {
    const [org] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1)
      .for("update");
    if (!org) throw notFound("Space not found");

    const [current] = await tx
      .select({ ownerUserId: spaces.ownerUserId, orphanedAt: spaces.orphanedAt })
      .from(spaces)
      .where(scopedWhere(spaces, { orgId, extra: [eq(spaces.id, spaceId)] }))
      .limit(1)
      .for("update");
    if (!current) throw notFound("Space not found");
    if (current.ownerUserId === null) {
      throw conflict("space_not_personal", "Only a personal space is swept; this is a team space.");
    }
    if (current.orphanedAt === null) {
      throw conflict(
        "personal_space_not_orphaned",
        "This personal space still has an owner in the organization.",
      );
    }

    // Before ANY package mutation, and the same predicate `deleteSpace` ends on:
    // reaching its refusal with the drafts already deleted is the failure this
    // ordering exists to rule out.
    if ((await countInProgressRuns(tx, { orgId, spaceId })) > 0) {
      throw spaceHasActiveRuns();
    }

    // The destination of every re-homing below, read ONCE and under a lock: an
    // organization has exactly one default space (`idx_spaces_one_default`),
    // and `FOR SHARE` keeps it from being deleted or un-defaulted between this
    // read and the `home_space_id` writes that reference it. A missing one is
    // a refusal rather than a NULL home — `packages_org_package_has_home`
    // would reject the write anyway, and this says why.
    const [defaultSpace] = await tx
      .select({ id: spaces.id })
      .from(spaces)
      .where(and(eq(spaces.orgId, orgId), eq(spaces.isDefault, true)))
      .limit(1)
      .for("share");

    // The SAME predicate `deleteSpace` refuses on, deliberately: anything it
    // would count has to be dealt with here, ephemeral rows included.
    const homed = await tx
      .select({ id: packages.id })
      .from(packages)
      .where(and(eq(packages.orgId, orgId), eq(packages.homeSpaceId, spaceId)))
      .orderBy(asc(packages.id));

    let rehomedPackages = 0;
    let deletedPackages = 0;
    for (const pkg of homed) {
      // PLACED elsewhere — the ONE placement rule, asked of every space but the
      // one being emptied, by the module that owns it.
      if (await isPlacedElsewhere(tx, { packageId: pkg.id, exceptSpaceId: spaceId })) {
        if (!defaultSpace) {
          throw conflict(
            "organization_has_no_default_space",
            `Cannot re-home '${pkg.id}': this organization has no default space to home it in.`,
          );
        }
        // `updatedAt` is deliberately NOT stamped, the same rule the manual
        // move states (`PUT /api/packages/{scope}/{name}/home`): it is the DRAFT's
        // timestamp, and `computeHasUnpublishedChanges` compares it against the
        // latest published version's. Re-homing changes no bytes, so stamping
        // it would report a fully-published package as having unarchived
        // changes — on a package nobody touched, through a job nobody ran.
        await tx
          .update(packages)
          .set({ homeSpaceId: defaultSpace.id })
          .where(eq(packages.id, pkg.id));
        rehomedPackages++;
        continue;
      }
      // Enumerate the artifacts BEFORE the row goes: `package_versions`
      // cascades and their storage keys become unrecoverable (same reason
      // `deleteOrgItem` does it in this order).
      const jobs = await packageStorageDeletionJobs(tx, orgId, pkg.id, "personal_space_swept");
      const deleted = await tx
        .delete(packages)
        .where(and(eq(packages.id, pkg.id), eq(packages.orgId, orgId)))
        .returning({ id: packages.id });
      if (deleted.length > 0) {
        await enqueueStorageDeletion(tx, jobs);
        deletedPackages++;
      }
    }

    // Inside the same transaction, so the space and the packages it homed
    // commit or roll back together.
    const { removedShares } = await deleteSpace(orgId, spaceId, "sweeper", tx);
    return { counts: { rehomedPackages, deletedPackages }, removedShares };
  });
}
