// SPDX-License-Identifier: Apache-2.0

import { and, eq, inArray, ne } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  organizations,
  orgModels,
  orgPackageSettings,
  spacePackages,
  spaces,
} from "@appstrate/db/schema";
import { notFound } from "../lib/errors.ts";
import { isUuid, type DbOrTx, type Tx } from "../lib/db-helpers.ts";
import { isSystemModel } from "./model-registry.ts";

/**
 * The org's default model pointer (`organizations.default_model_id`): a flat id naming a system
 * model or an `org_models.id` (UUID), or `null` when no explicit default is set (the resolver then
 * falls to the system-flagged model). Single read path for the pointer so list/resolve agree.
 */
export const defaultModel = {
  async getDefaultId(orgId: string, executor: DbOrTx = db): Promise<string | null> {
    const [row] = await executor
      .select({ value: organizations.defaultModelId })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    return row?.value ?? null;
  },

  /** After the insert, in its transaction: point the default at `newRowId` if it is the first row. */
  async promoteIfFirst(tx: Tx, orgId: string, newRowId: string): Promise<void> {
    const existing = await tx
      .select({ id: orgModels.id })
      .from(orgModels)
      .where(and(eq(orgModels.orgId, orgId), ne(orgModels.id, newRowId)))
      .limit(1);
    if (existing.length === 0) {
      await tx
        .update(organizations)
        .set({ defaultModelId: newRowId, updatedAt: new Date() })
        .where(eq(organizations.id, orgId));
    }
  },

  /** Set or clear the pointer; a custom id must name an org-owned row (404 otherwise). */
  async setDefault(orgId: string, id: string | null, executor: DbOrTx = db): Promise<void> {
    if (id !== null && !isSystemModel(id)) {
      // A non-UUID id can't be a custom row PK — reject without hitting the
      // `uuid` column (which would raise 22P02 → 500 instead of a clean 404).
      const [row] = isUuid(id)
        ? await executor
            .select({ id: orgModels.id })
            .from(orgModels)
            .where(and(eq(orgModels.orgId, orgId), eq(orgModels.id, id)))
            .limit(1)
        : [];
      if (!row) throw notFound(`Model '${id}' not found`);
    }
    await executor
      .update(organizations)
      .set({ defaultModelId: id, updatedAt: new Date() })
      .where(eq(organizations.id, orgId));
  },

  /** Point the default at `id` only when none is set; whether it did. */
  async setDefaultIfUnset(tx: Tx, orgId: string, id: string): Promise<boolean> {
    const [org] = await tx
      .select({ value: organizations.defaultModelId })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    if (org?.value) return false; // a default already exists — leave it.
    await tx
      .update(organizations)
      .set({ defaultModelId: id, updatedAt: new Date() })
      .where(eq(organizations.id, orgId));
    return true;
  },

  /**
   * Clear what still names a deleted id: the org default and an agent's pick at either level of its
   * settings. A schedule's or a run's own override is governed state, left for resolution to skip.
   */
  async clearDanglingPointers(
    orgId: string,
    deletedIds: readonly string[],
    executor: DbOrTx = db,
  ): Promise<void> {
    if (deletedIds.length === 0) return;
    const ids = [...deletedIds];
    await executor.transaction(async (tx) => {
      await tx
        .update(organizations)
        .set({ defaultModelId: null, updatedAt: new Date() })
        .where(and(eq(organizations.id, orgId), inArray(organizations.defaultModelId, ids)));
      // Free text (system ids, `none`): no FK clears the agent settings, at either level.
      await tx
        .update(orgPackageSettings)
        .set({ modelId: null, updatedAt: new Date() })
        .where(and(eq(orgPackageSettings.orgId, orgId), inArray(orgPackageSettings.modelId, ids)));
      await tx
        .update(spacePackages)
        .set({ modelId: null, updatedAt: new Date() })
        .where(
          and(
            inArray(spacePackages.modelId, ids),
            inArray(
              spacePackages.spaceId,
              tx.select({ id: spaces.id }).from(spaces).where(eq(spaces.orgId, orgId)),
            ),
          ),
        );
    });
  },
};
