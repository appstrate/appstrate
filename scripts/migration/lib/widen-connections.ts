// SPDX-License-Identifier: Apache-2.0

/**
 * Space-scoped member connections moved to org scope, for the scripts that run with the app
 * stopped (`0041`, `0043`, `0071`). The platform no longer writes a member's connection into a
 * space: the space a client is homed in no longer scopes what it mints, its reach bounds where the
 * connection serves (`services/connection-reach.ts`).
 *
 * Each row keeps its shares, records the space it left as `origin_space_id`, and takes ` (n)` when
 * its label is taken at org scope by the same owner (`dedupeLabel`, as a connect does). End users'
 * rows are never widened: an end user belongs to a space.
 */

import { and, asc, eq, isNotNull, isNull, type SQL } from "drizzle-orm";
import { integrationConnections as c } from "@appstrate/db/schema";
import { dedupeLabel } from "@appstrate/core/dedupe-label";
import { CONNECTION_LABEL_MAX } from "../../../apps/api/src/lib/connection-label.ts";
import type { Tx } from "../../../apps/api/src/lib/db-helpers.ts";

/** A row {@link widenConnectionsToOrgScope} moved to org scope, for its `scope_widened` audit. */
export interface WidenedConnection {
  id: string;
  label: string;
  previousLabel: string;
  /** The space it served, now its `origin_space_id`. */
  previousSpaceId: string;
}

/** `where` over the unaliased table. Run with the app stopped: no label lock is taken. */
export async function widenConnectionsToOrgScope(tx: Tx, where: SQL): Promise<WidenedConnection[]> {
  const rows = await tx
    .select({
      id: c.id,
      orgId: c.orgId,
      spaceId: c.spaceId,
      integrationId: c.integrationId,
      userId: c.userId,
      label: c.label,
    })
    .from(c)
    .where(and(where, isNotNull(c.spaceId), isNotNull(c.userId)))
    .orderBy(asc(c.id))
    .for("update");

  const taken = new Map<string, string[]>();
  const widened: WidenedConnection[] = [];
  for (const row of rows) {
    const key = `${row.orgId} ${row.integrationId} ${row.userId}`;
    let labels = taken.get(key);
    if (!labels) {
      labels = (
        await tx
          .select({ label: c.label })
          .from(c)
          .where(
            and(
              eq(c.orgId, row.orgId),
              isNull(c.spaceId),
              eq(c.integrationId, row.integrationId),
              eq(c.userId, row.userId!),
            ),
          )
      ).map((r) => r.label);
      taken.set(key, labels);
    }
    const label = dedupeLabel(row.label, labels, { maxLength: CONNECTION_LABEL_MAX });
    labels.push(label);
    await tx
      .update(c)
      .set({ spaceId: null, originSpaceId: row.spaceId, label, updatedAt: new Date() })
      .where(eq(c.id, row.id));
    widened.push({ id: row.id, label, previousLabel: row.label, previousSpaceId: row.spaceId! });
  }
  return widened;
}
