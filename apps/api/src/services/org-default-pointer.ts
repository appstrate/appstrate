// SPDX-License-Identifier: Apache-2.0

import { and, eq, inArray, ne, type SQL } from "drizzle-orm";
import { type PgColumn, type PgTable } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { organizations, orgPackageSettings, spacePackages, spaces } from "@appstrate/db/schema";
import { notFound } from "../lib/errors.ts";
import { isUuid, type DbOrTx, type Tx } from "../lib/db-helpers.ts";
import { orgSettingsEmptyExceptSql } from "./package-settings.ts";

/**
 * The operations of an org-level "default pointer" (`org-models`, `org-proxies`): a nullable
 * `text` column on `organizations` naming a SYSTEM entry id, a custom row UUID, or `null` (the
 * resolver then falls to the system cascade).
 */
interface DefaultPointer {
  getDefaultId(orgId: string, executor?: DbOrTx): Promise<string | null>;
  /** After the insert, in its transaction: point the default at `newRowId` if it is the first row. */
  promoteIfFirst(tx: Tx, orgId: string, newRowId: string): Promise<void>;
  /** Set or clear the pointer; a custom id must name an org-owned row (404 otherwise). */
  setDefault(orgId: string, id: string | null, executor?: DbOrTx): Promise<void>;
  /** Point the default at `id` only when none is set; whether it did. */
  setDefaultIfUnset(tx: Tx, orgId: string, id: string): Promise<boolean>;
  /**
   * Clear what still names a deleted id: the org default and an agent's pick at either level of its
   * settings. A schedule's or a run's own override is governed state, left for resolution to skip.
   */
  clearDanglingPointers(
    orgId: string,
    deletedIds: readonly string[],
    executor?: DbOrTx,
  ): Promise<void>;
}

/** Org `organizations` columns usable as a default pointer (nullable `text`). */
type OrgPointerField = "defaultModelId" | "defaultProxyId";

/** The column holding an agent's own pick of the same domain, at either level of its settings. */
const PLACEMENT_FIELD = {
  defaultModelId: "modelId",
  defaultProxyId: "proxyId",
} as const satisfies Record<OrgPointerField, "modelId" | "proxyId">;

interface CreateDefaultPointerOptions {
  /** Domain table whose rows the pointer can name (a `uuid` `id` column). */
  table: PgTable & { id: PgColumn };
  pointerField: OrgPointerField;
  /** `id` names a SYSTEM entry (no DB row). */
  isSystem: (id: string) => boolean;
  /** With `rowId`, the org-owned row; without, the org-wide scope. */
  scopeWhere: (orgId: string, rowId?: string) => SQL | undefined;
  /** For the `notFound` message (e.g. `"Model"`). */
  entityName: string;
}

export function createDefaultPointer(opts: CreateDefaultPointerOptions): DefaultPointer {
  const { table, pointerField, isSystem, scopeWhere, entityName } = opts;
  const pointerColumn: PgColumn = organizations[pointerField];

  async function getDefaultId(orgId: string, executor: DbOrTx = db): Promise<string | null> {
    const [row] = await executor
      .select({ value: pointerColumn })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    return row?.value ?? null;
  }

  async function promoteIfFirst(tx: Tx, orgId: string, newRowId: string): Promise<void> {
    const existing = await tx
      .select({ id: table.id })
      .from(table)
      .where(and(scopeWhere(orgId), ne(table.id, newRowId)))
      .limit(1);
    if (existing.length === 0) {
      const set: Record<string, unknown> = { [pointerField]: newRowId, updatedAt: new Date() };
      await tx.update(organizations).set(set).where(eq(organizations.id, orgId));
    }
  }

  async function setDefault(
    orgId: string,
    id: string | null,
    executor: DbOrTx = db,
  ): Promise<void> {
    if (id !== null && !isSystem(id)) {
      // A non-UUID id can't be a custom row PK — reject without hitting the
      // `uuid` column (which would raise 22P02 → 500 instead of a clean 404).
      const [row] = isUuid(id)
        ? await executor.select({ id: table.id }).from(table).where(scopeWhere(orgId, id)).limit(1)
        : [];
      if (!row) throw notFound(`${entityName} '${id}' not found`);
    }
    const set: Record<string, unknown> = { [pointerField]: id, updatedAt: new Date() };
    await executor.update(organizations).set(set).where(eq(organizations.id, orgId));
  }

  async function setDefaultIfUnset(tx: Tx, orgId: string, id: string): Promise<boolean> {
    const [org] = await tx
      .select({ value: pointerColumn })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    if (org?.value) return false; // a default already exists — leave it.
    const set: Record<string, unknown> = { [pointerField]: id, updatedAt: new Date() };
    await tx.update(organizations).set(set).where(eq(organizations.id, orgId));
    return true;
  }

  async function clearDanglingPointers(
    orgId: string,
    deletedIds: readonly string[],
    executor: DbOrTx = db,
  ): Promise<void> {
    if (deletedIds.length === 0) return;
    const ids = [...deletedIds];
    const set: Record<string, unknown> = { [pointerField]: null, updatedAt: new Date() };
    await executor.transaction(async (tx) => {
      await tx
        .update(organizations)
        .set(set)
        .where(and(eq(organizations.id, orgId), inArray(pointerColumn, ids)));
      // Free text (system ids, `none`): no FK clears the agent settings, at either level.
      const placementField = PLACEMENT_FIELD[pointerField];
      const named = and(
        eq(orgPackageSettings.orgId, orgId),
        inArray(orgPackageSettings[placementField], ids),
      );
      // One row, one fact: an organization row the clear would leave at every default goes.
      await tx
        .delete(orgPackageSettings)
        .where(and(named, orgSettingsEmptyExceptSql(placementField)));
      await tx
        .update(orgPackageSettings)
        .set({ [placementField]: null, updatedAt: new Date() })
        .where(named);
      await tx
        .update(spacePackages)
        .set({ [placementField]: null, updatedAt: new Date() })
        .where(
          and(
            inArray(spacePackages[placementField], ids),
            inArray(
              spacePackages.spaceId,
              tx.select({ id: spaces.id }).from(spaces).where(eq(spaces.orgId, orgId)),
            ),
          ),
        );
    });
  }

  return { getDefaultId, promoteIfFirst, setDefault, setDefaultIfUnset, clearDanglingPointers };
}
