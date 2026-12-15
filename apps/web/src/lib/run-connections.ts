// SPDX-License-Identifier: Apache-2.0

import type { EnrichedRun } from "@appstrate/shared-types";
import { causeSentence } from "./launch-warnings";

export type ConnectionUsed = NonNullable<EnrichedRun["connections_used"]>[number];

/**
 * Several snapshot entries can share an `integration_package_id`; the resolver's orders are kept.
 * The integrations the run started without follow, with no connection.
 */
export function groupByIntegration(
  used: ConnectionUsed[],
  unboundIds: readonly string[] = [],
): [string, ConnectionUsed[]][] {
  const groups = new Map<string, ConnectionUsed[]>();
  for (const c of used) {
    const bucket = groups.get(c.integration_package_id);
    if (bucket) bucket.push(c);
    else groups.set(c.integration_package_id, [c]);
  }
  for (const id of unboundIds) if (!groups.has(id)) groups.set(id, []);
  return [...groups.entries()];
}

/** A layer the organization's pin or default bound, in the organization's words (`level`). */
const ORGANIZATION_SOURCE_KEYS: Partial<Record<ConnectionUsed["source"], string>> = {
  admin_pin: "run.connSourceOrganization.admin_pin",
  org_default_enforced: "run.connSourceOrganization.org_default_enforced",
  org_default: "run.connSourceOrganization.org_default",
};

/**
 * The `agents` key naming the layer that bound a connection: the organization's pin or default
 * when its `level` says so, else the layer's own (the space's, on a run recorded before `level`).
 */
export function connectionSourceKey(connection: Pick<ConnectionUsed, "source" | "level">): string {
  return (
    (connection.level === "organization" && ORGANIZATION_SOURCE_KEYS[connection.source]) ||
    `run.connSource.${connection.source}`
  );
}

export interface RunConnectionRow {
  integrationId: string;
  /** Empty when the run started without it. */
  bound: ConnectionUsed[];
  /** Why it started without a connection, in the launch toast's words; `null` when bound. */
  unboundCause: string | null;
  /** Unbound, yet called without a credential: the run used it. */
  servedWithoutConnection: boolean;
}

/** One row per integration bound, then one per declared integration the run started without (`connections_used` cannot carry those). */
export function runConnectionRows(
  run: Pick<EnrichedRun, "connections_used" | "integrations_unbound">,
): RunConnectionRow[] {
  const unbound = new Map(
    (run.integrations_unbound ?? []).map((u) => [u.integration_package_id, u]),
  );
  return groupByIntegration(run.connections_used ?? [], [...unbound.keys()]).map(
    ([integrationId, bound]) => {
      const u = bound.length === 0 ? unbound.get(integrationId) : undefined;
      return {
        integrationId,
        bound,
        unboundCause: u ? causeSentence(u) : null,
        servedWithoutConnection: u?.code === "integration_served_without_connection",
      };
    },
  );
}
