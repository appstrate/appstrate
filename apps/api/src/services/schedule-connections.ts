// SPDX-License-Identifier: Apache-2.0

/**
 * Connection rules a schedule write must pass: whose connections it may bind, that its fire
 * is left with no connection choice to make, and that the governance it was judged under still
 * stands when it commits.
 */

import { and, eq, inArray, isNull, or, type Column } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  integrationConnections,
  integrationOrgDefaults,
  integrationPins,
} from "@appstrate/db/schema";
import type { ConnectionOverrides, ConnectionResolutionError } from "@appstrate/core/integration";
import { collectAgentReadiness } from "./agent-readiness.ts";
import {
  launchOverrideLayer,
  missingIntegrationConnection,
  resolveConnectionsForRun,
  sandboxMissingFor,
  toLaunchOverrides,
  translateResolutionError,
  unavailableMemberError,
} from "./integration-connection-resolver.ts";
import { seedPinnedIntegrationManifests } from "./run-pipeline.ts";
import { sharedInSpace } from "./connection-reach.ts";
import { conflict, internalError, type ResolutionFieldError } from "../lib/errors.ts";
import type { DbOrTx, Tx } from "../lib/db-helpers.ts";
import { lockIntegrationGovernance } from "./integration-pins-service.ts";
import type { LoadedPackage } from "../types/index.ts";
import type { Actor } from "../lib/actor.ts";
import { assertSandboxBackend } from "./orchestrator/sandbox-backends.ts";

/**
 * The verdicts about the schedule's own connection choice: an open choice, an unreachable pick, an
 * addition to an imposed set that allows none, and — when the schedule's OWN set decided it — a
 * pick on an auth serving no selected tool, no pick at all for a required integration, or
 * additions taking the imposed set past the cap. A fire meeting one disables the schedule; the
 * write refuses them for a schedule run as its own writer, while a write for another member
 * accepts an open `must_choose_connection` (see {@link assertScheduleConnectionsChosen}). It reads
 * the resolver's error (the write) and the 409 item translated from it (the fire) alike.
 */
export function isScheduleOwned(e: Pick<ResolutionFieldError, "code" | "source">): boolean {
  switch (e.code) {
    case "must_choose_connection":
    case "override_connection_unavailable":
    case "override_outranked":
      return true;
    case "auth_serves_no_selected_tool":
    case "required_integration_unbound":
    case "connection_set_too_large":
      return e.source === "schedule_override";
    default:
      return false;
  }
}

/**
 * Who a schedule write acts for: the caller itself; another MEMBER, whose private connections the
 * caller must neither see nor bind; or an END USER, whose connections its caller picks.
 */
type ScheduleWriteFor = "self" | "member" | "end_user";

function scheduleWriteFor(caller: Actor, actor: Actor): ScheduleWriteFor {
  if (actor.type === "end_user") {
    return caller.type === "end_user" && caller.id === actor.id ? "self" : "end_user";
  }
  return caller.type === "user" && caller.id === actor.id ? "self" : "member";
}

/**
 * On every schedule write, a caller writing for another member binds only connections shared in
 * the space: 409 `override_connection_unavailable` otherwise, one refusal whatever the id, so it
 * cannot probe for private rows. A set this write changes neither the actor nor the ids of was
 * judged by the write that stored it and is exempt.
 */
export async function assertScheduleOverridesReachable(params: {
  spaceId: string;
  /** The schedule's actor after this write. */
  actor: Actor;
  caller: Actor;
  /** The overrides the row holds after this write. */
  connectionOverrides: ConnectionOverrides | null;
  /** The overrides on the row before it, `null` when the actor changes (or on create). */
  storedOverrides: ConnectionOverrides | null;
}): Promise<void> {
  if (scheduleWriteFor(params.caller, params.actor) !== "member") return;
  const named = Object.entries(params.connectionOverrides ?? {}).flatMap(([integrationId, ids]) =>
    sameSet(ids, params.storedOverrides?.[integrationId])
      ? []
      : ids.map((id): [string, string] => [integrationId, id]),
  );
  const shared = await sharedConnections(
    params.spaceId,
    named.map(([, id]) => id),
  );
  const refused = named.filter(([integrationId, id]) => shared.get(id) !== integrationId);
  if (refused.length === 0) return;
  const layer = launchOverrideLayer("schedule_override");
  throw missingIntegrationConnection(
    refused.map(([integrationId, id]) =>
      translateResolutionError(unavailableMemberError(integrationId, layer, id)),
    ),
  );
}

/** Connections among `ids` shared into `spaceId`: id → integration id. */
async function sharedConnections(spaceId: string, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: integrationConnections.id, integrationId: integrationConnections.integrationId })
    .from(integrationConnections)
    .where(and(inArray(integrationConnections.id, ids), sharedInSpace(spaceId)));
  return new Map(rows.map((r) => [r.id, r.integrationId]));
}

export function sameSet(a: readonly string[], b: readonly string[] | undefined): boolean {
  return b !== undefined && a.length === b.length && a.every((id) => b.includes(id));
}

/** Whether two maps hold the same keys with `eq` values; `null` and `{}` are both empty. */
export function sameRecord<T>(
  a: Readonly<Record<string, T>> | null,
  b: Readonly<Record<string, T>> | null,
  eq: (x: T, y: T) => boolean,
): boolean {
  const ids = Object.keys(a ?? {});
  return (
    ids.length === Object.keys(b ?? {}).length &&
    ids.every((id) => b !== null && id in b && eq(a![id]!, b[id]!))
  );
}

/**
 * The set an armed schedule stores once its fallback is named: for each integration no pick of
 * the set covers, the connection the actor's fallback binds (their one own connection serving
 * the selection, `fallback_auto`), whatever its health. The write's judgment takes no fallback
 * ({@link assertScheduleConnectionsChosen}), so the write names it — on the server, from the
 * actor's real reach, rather than every client re-deriving it from its cache.
 *
 * Only for a caller writing for itself: for another member the fallback is the actor's private
 * choice, and that write keeps its own rule. Returns `connectionOverrides` itself when nothing is
 * added, so the caller can tell a write that names nothing new.
 */
export async function withScheduleFallback(params: {
  /** The agent at the version the schedule fires (`version_override` resolved). */
  agent: LoadedPackage;
  orgId: string;
  spaceId: string;
  actor: Actor;
  caller: Actor;
  connectionOverrides: ConnectionOverrides | null;
  dependencyOverrides: Record<string, string> | null;
}): Promise<ConnectionOverrides | null> {
  if (scheduleWriteFor(params.caller, params.actor) !== "self") return params.connectionOverrides;
  const manifestCache = await seedPinnedIntegrationManifests(params);
  const launchOverrides = toLaunchOverrides(params.connectionOverrides, "schedule_override");
  const { resolved } = await resolveConnectionsForRun({
    agentManifest: params.agent.manifest as unknown as Record<string, unknown>,
    packageId: params.agent.id,
    actor: params.actor,
    scope: { orgId: params.orgId, spaceId: params.spaceId },
    ...(launchOverrides ? { launchOverrides } : {}),
    noFallback: false,
    manifestCache,
  });
  const named = Object.entries(resolved).filter(
    ([integrationId, bound]) =>
      params.connectionOverrides?.[integrationId] === undefined &&
      bound.length > 0 &&
      bound.every((entry) => entry.source === "fallback_auto"),
  );
  if (named.length === 0) return params.connectionOverrides;
  return {
    ...params.connectionOverrides,
    ...Object.fromEntries(
      named.map(([integrationId, bound]) => [integrationId, bound.map((e) => e.connectionId)]),
    ),
  };
}

/**
 * Refuse arming a schedule whose fire would fail on its own connection choice: an unattended run
 * cannot ask, so the choice is made at write time. The fallback is one too (`noFallback`: a second
 * connection opens it). The fire's readiness, keeping only {@link isScheduleOwned} verdicts (the
 * rest stay failed runs at the tick); non-throwing, so no `onRunConnectionMissing` fires for a run
 * nobody launched. Worded for whoever writes ({@link scheduleWriteFor}).
 *
 * For another member's schedule the write does not depend on what the actor holds, so it does not
 * tell it: an open choice is never refused to the writer and their warnings are `null`; the choice
 * stays the actor's. The first fire does tell it, to whoever reads the schedule and its runs: over
 * several own connections and no pin it records a failed run and disables the schedule
 * (`disabled_reason: connection_choice_invalid`).
 */
export async function assertScheduleConnectionsChosen(params: {
  /** The agent at the version the schedule fires (`version_override` resolved). */
  agent: LoadedPackage;
  orgId: string;
  spaceId: string;
  /** The schedule's actor — whose reach the fire resolves with. */
  actor: Actor;
  /** Who writes the schedule. */
  caller: Actor;
  /** The overrides this write stores — already judged by {@link assertScheduleOverridesReachable}. */
  connectionOverrides: ConnectionOverrides | null;
  dependencyOverrides: Record<string, string> | null;
}): Promise<ResolutionFieldError[] | null> {
  const writeFor = scheduleWriteFor(params.caller, params.actor);
  const manifestCache = await seedPinnedIntegrationManifests(params);
  const { resolutionErrors, resolved, warnings } = await collectAgentReadiness({
    agent: params.agent,
    orgId: params.orgId,
    spaceId: params.spaceId,
    actor: params.actor,
    launchOverrides: toLaunchOverrides(params.connectionOverrides, "schedule_override"),
    noFallback: true,
    manifestCache,
  });
  const unchosen = resolutionErrors.filter(
    (e) => isScheduleOwned(e) && !(writeFor === "member" && e.code === "must_choose_connection"),
  );
  if (unchosen.length === 0) {
    if (writeFor === "member") return null;
    // The fire's sandbox verdict (`run-pipeline.ts`), on the set this actor's connections carry.
    // Another member's schedule is not judged on what its actor holds: its fire tells it.
    const agentManifest = params.agent.manifest as unknown as Record<string, unknown>;
    if (
      await sandboxMissingFor(agentManifest, { resolved, errors: resolutionErrors }, manifestCache)
    ) {
      assertSandboxBackend();
    }
    return warnings;
  }
  switch (writeFor) {
    case "self":
      throw missingIntegrationConnection(unchosen.map(translateResolutionError));
    case "member":
      throw missingIntegrationConnection(await withUnsharedRowsMasked(unchosen, params.spaceId));
    case "end_user":
      throw missingIntegrationConnection(
        unchosen.map((e) =>
          translateResolutionError(
            e.code === "must_choose_connection"
              ? {
                  ...e,
                  message: `Integration '${e.integrationId}' needs a connection choice for the schedule's end-user actor — name one of the candidates in connection_overrides.`,
                }
              : e,
          ),
        ),
      );
  }
}

/**
 * The refusal as a caller acting for another member may read it: an item about an unshared
 * connection names no label or account — only its id, which the schedule's own set already holds.
 */
async function withUnsharedRowsMasked(
  errors: ConnectionResolutionError[],
  spaceId: string,
): Promise<ResolutionFieldError[]> {
  const shared = await sharedConnections(
    spaceId,
    errors.flatMap((e) => (e.connectionId ? [e.connectionId] : [])),
  );
  return errors.map((e) =>
    translateResolutionError(
      !e.connectionId || shared.has(e.connectionId)
        ? e
        : {
            ...e,
            message: `A connection in the schedule's set for ${e.integrationId} cannot serve this run (${e.code}) — only the schedule's actor can see it; remove it from the set or ask them.`,
          },
    ),
  );
}

/**
 * What governed each integration's connection set for an agent and a schedule actor in a space when
 * a schedule write was judged: per integration, its admin pin (ids, additions allowed), the space's
 * default (ids, enforced) and the actor's member pin (ids; a user actor only, end users pin
 * nothing), as one comparable value. An integration with none has no entry.
 */
export type ScheduleGovernance = {
  readonly actorUserId: string | null;
  readonly layers: ReadonlyMap<string, string>;
};

async function governanceOf(
  executor: DbOrTx,
  spaceId: string,
  agentPackageId: string,
  actorUserId: string | null,
  integrationIds?: readonly string[],
): Promise<Map<string, string>> {
  const only = (column: Column) =>
    integrationIds ? inArray(column, [...integrationIds]) : undefined;
  const pins = await executor
    .select({
      integrationId: integrationPins.integrationId,
      userId: integrationPins.userId,
      connectionIds: integrationPins.connectionIds,
      flag: integrationPins.allowAdditionalConnections,
    })
    .from(integrationPins)
    .where(
      and(
        eq(integrationPins.spaceId, spaceId),
        eq(integrationPins.packageId, agentPackageId),
        actorUserId === null
          ? isNull(integrationPins.userId)
          : or(isNull(integrationPins.userId), eq(integrationPins.userId, actorUserId)),
        only(integrationPins.integrationId),
      ),
    );
  const defaults = await executor
    .select({
      integrationId: integrationOrgDefaults.integrationId,
      connectionIds: integrationOrgDefaults.connectionIds,
      flag: integrationOrgDefaults.enforce,
    })
    .from(integrationOrgDefaults)
    .where(
      and(eq(integrationOrgDefaults.spaceId, spaceId), only(integrationOrgDefaults.integrationId)),
    );
  const layer = (row: { connectionIds: string[]; flag: boolean } | undefined) =>
    row ? [row.connectionIds.map((id) => id.toLowerCase()).sort(), row.flag] : null;
  const pinOf = (integrationId: string, member: boolean) =>
    pins.find((row) => row.integrationId === integrationId && (row.userId !== null) === member);
  const governed = new Set([...pins, ...defaults].map((row) => row.integrationId));
  return new Map(
    [...governed].map((integrationId) => [
      integrationId,
      JSON.stringify([
        layer(pinOf(integrationId, false)),
        layer(defaults.find((row) => row.integrationId === integrationId)),
        layer(pinOf(integrationId, true)),
      ]),
    ]),
  );
}

/**
 * The governance a schedule write of `agentPackageId` for the actor `actorUserId` (`null` for an
 * end user) is judged under, read BEFORE the judgment (`withScheduleFallback`,
 * `assertScheduleConnectionsChosen`). The write hands it to `createSchedule` / `updateSchedule`,
 * which re-check it on commit when it leaves the schedule armed
 * ({@link assertScheduleGovernanceUnchanged}).
 */
export async function readScheduleGovernance(
  spaceId: string,
  agentPackageId: string,
  actorUserId: string | null,
): Promise<ScheduleGovernance> {
  return { actorUserId, layers: await governanceOf(db, spaceId, agentPackageId, actorUserId) };
}

/**
 * In the transaction of a write leaving a schedule armed: take {@link lockIntegrationGovernance} for
 * each integration `judged` holds a layer for or `connectionOverrides` (the set stored after the
 * write) selects (sorted, one order for every writer), re-read their governance on `tx`, and refuse
 * with 409 `schedule_governance_changed` when it differs from `judged`. A removal of a layer takes
 * the same lock: the schedules narrowing a floor are read behind it
 * (`disableSchedulesSelectingWithin`), and those it may leave unnamed are resolved and disabled
 * in its transaction (`removeNamingLayer`). So the write commits first and the removal sees it, or the
 * removal does and the write is refused. An optimistic re-check, not a lock held across the
 * judgment, which reads on `db` (PGlite's one connection would deadlock).
 */
export async function assertScheduleGovernanceUnchanged(
  tx: Tx,
  spaceId: string,
  agentPackageId: string,
  /** The schedule's actor after the write. */
  actor: Actor,
  judged: ScheduleGovernance | undefined,
  connectionOverrides: ConnectionOverrides | null,
): Promise<void> {
  const actorUserId = actor.type === "user" ? actor.id : null;
  // Every armed write passes what it judged it under, for its own actor: else a check skipped.
  if (!judged || judged.actorUserId !== actorUserId) throw internalError();
  const integrationIds = [
    ...new Set([...judged.layers.keys(), ...Object.keys(connectionOverrides ?? {})]),
  ].sort();
  if (integrationIds.length === 0) return;
  for (const integrationId of integrationIds) {
    await lockIntegrationGovernance(tx, spaceId, integrationId);
  }
  const current = await governanceOf(tx, spaceId, agentPackageId, actorUserId, integrationIds);
  const changed = integrationIds.filter((id) => judged.layers.get(id) !== current.get(id));
  if (changed.length === 0) return;
  throw conflict(
    "schedule_governance_changed",
    `The connections imposed on ${changed.map((id) => `'${id}'`).join(", ")} changed while the schedule was saved. Reload it and retry.`,
  );
}
