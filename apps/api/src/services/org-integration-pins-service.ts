// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's admin pins (`org_integration_pins`): written once, in force in every team
 * space holding no admin pin of its own for the (agent, integration) ({@link adminPinsInForce}).
 * A write or delete has, in each space where the pin is or was in force, the consequences a space
 * admin pin write or delete has there, in one transaction holding the governance of every team
 * space of the organization for the integration.
 */

import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  integrationConnections as c,
  integrationPins,
  orgIntegrationPins,
  packages,
  spaces,
} from "@appstrate/db/schema";
import type {
  OrgIntegrationPin,
  OrgIntegrationPinOverride,
  OrgPinnableConnection,
} from "@appstrate/shared-types";
import type { Tx } from "../lib/db-helpers.ts";
import { conflict, notFound } from "../lib/errors.ts";
import { notEphemeralFilter, orgOrSystemFilter } from "../lib/package-helpers.ts";
import { spacesInheritingOrgPin, teamSpaceIds } from "./admin-pins-in-force.ts";
import { sharedInSpace } from "./connection-reach.ts";
import { resolveConnectionOwnerNames } from "./integration-connection-owner-names.ts";
import { isDefaultEnforced } from "./integration-org-defaults-service.ts";
import {
  lockIntegrationGovernances,
  purgeMemberPins,
  type PurgedMemberPin,
} from "./integration-pins-service.ts";
import { activePackagesFilter } from "./space-packages.ts";
import { disableSchedulesOfRemovedLayers, pinLayer } from "./schedules-named-by-layer.ts";

type OrgPinRow = typeof orgIntegrationPins.$inferSelect;

/** An org pin's set and openness: its audited state. */
type OrgPinState = Pick<OrgPinRow, "connectionIds" | "allowAdditionalConnections">;

/** A member pin purged in one space by an org pin write or delete. */
export type PurgedSpaceMemberPin = PurgedMemberPin & { spaceId: string };

function toWire(row: OrgPinRow): OrgIntegrationPin {
  return {
    agent_package_id: row.packageId,
    integration_package_id: row.integrationId,
    connection_ids: row.connectionIds,
    allow_additional_connections: row.allowAdditionalConnections,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function orgPinKey(orgId: string, agentPackageId: string, integrationId: string) {
  return and(
    eq(orgIntegrationPins.orgId, orgId),
    eq(orgIntegrationPins.packageId, agentPackageId),
    eq(orgIntegrationPins.integrationId, integrationId),
  );
}

/** A space the caller sees, as `GET /api/org-packages/…/settings` judges it. */
export interface SeenSpace {
  id: string;
  name: string;
  canReset: boolean;
}

/**
 * The organization's pins of `integrationId` (one agent's for `agentPackageId`), each with the
 * team spaces among `seen` whose own admin pin replaces it, and the connections a pin may name.
 */
export async function listOrgIntegrationPins(
  orgId: string,
  integrationId: string,
  seen: readonly SeenSpace[],
  agentPackageId?: string,
): Promise<{
  pins: (OrgIntegrationPin & { overrides: OrgIntegrationPinOverride[] })[];
  connections: OrgPinnableConnection[];
}> {
  const rows = await db
    .select()
    .from(orgIntegrationPins)
    .where(
      and(
        eq(orgIntegrationPins.orgId, orgId),
        eq(orgIntegrationPins.integrationId, integrationId),
        agentPackageId === undefined ? undefined : eq(orgIntegrationPins.packageId, agentPackageId),
      ),
    )
    .orderBy(orgIntegrationPins.packageId);
  const seenById = new Map(seen.map((space) => [space.id, space]));
  const own =
    rows.length === 0 || seen.length === 0
      ? []
      : await db
          .select({
            spaceId: integrationPins.spaceId,
            packageId: integrationPins.packageId,
            connectionIds: integrationPins.connectionIds,
            allowAdditionalConnections: integrationPins.allowAdditionalConnections,
          })
          .from(integrationPins)
          .innerJoin(spaces, eq(spaces.id, integrationPins.spaceId))
          .where(
            and(
              eq(spaces.orgId, orgId),
              isNull(spaces.ownerUserId),
              inArray(integrationPins.spaceId, [...seenById.keys()]),
              inArray(
                integrationPins.packageId,
                rows.map((row) => row.packageId),
              ),
              eq(integrationPins.integrationId, integrationId),
              isNull(integrationPins.userId),
            ),
          )
          .orderBy(spaces.name, spaces.id);
  return {
    pins: rows.map((row) => ({
      ...toWire(row),
      overrides: own
        .filter((pin) => pin.packageId === row.packageId)
        .map((pin) => {
          const space = seenById.get(pin.spaceId)!;
          return {
            id: space.id,
            name: space.name,
            connection_ids: pin.connectionIds,
            allow_additional_connections: pin.allowAdditionalConnections,
            can_reset: space.canReset,
          };
        }),
    })),
    connections: await listOrgPinnableConnections(orgId, integrationId),
  };
}

/** The connections of the organization for `integrationId` shared with every team space. */
async function listOrgPinnableConnections(
  orgId: string,
  integrationId: string,
): Promise<OrgPinnableConnection[]> {
  const rows = await db
    .select({
      id: c.id,
      label: c.label,
      authKey: c.authKey,
      userId: c.userId,
      endUserId: c.endUserId,
      needsReconnection: c.needsReconnection,
    })
    .from(c)
    .where(pinnableByOrg(orgId, integrationId))
    .orderBy(c.createdAt, c.id);
  const ownerName = await resolveConnectionOwnerNames(rows);
  return rows.map((row) => ({
    id: row.id,
    label: row.label,
    auth_key: row.authKey,
    owner_name: ownerName(row),
    needs_reconnection: row.needsReconnection,
  }));
}

function pinnableByOrg(orgId: string, integrationId: string) {
  return and(eq(c.orgId, orgId), eq(c.integrationId, integrationId), eq(c.allTeamSpaces, true));
}

/** 404 unless `agentPackageId` is an agent of the organization (or a system one). */
async function assertOrgAgent(orgId: string, agentPackageId: string): Promise<void> {
  const [agent] = await db
    .select({ id: packages.id })
    .from(packages)
    .where(
      and(
        eq(packages.id, agentPackageId),
        eq(packages.type, "agent"),
        orgOrSystemFilter(orgId),
        notEphemeralFilter(),
      ),
    )
    .limit(1);
  if (!agent) throw notFound(`Agent '${agentPackageId}' not found in this organization`);
}

/** Of `spaceIds`, those where the agent is active. */
async function spacesRunning(
  tx: Tx,
  orgId: string,
  agentPackageId: string,
  spaceIds: readonly string[],
): Promise<string[]> {
  if (spaceIds.length === 0) return [];
  const rows = await tx
    .select({ id: spaces.id })
    .from(spaces)
    .innerJoin(packages, eq(packages.id, agentPackageId))
    .where(
      and(inArray(spaces.id, [...spaceIds]), activePackagesFilter({ orgId }, "agent", spaces.id)),
    );
  return rows.map((row) => row.id);
}

/**
 * Every id is a connection of the organization for `integrationId` shared with every team space
 * (`all_team_spaces`), and serves each of `spaceIds` (where the pin comes in force and the agent
 * runs): one 404 naming the first refused id, as a space pin write refuses.
 */
async function validateOrgPinTargets(
  tx: Tx,
  orgId: string,
  integrationId: string,
  connectionIds: readonly string[],
  spaceIds: readonly string[],
): Promise<void> {
  if (connectionIds.length === 0) return;
  const found = await tx
    .select({ id: c.id })
    .from(c)
    .where(
      and(
        inArray(c.id, [...connectionIds]),
        pinnableByOrg(orgId, integrationId),
        ...spaceIds.map((spaceId) => sharedInSpace(spaceId)),
      ),
    );
  const ids = new Set(found.map((row) => row.id));
  const refused = connectionIds.find((id) => !ids.has(id.toLowerCase()));
  if (refused === undefined) return;
  throw notFound(
    `Connection '${refused}' is not a connection of ${integrationId} shared with every team space of this organization`,
  );
}

/** Take the governance of every team space of the organization for `integrationId`, first. */
async function lockOrgGovernance(tx: Tx, orgId: string, integrationId: string): Promise<void> {
  const teams = await teamSpaceIds(tx, orgId);
  await lockIntegrationGovernances(
    tx,
    teams.map((spaceId) => ({ spaceId, integrationId })),
  );
}

/**
 * Replace the organization's pin of (agent, integration). Refused with 409
 * `connection_additions_conflict` when open while a space where it comes in force, running the
 * agent, enforces a default. In each space where it is in force, the member pins it masks are
 * purged as a space pin write purges them (stored closed, or replacing a closed one).
 */
export async function upsertOrgIntegrationPin(
  orgId: string,
  agentPackageId: string,
  integrationId: string,
  input: { connectionIds: string[]; allowAdditionalConnections: boolean },
): Promise<{
  previous: OrgPinState | null;
  pin: OrgIntegrationPin;
  memberPinsCleared: PurgedSpaceMemberPin[];
}> {
  await assertOrgAgent(orgId, agentPackageId);
  const allow = input.allowAdditionalConnections;
  return db.transaction(async (tx) => {
    await lockOrgGovernance(tx, orgId, integrationId);
    const inForce = await spacesInheritingOrgPin(tx, orgId, agentPackageId, integrationId);
    const running = await spacesRunning(tx, orgId, agentPackageId, inForce);
    await validateOrgPinTargets(tx, orgId, integrationId, input.connectionIds, running);
    if (allow) {
      for (const spaceId of running) {
        if (await isDefaultEnforced(tx, { orgId, spaceId }, integrationId)) {
          throw conflict(
            "connection_additions_conflict",
            `The organization's pin of '${agentPackageId}' cannot let members add connections to '${integrationId}': space '${spaceId}' enforces a default connection set for it, and an enforced default is always closed. Stop enforcing it there first.`,
          );
        }
      }
    }
    const [previous] = await tx
      .select({
        connectionIds: orgIntegrationPins.connectionIds,
        allowAdditionalConnections: orgIntegrationPins.allowAdditionalConnections,
      })
      .from(orgIntegrationPins)
      .where(orgPinKey(orgId, agentPackageId, integrationId))
      .limit(1);
    const now = new Date();
    const [row] = await tx
      .insert(orgIntegrationPins)
      .values({
        orgId,
        packageId: agentPackageId,
        integrationId,
        connectionIds: input.connectionIds,
        allowAdditionalConnections: allow,
      })
      .onConflictDoUpdate({
        target: [
          orgIntegrationPins.orgId,
          orgIntegrationPins.packageId,
          orgIntegrationPins.integrationId,
        ],
        set: {
          connectionIds: input.connectionIds,
          allowAdditionalConnections: allow,
          updatedAt: now,
        },
      })
      .returning();
    const closedBeforeOrAfter =
      !allow || (previous !== undefined && !previous.allowAdditionalConnections);
    const memberPinsCleared: PurgedSpaceMemberPin[] = [];
    if (closedBeforeOrAfter) {
      for (const spaceId of inForce) {
        const purged = await purgeMemberPins(tx, { orgId, spaceId }, integrationId, agentPackageId);
        memberPinsCleared.push(...purged.map((pin) => ({ ...pin, spaceId })));
      }
    }
    return { previous: previous ?? null, pin: toWire(row!), memberPinsCleared };
  });
}

/**
 * Delete the organization's pin of (agent, integration). Each space where it was in force becomes
 * ungoverned for the agent, as when its own admin pin is deleted: its member pins are purged (only
 * those strictly narrowing the floor when the pin was open and the space enforces no default),
 * and the schedules it leaves unnamed or that select within its floor are disabled.
 */
export async function deleteOrgIntegrationPin(
  orgId: string,
  agentPackageId: string,
  integrationId: string,
): Promise<{
  previous: OrgPinState | null;
  memberPinsCleared: PurgedSpaceMemberPin[];
  disabledScheduleIds: string[];
}> {
  return db.transaction(async (tx) => {
    await lockOrgGovernance(tx, orgId, integrationId);
    const inForce = await spacesInheritingOrgPin(tx, orgId, agentPackageId, integrationId);
    const [row] = await tx
      .delete(orgIntegrationPins)
      .where(orgPinKey(orgId, agentPackageId, integrationId))
      .returning({
        connectionIds: orgIntegrationPins.connectionIds,
        allowAdditionalConnections: orgIntegrationPins.allowAdditionalConnections,
      });
    if (!row) return { previous: null, memberPinsCleared: [], disabledScheduleIds: [] };
    const memberPinsCleared: PurgedSpaceMemberPin[] = [];
    for (const spaceId of inForce) {
      const scope = { orgId, spaceId };
      const keepsAdditions =
        row.allowAdditionalConnections && !(await isDefaultEnforced(tx, scope, integrationId));
      const purged = await purgeMemberPins(
        tx,
        scope,
        integrationId,
        agentPackageId,
        keepsAdditions ? row.connectionIds : undefined,
      );
      memberPinsCleared.push(...purged.map((pin) => ({ ...pin, spaceId })));
    }
    const disabledScheduleIds = await disableSchedulesOfRemovedLayers(
      tx,
      inForce.map((spaceId) => ({
        layer: pinLayer({ spaceId, agentPackageId, integrationId }, null),
        removedFloor: row.connectionIds,
      })),
    );
    return { previous: row, memberPinsCleared, disabledScheduleIds };
  });
}
