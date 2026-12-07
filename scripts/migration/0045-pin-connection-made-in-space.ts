#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0045 — the connection a member made in a space pinned for the agents binding it there by default:
 *
 *   set -a && . ./.env && set +a && \
 *     bun scripts/migration/0045-pin-connection-made-in-space.ts [--apply]
 *
 * With no pin, default or override, a run binds the actor's ONE own connection and answers
 * `must_choose_connection` on several. `0041` and `0043` widen user-owned rows to org scope, so a
 * member who connected one integration from two spaces owns two in every space.
 *
 * Rule and schedule listing: scripts/migration/README.md, Detail (script `0045`).
 *
 * Run after `0041 --apply` and `0043 --apply`, in the same window, the app stopped until this has
 * run (a schedule fire answering `must_choose_connection` before its pins exist disables the
 * schedule), `pg_dump` first; it refuses to run while `0041` or `0043` has work left.
 * Targets `DATABASE_URL` or `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 * One transaction per organization; dry run by default (each rolled back), `--apply` commits
 * each. With `--apply`, the pins left to write must be 0, else it exits 1. Idempotent: a second run finds nothing to pin.
 *
 * Raw SQL on the schema of drizzle `0125` (beta.74's last entry).
 */

import { parseArgs } from "node:util";
import { sql, type SQL } from "drizzle-orm";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import { getErrorMessage } from "@appstrate/core/errors";
import { TO_WIDEN, type Tx } from "./0041-widen-connections-to-org-scope.ts";
import { SPACE_AUTO } from "./0043-promote-auto-clients-to-org.ts";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

class DryRunRollback extends Error {}

const THROUGH_PIN = "binds through the pin";
const NO_PIN = "no pin: name the set";

/** The connection a default binding leaves in `runs.resolved_connections`. */
const FALLBACK_AUTO = "fallback_auto";

interface Pin {
  spaceId: string;
  userId: string;
  agentId: string;
  integrationId: string;
  connectionId: string;
}

/** An enabled schedule naming no set where its member owns several: what its fire binds through. */
interface UnnamedSchedule {
  scheduleId: string;
  spaceId: string;
  userId: string;
  agentId: string;
  integrationId: string;
  verdict: typeof THROUGH_PIN | typeof NO_PIN;
}

interface Plan {
  pins: Pin[];
  schedules: UnnamedSchedule[];
}

/** What a read needs: the platform's database or one of its transactions. */
type Executor = Pick<Tx, "execute">;

/** The jsonb of a raw read: an object, or its text under a driver that does not parse it. */
const jsonOf = <T>(value: unknown): T | null =>
  typeof value === "string" ? (JSON.parse(value) as T) : (value as T | null);

/** `ms` of a timestamp column, as JavaScript's `Date#getTime` reads it. */
const epochMs = (column: string): SQL =>
  sql.raw(`floor(extract(epoch FROM ${column}) * 1000)::bigint::text`);

/** The rows that may serve space `spaceId`, whoever owns them: its org's, scoped to it or to the org. */
const connectionInSpace = (spaceId: string): SQL => sql`(
  integration_connections.org_id = (SELECT org_id FROM spaces WHERE id = ${spaceId})
  AND (integration_connections.space_id = ${spaceId} OR integration_connections.space_id IS NULL))`;

/** The row is shared into `spaceId`. */
const sharedInto = (spaceId: string): SQL => sql`EXISTS (
  SELECT 1 FROM integration_connection_shares s
  WHERE s.connection_id = integration_connections.id AND s.space_id = ${spaceId})`;

/**
 * The rows the member `userId` may bind in `spaceId`: those reaching it that are shared into it, or
 * are their own and not blocked there (`block_user_connections`) unless made there.
 */
const usableInSpace = (spaceId: string, userId: string): SQL => sql`(
  ${connectionInSpace(spaceId)}
  AND (${sharedInto(spaceId)} OR (
    integration_connections.user_id = ${userId}
    AND (NOT EXISTS (SELECT 1 FROM space_packages sp
          WHERE sp.space_id = ${spaceId}
            AND sp.package_id = integration_connections.integration_package_id
            AND sp.block_user_connections)
      OR coalesce(integration_connections.space_id, integration_connections.origin_space_id) = ${spaceId}))))`;

const idList = (ids: string[]): SQL =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );

/**
 * The agents whose last run by the member there recording the integration bound `connectionId`
 * alone, by default, after `since`.
 */
async function agentsBoundByDefault(
  dbx: Executor,
  at: { orgId: string; spaceId: string; userId: string; integrationId: string },
  connectionId: string,
  since: number,
): Promise<string[]> {
  const { toRows } = await import("@appstrate/db/client");
  const lastRuns = toRows<{
    agent_id: string;
    resolved_connections: unknown;
    started_ms: string;
  }>(
    await dbx.execute(sql`SELECT DISTINCT ON (runs.package_id) packages.id AS agent_id,
        runs.resolved_connections, ${epochMs("runs.started_at")} AS started_ms
      FROM runs JOIN packages ON packages.id = runs.package_id
      WHERE runs.org_id = ${at.orgId} AND runs.space_id = ${at.spaceId}
        AND runs.user_id = ${at.userId} AND packages.ephemeral = false
        AND runs.resolved_connections ? ${at.integrationId}
      ORDER BY runs.package_id, runs.started_at DESC, runs.id DESC`),
  );
  return lastRuns
    .filter((run) => {
      const resolved = jsonOf<Record<string, { connectionId: string; source: string }[]>>(
        run.resolved_connections,
      );
      const bound = resolved?.[at.integrationId] ?? [];
      const only = bound.length === 1 ? bound[0] : undefined;
      if (only?.connectionId !== connectionId || only.source !== FALLBACK_AUTO) return false;
      return Number(run.started_ms) > since;
    })
    .map((run) => run.agent_id);
}

/**
 * The integrations each agent declares, by its draft and by every version not yanked: a fire runs a
 * published version, so a draft that dropped one still reaches it.
 */
async function declaredByAgent(
  dbx: Executor,
  firing: { agentId: string; draftManifest: unknown }[],
): Promise<Map<string, Set<string>>> {
  const { toRows } = await import("@appstrate/db/client");
  const declared = new Map<string, Set<string>>();
  const declare = (agentId: string, manifest: unknown) => {
    const ids = declared.get(agentId) ?? new Set<string>();
    for (const entry of parseManifestIntegrations(
      (jsonOf<Record<string, unknown>>(manifest) ?? {}) as Record<string, unknown>,
    )) {
      ids.add(entry.id);
    }
    declared.set(agentId, ids);
  };
  for (const schedule of firing) declare(schedule.agentId, schedule.draftManifest);
  const agentIds = [...new Set(firing.map((schedule) => schedule.agentId))];
  if (agentIds.length > 0) {
    const versions = toRows<{ package_id: string; manifest: unknown }>(
      await dbx.execute(sql`SELECT package_id, manifest FROM package_versions
        WHERE package_id IN (${idList(agentIds)}) AND NOT yanked`),
    );
    for (const version of versions) declare(version.package_id, version.manifest);
  }
  return declared;
}

/** The member pins `orgId` is owed, and its enabled schedules naming no set among several. */
async function planOrg(dbx: Executor, orgId: string): Promise<Plan> {
  const { toRows } = await import("@appstrate/db/client");
  const members = toRows<{ user_id: string }>(
    await dbx.execute(sql`SELECT user_id FROM org_members WHERE org_id = ${orgId}`),
  );
  const isMember = new Set(members.map((row) => row.user_id));
  const made = toRows<{ space_id: string | null; origin_space_id: string | null; user_id: string }>(
    await dbx.execute(sql`SELECT DISTINCT space_id, origin_space_id, user_id
      FROM integration_connections WHERE org_id = ${orgId} AND user_id IS NOT NULL`),
  );
  const scheduled = toRows<{ space_id: string; user_id: string | null }>(
    await dbx.execute(sql`SELECT DISTINCT space_id, user_id
      FROM package_schedules WHERE org_id = ${orgId} AND enabled = true`),
  );
  // Where a member made a connection (a pin may be owed) or runs a schedule (it may need a set).
  const pairs = new Map<string, { spaceId: string; userId: string }>();
  for (const row of [
    ...made,
    ...scheduled.map((pair) => ({ ...pair, origin_space_id: null as string | null })),
  ]) {
    const spaceId = row.space_id ?? row.origin_space_id;
    if (!spaceId || !row.user_id || !isMember.has(row.user_id)) continue;
    pairs.set(`${spaceId} ${row.user_id}`, { spaceId, userId: row.user_id });
  }

  const plan: Plan = { pins: [], schedules: [] };
  for (const key of [...pairs.keys()].sort()) {
    const { spaceId, userId } = pairs.get(key)!;
    const mine = sql`integration_connections.org_id = ${orgId}
      AND integration_connections.user_id = ${userId}
      AND ${usableInSpace(spaceId, userId)}`;
    const own = toRows<{
      id: string;
      integration_id: string;
      space_id: string | null;
      origin_space_id: string | null;
      created_ms: string;
    }>(
      await dbx.execute(sql`SELECT id, integration_package_id AS integration_id, space_id,
          origin_space_id, ${epochMs("created_at")} AS created_ms
        FROM integration_connections WHERE ${mine}`),
    );
    if (own.length < 2) continue;
    const shared = toRows<{ id: string }>(
      await dbx.execute(sql`SELECT id FROM integration_connections
        WHERE ${mine} AND ${sharedInto(spaceId)}`),
    );
    const sharedIds = new Set(shared.map((row) => row.id));
    const firing = toRows<{
      id: string;
      agent_id: string;
      connection_overrides: unknown;
      draft_manifest: unknown;
    }>(
      await dbx.execute(sql`SELECT package_schedules.id, package_schedules.package_id AS agent_id,
          package_schedules.connection_overrides, packages.draft_manifest
        FROM package_schedules JOIN packages ON packages.id = package_schedules.package_id
        WHERE package_schedules.org_id = ${orgId} AND package_schedules.space_id = ${spaceId}
          AND package_schedules.user_id = ${userId} AND package_schedules.enabled = true
        ORDER BY package_schedules.id`),
    ).map((row) => ({
      id: row.id,
      agentId: row.agent_id,
      connectionOverrides: jsonOf<Record<string, string[]>>(row.connection_overrides),
      draftManifest: row.draft_manifest,
    }));
    const declaredIds = await declaredByAgent(dbx, firing);

    for (const integrationId of [...new Set(own.map((row) => row.integration_id))].sort()) {
      const usable = own.filter((row) => row.integration_id === integrationId);
      if (usable.length < 2) continue;
      const orgDefault = toRows<{ id: string }>(
        await dbx.execute(sql`SELECT id FROM integration_org_defaults
          WHERE space_id = ${spaceId} AND integration_package_id = ${integrationId}`),
      );
      if (orgDefault.length > 0) continue;
      const pinned = toRows<{ agent_id: string; user_id: string | null }>(
        await dbx.execute(sql`SELECT package_id AS agent_id, user_id FROM integration_pins
          WHERE space_id = ${spaceId} AND integration_package_id = ${integrationId}
            AND (user_id IS NULL OR user_id = ${userId})`),
      );
      const byAdmin = new Set<string>();
      const byMember = new Set<string>();
      for (const pin of pinned) (pin.user_id === null ? byAdmin : byMember).add(pin.agent_id);

      const madeHere = usable.filter((row) => (row.space_id ?? row.origin_space_id) === spaceId);
      const others = usable.filter((row) => (row.space_id ?? row.origin_space_id) !== spaceId);
      if (madeHere.length === 1 && !others.some((row) => sharedIds.has(row.id))) {
        const connectionId = madeHere[0]!.id;
        const since = Math.max(...others.map((row) => Number(row.created_ms)));
        const at = { orgId, spaceId, userId, integrationId };
        for (const agentId of await agentsBoundByDefault(dbx, at, connectionId, since)) {
          if (byAdmin.has(agentId) || byMember.has(agentId)) continue;
          plan.pins.push({ spaceId, userId, agentId, integrationId, connectionId });
          byMember.add(agentId);
        }
      }

      for (const schedule of firing) {
        if (schedule.connectionOverrides?.[integrationId] !== undefined) continue;
        if (byAdmin.has(schedule.agentId)) continue;
        if (!declaredIds.get(schedule.agentId)?.has(integrationId)) continue;
        plan.schedules.push({
          scheduleId: schedule.id,
          spaceId,
          userId,
          agentId: schedule.agentId,
          integrationId,
          verdict: byMember.has(schedule.agentId) ? THROUGH_PIN : NO_PIN,
        });
      }
    }
  }
  return plan;
}

/** A pin's audit `resource_id`: one format for admin and member rows. */
const pinAuditResourceId = (agentPackageId: string, integrationPackageId: string): string =>
  `${integrationPackageId}#${agentPackageId}`;

export async function runPinConnectionMadeInSpace(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<Plan> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry point's guard.
  const { db, toRows } = await import("@appstrate/db/client");
  out(await describeDatabaseTarget());
  const [widen] = toRows<{ n: number }>(
    await db.execute(sql`SELECT count(*)::int AS n FROM integration_connections WHERE ${TO_WIDEN}`),
  );
  const [autoLeft] = toRows<{ n: number }>(
    await db.execute(
      sql`SELECT count(*)::int AS n FROM integration_oauth_clients WHERE ${SPACE_AUTO}`,
    ),
  );
  out(`left to widen (0041): ${widen!.n}`);
  out(`space-tier auto clients left (0043): ${autoLeft!.n}`);
  if (widen!.n !== 0 || autoLeft!.n !== 0) {
    throw new Error("0041 or 0043 has work left — run them with --apply first");
  }

  // The organizations owning a user connection: no other is owed a pin or lists a schedule.
  const orgs = toRows<{ org_id: string }>(
    await db.execute(sql`SELECT DISTINCT org_id FROM integration_connections
      WHERE user_id IS NOT NULL ORDER BY org_id`),
  ).map((row) => row.org_id);

  const result: Plan = { pins: [], schedules: [] };
  for (const orgId of orgs) {
    const batch: Plan = { pins: [], schedules: [] };
    const lines: string[] = [];
    try {
      await db.transaction(async (tx) => {
        await tx.execute("SET LOCAL lock_timeout = '5s'");
        await tx.execute("SET LOCAL statement_timeout = '300s'");
        // Each connection is its member's, of the integration and usable in the space; that the
        // agent is active there is not checked.
        const { pins, schedules: unnamed } = await planOrg(tx, orgId);
        for (const pin of pins) {
          const inserted = toRows<{ id: string }>(
            await tx.execute(sql`INSERT INTO integration_pins
                (space_id, package_id, integration_package_id, user_id, connection_ids)
              VALUES (${pin.spaceId}, ${pin.agentId}, ${pin.integrationId}, ${pin.userId},
                ARRAY[${pin.connectionId}]::uuid[])
              ON CONFLICT DO NOTHING RETURNING id`),
          );
          // Pinned meanwhile by the member: nothing to write or to report for it.
          if (inserted.length === 0) continue;
          await tx.execute(sql`INSERT INTO audit_events
              (org_id, space_id, actor_type, action, resource_type, resource_id, after)
            VALUES (${orgId}, ${pin.spaceId}, 'system', 'integration.member_pin.upserted',
              'integration_pin', ${pinAuditResourceId(pin.agentId, pin.integrationId)},
              ${JSON.stringify({ connectionIds: [pin.connectionId], userId: pin.userId, reason: "migrated" })}::jsonb)`);
          batch.pins.push(pin);
          lines.push(
            `  pin ${pin.agentId} / ${pin.integrationId} → ${pin.connectionId} (space ${pin.spaceId}, member ${pin.userId})`,
          );
        }
        for (const row of unnamed) {
          lines.push(
            `  schedule ${row.scheduleId}: ${row.agentId} / ${row.integrationId} (space ${row.spaceId}, member ${row.userId}) — ${row.verdict}`,
          );
        }
        batch.schedules.push(...unnamed);
        if (!apply) throw new DryRunRollback();
      });
    } catch (error) {
      if (!(error instanceof DryRunRollback)) {
        throw new Error(`org ${orgId}: ${getErrorMessage(error)}`, { cause: error });
      }
    }
    if (lines.length === 0) continue;
    result.pins.push(...batch.pins);
    result.schedules.push(...batch.schedules);
    out(
      `org ${orgId}: pinned ${batch.pins.length}, schedules naming no set ${batch.schedules.length}`,
    );
    for (const line of lines) out(line);
  }
  const unpinned = result.schedules.filter((schedule) => schedule.verdict === NO_PIN);
  out(`pins: ${result.pins.length}`);
  out(`schedules with no pin: ${unpinned.length}`);
  if (!apply) {
    out("0045: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return result;
  }
  let left = 0;
  for (const orgId of orgs) left += (await planOrg(db, orgId)).pins.length;
  out(`left to pin: ${left}`);
  if (left !== 0) throw new Error("pins are left to write after --apply");
  out("0045: APPLIED — committed.");
  return result;
}

if (import.meta.main) {
  exitUnlessDatabaseNamed();
  let code = 1;
  let closeDb: (() => Promise<void>) | undefined;
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: { apply: { type: "boolean" } },
      strict: true,
    });
    const apply = values.apply === true;
    ({ closeDb } = await import("@appstrate/db/client"));
    const out = (line: string) => process.stdout.write(`${line}\n`);
    out(`0045 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runPinConnectionMadeInSpace({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(
      `0045: FAILED — ${getErrorMessage(error)}. The failing organization is rolled back; with --apply, those before it stay committed and a re-run pins what is left.\n`,
    );
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
