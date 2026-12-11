// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's admin pins (`org_integration_pins`): written once, in force in every team
 * space holding no admin pin of its own for the (agent, integration) ({@link adminPinsInForce}).
 * A write or delete is, in each space where the pin is or was in force, the transition a space
 * admin pin write or delete is there ({@link applyAdminPinTransition}), in one transaction holding
 * the governance of every team space of the organization for the integration.
 */

import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  integrationConnections as c,
  integrationPins,
  orgIntegrationPins,
} from "@appstrate/db/schema";
import type {
  OrgIntegrationPin,
  OrgIntegrationPinView,
  OrgPinnableConnection,
} from "@appstrate/shared-types";
import type { Tx } from "../lib/db-helpers.ts";
import { notFound } from "../lib/errors.ts";
import { spacesInheritingOrgPin, teamSpaceIds } from "./admin-pins-in-force.ts";
import { sharedIntoEveryTeamSpace } from "./connection-reach.ts";
import { resolveConnectionOwnerNames } from "./integration-connection-owner-names.ts";
import {
  adminPinWire,
  applyAdminPinTransition,
  lockIntegrationGovernances,
  type PinState,
  type PurgedMemberPin,
} from "./integration-pins-service.ts";
import { byName, type VisibleSpace } from "./org-package-settings.ts";
import { disableSchedulesOfRemovedLayers, pinLayer } from "./schedules-named-by-layer.ts";

const pinState = {
  connectionIds: orgIntegrationPins.connectionIds,
  allowAdditionalConnections: orgIntegrationPins.allowAdditionalConnections,
};

function orgPinKey(orgId: string, agentPackageId: string, integrationId: string) {
  return and(
    eq(orgIntegrationPins.orgId, orgId),
    eq(orgIntegrationPins.packageId, agentPackageId),
    eq(orgIntegrationPins.integrationId, integrationId),
  );
}

/**
 * The organization's level of the agent's admin pin for `integrationId` (`connection_ids: null`
 * when it sets none), the spaces among `seen` setting their own whether or not it does, ordered by
 * name, and the connections it may name.
 */
export async function readOrgIntegrationPin(
  orgId: string,
  agentPackageId: string,
  integrationId: string,
  seen: readonly VisibleSpace[],
): Promise<OrgIntegrationPinView> {
  const [[pin], own, connections] = await Promise.all([
    db
      .select(pinState)
      .from(orgIntegrationPins)
      .where(orgPinKey(orgId, agentPackageId, integrationId))
      .limit(1),
    seen.length === 0
      ? []
      : db
          .select({
            spaceId: integrationPins.spaceId,
            connectionIds: integrationPins.connectionIds,
            allowAdditionalConnections: integrationPins.allowAdditionalConnections,
          })
          .from(integrationPins)
          .where(
            and(
              inArray(
                integrationPins.spaceId,
                seen.map((space) => space.id),
              ),
              eq(integrationPins.packageId, agentPackageId),
              eq(integrationPins.integrationId, integrationId),
              isNull(integrationPins.userId),
            ),
          ),
    listOrgPinnableConnections(orgId, integrationId),
  ]);
  const ownBySpace = new Map(own.map((row) => [row.spaceId, row]));
  return {
    connection_ids: pin?.connectionIds ?? null,
    allow_additional_connections: pin?.allowAdditionalConnections ?? false,
    overrides: [...seen].sort(byName).flatMap((space) => {
      const row = ownBySpace.get(space.id);
      if (!row) return [];
      const value = {
        connection_ids: row.connectionIds,
        allow_additional_connections: row.allowAdditionalConnections,
      };
      return [{ id: space.id, name: space.name, value, can_reset: space.canReset }];
    }),
    connections,
  };
}

/** The connections an organization pin of `integrationId` may name ({@link pinnableByOrg}). */
async function listOrgPinnableConnections(
  orgId: string,
  integrationId: string,
): Promise<OrgPinnableConnection[]> {
  const rows = await db
    .select({ id: c.id, label: c.label, userId: c.userId, endUserId: c.endUserId })
    .from(c)
    .where(pinnableByOrg(orgId, integrationId))
    .orderBy(c.createdAt, c.id);
  const ownerName = await resolveConnectionOwnerNames(rows);
  return rows.map((row) => ({ id: row.id, label: row.label, owner_name: ownerName(row) }));
}

/** A connection of the org for `integrationId` shared into every team space, future ones too. */
function pinnableByOrg(orgId: string, integrationId: string) {
  return and(eq(c.orgId, orgId), eq(c.integrationId, integrationId), sharedIntoEveryTeamSpace());
}

/**
 * Every id is a connection the organization's pin may name ({@link pinnableByOrg}, the rule the
 * listing applies): one 404 naming the first refused id, as a space pin write refuses.
 */
async function validateOrgPinTargets(
  tx: Tx,
  orgId: string,
  integrationId: string,
  connectionIds: readonly string[],
): Promise<void> {
  if (connectionIds.length === 0) return;
  const found = await tx
    .select({ id: c.id })
    .from(c)
    .where(and(inArray(c.id, [...connectionIds]), pinnableByOrg(orgId, integrationId)));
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
 * Replace the organization's pin of (agent, integration): in each space where it is in force, the
 * admin pin in force goes from the previous one to it ({@link applyAdminPinTransition}).
 */
export async function upsertOrgIntegrationPin(
  orgId: string,
  agentPackageId: string,
  integrationId: string,
  input: PinState,
): Promise<{
  previous: PinState | null;
  pin: OrgIntegrationPin;
  memberPinsCleared: PurgedMemberPin[];
}> {
  return db.transaction(async (tx) => {
    await lockOrgGovernance(tx, orgId, integrationId);
    const inForce = await spacesInheritingOrgPin(tx, orgId, agentPackageId, integrationId);
    await validateOrgPinTargets(tx, orgId, integrationId, input.connectionIds);
    const [previous] = await tx
      .select(pinState)
      .from(orgIntegrationPins)
      .where(orgPinKey(orgId, agentPackageId, integrationId))
      .limit(1);
    const [row] = await tx
      .insert(orgIntegrationPins)
      .values({ orgId, packageId: agentPackageId, integrationId, ...input })
      .onConflictDoUpdate({
        target: [
          orgIntegrationPins.orgId,
          orgIntegrationPins.packageId,
          orgIntegrationPins.integrationId,
        ],
        set: { ...input, updatedAt: new Date() },
      })
      .returning();
    const { memberPinsCleared } = await applyAdminPinTransition(
      tx,
      orgId,
      inForce,
      agentPackageId,
      integrationId,
      previous ?? null,
      input,
    );
    return { previous: previous ?? null, pin: adminPinWire(row!), memberPinsCleared };
  });
}

/**
 * Delete the organization's pin of (agent, integration): each space where it was in force is left
 * with no admin pin in force ({@link applyAdminPinTransition}), and the schedules it leaves unnamed
 * or that select within its floor are disabled.
 */
export async function deleteOrgIntegrationPin(
  orgId: string,
  agentPackageId: string,
  integrationId: string,
): Promise<{
  previous: PinState | null;
  memberPinsCleared: PurgedMemberPin[];
  disabledScheduleIds: string[];
}> {
  return db.transaction(async (tx) => {
    await lockOrgGovernance(tx, orgId, integrationId);
    const inForce = await spacesInheritingOrgPin(tx, orgId, agentPackageId, integrationId);
    const [row] = await tx
      .delete(orgIntegrationPins)
      .where(orgPinKey(orgId, agentPackageId, integrationId))
      .returning(pinState);
    if (!row) return { previous: null, memberPinsCleared: [], disabledScheduleIds: [] };
    const { memberPinsCleared, removedFloor } = await applyAdminPinTransition(
      tx,
      orgId,
      inForce,
      agentPackageId,
      integrationId,
      row,
      null,
    );
    const disabledScheduleIds = await disableSchedulesOfRemovedLayers(
      tx,
      // In each space, the organization's pin was the admin pin layer naming the schedules.
      inForce.map((spaceId) => ({
        layer: pinLayer({ spaceId, agentPackageId, integrationId }, null),
        removedFloor,
      })),
    );
    return { previous: row, memberPinsCleared, disabledScheduleIds };
  });
}
