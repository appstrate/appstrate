// SPDX-License-Identifier: Apache-2.0

/**
 * Schedules a cascade layer names an integration's connection set for, and the disable that
 * removing the layer applies to the ones it leaves unnamed: an unattended run never falls back to
 * another account, however many connections its actor holds. Re-enabling goes through the schedule
 * write rule (`schedule-connections.ts`). Which fired versions resolve a set for the integration
 * is the resolver's answer, read on the removal's transaction along with every layer fact.
 * Every armed schedule write takes `lockIntegrationGovernance` for the integrations its judgment
 * relied on and re-checks
 * that governance (`assertScheduleGovernanceUnchanged`), and every removal takes it first: a write
 * either commits before the removal's read (found there), or re-checks
 * after it (refused).
 *
 * Removing an imposed FLOOR (an admin pin, an enforced org default, or the enforcement itself) also
 * disables the schedules whose selection strictly narrows it ({@link withinFloor}): under the floor
 * it meant "no addition", ungoverned it would bind fewer connections, or none. Those are read
 * inside the removal's transaction, behind `lockIntegrationGovernance`: a key in
 * `connection_overrides` is a selection, no resolver needed, and a write storing one re-checks
 * behind the same lock.
 */

import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  not,
  notExists,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  integrationOrgDefaults,
  integrationPins,
  orgIntegrationDefaults,
  orgIntegrationPins,
  schedules,
  type ScheduleDisabledReason,
} from "@appstrate/db/schema";
import type { DbOrTx, Tx } from "../lib/db-helpers.ts";
import { inIds } from "../lib/sql-lists.ts";
import { ApiError } from "../lib/errors.ts";
import type { LoadedPackage } from "../types/index.ts";
import { resolveAgentRunManifest } from "./agent-version-resolver.ts";
import { integrationsResolvedForRun } from "./integration-connection-resolver.ts";
import { getPackage } from "./package-catalog.ts";
import { seedPinnedIntegrationManifests } from "./run-pipeline.ts";
import { disableSchedules } from "./schedules-naming-connection.ts";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import { fetchIntegrationManifest } from "./integration-service.ts";
import { noOwnAdminPin, orgPinCovers } from "./admin-pins-in-force.ts";
import { enforcedDefaultInForce, orgDefaultCovers } from "./defaults-in-force.ts";

/** A layer naming `integrationId`'s set in a space: its org default, or a pin on one agent. */
export type NamingLayer = { spaceId: string; integrationId: string } & (
  | { kind: "org_default" }
  | { kind: "admin_pin"; agentPackageId: string }
  | { kind: "member_pin"; agentPackageId: string; userId: string }
);

/** A pin as a layer: the admin's for `userId: null`, else that member's. */
export function pinLayer(
  pin: { spaceId: string; agentPackageId: string; integrationId: string },
  userId: string | null,
): NamingLayer {
  const { spaceId, agentPackageId, integrationId } = pin;
  return userId === null
    ? { kind: "admin_pin", spaceId, integrationId, agentPackageId }
    : { kind: "member_pin", spaceId, integrationId, agentPackageId, userId };
}

type ScheduleRow = typeof schedules.$inferSelect;

/** `layer`'s own row among the pins, `undefined` for an org default; `orgDefaultOf` mirrors it. */
function pinOf(layer: NamingLayer): SQL | undefined {
  if (layer.kind === "org_default") return undefined;
  return and(
    eq(integrationPins.spaceId, layer.spaceId),
    eq(integrationPins.packageId, layer.agentPackageId),
    eq(integrationPins.integrationId, layer.integrationId),
    layer.kind === "admin_pin"
      ? isNull(integrationPins.userId)
      : eq(integrationPins.userId, layer.userId),
  );
}

function orgDefaultOf(layer: NamingLayer): SQL | undefined {
  if (layer.kind !== "org_default") return undefined;
  return and(
    eq(integrationOrgDefaults.spaceId, layer.spaceId),
    eq(integrationOrgDefaults.integrationId, layer.integrationId),
  );
}

/** `connection_overrides` holds a key for `integrationId`: a key names its set, `[]` included. */
function hasOverrideKey(integrationId: string | SQLWrapper): SQL {
  return sql`coalesce(${schedules.connectionOverrides} ? ${integrationId}, false)`;
}

function noOverrideKey(integrationId: string | SQLWrapper): SQL {
  return sql`NOT ${hasOverrideKey(integrationId)}`;
}

/** No layer but `layer` names the enabled schedule's set: what a preview of its removal reads. */
function leftUnnamedBesides(layer: NamingLayer): SQL {
  const besides = (own: SQL | undefined) => (own ? sql`(${own}) IS NOT TRUE` : undefined);
  return namedByNoLayer(layer.integrationId, besides(pinOf(layer)), besides(orgDefaultOf(layer)));
}

/** No org pin of the schedule's agent for `integrationId` covers its space (a team space). */
function noOrgPinCovering(integrationId: string | SQLWrapper): SQL {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(orgIntegrationPins)
      .where(
        and(
          eq(orgIntegrationPins.packageId, schedules.packageId),
          sql`${orgIntegrationPins.integrationId} = ${integrationId}`,
          orgPinCovers(schedules.spaceId),
        ),
      ),
  );
}

/** No org default for `integrationId` covers the schedule's space (a team space). */
function noOrgDefaultCovering(integrationId: string | SQLWrapper): SQL {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(orgIntegrationDefaults)
      .where(
        and(
          sql`${orgIntegrationDefaults.integrationId} = ${integrationId}`,
          orgDefaultCovers(schedules.spaceId),
        ),
      ),
  );
}

/**
 * The enabled schedule names no set for `integrationId` (a value, or a column of an outer query):
 * no key of its own, no pin of its agent (the admin's or its member's, the organization's in a team
 * space), no default (the organization's in a team space); a pin or default matching `besidesPin` /
 * `besidesOrgDefault` aside.
 */
function namedByNoLayer(
  integrationId: string | SQLWrapper,
  besidesPin?: SQL,
  besidesOrgDefault?: SQL,
): SQL {
  return and(
    eq(schedules.enabled, true),
    noOverrideKey(integrationId),
    notExists(
      db
        .select({ one: sql`1` })
        .from(integrationPins)
        .where(
          and(
            eq(integrationPins.spaceId, schedules.spaceId),
            eq(integrationPins.packageId, schedules.packageId),
            sql`${integrationPins.integrationId} = ${integrationId}`,
            or(isNull(integrationPins.userId), eq(integrationPins.userId, schedules.userId)),
            besidesPin,
          ),
        ),
    ),
    noOrgPinCovering(integrationId),
    notExists(
      db
        .select({ one: sql`1` })
        .from(integrationOrgDefaults)
        .where(
          and(
            eq(integrationOrgDefaults.spaceId, schedules.spaceId),
            sql`${integrationOrgDefaults.integrationId} = ${integrationId}`,
            besidesOrgDefault,
          ),
        ),
    ),
    noOrgDefaultCovering(integrationId),
  )!;
}

/**
 * `layers` as the row source `ly(n, space_id, package_id, user_id, integration_id)`, `n` its index
 * in `layers`: one bind parameter.
 */
function layerRows(layers: readonly NamingLayer[]): SQL {
  const rows = layers.map((layer, n) => ({
    n,
    space_id: layer.spaceId,
    package_id: layer.kind === "org_default" ? null : layer.agentPackageId,
    user_id: layer.kind === "member_pin" ? layer.userId : null,
    integration_id: layer.integrationId,
  }));
  return sql`jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
    AS ly(n int, space_id text, package_id text, user_id text, integration_id text)`;
}

/** The schedule is in the `ly` row's scope: its space, and its agent (and member) for a pin. */
function inLyScope(): SQL {
  return sql`ly.space_id = ${schedules.spaceId}
    AND (ly.package_id IS NULL OR ly.package_id = ${schedules.packageId})
    AND (ly.user_id IS NULL OR ly.user_id = ${schedules.userId})`;
}

/** The schedule is in the scope of a layer of `layers` ({@link inLyScope}): one bind parameter. */
function inSomeLayerScope(layers: readonly NamingLayer[]): SQL {
  return sql`EXISTS (SELECT 1 FROM ${layerRows(layers)} WHERE ${inLyScope()})`;
}

/**
 * The definition `schedule` fires, as its catalog manifest, or `null` when no version is selected
 * (none published, none matching): that fire fails on its own. The archive is never read — this
 * runs inside a removal holding the governance lock, and what it asks is declared by the manifest.
 * So a selected version whose archive is unreadable is judged by its manifest, and may be disabled
 * as unnamed: harmless, its fire fails anyway.
 */
async function firedDefinition(
  schedule: ScheduleRow,
  executor: DbOrTx,
): Promise<Omit<LoadedPackage, "prompt"> | null> {
  const draft = await getPackage(schedule.packageId, schedule.orgId, { executor });
  if (!draft) return null;
  try {
    return (await resolveAgentRunManifest(draft, schedule.versionOverride ?? undefined, executor))
      .agent;
  } catch (err) {
    if (err instanceof ApiError) return null;
    throw err;
  }
}

/** The integrations `schedule`'s fire resolves a set for, under its `dependency_overrides`. */
async function integrationsFired(schedule: ScheduleRow, executor: DbOrTx): Promise<string[]> {
  const agent = await firedDefinition(schedule, executor);
  if (!agent) return [];
  const { orgId, dependencyOverrides } = schedule;
  const manifestCache = await seedPinnedIntegrationManifests({
    agent,
    orgId,
    dependencyOverrides,
    executor,
  });
  // Soft/unresolved dependencies fall back to their draft: seed those on the same transaction too.
  for (const entry of parseManifestIntegrations(agent.manifest)) {
    await fetchIntegrationManifest(entry.id, manifestCache, executor);
  }
  return integrationsResolvedForRun(agent.manifest as Record<string, unknown>, manifestCache);
}

/**
 * The schedules of `layer`'s scope, enabled or not, whose fire resolves a set for its integration
 * ({@link integrationsFired}). It asks no layer fact: the layer may hold no row.
 */
export async function schedulesLayerMayName(
  layer: NamingLayer,
  executor: DbOrTx = db,
): Promise<string[]> {
  return (await schedulesLayersMayName([layer], executor))[0]!;
}

/** The schedule row is in `layer`'s scope: {@link inLyScope} on a read row. */
function rowInLayerScope(schedule: ScheduleRow, layer: NamingLayer): boolean {
  if (schedule.spaceId !== layer.spaceId) return false;
  if (layer.kind === "org_default") return true;
  if (schedule.packageId !== layer.agentPackageId) return false;
  return layer.kind === "admin_pin" || schedule.userId === layer.userId;
}

/**
 * {@link schedulesLayerMayName} for each of `layers`, in order: the candidates in one statement of
 * one bind parameter, each distinct fire resolved once across them.
 */
export async function schedulesLayersMayName(
  layers: readonly NamingLayer[],
  executor: DbOrTx = db,
): Promise<string[][]> {
  if (layers.length === 0) return [];
  const candidates = await executor.select().from(schedules).where(inSomeLayerScope(layers));
  const fireKey = (schedule: ScheduleRow) =>
    JSON.stringify([schedule.packageId, schedule.versionOverride, schedule.dependencyOverrides]);
  const fired = new Map<string, string[]>();
  for (const schedule of candidates) {
    const fire = fireKey(schedule);
    if (!fired.has(fire)) fired.set(fire, await integrationsFired(schedule, executor));
  }
  return layers.map((layer) =>
    candidates
      .filter(
        (s) => rowInLayerScope(s, layer) && fired.get(fireKey(s))!.includes(layer.integrationId),
      )
      .map((s) => s.id),
  );
}

/** The schedules removing `layer` would disable, read while it stands. */
export async function schedulesLeftUnnamedWithout(layer: NamingLayer): Promise<string[]> {
  // In the layer's scope already (`schedulesLayerMayName`).
  const mayName = await schedulesLayerMayName(layer);
  if (mayName.length === 0) return [];
  const rows = await db
    .select({ id: schedules.id })
    .from(schedules)
    .where(and(inArray(schedules.id, mayName), leftUnnamedBesides(layer)));
  return rows.map((row) => row.id);
}

/**
 * Disable, with `reason`, those of each layer's `scheduleIds` ({@link schedulesLayersMayName})
 * that the layer, gone from `tx`, leaves unnamed: two statements, one bind each. Returns them,
 * whose jobs the caller removes once committed.
 */
export async function disableSchedulesLeftUnnamedByLayers(
  tx: Tx,
  judged: readonly { layer: NamingLayer; scheduleIds: readonly string[] }[],
  reason: ScheduleDisabledReason,
): Promise<string[]> {
  // Each judged id with its layer's integration, in its scope (`schedulesLayersMayName`).
  const judgedRows = judged.flatMap(({ layer, scheduleIds }) =>
    scheduleIds.map((id) => ({ id, integration_id: layer.integrationId })),
  );
  if (judgedRows.length === 0) return [];
  // Locked, then read by a second statement: under READ COMMITTED only a statement that starts
  // once the locks are granted sees the commit of a concurrent removal it waited on.
  await tx
    .select({ id: schedules.id })
    .from(schedules)
    .where(inIds(schedules.id, [...new Set(judgedRows.map((row) => row.id))]))
    .orderBy(asc(schedules.id))
    .for("update");
  const rows = await tx
    .select({ id: schedules.id })
    .from(schedules)
    .innerJoin(
      sql`jsonb_to_recordset(${JSON.stringify(judgedRows)}::jsonb) AS jl(id text, integration_id text)`,
      sql`jl.id = ${schedules.id}`,
    )
    .where(namedByNoLayer(sql`jl.integration_id`));
  const ids = [...new Set(rows.map((row) => row.id))];
  await disableSchedules(tx, ids, reason);
  return ids;
}

/**
 * `selection` strictly narrows `floor`: only floor ids, fewer than the floor holds (`[]` under a
 * non-empty floor included). An equal set, in any order, binds the same governed or not, so it is
 * not within; nothing is within an empty floor. Uuids are lowercased and deduplicated, as Postgres
 * compares them.
 */
export function withinFloor(selection: readonly string[], floor: readonly string[]): boolean {
  const imposed = new Set(floor.map((id) => id.toLowerCase()));
  const chosen = new Set(selection.map((id) => id.toLowerCase()));
  return chosen.size < imposed.size && [...chosen].every((id) => imposed.has(id));
}

/** No admin pin in force on the schedule's agent and no enforced default in force governs `integrationId`. */
function leftUngoverned(integrationId: string | SQLWrapper): SQL {
  return and(
    noOwnAdminPin(schedules.spaceId, schedules.packageId, integrationId),
    noOrgPinCovering(integrationId),
    not(enforcedDefaultInForce(schedules.spaceId, integrationId)),
  )!;
}

/**
 * Disable, with `connection_set_unnamed`, the enabled schedules of each removed layer's scope left
 * ungoverned in `tx` whose `connection_overrides` set for its integration strictly narrows the
 * layer's removed `floor`: two statements, one bind each. Read here, on `tx`, behind the caller's
 * `lockIntegrationGovernance`, never from a read made before the transaction: a schedule written in
 * between would keep a selection whose meaning the removal changed. Returns them, whose jobs the
 * caller removes once committed.
 */
export async function disableSchedulesSelectingWithin(
  tx: Tx,
  removed: readonly { layer: NamingLayer; floor: readonly string[] }[],
): Promise<string[]> {
  const judged = removed.filter(({ floor }) => floor.length > 0);
  if (judged.length === 0) return [];
  const ly = layerRows(judged.map(({ layer }) => layer));
  const selecting = and(inLyScope(), hasOverrideKey(sql`ly.integration_id`));
  // Locked, then read by a second statement: see disableSchedulesLeftUnnamedByLayers.
  await tx
    .select({ id: schedules.id })
    .from(schedules)
    .where(sql`EXISTS (SELECT 1 FROM ${ly} WHERE ${selecting})`)
    .orderBy(asc(schedules.id))
    .for("update");
  const rows = await tx
    .select({
      id: schedules.id,
      connectionOverrides: schedules.connectionOverrides,
      n: sql<number>`ly.n`.mapWith(Number),
    })
    .from(schedules)
    .innerJoin(ly, selecting!)
    .where(and(eq(schedules.enabled, true), leftUngoverned(sql`ly.integration_id`)));
  const ids = [
    ...new Set(
      rows
        .filter((row) => {
          const { layer, floor } = judged[row.n]!;
          const selection = row.connectionOverrides?.[layer.integrationId];
          return selection !== undefined && withinFloor(selection, floor);
        })
        .map((row) => row.id),
    ),
  ];
  await disableSchedules(tx, ids, "connection_set_unnamed");
  return ids;
}

/**
 * Remove `layer` with `remove` (`previous: null` when there was no row); when there was one, disable
 * the schedules that leaves unnamed, and those selecting within the floor it imposed, if any.
 * The caller takes the governance lock first. Resolution and disabling share its transaction:
 * a failure rolls back the removal, and a recreated layer cannot race a post-commit cleanup.
 */
export async function removeNamingLayer<
  R extends { previous: unknown; removedFloor?: readonly string[] | null },
>(
  layer: NamingLayer,
  remove: (tx: Tx) => Promise<R>,
): Promise<R & { disabledScheduleIds: string[] }> {
  return db.transaction(async (tx) => {
    const removed = await remove(tx);
    if (removed.previous === null) return { ...removed, disabledScheduleIds: [] };
    const disabledScheduleIds = await disableSchedulesOfRemovedLayers(tx, [
      { layer, removedFloor: removed.removedFloor },
    ]);
    return { ...removed, disabledScheduleIds };
  });
}

/**
 * The disable of {@link removeNamingLayer} for layers already gone from `tx`: the schedules each
 * leaves unnamed, and those selecting within the floor it imposed, if any. Returns them, whose jobs
 * the caller removes once committed.
 */
export async function disableSchedulesOfRemovedLayers(
  tx: Tx,
  removed: readonly { layer: NamingLayer; removedFloor?: readonly string[] | null }[],
): Promise<string[]> {
  const mayName = await schedulesLayersMayName(
    removed.map(({ layer }) => layer),
    tx,
  );
  const unnamed = await disableSchedulesLeftUnnamedByLayers(
    tx,
    removed.map(({ layer }, i) => ({ layer, scheduleIds: mayName[i]! })),
    "connection_set_unnamed",
  );
  const selectingWithin = await disableSchedulesSelectingWithin(
    tx,
    removed.flatMap(({ layer, removedFloor }) =>
      removedFloor ? [{ layer, floor: removedFloor }] : [],
    ),
  );
  return [...unnamed, ...selectingWithin];
}
