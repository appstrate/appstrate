// SPDX-License-Identifier: Apache-2.0

/**
 * A space's own default connection set per (space, integration) — the `org_default` name
 * predates the organization's level — admin CRUD, the resolver-facing aggregator, and the
 * transition every change of the default in force applies (`defaults-in-force.ts`: a team space
 * holding none inherits the organization's, `org-integration-defaults-service.ts`).
 *
 * The default is the cross-agent governance baseline: one row covers every
 * agent that consumes the integration, instead of one `integration_pins`
 * row per agent. `enforce` discriminates strength (see the table doc in
 * `packages/db/src/schema/integration-org-defaults.ts` and the resolver
 * cascade in `integration-connection-resolver.ts`).
 *
 * Same target validation as admin pins (`validatePinTargets`, shared-only):
 * the connection must serve this space, reference this integration, and be
 * shared into this space — an admin can't coerce a member's personal connection.
 *
 * An enforced default is always closed to additions, so it cannot coexist with an
 * admin pin open to them on the same (space, integration): whichever write would
 * make the pair is refused with 409 `connection_additions_conflict`.
 *
 * Deleting an enforced default, or writing it back soft, removes the floor it imposed: the
 * schedules strictly narrowing it are disabled in the same transaction
 * (`disableSchedulesSelectingWithin`, `schedules-named-by-layer.ts`). An enforced default masks
 * every member pin of its integration, so its writes purge them (`purgeMemberPins` states the rule).
 */

import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { integrationOrgDefaults } from "@appstrate/db/schema";
import type { IntegrationOrgDefault } from "@appstrate/shared-types";
import type { SpaceScope } from "../lib/scope.ts";
import type { Tx } from "../lib/db-helpers.ts";
import { conflict } from "../lib/errors.ts";
import {
  listOpenAdminPinAgents,
  lockIntegrationGovernance,
  lockIntegrationGovernances,
  purgeMemberPins,
  validatePinTargets,
  type PurgedMemberPin,
  type SpaceReset,
} from "./integration-pins-service.ts";
import {
  disableSchedulesOfRemovedLayers,
  disableSchedulesSelectingWithin,
  type NamingLayer,
} from "./schedules-named-by-layer.ts";
import {
  defaultInForce,
  defaultsInForce,
  type DefaultInForce,
  type DefaultState,
} from "./defaults-in-force.ts";
import { codeUnitOrder } from "../lib/code-unit-order.ts";

/** Identical wire shape to {@link IntegrationOrgDefault}; aliased for the canonical pattern (cf. `PinSummary`). */
type OrgDefaultSummary = IntegrationOrgDefault;

export interface OrgDefaultPick {
  connectionIds: string[];
  enforce: boolean;
}

function toSummary(
  row: Omit<DefaultInForce, "level">,
  level: DefaultInForce["level"],
): OrgDefaultSummary {
  return {
    integration_package_id: row.integrationId,
    connection_ids: row.connectionIds,
    enforce: row.enforce,
    level,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The default in force for (space, integration), the space's own or the organization's; null when none. */
export async function getOrgDefault(
  scope: SpaceScope,
  integrationId: string,
): Promise<OrgDefaultSummary | null> {
  const found = await defaultInForce(db, scope.spaceId, integrationId);
  return found ? toSummary(found, found.level) : null;
}

/**
 * Resolver-facing map for one space: integrationId → the default in force {connectionIds,
 * enforce}. Loaded alongside pins in `resolveConnectionsForRun`.
 */
export async function listOrgDefaultsForResolver(
  spaceId: string,
): Promise<Record<string, OrgDefaultPick>> {
  const rows = await defaultsInForce(db, spaceId);
  return Object.fromEntries(
    rows.map((r) => [r.integrationId, { connectionIds: r.connectionIds, enforce: r.enforce }]),
  );
}

function orgDefaultKey(scope: SpaceScope, integrationId: string) {
  return and(
    eq(integrationOrgDefaults.spaceId, scope.spaceId),
    eq(integrationOrgDefaults.integrationId, integrationId),
  );
}

/**
 * The default in force for `integrationId` in each of `spaceIds` goes from `before` to `after`
 * (`null`: none), on `tx`, behind the governance of every space:
 *   - refused with 409 `connection_additions_conflict` when `after` is enforced and an admin pin in
 *     force there, of an agent active there, is open to additions;
 *   - every member pin of the integration there is purged when `before` or `after` is enforced
 *     ({@link purgeMemberPins}), before the schedules are judged;
 *   - with `after` none, the schedules left unnamed are disabled, and, `before` enforced, those
 *     strictly narrowing its floor; `before` enforced and `after` soft, only the latter.
 */
export async function applyDefaultTransition(
  tx: Tx,
  orgId: string,
  spaceIds: readonly string[],
  integrationId: string,
  before: DefaultState | null,
  after: DefaultState | null,
): Promise<{ memberPinsCleared: PurgedMemberPin[]; disabledScheduleIds: string[] }> {
  if (after?.enforce) await assertNoOpenAdminPin(tx, orgId, spaceIds, integrationId);
  const memberPinsCleared =
    before?.enforce || after?.enforce
      ? await purgeMemberPins(tx, spaceIds, integrationId, null)
      : [];
  const layers = spaceIds.map((spaceId): NamingLayer => ({
    kind: "org_default",
    spaceId,
    integrationId,
  }));
  const floor = before?.enforce ? before.connectionIds : null;
  let disabledScheduleIds: string[] = [];
  if (before !== null && after === null) {
    disabledScheduleIds = await disableSchedulesOfRemovedLayers(
      tx,
      layers.map((layer) => ({ layer, removedFloor: floor })),
    );
  } else if (floor && after && !after.enforce) {
    disabledScheduleIds = await disableSchedulesSelectingWithin(
      tx,
      layers.map((layer) => ({ layer, floor })),
    );
  }
  return { memberPinsCleared, disabledScheduleIds };
}

/**
 * 409 `connection_additions_conflict` naming every agent ACTIVE in the first space of `spaceIds`
 * holding one whose admin pin in force is open to additions ({@link listOpenAdminPinAgents}).
 */
async function assertNoOpenAdminPin(
  tx: Tx,
  orgId: string,
  spaceIds: readonly string[],
  integrationId: string,
): Promise<void> {
  for (const spaceId of spaceIds) {
    const open = await listOpenAdminPinAgents(tx, { orgId, spaceId }, integrationId);
    if (open.length === 0) continue;
    const agents = open.map((id) => `'${id}'`).join(", ");
    const pins =
      open.length === 1 ? `the admin pin of ${agents} lets` : `the admin pins of ${agents} let`;
    throw conflict(
      "connection_additions_conflict",
      `The default connection set of '${integrationId}' cannot be enforced in space '${spaceId}' while ${pins} members add connections: an enforced default is always closed. Close them to additions first.`,
    );
  }
}

/**
 * Set or replace the space's own default for (space, integration); `previous` is the one it
 * replaced. The default in force there goes from the one before (its own, else the organization's)
 * to it ({@link applyDefaultTransition}). The checks (the targets' too) and the write are one
 * transaction behind the lock the admin pin upsert takes too ({@link lockIntegrationGovernance}),
 * so a concurrent pin write cannot slip an open pin in between; every statement runs on `tx`
 * (PGlite has one connection: a query on `db` would wait on this very transaction).
 */
export async function upsertOrgDefault(
  scope: SpaceScope,
  integrationId: string,
  input: DefaultState,
): Promise<{
  previous: OrgDefaultSummary | null;
  orgDefault: OrgDefaultSummary;
  memberPinsCleared: PurgedMemberPin[];
  disabledScheduleIds: string[];
}> {
  const now = new Date();
  return db.transaction(async (tx) => {
    await lockIntegrationGovernance(tx, scope.spaceId, integrationId);
    // Behind the governance a client leaving the space takes, so a target it withdrew is refused.
    await validatePinTargets(scope, integrationId, input.connectionIds, {}, tx);
    const before = await defaultInForce(tx, scope.spaceId, integrationId);
    // Atomic upsert on the (space, integration) unique index: two concurrent first writers cannot
    // have the loser's INSERT throw a raw unique violation.
    const [row] = await tx
      .insert(integrationOrgDefaults)
      .values({ spaceId: scope.spaceId, integrationId, ...input, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [integrationOrgDefaults.spaceId, integrationOrgDefaults.integrationId],
        set: { ...input, updatedAt: now },
      })
      .returning();
    const transition = await applyDefaultTransition(
      tx,
      scope.orgId,
      [scope.spaceId],
      integrationId,
      before,
      input,
    );
    return {
      previous: before?.level === "space" ? toSummary(before, "space") : null,
      orgDefault: toSummary(row!, "space"),
      ...transition,
    };
  });
}

/**
 * Delete the space's own default on `tx`, behind the caller's governance lock: the default in force
 * goes from it to the organization's where it covers the space, else none
 * ({@link applyDefaultTransition}).
 */
async function removeOwnDefault(
  tx: Tx,
  scope: SpaceScope,
  integrationId: string,
): Promise<{
  previous: OrgDefaultSummary | null;
  memberPinsCleared: PurgedMemberPin[];
  disabledScheduleIds: string[];
}> {
  const [row] = await tx
    .delete(integrationOrgDefaults)
    .where(orgDefaultKey(scope, integrationId))
    .returning();
  if (!row) return { previous: null, memberPinsCleared: [], disabledScheduleIds: [] };
  const after = await defaultInForce(tx, scope.spaceId, integrationId);
  return {
    previous: toSummary(row, "space"),
    ...(await applyDefaultTransition(tx, scope.orgId, [scope.spaceId], integrationId, row, after)),
  };
}

/**
 * Delete the space's own default ({@link removeOwnDefault}); `previous` is the one removed, `null`
 * when none was set.
 */
export async function deleteOrgDefault(
  scope: SpaceScope,
  integrationId: string,
): Promise<{
  previous: OrgDefaultSummary | null;
  memberPinsCleared: PurgedMemberPin[];
  disabledScheduleIds: string[];
}> {
  return db.transaction(async (tx) => {
    await lockIntegrationGovernance(tx, scope.spaceId, integrationId);
    return removeOwnDefault(tx, scope, integrationId);
  });
}

/**
 * Return each of `spaceIds` to the organization's default of `integrationId`: its own default is
 * deleted as the space's delete door does ({@link removeOwnDefault}), in one transaction behind the
 * governance of every named space. A space holding no default of its own is left as is, and
 * absent from the answer.
 */
export async function resetSpaceDefaults(
  orgId: string,
  spaceIds: readonly string[],
  integrationId: string,
): Promise<SpaceReset<OrgDefaultSummary>[]> {
  return db.transaction(async (tx) => {
    await lockIntegrationGovernances(
      tx,
      spaceIds.map((spaceId) => ({ spaceId, integrationId })),
    );
    const written: SpaceReset<OrgDefaultSummary>[] = [];
    for (const spaceId of [...spaceIds].sort(codeUnitOrder)) {
      const { previous, ...removed } = await removeOwnDefault(
        tx,
        { orgId, spaceId },
        integrationId,
      );
      if (previous) written.push({ spaceId, previous, ...removed });
    }
    return written;
  });
}
