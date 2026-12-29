// SPDX-License-Identifier: Apache-2.0

import { and, asc, eq, inArray, isNotNull, lt } from "drizzle-orm";
import { z } from "zod";
import { db } from "@appstrate/db/client";
import {
  chatSessions,
  files,
  integrationConnections,
  integrationConnectionShares,
  packages,
  runs,
  spacePackages,
  spaces,
  uploads,
} from "@appstrate/db/schema";
import { conflict, invalidRequest, notFound } from "../lib/errors.ts";
import { prefixedId } from "@appstrate/db/ids";
import { lockOrganizationRow, scopedWhere, type Tx } from "../lib/db-helpers.ts";
import { enqueueStorageDeletion, type StorageDeletionJobInput } from "./storage-deletion.ts";
import {
  announceConversations,
  deleteNamedConversations,
  type NamedConversation,
} from "./named-conversations.ts";
import { decrementOrgFileBytes, storageKeyToDeletionJob } from "./files.ts";
import { runWorkspaceDeletionJobs } from "./run-workspace-storage.ts";
import { packageStorageDeletionJobs } from "./package-storage-deletion.ts";
import {
  clientsFollowingSweptHome,
  recordClientsSweptHome,
  type ClientSweptHome,
} from "./oauth-clients.ts";
import { settleToolReviews } from "./integration-tool-review.ts";
import { readDeletedIntegrationNotices } from "./state/notifications.ts";
import { switchOffPackageWebhooks } from "./package-webhooks.ts";
import { isPlacedElsewhere, normalizeHomeRow } from "./package-placement.ts";
import { countInProgressRuns, lockRunAdmission } from "./state/runs.ts";
import {
  nothingUnshared,
  unshareConnectionsOfOwnersWithoutAccess,
  type ConnectionShare,
} from "./space-members.ts";
import { hasFullAccess } from "../lib/permissions.ts";
import { applyAdminPinTransition, type PurgedMemberPin } from "./integration-pins-service.ts";
import { lockGovernanceEnteringTeam, lockOrgGovernanceKey } from "./governance-levels.ts";
import { applyDefaultTransition } from "./space-integration-defaults-service.ts";
import { adminPinsInForce } from "./admin-pins-in-force.ts";
import { defaultsInForce } from "./defaults-in-force.ts";
import type { OrgRole, SpaceRolePreset, SpaceVisibility } from "@appstrate/core/permissions";
import type { SpaceRow } from "./space-lookup.ts";
import { eraseAssistant, lockConversationsOf, type ErasedAssistant } from "./assistant/erase.ts";

// `.strictObject`, not `.object`: `settings` is written as a TOTAL replacement
// (`updateSpace` below), so a stripped unknown key is not ignored — it erases
// the stored value. A snake_case spelling of `allowedRedirectDomains` has to be
// a 400, never a silent wipe of the configured domain list.
export const spaceSettingsSchema = z.strictObject({
  allowedRedirectDomains: z.array(z.string()).max(20).optional(),
});

type SpaceSettings = z.infer<typeof spaceSettingsSchema>;

/** Create a team space. The default one is born with its organization (`provisionOrg`). */
export async function createSpace(
  orgId: string,
  params: { name: string; settings?: SpaceSettings },
  createdBy?: string,
) {
  const id = prefixedId("spc");
  return db.transaction(async (tx) => {
    // Else an in-flight org write misses it; a member pin written here meanwhile escapes its purge.
    await lockOrgGovernanceKey(tx, orgId, "exclusive");
    await lockOrganizationRow(tx, orgId);
    const [space] = await tx
      .insert(spaces)
      .values({
        id,
        orgId,
        name: params.name,
        settings: params.settings ?? {},
        createdBy: createdBy ?? null,
      })
      .returning();

    return space!;
  });
}

/** Get a single space by ID, verifying org ownership. Throws 404 if not found. */
export async function getSpace(orgId: string, spaceId: string) {
  const [space] = await db
    .select()
    .from(spaces)
    .where(scopedWhere(spaces, { orgId, extra: [eq(spaces.id, spaceId)] }))
    .limit(1);

  // Worded exactly as `assertSpaceInScope` (`space-lookup.ts`) and as `requireSpaceFromParam`
  // / `applySpacePermissions`: the four administrative routes reading this
  // function also 404 on a space they may not see, and two different sentences
  // would tell the caller which of the two it was — i.e. that the id exists
  // (RBAC spec §3.6).
  if (!space) throw notFound(`Space '${spaceId}' not found in this organization`);
  return space;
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
  // A personal space has no field to write (RBAC spec §3.6); the error message says why. An empty
  // body still answers 200. The access rules are DB CHECKs too, but a named 4xx beats a 23514.
  if (judged.ownerUserId !== null && Object.values(params).some((value) => value !== undefined)) {
    throw conflict(
      "personal_space_immutable",
      "A personal space has nothing to change: it is always private, has no implicit members, is drawn and named as its owner, serves no end-user and keeps its credential proxy open.",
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

/** What a deletion, a sweep and a conversion refuse alike: they erase runs, never a live one. */
async function assertNoRunInProgress(tx: Tx, orgId: string, spaceId: string): Promise<void> {
  if ((await countInProgressRuns(tx, { orgId, spaceId })) === 0) return;
  throw conflict(
    "space_has_active_runs",
    "Runs are in progress in this space. Cancel them or wait for them to finish.",
  );
}

/**
 * Delete a space (`DELETE /api/spaces/{id}`). Throws 404 if not found, 409 if it is the default
 * space, the home of any package (RBAC spec §6.9) or a personal space (§3.6): a personal space is
 * not an administrative object, and its owner cannot delete it either (`spaces:delete` is
 * org-level). It goes away when its owner leaves and the 30-day window closes —
 * {@link emptyAndDeletePersonalSpace}, the sweeper — or after an admin converted it to a team space.
 *
 * Returns, for the caller's audit, the connection shares the space held, which the cascade drops.
 */
export async function deleteSpace(
  orgId: string,
  spaceId: string,
): Promise<{ removedShares: ConnectionShare[] }> {
  const { conversations, ...deletion } = await db.transaction(async (tx) => {
    // Before the organization row, as an erasure (`eraseAssistant`) takes it: both then write
    // conversations, this one to delete or detach those opened here.
    await lockRunAdmission(tx, orgId);
    const space = await lockSpaceForDeletion(tx, orgId, spaceId);
    return deleteLockedSpace(tx, orgId, space, "request");
  });
  announceConversations(conversations);
  await settleToolReviews({ orgId });
  return deletion;
}

/** The space a deletion locked, with the facts its refusals read. */
interface SpaceToDelete {
  id: string;
  isDefault: boolean;
  ownerUserId: string | null;
  orphanedAt: Date | null;
}

/**
 * The locks of a space deletion, in the order of the `oauth-clients.ts` header: the organization
 * row (a reach writer's), the space's placement rows its cascade deletes, then the space row, which
 * keeps a concurrent foreign-key insert from being cascade-deleted without its outbox job.
 */
async function lockSpaceForDeletion(
  tx: Tx,
  orgId: string,
  spaceId: string,
): Promise<SpaceToDelete> {
  await lockOrganizationRow(tx, orgId);
  await tx
    .select({ packageId: spacePackages.packageId })
    .from(spacePackages)
    .where(eq(spacePackages.spaceId, spaceId))
    .orderBy(asc(spacePackages.packageId))
    .for("update");
  const [space] = await tx
    .select({
      id: spaces.id,
      isDefault: spaces.isDefault,
      ownerUserId: spaces.ownerUserId,
      orphanedAt: spaces.orphanedAt,
    })
    .from(spaces)
    .where(scopedWhere(spaces, { orgId, extra: [eq(spaces.id, spaceId)] }))
    .limit(1)
    .for("update");
  if (!space) throw notFound("Space not found");
  return space;
}

/** Delete a space {@link lockSpaceForDeletion} locked, in its transaction. */
async function deleteLockedSpace(
  tx: Tx,
  orgId: string,
  space: SpaceToDelete,
  actor: "request" | "sweeper",
): Promise<{ removedShares: ConnectionShare[]; conversations: NamedConversation[] }> {
  const spaceId = space.id;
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
  // (`countInProgressRuns`): this delete cascade-drops `runs` and their transcripts, so
  // performing it while a run is executing rips the rows out from under it
  // — the run then writes to a row that is gone, and its
  // workspace objects are enqueued for deletion mid-flight. For EVERY actor,
  // the sweeper included: an orphaned space with a live run is a state to
  // wait out, and the sweeper logs the refusal and retries next pass.
  await assertNoRunInProgress(tx, orgId, spaceId);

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
  // A named conversation goes with its runs.
  const openedHere = and(eq(chatSessions.orgId, orgId), eq(chatSessions.spaceId, spaceId))!;
  const conversations = await deleteNamedConversations(tx, openedHere);
  await tx.update(chatSessions).set({ spaceId: null, restricted: false }).where(openedHere);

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
  return { removedShares, conversations };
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
 * sweeper deletes one through {@link emptyAndDeletePersonalSpace}.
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
  const isOwner = caller.userId !== null && space.ownerUserId === caller.userId;
  const administersOrg = hasFullAccess(caller.orgRole);
  if (space.ownerUserId !== null && !isOwner && !(space.orphanedAt !== null && administersOrg)) {
    throw notFound(`Space '${space.id}' not found in this organization`);
  }

  if (act !== "delete") assertOrphanedPersonal(space, act);
  else if (space.ownerUserId !== null) throw personalSpaceNotDeletable();
}

/** Refuses a team space, then one whose owner is still a member: it is their private workspace. */
function assertOrphanedPersonal<S extends Pick<SpaceRow, "ownerUserId" | "orphanedAt">>(
  space: S,
  act: Exclude<SpaceAdminAct, "delete">,
): asserts space is S & { ownerUserId: string; orphanedAt: Date } {
  if (space.ownerUserId === null) {
    throw conflict(
      "space_not_personal",
      act === "convert-to-team"
        ? "This space is already a team space."
        : "Only a personal space is swept; this is a team space.",
    );
  }
  if (space.orphanedAt === null) {
    throw conflict(
      "personal_space_not_orphaned",
      "This personal space still has an owner in the organization.",
    );
  }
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
 * What the space holds stays, but for what was the person's alone: their assistant, conversations,
 * the runs of both and the space's inline runs are erased in the same transaction
 * ({@link eraseAssistant}).
 *
 * The team space takes `name` in the same write: a personal space's stored name is never shown.
 *
 * System packages' rows there, decisions in a personal space (`placed_by_offer`), become the
 * space's own, as in any team space. The organization's admin pins and defaults it sets none of
 * come in force with the transition of their write ({@link applyDefaultTransition},
 * {@link applyAdminPinTransition}): purging member pins, or refusing with its 409.
 *
 * The 404-vs-409 decision belongs to {@link assertSpaceAdminAct}, which the
 * route applies first; the refusals here are the in-transaction backstop, taken
 * under the row lock.
 *
 * @throws 404 when the space is not in `orgId`; 409 when it is a team space or
 *   still has an owner in the organization, or while a run is in progress there.
 */
export async function convertPersonalSpaceToTeam(
  orgId: string,
  spaceId: string,
  name: string,
): Promise<{ space: SpaceRow; memberPinsCleared: PurgedMemberPin[]; erased: ErasedAssistant }> {
  return db.transaction(async (tx) => {
    const owned = await personalSpaceFacts(tx, orgId, spaceId);
    await lockRunAdmission(tx, orgId);
    if (owned?.assistantPackageId) {
      await tx
        .select({ id: packages.id })
        .from(packages)
        .where(eq(packages.id, owned.assistantPackageId))
        .for("update");
    }
    await lockOrgGovernanceKey(tx, orgId, "exclusive");
    await lockOrganizationRow(tx, orgId);
    if (owned?.ownerUserId) await lockConversationsOf(tx, orgId, owned.ownerUserId);
    await lockGovernanceEnteringTeam(tx, orgId, spaceId);
    // The space row, "no key update": it excludes every reader and writer of the owner and the
    // orphan stamp (they take "share" or stronger), not a foreign key's insert.
    const [current] = await tx
      .select({
        id: spaces.id,
        ownerUserId: spaces.ownerUserId,
        orphanedAt: spaces.orphanedAt,
      })
      .from(spaces)
      .where(scopedWhere(spaces, { orgId, extra: [eq(spaces.id, spaceId)] }))
      .limit(1)
      .for("no key update");
    if (!current) throw notFound("Space not found");
    assertOrphanedPersonal(current, "convert-to-team");

    await assertNoRunInProgress(tx, orgId, spaceId);
    const erased = await eraseAssistant(tx, { orgId, spaceId, userId: current.ownerUserId });
    const [space] = await tx
      .update(spaces)
      .set({
        name,
        ownerUserId: null,
        orphanedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(spaces.id, spaceId))
      .returning();
    await tx
      .update(spacePackages)
      .set({ placedByOffer: false })
      .where(
        and(
          eq(spacePackages.spaceId, spaceId),
          inArray(
            spacePackages.packageId,
            tx.select({ id: packages.id }).from(packages).where(eq(packages.source, "system")),
          ),
        ),
      );
    // Read once the space is a team space.
    const memberPinsCleared: PurgedMemberPin[] = [];
    for (const def of await defaultsInForce(tx, spaceId)) {
      if (def.level !== "organization") continue;
      const done = await applyDefaultTransition(tx, orgId, [spaceId], def.integrationId, null, def);
      memberPinsCleared.push(...done.memberPinsCleared);
    }
    for (const pin of await adminPinsInForce(tx, spaceId)) {
      if (pin.level !== "organization") continue;
      const { packageId, integrationId } = pin;
      const done = await applyAdminPinTransition(
        tx,
        orgId,
        [spaceId],
        packageId,
        integrationId,
        null,
        pin,
      );
      memberPinsCleared.push(...done.memberPinsCleared);
    }
    return { space: space!, memberPinsCleared, erased };
  });
}

/** Whose personal space it is, before any lock: what tells which rows to lock. */
async function personalSpaceFacts(tx: Tx, orgId: string, spaceId: string) {
  const [space] = await tx
    .select({ ownerUserId: spaces.ownerUserId, assistantPackageId: spaces.assistantPackageId })
    .from(spaces)
    .where(scopedWhere(spaces, { orgId, extra: [eq(spaces.id, spaceId)] }));
  return space;
}

/** How long an orphaned personal space is kept before the sweeper empties it. */
export const PERSONAL_SPACE_GRACE_DAYS = 30;

/** The window of a space orphaned before this instant has closed at `now`. */
export function personalSpaceCutoff(now: Date): Date {
  return new Date(now.getTime() - PERSONAL_SPACE_GRACE_DAYS * 86_400_000);
}

/** Orphaned personal spaces whose window has closed. */
export async function listSweepablePersonalSpaces(now = new Date()) {
  return db
    .select({ id: spaces.id, orgId: spaces.orgId, ownerUserId: spaces.ownerUserId })
    .from(spaces)
    .where(and(isNotNull(spaces.ownerUserId), lt(spaces.orphanedAt, personalSpaceCutoff(now))))
    .orderBy(asc(spaces.orphanedAt));
}

/**
 * Empty a personal space of the packages it HOMES and then delete it, its owner's assistant,
 * conversations and their runs first ({@link eraseAssistant}).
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
 * Its locks, in the order of `docs/architecture/ASSISTANT.md` § "Lock order": the admission of runs,
 * the packages it homes, the organization row, what it erases ({@link lockConversationsOf}), then
 * {@link deleteSpace}'s ({@link lockSpaceForDeletion}).
 *
 * The sweeper passes `orphanedBefore`: an owner who came back and left again since the listing has
 * a new window.
 *
 * @throws 404 when the space is not in `orgId`; 409 `space_not_personal`,
 *   `personal_space_not_orphaned`, `space_has_active_runs` or
 *   `organization_has_no_default_space` — the sweeper logs the refusal and
 *   retries on the next pass.
 */
export async function emptyAndDeletePersonalSpace(
  orgId: string,
  spaceId: string,
  orphanedBefore?: Date,
): Promise<{
  counts: { rehomedPackages: number; deletedPackages: number };
  erased: ErasedAssistant;
  removedShares: ConnectionShare[];
}> {
  const swept = await db.transaction(async (tx) => {
    const owned = await personalSpaceFacts(tx, orgId, spaceId);
    await lockRunAdmission(tx, orgId);
    // `packages` before the organization row, as the activation doors take them: the packages
    // re-homed or deleted below first, exclusively and in id order.
    await tx
      .select({ id: packages.id })
      .from(packages)
      .where(and(eq(packages.orgId, orgId), eq(packages.homeSpaceId, spaceId)))
      .orderBy(asc(packages.id))
      .for("update");
    await lockOrganizationRow(tx, orgId);
    if (owned?.ownerUserId) await lockConversationsOf(tx, orgId, owned.ownerUserId);
    const current = await lockSpaceForDeletion(tx, orgId, spaceId);
    assertOrphanedPersonal(current, "sweep");
    if (orphanedBefore && current.orphanedAt >= orphanedBefore) {
      throw conflict(
        "personal_space_not_orphaned",
        "The owner of this personal space came back since, and left again less than " +
          `${PERSONAL_SPACE_GRACE_DAYS} days ago.`,
      );
    }

    // Before ANY package mutation, and the same predicate `deleteSpace` ends on:
    // reaching its refusal with the drafts already deleted is the failure this
    // ordering exists to rule out.
    await assertNoRunInProgress(tx, orgId, spaceId);

    // Its assistant is never re-homed, wherever it is placed: it goes before the packages are read.
    const erased = await eraseAssistant(tx, { orgId, spaceId, userId: current.ownerUserId });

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
    const deletedPackageIds: string[] = [];
    const clientsSwept: ClientSweptHome[] = [];
    for (const pkg of homed) {
      // PLACED elsewhere — the ONE placement rule, asked of every space but the
      // one being emptied, by the module that owns it.
      if (await isPlacedElsewhere(tx, { orgId, packageId: pkg.id, exceptSpaceId: spaceId })) {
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
        await normalizeHomeRow(tx, pkg.id, defaultSpace.id);
        clientsSwept.push(...(await clientsFollowingSweptHome(tx, orgId, pkg.id, defaultSpace.id)));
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
        deletedPackageIds.push(pkg.id);
      }
    }

    // Inside the same transaction, so the space and the packages it homed
    // commit or roll back together.
    const { removedShares } = await deleteLockedSpace(tx, orgId, current, "sweeper");
    if (deletedPackageIds.length > 0) {
      await switchOffPackageWebhooks(tx, orgId, deletedPackageIds);
      await readDeletedIntegrationNotices(tx, orgId, deletedPackageIds);
    }
    return {
      counts: { rehomedPackages, deletedPackages: deletedPackageIds.length },
      erased,
      removedShares,
      clientsSwept,
    };
  });
  await recordClientsSweptHome(orgId, swept.clientsSwept);
  await settleToolReviews({ orgId });
  return { counts: swept.counts, erased: swept.erased, removedShares: swept.removedShares };
}
