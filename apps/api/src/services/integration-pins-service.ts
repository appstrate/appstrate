// SPDX-License-Identifier: Apache-2.0

/**
 * Service layer for `integration_pins` + the per-(space, integration)
 * `block_user_connections` toggle (connection edits live in `connection-shares.ts`).
 * Consumed by the routes in `routes/integrations.ts` and `routes/me.ts`.
 *
 * Pin model (flat): one row per (space, agent, integration, scope), carrying
 * the bound set in `connection_ids` — `[]` pins to no connection, no row is no pin.
 * Scope = admin (`user_id IS NULL`, the imposed floor, optionally open to the run's
 * selection via `allow_additional_connections`) OR member (`user_id = caller.id`, the
 * member's selection, never open). The resolver binds them (`integration-connection-resolver.ts`);
 * when a member pin is refused or purged is {@link purgeMemberPins}'s rule.
 *
 * All governance operations — the route layer enforces
 * `requirePermission("integrations", "configure")`; this layer assumes the
 * caller already holds it.
 */

import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { AuditPayload } from "@appstrate/core/module";
import { db, toRows } from "@appstrate/db/client";
import {
  spacePackages,
  integrationConnections,
  integrationPins,
  packages,
  spaces,
} from "@appstrate/db/schema";
import type {
  AccessibleIntegrationConnection,
  ConsumingAgentSummary,
  IntegrationAgentResolution,
  IntegrationCandidate,
  IntegrationPin,
  OrgIntegrationPin,
} from "@appstrate/shared-types";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import {
  activatePackageWithin,
  activePackagesFilter,
  isPackageActiveHere,
} from "./space-packages.ts";
import { getPackageDisplayName } from "../lib/package-helpers.ts";
import { conflict, notFound } from "../lib/errors.ts";
import type { DbOrTx, Tx } from "../lib/db-helpers.ts";
import { codeUnitOrder } from "../lib/code-unit-order.ts";
import type { SpaceScope } from "../lib/scope.ts";
import type { OrgRole } from "@appstrate/core/permissions";
import type { ValidationFieldError } from "../lib/errors.ts";
import { getPackage } from "./package-catalog.ts";
import { resolveAgentRunVersion } from "./agent-version-resolver.ts";
import { fetchIntegrationManifest, resolveRunIntegrationVersions } from "./integration-service.ts";
import { getOrgDefault } from "./integration-org-defaults-service.ts";
import { defaultInForce, spacesEnforcingDefault } from "./defaults-in-force.ts";
import { resolveConnectionOwnerNames } from "./integration-connection-owner-names.ts";
import {
  connectionReach,
  connectionViewOf,
  loadConnectionShares,
  listedConnectionActions,
  listReachableConnections,
} from "./integration-connections.ts";
import { sharedInSpace, usableInSpace, type ConnectionCaller } from "./connection-reach.ts";
import {
  additionsOpen,
  resolveConnectionsForRun,
  translateResolutionError,
  requirementOf,
  rankByLeastPrivilege,
  servingCandidates,
} from "./integration-connection-resolver.ts";
import {
  isUnauthenticatedIntegration,
  MAX_CONNECTIONS_PER_INTEGRATION,
} from "@appstrate/core/integration";
import type {
  ConnectionResolutionResult,
  ConnectionResolutionWarning,
  ReadinessErrorCode,
} from "@appstrate/core/integration";
import type { IntegrationManifestCache } from "./integration-service.ts";
import { userConnectionsBlockedBy } from "./package-settings.ts";
import {
  disableSchedulesOfRemovedLayers,
  pinLayer,
  removeNamingLayer,
  withinFloor,
} from "./schedules-named-by-layer.ts";
import {
  adminPinInForce,
  adminPinsInForce,
  teamSpaceIds,
  type AdminPinInForce,
} from "./admin-pins-in-force.ts";

// Canonical wire shapes live in @appstrate/shared-types so the frontend
// hook and OpenAPI spec can't drift from the service. Local aliases keep
// the existing call sites readable.
type PinSummary = IntegrationPin;

// ─────────────────────────── block_user_connections toggle ────────────────────

/**
 * Toggle the per-(space, integration) lock.
 *
 * An existing `space_packages` row is updated in place.
 *
 * With NO row the toggle still has to persist, and the row it needs is a
 * PLACEMENT row — which makes creating it an activation, not a side effect. It
 * goes through the door that writes them (`activatePackageWithin`), inside
 * this transaction, rather than spelling the INSERT a second time.
 *
 * That door reports whether the package was ALREADY active, and only that case
 * may proceed: an integration an offer of the organization reaches here is active
 * with no row, so materializing one records the flag and changes no verdict — hence no
 * `package.activated` audit and no activation grant. Anything else would be
 * switched ON by the row, and recording a connection lock is not a decision to
 * switch an integration on, so the throw rolls the transaction back. The same
 * door refuses an integration not placed here: no home, no row, no `placeAs`,
 * its own 404 before the row is touched.
 */
export async function setBlockUserConnections(
  scope: SpaceScope,
  integrationId: string,
  blocked: boolean,
): Promise<{ blocked: boolean }> {
  return db.transaction(async (tx) => {
    const writeFlag = () =>
      tx
        .update(spacePackages)
        .set({ blockUserConnections: blocked, updatedAt: new Date() })
        .where(
          and(eq(spacePackages.spaceId, scope.spaceId), eq(spacePackages.packageId, integrationId)),
        )
        .returning({ blockUserConnections: spacePackages.blockUserConnections });

    const updated = await writeFlag();
    if (updated.length > 0) return { blocked: updated[0]!.blockUserConnections };

    const activation = await activatePackageWithin(tx, scope, integrationId);
    if (!activation.wasActive) {
      throw notFound(`Integration '${integrationId}' is not active in this space`);
    }
    // The door above created the row, so this second write matches.
    const [materialized] = await writeFlag();
    return { blocked: materialized!.blockUserConnections };
  });
}

// ─────────────────────────── Pin CRUD ─────────────────────────────────────────

/** A pin's audit `resourceId`: one format for admin and member rows; `action` tells them apart. */
export function pinAuditResourceId(agentPackageId: string, integrationPackageId: string): string {
  return `${integrationPackageId}#${agentPackageId}`;
}

/** A pin's audited `before`/`after`: its set, or `null` for no row. */
export function pinAudit(connectionIds: string[] | null): AuditPayload | null {
  return connectionIds ? { connectionIds } : null;
}

/** A pin row's set and whether the run's selection may add to it — an admin pin's audited state. */
export type PinState = { connectionIds: string[]; allowAdditionalConnections: boolean };

/** {@link PinState} of a pin's wire summary. */
export function adminPinAudit(pin: PinSummary): PinState {
  return {
    connectionIds: pin.connection_ids,
    allowAdditionalConnections: pin.allow_additional_connections,
  };
}

/** A stored admin pin on the wire, the space's or the organization's. */
export function adminPinWire(
  pin: PinState & { packageId: string; integrationId: string; createdAt: Date; updatedAt: Date },
): OrgIntegrationPin {
  return {
    agent_package_id: pin.packageId,
    integration_package_id: pin.integrationId,
    connection_ids: pin.connectionIds,
    allow_additional_connections: pin.allowAdditionalConnections,
    createdAt: pin.createdAt.toISOString(),
    updatedAt: pin.updatedAt.toISOString(),
  };
}

function toPinSummary(pin: AdminPinInForce, agentActive: boolean): PinSummary {
  return { ...adminPinWire(pin), agent_active: agentActive, level: pin.level };
}

/** The pairs of `spaceIds` × `agentPackageIds` where the agent is active (activePackagesFilter). */
async function activeAgentPlacements(
  executor: DbOrTx,
  orgId: string,
  spaceIds: readonly string[],
  agentPackageIds: readonly string[],
): Promise<{ spaceId: string; agentPackageId: string }[]> {
  if (spaceIds.length === 0 || agentPackageIds.length === 0) return [];
  return executor
    .select({ spaceId: spaces.id, agentPackageId: packages.id })
    .from(spaces)
    .innerJoin(packages, inArray(packages.id, [...agentPackageIds]))
    .where(
      and(inArray(spaces.id, [...spaceIds]), activePackagesFilter({ orgId }, "agent", spaces.id)),
    );
}

/** Of `agentPackageIds`, those active in the scope's space. */
async function agentsActiveHere(
  executor: DbOrTx,
  scope: SpaceScope,
  agentPackageIds: readonly string[],
): Promise<Set<string>> {
  const rows = await activeAgentPlacements(executor, scope.orgId, [scope.spaceId], agentPackageIds);
  return new Set(rows.map((row) => row.agentPackageId));
}

/**
 * List every admin pin in force for a (space, integration) ({@link adminPinsInForce}), the space's
 * own and those it inherits from the organization (`level`), each with whether its agent is ACTIVE
 * here, as {@link listOpenAdminPinAgents} asks it: a pin of an agent that runs nowhere still stands,
 * and still names its connections.
 */
export async function listIntegrationPins(
  scope: SpaceScope,
  integrationId: string,
): Promise<PinSummary[]> {
  const pins = await adminPinsInForce(db, scope.spaceId, { integrationIds: [integrationId] });
  const active = await agentsActiveHere(
    db,
    scope,
    pins.map((pin) => pin.packageId),
  );
  return pins.map((pin) => toPinSummary(pin, active.has(pin.packageId)));
}

/**
 * R2 — agents this space RUNS that declare the given integration in their
 * dependencies. Powers the centralised pin management table on the
 * integration detail page (so the admin can pick which agent to pin without
 * leaving the integration view).
 *
 * ACTIVE, not "holds a row" ({@link activePackagesFilter}): a pin names the agent a
 * run will use this connection for, and a deactivated agent runs nowhere, so
 * offering it as a pin target would offer a pin that can never fire.
 */
export async function listAgentsConsumingIntegration(
  scope: SpaceScope,
  integrationId: string,
): Promise<ConsumingAgentSummary[]> {
  const rows = await db
    .select({ id: packages.id, draftManifest: packages.draftManifest })
    .from(packages)
    .where(
      and(
        activePackagesFilter(scope, "agent", scope.spaceId),
        sql`(${packages.draftManifest} -> 'dependencies' -> 'integrations') ? ${integrationId}`,
      ),
    )
    .orderBy(packages.id);

  return rows.map((r) => ({
    agent_package_id: r.id,
    display_name: getPackageDisplayName(r),
  }));
}

interface SetPinInput {
  agentPackageId: string;
  connectionIds: string[];
  /** Open the floor to the run's selection; refused over `[]` by the route and the CHECK. */
  allowAdditionalConnections: boolean;
}

/**
 * Replace the admin pin — the floor every run of the agent binds, and whether the run's
 * selection may add to it. Validates that EVERY pinned connection:
 *   1. serves this space,
 *   2. references the integration this pin governs,
 *   3. is shared into this space (pinning a personal connection would
 *      leak the admin's identity to other members at run time).
 * An empty set pins to none; the resolver refuses it where the running version requires the integration.
 *
 * The admin pin in force here goes from the space's previous one to this one
 * ({@link applyAdminPinTransition}): opening is refused while the space enforces a default, and
 * the member pins it masks are purged.
 */
export async function upsertIntegrationPin(
  scope: SpaceScope,
  integrationId: string,
  input: SetPinInput,
): Promise<PinWrite> {
  return upsertPin({
    scope,
    agentPackageId: input.agentPackageId,
    integrationId,
    connectionIds: input.connectionIds,
    userIdValue: null,
    allowAdditionalConnections: input.allowAdditionalConnections,
    validateOpts: {},
  });
}

/** A member pin a governance write or delete purged: its space, owner, agent and set. */
export type PurgedMemberPin = {
  spaceId: string;
  userId: string;
  agentPackageId: string;
  connectionIds: string[];
};

/** A pin write: the state it replaced (`null` when there was none), the stored pin, the purge. */
interface PinWrite {
  previous: PinState | null;
  pin: PinSummary;
  memberPinsCleared: PurgedMemberPin[];
}

/** The one pin row of (space, agent, integration, owner) — `userId: null` is the admin pin. */
function pinKey(
  scope: SpaceScope,
  agentPackageId: string,
  integrationId: string,
  userId: string | null,
) {
  return and(
    eq(integrationPins.spaceId, scope.spaceId),
    eq(integrationPins.packageId, agentPackageId),
    eq(integrationPins.integrationId, integrationId),
    userId === null ? isNull(integrationPins.userId) : eq(integrationPins.userId, userId),
  );
}

/**
 * Delete, on `tx`, the member pins of (space, integration) for each of `spaceIds` — one agent's,
 * or every agent's for `agentPackageId: null` — and return them by space, agent then owner, for
 * the audit.
 *
 * The rule: no member pin survives under a governance admitting no addition (a closed admin pin,
 * an enforced org default). Masked there, it would otherwise come back unasked — as an addition, or
 * as an ungoverned selection nobody chose again. So, in the writer's transaction:
 *   - the admin pin in force changing purges its (space, agent, integration) as
 *     {@link applyAdminPinTransition} states;
 *   - an org default write or delete purges every agent's when the default is, or was, enforced (a
 *     closed admin pin left none, and the enforced default closes an open one).
 * `floor` keeps all but those strictly narrowing it ({@link withinFloor}). A member pin write under
 * such a governance is refused instead ({@link assertMemberPinBinds}).
 */
export async function purgeMemberPins(
  tx: Tx,
  spaceIds: readonly string[],
  integrationId: string,
  agentPackageId: string | null,
  floor?: readonly string[],
): Promise<PurgedMemberPin[]> {
  if (spaceIds.length === 0) return [];
  const reached = and(
    inArray(integrationPins.spaceId, [...spaceIds]),
    eq(integrationPins.integrationId, integrationId),
    isNotNull(integrationPins.userId),
    agentPackageId === null ? undefined : eq(integrationPins.packageId, agentPackageId),
  );
  const within =
    floor === undefined
      ? undefined
      : (
          await tx
            .select({ id: integrationPins.id, connectionIds: integrationPins.connectionIds })
            .from(integrationPins)
            .where(reached)
        )
          .filter((row) => withinFloor(row.connectionIds, floor))
          .map((row) => row.id);
  if (within?.length === 0) return [];
  const rows = await tx
    .delete(integrationPins)
    .where(and(reached, within ? inArray(integrationPins.id, within) : undefined))
    .returning({
      spaceId: integrationPins.spaceId,
      userId: integrationPins.userId,
      agentPackageId: integrationPins.packageId,
      connectionIds: integrationPins.connectionIds,
    });
  return rows.map((row) => ({ ...row, userId: row.userId! })).sort(byPurgedOrder);
}

function byPurgedOrder(a: PurgedMemberPin, b: PurgedMemberPin): number {
  return (
    codeUnitOrder(a.spaceId, b.spaceId) ||
    a.agentPackageId.localeCompare(b.agentPackageId) ||
    a.userId.localeCompare(b.userId)
  );
}

/**
 * The admin pin in force for (agent, integration) in each of `spaceIds` goes from `before` to
 * `after` (`null`: none), on `tx`, behind {@link lockIntegrationGovernances} for every space:
 *   - refused with 409 `connection_additions_conflict` when `after` is open and one of the spaces
 *     runs the agent and enforces a default for the integration (always closed);
 *   - the member pins of the agent are purged where `before` or `after` is closed, or `after` is
 *     none under an enforced default; where `after` is none otherwise, only those strictly
 *     narrowing `before`'s floor ({@link withinFloor}); open to open keeps them.
 * `removedFloor`: `before`'s set when `after` is none, the floor whose schedules the caller judges.
 */
export async function applyAdminPinTransition(
  tx: Tx,
  orgId: string,
  spaceIds: readonly string[],
  agentPackageId: string,
  integrationId: string,
  before: PinState | null,
  after: PinState | null,
): Promise<{ memberPinsCleared: PurgedMemberPin[]; removedFloor: string[] | null }> {
  const removedFloor = after === null ? (before?.connectionIds ?? null) : null;
  const enforcing = await spacesEnforcingDefault(tx, spaceIds, integrationId);
  if (after?.allowAdditionalConnections) {
    const [running] = await activeAgentPlacements(tx, orgId, [...enforcing], [agentPackageId]);
    if (running) {
      throw conflict(
        "connection_additions_conflict",
        `An admin pin open to additions cannot govern '${agentPackageId}' in space '${running.spaceId}': that space enforces a default connection set for '${integrationId}', and an enforced default is always closed. Stop enforcing it there, or keep the pin closed.`,
      );
    }
  }
  const closed = (pin: PinState | null) => pin !== null && !pin.allowAdditionalConnections;
  const purge = (among: readonly string[], floor?: readonly string[]) =>
    purgeMemberPins(tx, among, integrationId, agentPackageId, floor);
  if (closed(before) || closed(after)) {
    return { memberPinsCleared: await purge(spaceIds), removedFloor };
  }
  if (before === null || after !== null) return { memberPinsCleared: [], removedFloor };
  const memberPinsCleared = [
    ...(await purge([...enforcing])),
    ...(await purge(
      spaceIds.filter((spaceId) => !enforcing.has(spaceId)),
      before.connectionIds,
    )),
  ].sort(byPurgedOrder);
  return { memberPinsCleared, removedFloor };
}

/**
 * The agents, active in the space, whose admin pin in force of `integrationId` is open to additions — the
 * pins an enforced default would contradict. An inactive agent runs nowhere (the resolver closes
 * its additions under an enforced default anyway), so it is no conflict. On `tx`: the caller holds
 * {@link lockIntegrationGovernance}.
 */
export async function listOpenAdminPinAgents(
  tx: Tx,
  scope: SpaceScope,
  integrationId: string,
): Promise<string[]> {
  const open = (
    await adminPinsInForce(tx, scope.spaceId, { integrationIds: [integrationId] })
  ).filter((pin) => pin.allowAdditionalConnections);
  const active = await agentsActiveHere(
    tx,
    scope,
    open.map((pin) => pin.packageId),
  );
  return open.map((pin) => pin.packageId).filter((id) => active.has(id));
}

/**
 * Serialize the writers of a (space, integration)'s governance — the admin and member pin upsert
 * and delete, the org default upsert and delete, and an armed schedule write's re-check
 * (`assertScheduleGovernanceUnchanged`) — for the rest of the transaction. Each writer checks the
 * OTHER side, or purges the member pins it masks, and then writes its own, and under READ
 * COMMITTED two concurrent writers can both pass the check before either commits; with the lock the
 * second one reads the first's committed rows: refused, or purging the member pin written in
 * between. Taken FIRST, before any read.
 */
export async function lockIntegrationGovernance(
  tx: Tx,
  spaceId: string,
  integrationId: string,
): Promise<void> {
  await lockIntegrationGovernances(tx, [{ spaceId, integrationId }]);
}

/**
 * {@link lockIntegrationGovernance} for every pair of `pairs`, deduplicated, in one statement and
 * in (space, integration) code-unit order, the order every multi-pair writer takes them in.
 */
export async function lockIntegrationGovernances(
  tx: Tx,
  pairs: readonly { spaceId: string; integrationId: string }[],
): Promise<void> {
  const unique = new Map(pairs.map((pair) => [`${pair.spaceId}\0${pair.integrationId}`, pair]));
  const keys = [...unique.values()]
    .sort(
      (a, b) =>
        codeUnitOrder(a.spaceId, b.spaceId) || codeUnitOrder(a.integrationId, b.integrationId),
    )
    .map((pair) => `integration-governance:${pair.spaceId}:${pair.integrationId}`);
  if (keys.length === 0) return;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(k.key)::bigint)
    FROM (SELECT key FROM jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb)
      WITH ORDINALITY AS t(key, n) ORDER BY n) AS k`);
}

/**
 * {@link lockIntegrationGovernances} of every team space of `orgId` for `integrationId`, first: the
 * lock an organization-level governance write takes, in force wherever a team space sets none.
 */
export async function lockOrgGovernance(
  tx: Tx,
  orgId: string,
  integrationId: string,
): Promise<void> {
  const teams = await teamSpaceIds(tx, orgId);
  await lockIntegrationGovernances(
    tx,
    teams.map((spaceId) => ({ spaceId, integrationId })),
  );
}

/**
 * Raw SQL: `onConflictDoUpdate` cannot target the index's `coalesce`; the
 * returned row goes through drizzle's column mappers (drivers differ). The
 * governance lock, the target and governance checks, the write and the purge it
 * implies are one transaction, every statement on `tx`.
 */
async function upsertPin(args: {
  scope: SpaceScope;
  agentPackageId: string;
  integrationId: string;
  connectionIds: string[];
  userIdValue: string | null;
  allowAdditionalConnections: boolean;
  validateOpts: { allowOwnedBy?: string };
}): Promise<PinWrite> {
  const { scope, agentPackageId, integrationId, connectionIds, userIdValue } = args;
  const allow = args.allowAdditionalConnections;
  await assertAgentActiveHere(scope, agentPackageId);

  const ids = sql`ARRAY[${sql.join(
    connectionIds.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;
  return db.transaction(async (tx) => {
    await lockIntegrationGovernance(tx, scope.spaceId, integrationId);
    // Behind the governance a client leaving the space takes, so a target it withdrew is refused.
    await validatePinTargets(scope, integrationId, connectionIds, args.validateOpts, tx);
    if (userIdValue !== null) {
      await assertMemberPinBinds(tx, scope, agentPackageId, integrationId, connectionIds);
    }
    const [previous] = await tx
      .select({
        connectionIds: integrationPins.connectionIds,
        allowAdditionalConnections: integrationPins.allowAdditionalConnections,
      })
      .from(integrationPins)
      .where(pinKey(scope, agentPackageId, integrationId, userIdValue))
      .limit(1);
    const [row] = toRows<{
      connection_ids: string | unknown[];
      allow_additional_connections: boolean;
      created_at: string | Date;
      updated_at: string | Date;
    }>(
      await tx.execute(sql`
      INSERT INTO ${integrationPins}
        (space_id, package_id, integration_package_id, user_id, connection_ids, allow_additional_connections)
      VALUES (${scope.spaceId}, ${agentPackageId}, ${integrationId}, ${userIdValue}, ${ids}, ${allow})
      ON CONFLICT (space_id, package_id, integration_package_id, (coalesce(user_id, '')))
      DO UPDATE SET
        connection_ids = EXCLUDED.connection_ids,
        allow_additional_connections = EXCLUDED.allow_additional_connections,
        updated_at = now()
      RETURNING connection_ids, allow_additional_connections, created_at, updated_at
    `),
    );
    const { memberPinsCleared } =
      userIdValue === null
        ? await applyAdminPinTransition(
            tx,
            scope.orgId,
            [scope.spaceId],
            agentPackageId,
            integrationId,
            previous ?? null,
            { connectionIds, allowAdditionalConnections: allow },
          )
        : { memberPinsCleared: [] };
    const stored = {
      packageId: agentPackageId,
      integrationId,
      connectionIds: integrationPins.connectionIds.mapFromDriverValue(row!.connection_ids),
      allowAdditionalConnections: integrationPins.allowAdditionalConnections.mapFromDriverValue(
        row!.allow_additional_connections,
      ),
      createdAt: integrationPins.createdAt.mapFromDriverValue(row!.created_at),
      updatedAt: integrationPins.updatedAt.mapFromDriverValue(row!.updated_at),
    } as Parameters<typeof adminPinWire>[0];
    return {
      previous: previous ?? null,
      memberPinsCleared,
      // A write requires the agent active here (`assertAgentActiveHere`).
      pin: { ...adminPinWire(stored), agent_active: true, level: "space" },
    };
  });
}

/**
 * A member pin is written only where it binds: 409 `connection_additions_blocked` under a governance
 * that admits no addition (an admin pin closed to additions, an enforced org default, or an open pin
 * under one — `!additionsOpen`), where it would only be masked; 409 `connection_set_too_large` under
 * an open admin pin in force (the space's or the organization's) when the floor plus the selection
 * exceeds {@link MAX_CONNECTIONS_PER_INTEGRATION}. Ungoverned, anything goes. Read on `tx`, behind
 * {@link lockIntegrationGovernance}.
 */
async function assertMemberPinBinds(
  tx: Tx,
  scope: SpaceScope,
  agentPackageId: string,
  integrationId: string,
  connectionIds: readonly string[],
): Promise<void> {
  const adminPin = await adminPinInForce(tx, scope.spaceId, agentPackageId, integrationId);
  const enforced = (await defaultInForce(tx, scope.spaceId, integrationId))?.enforce ?? false;
  if (!adminPin && !enforced) return;
  if (!additionsOpen(adminPin?.allowAdditionalConnections ?? false, enforced)) {
    const governance = adminPin
      ? enforced
        ? "an admin pin the space's enforced default closes to additions"
        : "an admin pin closed to additions"
      : "the space's enforced default";
    throw conflict(
      "connection_additions_blocked",
      `The connections of '${integrationId}' for '${agentPackageId}' are imposed by ${governance}: a member's own selection cannot be added. Ask an admin to change that set.`,
    );
  }
  const floor = adminPin!.connectionIds;
  const union = new Set([...floor, ...connectionIds].map((id) => id.toLowerCase()));
  if (union.size > MAX_CONNECTIONS_PER_INTEGRATION) {
    throw conflict(
      "connection_set_too_large",
      `The admin pin of '${agentPackageId}' imposes ${floor.length} connections of '${integrationId}': with your selection, ${union.size} distinct connections would bind, more than the cap of ${MAX_CONNECTIONS_PER_INTEGRATION}. Pin fewer.`,
    );
  }
}

/**
 * Delete one pin row — the admin pin for `userId: null`, else that member's — and disable the
 * schedules that leaves unnamed ({@link removeNamingLayer}); `previous` is the state it held, `null`
 * when there was none. Either takes {@link lockIntegrationGovernance} first: a schedule write
 * relying on the pin re-checks it behind the same lock. An admin pin delete hands the space to the
 * admin pin in force after it, the organization's in a team space where it pins the agent, else
 * none ({@link applyAdminPinTransition}): the member pins it masked are purged before the
 * schedules are judged — a schedule that relied on one is disabled as unnamed with the rest — and
 * with none after, its floor is removed, so the schedules of the agent narrowing it are disabled.
 */
export async function deletePin(
  scope: SpaceScope,
  agentPackageId: string,
  integrationId: string,
  userId: string | null,
): Promise<{
  previous: PinState | null;
  memberPinsCleared: PurgedMemberPin[];
  disabledScheduleIds: string[];
}> {
  const pin = { spaceId: scope.spaceId, agentPackageId, integrationId };
  const { previous, memberPinsCleared, disabledScheduleIds } = await removeNamingLayer(
    pinLayer(pin, userId),
    async (tx) => {
      await lockIntegrationGovernance(tx, scope.spaceId, integrationId);
      if (userId === null) return removeOwnAdminPin(tx, scope, agentPackageId, integrationId);
      const [row] = await tx
        .delete(integrationPins)
        .where(pinKey(scope, agentPackageId, integrationId, userId))
        .returning({
          connectionIds: integrationPins.connectionIds,
          allowAdditionalConnections: integrationPins.allowAdditionalConnections,
        });
      return { previous: row ?? null, memberPinsCleared: [] };
    },
  );
  return { previous, memberPinsCleared, disabledScheduleIds };
}

/**
 * Delete the space's own admin pin of (agent, integration) on `tx`, behind the caller's governance
 * lock: the admin pin in force goes from it to the one in force after it, the organization's in a
 * team space where it pins the agent, else none ({@link applyAdminPinTransition}).
 */
async function removeOwnAdminPin(
  tx: Tx,
  scope: SpaceScope,
  agentPackageId: string,
  integrationId: string,
): Promise<{
  previous: PinState | null;
  memberPinsCleared: PurgedMemberPin[];
  removedFloor?: string[] | null;
}> {
  const [row] = await tx
    .delete(integrationPins)
    .where(pinKey(scope, agentPackageId, integrationId, null))
    .returning({
      connectionIds: integrationPins.connectionIds,
      allowAdditionalConnections: integrationPins.allowAdditionalConnections,
    });
  if (!row) return { previous: null, memberPinsCleared: [] };
  const after = await adminPinInForce(tx, scope.spaceId, agentPackageId, integrationId);
  return {
    previous: row,
    ...(await applyAdminPinTransition(
      tx,
      scope.orgId,
      [scope.spaceId],
      agentPackageId,
      integrationId,
      row,
      after,
    )),
  };
}

/** What a reset did in one space where it removed something: the space door's removal there. */
export interface SpaceReset<P> {
  spaceId: string;
  previous: P;
  memberPinsCleared: PurgedMemberPin[];
  disabledScheduleIds: string[];
}

/**
 * Return each of `spaceIds` to the organization's admin pin of (agent, integration): its own pin is
 * deleted as the space's delete door does ({@link deletePin}), in one transaction behind the
 * governance of every named space. A space holding no pin of its own is left as is, and absent
 * from the answer.
 */
export async function resetSpaceAdminPins(
  orgId: string,
  spaceIds: readonly string[],
  agentPackageId: string,
  integrationId: string,
): Promise<SpaceReset<PinState>[]> {
  return db.transaction(async (tx) => {
    await lockIntegrationGovernances(
      tx,
      spaceIds.map((spaceId) => ({ spaceId, integrationId })),
    );
    const written: SpaceReset<PinState>[] = [];
    for (const spaceId of [...spaceIds].sort(codeUnitOrder)) {
      const scope = { orgId, spaceId };
      const removed = await removeOwnAdminPin(tx, scope, agentPackageId, integrationId);
      if (removed.previous === null) continue;
      const disabledScheduleIds = await disableSchedulesOfRemovedLayers(tx, [
        {
          layer: pinLayer({ spaceId, agentPackageId, integrationId }, null),
          removedFloor: removed.removedFloor,
        },
      ]);
      written.push({
        spaceId,
        previous: removed.previous,
        memberPinsCleared: removed.memberPinsCleared,
        disabledScheduleIds,
      });
    }
    return written;
  });
}

/**
 * A pin names the agent a run will resolve this connection FOR, so the
 * question is ACTIVATION and not the presence of a row: a deactivated agent
 * runs nowhere. {@link isPackageActiveHere} is the ONE rule and carries the org
 * boundary in its own query — which is why the message now matches the check.
 */
async function assertAgentActiveHere(scope: SpaceScope, agentPackageId: string): Promise<void> {
  if (!(await isPackageActiveHere(scope, agentPackageId))) {
    throw notFound(`Agent '${agentPackageId}' is not active in this space`);
  }
}

/**
 * Asserts, in one query, that the caller may pin every one of `connectionIds` for `integrationId`
 * here: rows shared into the space, plus `allowOwnedBy`'s own usable here for a member pin. Every
 * refusal is the SAME 404 naming the first refused id, so a pin write cannot tell a colleague's
 * private uuid from a made-up one.
 */
export async function validatePinTargets(
  scope: SpaceScope,
  integrationId: string,
  connectionIds: string[],
  opts: { allowOwnedBy?: string } = {},
  executor: DbOrTx = db,
): Promise<void> {
  if (connectionIds.length === 0) return;
  const c = integrationConnections;
  const reachable = await executor
    .select({ id: c.id })
    .from(c)
    .where(
      and(
        inArray(c.id, connectionIds),
        eq(c.integrationId, integrationId),
        opts.allowOwnedBy === undefined
          ? sharedInSpace(scope.spaceId)
          : usableInSpace(scope.spaceId, { type: "user", id: opts.allowOwnedBy }),
      ),
    );
  // Postgres compares uuids case-insensitively; the ids it returns are lowercase.
  const found = new Set(reachable.map((r) => r.id));
  const refused = connectionIds.find((id) => !found.has(id.toLowerCase()));
  if (refused === undefined) return;
  const wanted =
    opts.allowOwnedBy === undefined
      ? "a shared connection"
      : "one of your connections or a shared one";
  throw notFound(`Connection '${refused}' is not ${wanted} of ${integrationId} in this space`);
}

// ─────────────────────────── Member-pin CRUD ─────────────────────────────────

interface UpsertMemberPinInput {
  agentPackageId: string;
  integrationId: string;
  connectionIds: string[];
  userId: string;
}

/**
 * Upsert a member-scope pin (`integration_pins` row with `user_id` set).
 *
 * Member writes their own selection for this (agent, integration) — the
 * persisted row the resolver sees on every run: bound as is when nothing
 * governs, added to the floor under an open admin pin. Written only where it
 * binds ({@link assertMemberPinBinds}): under a governance that admits no
 * addition it would be masked, so it is refused, nothing stored. Never open.
 * The set is stored as named, floor ids included (the UI writes additions only).
 * `previous` is the set it replaced (`null` when there was none).
 */
export async function upsertMemberPin(
  scope: SpaceScope,
  input: UpsertMemberPinInput,
): Promise<{ previous: string[] | null; pin: PinSummary }> {
  const { previous, pin } = await upsertPin({
    scope,
    agentPackageId: input.agentPackageId,
    integrationId: input.integrationId,
    connectionIds: input.connectionIds,
    userIdValue: input.userId,
    allowAdditionalConnections: false,
    validateOpts: { allowOwnedBy: input.userId },
  });
  return { previous: previous?.connectionIds ?? null, pin };
}

/**
 * List the caller's own member pins for an agent. Drives the agent-page
 * picker — UI checks "is this integration already pinned by me?" and
 * renders the collapsed "Using: X" row pointing at the pinned connection.
 */
interface MemberPinSummary {
  integration_package_id: string;
  connection_ids: string[];
}

export async function listMemberPinsForAgent(
  scope: SpaceScope,
  agentPackageId: string,
  userId: string,
): Promise<MemberPinSummary[]> {
  return db
    .select({
      integration_package_id: integrationPins.integrationId,
      connection_ids: integrationPins.connectionIds,
    })
    .from(integrationPins)
    .where(
      and(
        eq(integrationPins.spaceId, scope.spaceId),
        eq(integrationPins.packageId, agentPackageId),
        eq(integrationPins.userId, userId),
      ),
    )
    .orderBy(integrationPins.integrationId);
}

// ─────────────────────────── Shared accessor for the picker UI ────────────────

/**
 * List the connections an actor can pick from for a given
 * (space, integration), oldest first. Used by the UI picker:
 * own + shared, with caller-facing labels.
 *
 * The same rows ({@link listReachableConnections} under `usable`) as `listIntegrationConnections` on the
 * settings surface; only the projected DTO differs (this one carries
 * `owner_name` and the split owner ids the picker keys on, the other the
 * full connection summary).
 */
export async function listAccessibleConnections(
  scope: SpaceScope,
  integrationId: string,
  caller: ConnectionCaller,
  orgRole: OrgRole | null,
): Promise<AccessibleIntegrationConnection[]> {
  const { principal } = caller;
  const rows = await listReachableConnections(
    { spaceId: scope.spaceId, actor: principal.actor },
    "usable",
    [integrationId],
  );
  if (rows.length === 0) return [];
  const ownerName = await resolveConnectionOwnerNames(rows);
  const shares = await loadConnectionShares(
    db,
    rows.map((row) => row.id),
  );
  const actionsOf = await listedConnectionActions(scope, caller, orgRole, rows);
  return rows.map((row): AccessibleIntegrationConnection => {
    return {
      id: row.id,
      auth_key: row.authKey,
      account_id: row.accountId,
      label: row.label,
      owner_user_id: row.userId,
      owner_end_user_id: row.endUserId,
      owner_name: ownerName(row),
      scopes_granted: row.scopesGranted ?? [],
      ...connectionReach(
        row,
        connectionViewOf(principal, row, scope.spaceId, shares.get(row.id) ?? []),
      ),
      needs_reconnection: row.needsReconnection,
      allowed_actions: actionsOf(row, shares.get(row.id) ?? []),
    };
  });
}

// ─────────────────────────── Agent-page picker resolution ─────────────────────

/**
 * The single-source verdict for the agent-page connection picker: which
 * connection the next run would use for this (agent, integration, actor),
 * plus the candidate list and pin/blocked state the dropdown renders.
 *
 * The decision is {@link resolveConnectionsForRun}'s, never re-implemented:
 * `source`, `error_code` and `warning` are its verdict verbatim, and per-candidate
 * `missingScopes` are a display annotation on top.
 *
 * `agentManifest` and `resolution` are REQUIRED and caller-supplied, which is
 * load-bearing rather than stylistic. Loading the package here would read
 * `agent.manifest` — always the DRAFT — while the caller has resolved the
 * manifest for the requested `version`: on `?version=<pinned>` the response
 * would describe the pinned version in `blocks_run` and the draft in every
 * `integrations[].resolution`. Taking both as parameters makes that divergence
 * unrepresentable: there is no manifest in scope here to read the wrong one
 * from. It also avoids an N+1 — one cascade per declared integration, each
 * re-fetching the package and every manifest.
 */
async function resolveAgentIntegrationPick(args: {
  scope: SpaceScope;
  agentPackageId: string;
  integrationId: string;
  caller: ConnectionCaller;
  orgRole: OrgRole | null;
  /** The manifest of the version under inspection — never re-read from the package. */
  agentManifest: Record<string, unknown>;
  /** Agent-level `includeInert: true` cascade, resolved once for every integration. */
  resolution: ConnectionResolutionResult;
  /** The run cascade's warnings: why a run would start without an integration. */
  runWarnings: ConnectionResolutionWarning[];
  /** Agent-level member pins, fetched once. */
  memberPins: MemberPinSummary[];
  /** Shared integration-manifest memo, so N integrations cost N fetches, not N². */
  manifestCache: IntegrationManifestCache;
}): Promise<IntegrationAgentResolution> {
  const { scope, agentPackageId, integrationId, caller, orgRole, agentManifest, resolution } = args;
  const actor = caller.principal.actor;

  const agentEntry = parseManifestIntegrations(agentManifest).find((e) => e.id === integrationId);

  const manifestRes = await fetchIntegrationManifest(integrationId, args.manifestCache);
  const manifest = manifestRes.ok ? manifestRes.manifest : null;
  // Neither a set nor an error only when the integration manifest could not be
  // fetched (buildRequirement returned null, `includeInert` notwithstanding):
  // no verdict to report, so both fields stay null rather than guessed.
  const err = resolution.errors.find((e) => e.integrationId === integrationId) ?? null;
  const warningItem = args.runWarnings.find((w) => w.integrationId === integrationId);
  const warning = warningItem ? translateResolutionError(warningItem) : null;

  // AFPS §7.2: binds no connection, so no candidate, pin or default applies — not even one left
  // over from an authenticated version. Only the agent's own `auth_key` can be in error, and only
  // the space switching it off can warn.
  if (manifest && isUnauthenticatedIntegration(manifest)) {
    return {
      source: null,
      error_code: err?.code ?? null,
      warning,
      resolved_connection_ids: [],
      resolved_missing_scopes: [],
      admin_pinned_connection_ids: null,
      member_pinned_connection_ids: null,
      org_default_connection_ids: null,
      org_default_enforced: false,
      additional_connections_allowed: false,
      can_add_connection: false,
      candidates: [],
    };
  }

  const memberPins = args.memberPins;

  const [candidatesRaw, adminPins, blocked, orgDefault] = await Promise.all([
    listAccessibleConnections(scope, integrationId, caller, orgRole),
    listIntegrationPins(scope, integrationId),
    userConnectionsBlockedBy(scope.spaceId, integrationId, {
      space: caller.governs,
      organization: caller.liftsOrgBlock(),
    }),
    getOrgDefault(scope, integrationId),
  ]);

  // `null` = no pin; `[]` = a pin to no connection.
  const adminPin = adminPins.find((p) => p.agent_package_id === agentPackageId) ?? null;
  const adminPinnedConnectionIds = adminPin?.connection_ids ?? null;
  const memberPinnedConnectionIds =
    memberPins.find((p) => p.integration_package_id === integrationId)?.connection_ids ?? null;

  // The resolver's own candidate universe (orphaned-auth guard, the dep's pinned
  // `auth_key`, auths serving the selection), so the picker offers exactly the
  // `must_choose_connection` candidates. No manifest → no verdict to align with.
  const requirement = manifest && agentEntry ? requirementOf(agentEntry, manifest) : null;
  const candidateRows = requirement
    ? servingCandidates(requirement, candidatesRaw, (c) => c.auth_key)
    : candidatesRaw;
  const scoped = candidateRows.map((c) => ({
    c,
    authKey: c.auth_key,
    scopesGranted: c.scopes_granted,
    needsReconnection: c.needs_reconnection,
  }));
  // Ranked on the resolver's own scope selection, so a candidate's `missing_scopes` is the verdict's.
  // Without a manifest nothing is judged: the listing order stands.
  const ranked = manifest
    ? rankByLeastPrivilege(requirement ?? { manifest, agentTools: [], agentScopes: [] }, scoped)
    : scoped.map((row) => ({ row, scopeFit: "unjudged" as const, missingScopes: [] }));
  const candidates: IntegrationCandidate[] = ranked.map(({ row, scopeFit, missingScopes }) => ({
    ...row.c,
    missing_scopes: missingScopes,
    scope_fit: scopeFit,
    is_own:
      actor.type === "user"
        ? row.c.owner_user_id === actor.id
        : row.c.owner_end_user_id === actor.id,
  }));

  // `[]` (bound to none, or switched off here) has no member to name a source.
  const resolved = resolution.resolved[integrationId] ?? null;

  return {
    source: resolved?.[0]?.source ?? err?.source ?? null,
    error_code: err?.code ?? null,
    warning,
    // A set that failed its health check is still the set the layer binds.
    resolved_connection_ids: resolved
      ? resolved.map((r) => r.connectionId)
      : (err?.boundConnectionIds ?? []),
    resolved_missing_scopes: err?.missingScopes ?? [],
    admin_pinned_connection_ids: adminPinnedConnectionIds,
    member_pinned_connection_ids: memberPinnedConnectionIds,
    org_default_connection_ids: orgDefault?.connection_ids ?? null,
    org_default_enforced: orgDefault?.enforce ?? false,
    additional_connections_allowed: additionsOpen(
      adminPin?.allow_additional_connections ?? false,
      orgDefault?.enforce ?? false,
    ),
    can_add_connection: caller.canConnect && blocked === null,
    candidates,
  };
}

/** Bulk per-agent connection readiness — one call covering badge, picker, and pre-run check. */
interface AgentConnectionReadiness {
  /** True iff the run would be refused — an inactive agent, or a connection the resolver rejects. */
  blocks_run: boolean;
  /**
   * What blocks the run. The integration portion of the 409 envelope (same
   * `field: integrations.<id>` shape), plus `agent_not_active` when the SPACE
   * has switched the agent off: the three execution doors answer that with a
   * 404, and this read reports it instead, because a panel that 404s cannot
   * tell anyone what to fix.
   */
  errors: ValidationFieldError[];
  /** Every declared integration with its management verdict (includeInert) + run-blocking flag. */
  integrations: Array<{
    integration_package_id: string;
    /** The agent's `integrations_configuration.<id>.required`. */
    required: boolean;
    run_blocking: boolean;
    /** Declared, with nothing a run would start: the run cascade skips it. */
    inert: boolean;
    /** False for an integration declaring no auths (AFPS §7.2): it binds no connection. */
    connection_required: boolean;
    resolution: IntegrationAgentResolution;
  }>;
}

/**
 * Bulk connection readiness for an agent. Resolves the manifest ONCE for the
 * requested version and runs each cascade once for the whole agent, so a page
 * load costs two cascades regardless of how many integrations are declared.
 *
 * `blocks_run` / `errors` come from `resolveConnectionsForRun` with the RUN
 * semantics (`includeInert: false` + the required-auth carve-out) — the exact
 * resolver call the run-kickoff 409 uses — so the UI's pre-run signal can never
 * disagree with the actual gate. The per-integration `resolution` DTOs come
 * from a second `includeInert: true` cascade over the same manifest, so every
 * declared integration, even an inert one, stays manageable in the Connexions
 * tab. Both are handed to the picks; nothing downstream re-reads the package.
 */
export async function resolveAgentConnectionReadiness(args: {
  dependencyOverrides?: Record<string, string> | null;
  scope: SpaceScope;
  agentPackageId: string;
  /** Its `canConnect` and `governs` drive `can_add_connection`; its actions, the candidates'. */
  caller: ConnectionCaller;
  orgRole: OrgRole | null;
  /**
   * Version selector (`draft` | `published` | concrete semver | dist-tag) —
   * REQUIRED, and the router's decision, not this service's. Who may name
   * `draft` is a question about the CALLER (`holdsPackageWriteAuthority`), which
   * a service taking a `SpaceScope` cannot answer — so any default computed
   * here would judge a definition the launch form and the run route do not
   * execute. The route decides once, with `defaultDefinitionSelector`, and
   * hands the answer over.
   */
  version: string;
}): Promise<AgentConnectionReadiness> {
  const { scope, agentPackageId, caller, orgRole, version } = args;
  const actor = caller.principal.actor;
  const loaded = await getPackage(agentPackageId, scope.orgId);
  if (!loaded) throw notFound(`Agent '${agentPackageId}' not found in this organization`);
  // The SPACE's own switch, asked here and reported rather than thrown. The run
  // doors refuse a switched-off agent with `404 agent_not_active_in_space`
  // (`requireActiveAgent`); readiness is the panel that EXPLAINS a refusal, so
  // it answers 200 and carries the cause next to `integration_not_active`. The
  // rest of the readiness still resolves: an operator about to switch the agent
  // back on wants to know what ELSE is missing, in one pass.
  const agentActive = await isPackageActiveHere(scope, agentPackageId);
  const { agent } = await resolveAgentRunVersion(loaded, version);
  const agentManifest = agent.manifest as unknown as Record<string, unknown>;
  const declared = parseManifestIntegrations(agentManifest);

  // One memo shared by BOTH cascades and every per-integration pick below.
  // Without it each pick re-fetched every integration manifest, so an agent
  // declaring N integrations paid O(N²) manifest reads for one page load.
  const manifestCache: IntegrationManifestCache = new Map();

  // Seed that memo with each declared integration's PINNED manifest BEFORE
  // either cascade reads it — the same seeding the run performs at kickoff
  // (run-pipeline Step 2a / run-creation, both via
  // `freezeRunSpawnDependencies` → `resolveRunIntegrationVersions`). Unseeded,
  // `buildRequirement` falls through to `fetchIntegrationManifest`, which reads
  // `packages.draft_manifest`: the readiness verdict would then judge auth keys
  // and required scopes against the integration author's LIVE DRAFT while the
  // run-kickoff 409 judges them against the pinned published version — exactly
  // the disagreement this function's contract above forbids. (This is the
  // integration-manifest half of that contract.)
  //
  // The result is deliberately ignored. An unsatisfiable pin is a
  // `dependency_unresolved` (422) the kickoff raises on its own, not a
  // connection verdict this endpoint can express; the ids it leaves unseeded
  // keep the pre-existing draft fallback rather than blanking the Connexions
  // tab. Every id that DID resolve is seeded either way.
  //
  // Independent of the `version` selector: that selector picks the AGENT
  // manifest, and a run of the draft agent still freezes its integration pins
  // against published versions. Seeding unconditionally is what keeps the two
  // aligned for `?version=draft` as well.
  await resolveRunIntegrationVersions({
    agentManifest,
    dependencyOverrides: args.dependencyOverrides,
    orgId: scope.orgId,
    manifestCache,
  });

  const userId = actor.type === "user" ? actor.id : null;

  // Two cascades, deliberately — they answer different questions over the SAME
  // resolved manifest. The run gate excludes inert integrations (and applies
  // the required-auth carve-out); the management DTO includes them so an inert
  // integration stays pinnable in the Connexions tab. Neither is derivable from
  // the other, but both are agent-level: one call each, not one per integration.
  const [runResolution, pickResolution, memberPins] = await Promise.all([
    resolveConnectionsForRun({
      agentManifest,
      packageId: agent.id,
      actor,
      scope: { orgId: scope.orgId, spaceId: scope.spaceId },
      manifestCache,
    }),
    resolveConnectionsForRun({
      agentManifest,
      packageId: agent.id,
      actor,
      scope: { orgId: scope.orgId, spaceId: scope.spaceId },
      includeInert: true,
      manifestCache,
    }),
    userId
      ? listMemberPinsForAgent(scope, agent.id, userId)
      : Promise.resolve([] as MemberPinSummary[]),
  ]);
  const blockingIds = new Set(runResolution.errors.map((e) => e.integrationId));
  // Judged with `includeInert` and by no run: an unloadable manifest is judged by neither.
  const inert = (id: string) =>
    !(id in runResolution.resolved) &&
    !blockingIds.has(id) &&
    (id in pickResolution.resolved || pickResolution.errors.some((e) => e.integrationId === id));

  const resolutions = await Promise.all(
    declared.map((e) =>
      resolveAgentIntegrationPick({
        scope,
        agentPackageId: agent.id,
        integrationId: e.id,
        caller,
        orgRole,
        agentManifest,
        resolution: pickResolution,
        runWarnings: runResolution.warnings,
        memberPins,
        manifestCache,
      }),
    ),
  );

  // Read off the memo both cascades filled: an unloadable manifest is judged as needing one.
  const connectionRequired = await Promise.all(
    declared.map(async (e) => {
      const res = await fetchIntegrationManifest(e.id, manifestCache);
      return !(res.ok && isUnauthenticatedIntegration(res.manifest));
    }),
  );

  const errors: ValidationFieldError[] = runResolution.errors.map(translateResolutionError);
  if (!agentActive) {
    // First in the list: every other entry describes something to configure,
    // and none of it can run while the space has the agent switched off.
    const notActive: ValidationFieldError & { code: ReadinessErrorCode } = {
      field: "agent",
      code: "agent_not_active",
      title: "Agent Not Active",
      message: `Agent '${agent.id}' is not active in this space.`,
    };
    errors.unshift(notActive);
  }

  return {
    blocks_run: errors.length > 0,
    errors,
    integrations: declared.map((e, i) => ({
      integration_package_id: e.id,
      required: e.required === true,
      run_blocking: blockingIds.has(e.id),
      inert: inert(e.id),
      connection_required: connectionRequired[i]!,
      resolution: resolutions[i]!,
    })),
  };
}
