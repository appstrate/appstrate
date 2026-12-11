// SPDX-License-Identifier: Apache-2.0

/**
 * The organization's default connection sets (`org_integration_defaults`): written once, in force
 * in every team space holding no default of its own for the integration ({@link defaultsInForce}).
 * A write or delete is, in each space where the default is or was in force, the transition a space
 * default write or delete is there ({@link applyDefaultTransition}), in one transaction holding the
 * governance of every team space of the organization for the integration.
 */

import { and, eq, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { integrationOrgDefaults, orgIntegrationDefaults } from "@appstrate/db/schema";
import type { OrgIntegrationDefault, OrgIntegrationDefaultView } from "@appstrate/shared-types";
import { lockOrgGovernance, type PurgedMemberPin } from "./integration-pins-service.ts";
import { applyDefaultTransition } from "./integration-org-defaults-service.ts";
import { spacesInheritingOrgDefault, type DefaultState } from "./defaults-in-force.ts";
import {
  listOrgPinnableConnections,
  validateOrgPinTargets,
} from "./org-integration-pins-service.ts";
import { byName, type VisibleSpace } from "./org-package-settings.ts";

const defaultState = {
  connectionIds: orgIntegrationDefaults.connectionIds,
  enforce: orgIntegrationDefaults.enforce,
};

function orgDefaultKey(orgId: string, integrationId: string) {
  return and(
    eq(orgIntegrationDefaults.orgId, orgId),
    eq(orgIntegrationDefaults.integrationId, integrationId),
  );
}

/**
 * The organization's default for `integrationId` (`connection_ids: null` when it sets none), the
 * spaces among `seen` setting their own whether or not it does, ordered by name, and the
 * connections it may name.
 */
export async function readOrgIntegrationDefault(
  orgId: string,
  integrationId: string,
  seen: readonly VisibleSpace[],
): Promise<OrgIntegrationDefaultView> {
  const [[stored], own, connections] = await Promise.all([
    db.select(defaultState).from(orgIntegrationDefaults).where(orgDefaultKey(orgId, integrationId)),
    seen.length === 0
      ? []
      : db
          .select({
            spaceId: integrationOrgDefaults.spaceId,
            connectionIds: integrationOrgDefaults.connectionIds,
            enforce: integrationOrgDefaults.enforce,
          })
          .from(integrationOrgDefaults)
          .where(
            and(
              inArray(
                integrationOrgDefaults.spaceId,
                seen.map((space) => space.id),
              ),
              eq(integrationOrgDefaults.integrationId, integrationId),
            ),
          ),
    listOrgPinnableConnections(orgId, integrationId),
  ]);
  const ownBySpace = new Map(own.map((row) => [row.spaceId, row]));
  return {
    connection_ids: stored?.connectionIds ?? null,
    enforce: stored?.enforce ?? false,
    overrides: [...seen].sort(byName).flatMap((space) => {
      const row = ownBySpace.get(space.id);
      if (!row) return [];
      const value = { connection_ids: row.connectionIds, enforce: row.enforce };
      return [{ id: space.id, name: space.name, value, can_reset: space.canReset }];
    }),
    connections,
  };
}

/**
 * Replace the organization's default of `integrationId`: in each space where it is in force, the
 * default in force goes from the previous one to it ({@link applyDefaultTransition}).
 */
export async function upsertOrgIntegrationDefault(
  orgId: string,
  integrationId: string,
  input: DefaultState,
): Promise<{
  previous: DefaultState | null;
  orgDefault: OrgIntegrationDefault;
  memberPinsCleared: PurgedMemberPin[];
  disabledScheduleIds: string[];
}> {
  return db.transaction(async (tx) => {
    await lockOrgGovernance(tx, orgId, integrationId);
    const inForce = await spacesInheritingOrgDefault(tx, orgId, integrationId);
    await validateOrgPinTargets(tx, orgId, integrationId, input.connectionIds);
    const [previous] = await tx
      .select(defaultState)
      .from(orgIntegrationDefaults)
      .where(orgDefaultKey(orgId, integrationId));
    const [row] = await tx
      .insert(orgIntegrationDefaults)
      .values({ orgId, integrationId, ...input })
      .onConflictDoUpdate({
        target: [orgIntegrationDefaults.orgId, orgIntegrationDefaults.integrationId],
        set: { ...input, updatedAt: new Date() },
      })
      .returning();
    const transition = await applyDefaultTransition(
      tx,
      orgId,
      inForce,
      integrationId,
      previous ?? null,
      input,
    );
    return {
      previous: previous ?? null,
      orgDefault: {
        integration_package_id: row!.integrationId,
        connection_ids: row!.connectionIds,
        enforce: row!.enforce,
        createdAt: row!.createdAt.toISOString(),
        updatedAt: row!.updatedAt.toISOString(),
      },
      ...transition,
    };
  });
}

/**
 * Delete the organization's default of `integrationId`: each space where it was in force is left
 * with no default in force ({@link applyDefaultTransition}).
 */
export async function deleteOrgIntegrationDefault(
  orgId: string,
  integrationId: string,
): Promise<{
  previous: DefaultState | null;
  memberPinsCleared: PurgedMemberPin[];
  disabledScheduleIds: string[];
}> {
  return db.transaction(async (tx) => {
    await lockOrgGovernance(tx, orgId, integrationId);
    const inForce = await spacesInheritingOrgDefault(tx, orgId, integrationId);
    const [row] = await tx
      .delete(orgIntegrationDefaults)
      .where(orgDefaultKey(orgId, integrationId))
      .returning(defaultState);
    if (!row) return { previous: null, memberPinsCleared: [], disabledScheduleIds: [] };
    return {
      previous: row,
      ...(await applyDefaultTransition(tx, orgId, inForce, integrationId, row, null)),
    };
  });
}
