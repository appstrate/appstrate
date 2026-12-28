// SPDX-License-Identifier: Apache-2.0

/**
 * Service layer for `integration_pins` + the per-(space, integration)
 * connection switches (connection edits live in `connection-shares.ts`).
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
  orgIntegrationPins,
  packages,
  spaces,
} from "@appstrate/db/schema";
import type {
  AccessibleIntegrationConnection,
  AdminPinValue,
  ConsumingAgentSummary,
  IntegrationAgentResolution,
  IntegrationCandidate,
  IntegrationPin,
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
import { getSpaceDefault } from "./space-integration-defaults-service.ts";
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
  sandboxMissingFor,
  translateResolutionError,
  requirementOf,
  rankByLeastPrivilege,
  isInert,
  loadScopeRules,
  UNJUDGED_CANDIDATE,
  servingCandidates,
} from "./integration-connection-resolver.ts";
import type { ConnectionSwitch } from "./package-settings-audit.ts";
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
  orgPinCovers,
  type AdminPinInForce,
} from "./admin-pins-in-force.ts";
import { lockIntegrationGovernance, type GovernanceChange } from "./governance-levels.ts";
import { placedSql } from "./package-activation.ts";
import { SANDBOX_BACKEND_MISSING_DETAIL } from "./orchestrator/sandbox-backends.ts";
import { assertAssistantWrite, type AgentWriter } from "./assistant/lock.ts";

// Canonical wire shapes live in @appstrate/shared-types so the frontend
// hook and OpenAPI spec can't drift from the service. Local aliases keep
// the existing call sites readable.
type PinSummary = IntegrationPin;
/** An admin pin as the space lists it, with the organization's pin a space's own pin replaces. */
type ListedAdminPin = PinSummary & { organization: AdminPinValue | null };

// ─────────────────────────── connection switches ────────────────────────────

/**
 * Set the per-(space, integration) switches sent; one not sent is left as stored. Answers those
 * written.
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
 * switched ON by the row, and recording a connection switch is not a decision to
 * switch an integration on, so the throw rolls the transaction back. The same
 * door refuses an integration not placed here: no home, no row, no `placeAs`,
 * its own 404 before the row is touched.
 */
export async function setConnectionSwitches(
  scope: SpaceScope,
  integrationId: string,
  switches: Partial<Record<ConnectionSwitch, boolean>>,
): Promise<Partial<Record<ConnectionSwitch, boolean>>> {
  const sent = Object.fromEntries(
    Object.entries(switches).filter(([, value]) => value !== undefined),
  ) as Partial<Record<ConnectionSwitch, boolean>>;
  return db.transaction(async (tx) => {
    const writeSwitches = () =>
      tx
        .update(spacePackages)
        .set({ ...sent, updatedAt: new Date() })
        .where(
          and(eq(spacePackages.spaceId, scope.spaceId), eq(spacePackages.packageId, integrationId)),
        )
        .returning({ packageId: spacePackages.packageId });

    if ((await writeSwitches()).length > 0) return sent;

    const activation = await activatePackageWithin(tx, scope, integrationId);
    if (!activation.wasActive) {
      throw notFound(`Integration '${integrationId}' is not active in this space`);
    }
    // The door above created the row, so this second write matches.
    await writeSwitches();
    return sent;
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

/** {@link PinState} of an admin pin on the wire. */
export function adminPinAudit(
  pin: Pick<IntegrationPin, "connection_ids" | "allow_additional_connections">,
): PinState {
  return {
    connectionIds: pin.connection_ids,
    allowAdditionalConnections: pin.allow_additional_connections,
  };
}

/** A stored admin pin on the wire, the space's or the organization's. */
function adminPinWire(
  pin: PinState & { packageId: string; integrationId: string; createdAt: Date; updatedAt: Date },
): Omit<IntegrationPin, "agent_active" | "level"> {
  return {
    agent_package_id: pin.packageId,
    integration_package_id: pin.integrationId,
    connection_ids: pin.connectionIds,
    allow_additional_connections: pin.allowAdditionalConnections,
    createdAt: pin.createdAt.toISOString(),
    updatedAt: pin.updatedAt.toISOString(),
  };
}

/** The pairs of `spaceIds` × `agentPackageIds` where the agent is active (activePackagesFilter). */
export async function activeAgentPlacements(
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

/**
 * List every admin pin in force for a (space, integration) ({@link adminPinsInForce}), the space's
 * own and those it inherits from the organization (`level`) for an agent placed here, each with
 * whether its agent is ACTIVE here: a pin of an agent that runs nowhere still stands, and still
 * names its connections. A space's own pin carries the organization's pin it replaces, read in
 * one query for the whole list.
 */
export async function listIntegrationPins(
  scope: SpaceScope,
  integrationId: string,
): Promise<ListedAdminPin[]> {
  const inForce = await adminPinsInForce(db, scope.spaceId, { integrationIds: [integrationId] });
  const agentsAt = (level: AdminPinInForce["level"]) =>
    inForce.filter((pin) => pin.level === level).map((pin) => pin.packageId);
  const [inherited, own] = [agentsAt("organization"), agentsAt("space")];
  const [placedRows, replacedRows] = await Promise.all([
    inherited.length === 0
      ? []
      : db
          .select({ id: packages.id })
          .from(packages)
          .where(and(inArray(packages.id, inherited), placedSql(scope.spaceId))),
    own.length === 0
      ? []
      : db
          .select({
            packageId: orgIntegrationPins.packageId,
            connection_ids: orgIntegrationPins.connectionIds,
            allow_additional_connections: orgIntegrationPins.allowAdditionalConnections,
          })
          .from(orgIntegrationPins)
          .where(
            and(
              eq(orgIntegrationPins.integrationId, integrationId),
              inArray(orgIntegrationPins.packageId, own),
              orgPinCovers(scope.spaceId),
            ),
          ),
  ]);
  const placed = new Set(placedRows.map((row) => row.id));
  const replaced = new Map(replacedRows.map(({ packageId, ...value }) => [packageId, value]));
  // The organization's pin of an agent placed elsewhere only is not this space's to name.
  const pins = inForce.filter((pin) => pin.level === "space" || placed.has(pin.packageId));
  const ids = pins.map((pin) => pin.packageId);
  const placements = await activeAgentPlacements(db, scope.orgId, [scope.spaceId], ids);
  const active = new Set(placements.map((row) => row.agentPackageId));
  return pins.map((pin) => ({
    ...adminPinWire(pin),
    agent_active: active.has(pin.packageId),
    level: pin.level,
    organization: (pin.level === "space" && replaced.get(pin.packageId)) || null,
  }));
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
 * The admin pin in force here (the space's own, else the organization's) goes to this one
 * ({@link applyAdminPinTransition}): opening is refused while the space enforces a default, and
 * the member pins it masks are purged.
 */
export async function upsertIntegrationPin(
  writer: AgentWriter,
  scope: SpaceScope,
  integrationId: string,
  input: SetPinInput,
): Promise<PinWrite> {
  return upsertPin({
    writer,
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
    codeUnitOrder(a.agentPackageId, b.agentPackageId) ||
    codeUnitOrder(a.userId, b.userId)
  );
}

/**
 * The admin pin in force for (agent, integration) in each of `spaceIds` goes from `before` to
 * `after` (`null`: none), on `tx`, behind the governance of every space: what {@link purgeMemberPins}
 * states, the 409 an open pin meets where a space running the agent enforces a default, and, on a
 * removal, the schedules it leaves unnamed or narrowing its floor disabled.
 */
export async function applyAdminPinTransition(
  tx: Tx,
  orgId: string,
  spaceIds: readonly string[],
  agentPackageId: string,
  integrationId: string,
  before: PinState | null,
  after: PinState | null,
): Promise<{ memberPinsCleared: PurgedMemberPin[]; disabledScheduleIds: string[] }> {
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
  let memberPinsCleared: PurgedMemberPin[] = [];
  if (closed(before) || closed(after)) memberPinsCleared = await purge(spaceIds);
  else if (before !== null && after === null) {
    memberPinsCleared = [
      ...(await purge([...enforcing])),
      ...(await purge(
        spaceIds.filter((spaceId) => !enforcing.has(spaceId)),
        before.connectionIds,
      )),
    ].sort(byPurgedOrder);
  }
  if (before === null || after !== null) return { memberPinsCleared, disabledScheduleIds: [] };
  const disabledScheduleIds = await disableSchedulesOfRemovedLayers(
    tx,
    spaceIds.map((spaceId) => ({
      layer: pinLayer({ spaceId, agentPackageId, integrationId }, null),
      removedFloor: before.connectionIds,
    })),
  );
  return { memberPinsCleared, disabledScheduleIds };
}

/**
 * Raw SQL: `onConflictDoUpdate` cannot target the index's `coalesce`; the
 * returned row goes through drizzle's column mappers (drivers differ). The
 * governance lock, the target and governance checks, the write and the purge it
 * implies are one transaction, every statement on `tx`.
 */
async function upsertPin(args: {
  writer: AgentWriter;
  scope: SpaceScope;
  agentPackageId: string;
  integrationId: string;
  connectionIds: string[];
  userIdValue: string | null;
  allowAdditionalConnections: boolean;
  validateOpts: { allowOwnedBy?: string };
  executor?: DbOrTx;
}): Promise<PinWrite> {
  const { scope, agentPackageId, integrationId, connectionIds, userIdValue, executor = db } = args;
  const allow = args.allowAdditionalConnections;
  await assertAssistantWrite(args.writer, agentPackageId, executor);
  await assertAgentActiveHere(scope, agentPackageId, executor);

  const ids = sql`ARRAY[${sql.join(
    connectionIds.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;
  return executor.transaction(async (tx) => {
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
    const inForce =
      userIdValue === null
        ? await adminPinInForce(tx, scope.spaceId, agentPackageId, integrationId)
        : null;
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
            inForce,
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
        ? "an admin pin the enforced default in force here closes to additions"
        : "an admin pin closed to additions"
      : "the enforced default in force here";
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
 * Delete one pin row behind {@link lockIntegrationGovernance}: the admin pin for `userId: null`
 * ({@link removeOwnAdminPin}), else that member's ({@link removeNamingLayer}).
 */
export async function deletePin(
  writer: AgentWriter,
  scope: SpaceScope,
  agentPackageId: string,
  integrationId: string,
  userId: string | null,
  executor: DbOrTx = db,
): Promise<GovernanceChange<PinState>> {
  if (userId === null) {
    return executor.transaction(async (tx) => {
      await lockIntegrationGovernance(tx, scope.spaceId, integrationId);
      return removeOwnAdminPin(tx, writer, scope, agentPackageId, integrationId);
    });
  }
  const pin = { spaceId: scope.spaceId, agentPackageId, integrationId };
  const remove = async (tx: Tx) => {
    await assertAssistantWrite(writer, agentPackageId, tx);
    await lockIntegrationGovernance(tx, scope.spaceId, integrationId);
    const [row] = await tx
      .delete(integrationPins)
      .where(pinKey(scope, agentPackageId, integrationId, userId))
      .returning({
        connectionIds: integrationPins.connectionIds,
        allowAdditionalConnections: integrationPins.allowAdditionalConnections,
      });
    return { previous: row ?? null, memberPinsCleared: [] };
  };
  return removeNamingLayer(pinLayer(pin, userId), remove, executor);
}

/**
 * Delete the space's own admin pin of (agent, integration) on `tx`, behind the caller's governance
 * lock: the admin pin in force goes from it to the one in force after it, the organization's in a
 * team space where it pins the agent, else none ({@link applyAdminPinTransition}).
 */
export async function removeOwnAdminPin(
  tx: Tx,
  writer: AgentWriter,
  scope: SpaceScope,
  agentPackageId: string,
  integrationId: string,
): Promise<GovernanceChange<PinState>> {
  await assertAssistantWrite(writer, agentPackageId, tx);
  const [row] = await tx
    .delete(integrationPins)
    .where(pinKey(scope, agentPackageId, integrationId, null))
    .returning({
      connectionIds: integrationPins.connectionIds,
      allowAdditionalConnections: integrationPins.allowAdditionalConnections,
    });
  if (!row) return { previous: null, memberPinsCleared: [], disabledScheduleIds: [] };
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

/**
 * A pin names the agent a run will resolve this connection FOR, so the
 * question is ACTIVATION and not the presence of a row: a deactivated agent
 * runs nowhere. {@link isPackageActiveHere} is the ONE rule and carries the org
 * boundary in its own query — which is why the message now matches the check.
 */
async function assertAgentActiveHere(
  scope: SpaceScope,
  agentPackageId: string,
  executor: DbOrTx,
): Promise<void> {
  if (!(await isPackageActiveHere(scope, agentPackageId, executor))) {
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
  // Key-shared until commit: a concurrent delete waits, then finds the pin (`connection_pinned`).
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
    )
    .orderBy(c.id)
    .for("key share");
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
  writer: AgentWriter,
  scope: SpaceScope,
  input: UpsertMemberPinInput,
  executor?: DbOrTx,
): Promise<{ previous: string[] | null; pin: PinSummary }> {
  const { previous, pin } = await upsertPin({
    writer,
    executor,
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
  /** Agent-level, read once: what a candidate's scope verdict is judged by. */
  scopeRules: Awaited<ReturnType<typeof loadScopeRules>>;
  /** Shared integration-manifest memo, so N integrations cost N fetches, not N². */
  manifestCache: IntegrationManifestCache;
}): Promise<IntegrationAgentResolution> {
  const { scope, agentPackageId, integrationId, caller, orgRole, agentManifest, resolution } = args;
  const actor = caller.principal.actor;

  const agentEntry = parseManifestIntegrations(agentManifest).find((e) => e.id === integrationId);

  const manifestRes = await fetchIntegrationManifest(integrationId, args.manifestCache);
  const manifest = manifestRes.ok ? manifestRes.manifest : null;
  // Neither a set nor an error when the integration is served without a credential (`warning`
  // says so), else only when its manifest could not be fetched (buildRequirement returned null,
  // `includeInert` notwithstanding): both fields stay null rather than guessed.
  const err = resolution.errors.find((e) => e.integrationId === integrationId) ?? null;
  const warningItem = args.runWarnings.find((w) => w.integrationId === integrationId);
  const warning = warningItem ? translateResolutionError(warningItem) : null;

  // AFPS §7.2: binds no connection, so no candidate, pin or default applies — not even one left
  // over from an authenticated version. Only the agent's own `auth_key` can be in error, and only
  // the space switching it off can warn.
  if (manifest && isUnauthenticatedIntegration(manifest)) {
    return {
      source: null,
      level: null,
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

  const [candidatesRaw, adminPins, blocked, spaceDefault] = await Promise.all([
    listAccessibleConnections(scope, integrationId, caller, orgRole),
    listIntegrationPins(scope, integrationId),
    userConnectionsBlockedBy(scope.spaceId, integrationId, {
      space: caller.governs,
      organization: caller.liftsOrgBlock(),
    }),
    getSpaceDefault(scope, integrationId),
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
    ? rankByLeastPrivilege(
        {
          ...(requirement ?? { manifest, agentTools: [], agentScopes: [] }),
          blockedTools: args.scopeRules.blockedTools.get(integrationId) ?? [],
          refusesBroader:
            requirement !== null &&
            !isInert(requirement) &&
            args.scopeRules.refusesBroader.has(integrationId),
        },
        scoped,
      )
    : scoped.map((row) => ({ row, scopeFit: "unjudged" as const, ...UNJUDGED_CANDIDATE }));
  const candidates: IntegrationCandidate[] = ranked.map(
    ({ row, scopeFit, missingScopes, extraScopes, refusedBroader }) => ({
      ...row.c,
      missing_scopes: missingScopes,
      scope_fit: scopeFit,
      extra_scopes: extraScopes,
      refused_broader: refusedBroader,
      is_own:
        actor.type === "user"
          ? row.c.owner_user_id === actor.id
          : row.c.owner_end_user_id === actor.id,
    }),
  );

  // `[]` (bound to none, or switched off here) has no member to name a source.
  const resolved = resolution.resolved[integrationId] ?? null;

  const source = resolved?.[0]?.source ?? err?.source ?? null;
  return {
    source,
    level:
      source === "admin_pin"
        ? (adminPin?.level ?? null)
        : source === "org_default" || source === "org_default_enforced"
          ? (spaceDefault?.level ?? null)
          : null,
    error_code: err?.code ?? null,
    warning,
    // A set that failed its health check is still the set the layer binds.
    resolved_connection_ids: resolved
      ? resolved.map((r) => r.connectionId)
      : (err?.boundConnectionIds ?? []),
    resolved_missing_scopes: err?.missingScopes ?? [],
    admin_pinned_connection_ids: adminPinnedConnectionIds,
    member_pinned_connection_ids: memberPinnedConnectionIds,
    org_default_connection_ids: spaceDefault?.connection_ids ?? null,
    org_default_enforced: spaceDefault?.enforce ?? false,
    additional_connections_allowed: additionsOpen(
      adminPin?.allow_additional_connections ?? false,
      spaceDefault?.enforce ?? false,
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
   * has switched the agent off: the execution doors answer that with a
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
  const [runResolution, pickResolution, memberPins, scopeRules] = await Promise.all([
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
    loadScopeRules(
      scope,
      declared.map((e) => e.id),
    ),
  ]);
  const blockingIds = new Set(runResolution.errors.map((e) => e.integrationId));
  const judged = (resolution: ConnectionResolutionResult, id: string) =>
    id in resolution.resolved ||
    resolution.servedWithoutConnection.some((e) => e.integrationId === id) ||
    resolution.errors.some((e) => e.integrationId === id);
  // Judged with `includeInert` and by no run: an unloadable manifest is judged by neither.
  const inert = (id: string) => !judged(runResolution, id) && judged(pickResolution, id);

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
        scopeRules,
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
  // The launch's sandbox verdict, on the set the run cascade carries (`run-pipeline.ts`).
  if (await sandboxMissingFor(agentManifest, runResolution, manifestCache)) {
    const missing: ValidationFieldError & { code: ReadinessErrorCode } = {
      field: "sandbox",
      code: "sandbox_backend_missing",
      title: "Sandbox Backend Missing",
      message: SANDBOX_BACKEND_MISSING_DETAIL,
    };
    errors.push(missing);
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
