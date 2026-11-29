// SPDX-License-Identifier: Apache-2.0

/**
 * Pre-deploy measurement for the closed remote tool catalog.
 *
 * On a REMOTE integration whose manifest does not set `allow_undeclared_tools: true`, a tool the
 * manifest does not declare (not a `tools_policy` key) is unusable until a space approves it. An
 * agent that selects such a tool by name loses it at deploy; this reports those selections, and,
 * from the recorded `integration_tool_snapshots`, the tools servers list that no package declares.
 *
 * Catalog logic is not re-implemented: closedness is `isClosedRemoteCatalog`, the declared surface
 * `resolveIntegrationToolCatalog`, the withheld names `hiddenToolNames`. The integration manifest an
 * artifact is judged against is the one a run resolves from the agent's pin (`resolveRunIntegrationVersions`),
 * falling back to the integration's draft like the other freeze-point validators.
 *
 * Not covered: a schedule's `dependency_overrides` (they repoint an integration version per
 * schedule); the audit judges each artifact on its own pins.
 *
 * CLI wrapper: `scripts/audit-undeclared-tool-selections.ts`. Read-only.
 */

import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import {
  hiddenToolNames,
  resolveIntegrationToolCatalog,
  type IntegrationManifest,
} from "@appstrate/core/integration";
import { db, toRows } from "@appstrate/db/client";
import { integrationToolSnapshots, packageVersions, packages } from "@appstrate/db/schema";
import { eq, sql } from "drizzle-orm";

import {
  getOrgWideIntegrationManifest,
  resolveRunIntegrationVersions,
  type IntegrationManifestCache,
} from "./integration-service.ts";
import { isClosedRemoteCatalog } from "./integration-tool-catalog.ts";
import { readPackageToolSnapshots } from "./integration-tool-snapshot-reads.ts";
import { placedSpaceIds } from "./package-placement.ts";
import { isPackageActiveHere } from "./space-packages.ts";

export interface UndeclaredSelection {
  orgId: string;
  packageId: string;
  /** `draft`, or the published version label. */
  artifact: string;
  integrationId: string;
  /** Selected tool names that are neither declared nor hidden. */
  tools: string[];
  /** Spaces where the agent is placed AND switched on. */
  activeIn: string[];
}

export interface UndeclaredListed {
  orgId: string;
  integrationId: string;
  /** A system package (`org_id` NULL), whose snapshots are recorded per organization. */
  system: boolean;
  /** Names a server listed that the manifest neither declares nor hides. */
  tools: string[];
  count: number;
}

export interface UndeclaredToolAudit {
  selections: UndeclaredSelection[];
  /** Empty before the first snapshot is recorded — normal before the first deploy. */
  undeclaredListed: UndeclaredListed[];
  /**
   * Whether `integration_tool_snapshots` exists. The release that creates it is the one this audit
   * runs before: on a pre-deploy database `undeclaredListed` is not measured, it runs after the deploy.
   */
  snapshotTable: boolean;
}

/** Whether the snapshot table exists yet (it does from the migration that introduces it on). */
export async function snapshotTableExists(): Promise<boolean> {
  const [row] = toRows<{ present: boolean }>(
    await db.execute(
      sql`SELECT to_regclass('public.integration_tool_snapshots') IS NOT NULL AS present`,
    ),
  );
  return row?.present === true;
}

/** Names of `selected` that the manifest neither declares nor hides, each once. */
function undeclaredAmong(manifest: IntegrationManifest, selected: readonly string[]): string[] {
  const declared = new Set(
    resolveIntegrationToolCatalog({ integration: manifest }).map((e) => e.name),
  );
  const hidden = hiddenToolNames(manifest);
  return [...new Set(selected)].filter((name) => !declared.has(name) && !hidden.has(name));
}

export async function auditUndeclaredToolSelections(
  deps: { snapshotTableExists: () => Promise<boolean> } = { snapshotTableExists },
): Promise<UndeclaredToolAudit> {
  const audit: UndeclaredToolAudit = {
    selections: [],
    undeclaredListed: [],
    snapshotTable: await deps.snapshotTableExists(),
  };

  const agents = await db
    .select({ id: packages.id, orgId: packages.orgId, draftManifest: packages.draftManifest })
    .from(packages)
    .where(eq(packages.type, "agent"));

  for (const agent of agents) {
    // System agents carry `orgId: null` and are not org artifacts.
    if (!agent.orgId) continue;
    const orgId = agent.orgId;

    const versions = await db
      .select({ version: packageVersions.version, manifest: packageVersions.manifest })
      .from(packageVersions)
      .where(eq(packageVersions.packageId, agent.id));

    const manifestByLabel = new Map<string, Record<string, unknown>>();
    const draft = asRecord(agent.draftManifest);
    if (draft) manifestByLabel.set("draft", draft);
    for (const v of versions) {
      const m = asRecord(v.manifest);
      if (m) manifestByLabel.set(v.version, m);
    }

    // Same activation rule as the empty-selection audit: placed (or offered) AND switched on.
    const activeIn: string[] = [];
    for (const spaceId of await placedSpaceIds(orgId, agent.id)) {
      if (await isPackageActiveHere({ orgId, spaceId }, agent.id)) activeIn.push(spaceId);
    }

    for (const [artifact, manifest] of manifestByLabel) {
      // Only an explicit list can name an undeclared tool. A "*" wildcard is already refused on a
      // closed remote catalog, so it is not a selection this audit has to count.
      const entries = parseManifestIntegrations(manifest).filter((e) => Array.isArray(e.tools));
      if (entries.length === 0) continue;

      const cache: IntegrationManifestCache = new Map();
      await resolveRunIntegrationVersions({ agentManifest: manifest, orgId, manifestCache: cache });

      for (const entry of entries) {
        const pinned = await cache.get(entry.id);
        const integration =
          pinned?.ok === true
            ? pinned.manifest
            : await getOrgWideIntegrationManifest(orgId, entry.id);
        if (!integration || !isClosedRemoteCatalog(integration)) continue;
        const tools = undeclaredAmong(integration, entry.tools as string[]);
        if (tools.length === 0) continue;
        audit.selections.push({
          orgId,
          packageId: agent.id,
          artifact,
          integrationId: entry.id,
          tools,
          activeIn: [...activeIn],
        });
      }
    }
  }

  if (!audit.snapshotTable) return audit;

  // Driven by the snapshots, not by org-owned packages: system integrations (`org_id` NULL) are
  // the main closed catalogs and their snapshots are recorded per organization.
  const targets = await db
    .selectDistinct({
      orgId: integrationToolSnapshots.orgId,
      packageId: integrationToolSnapshots.packageId,
      packageOrgId: packages.orgId,
    })
    .from(integrationToolSnapshots)
    .innerJoin(packages, eq(packages.id, integrationToolSnapshots.packageId));

  for (const target of targets) {
    const manifest = await getOrgWideIntegrationManifest(target.orgId, target.packageId);
    if (!manifest || !isClosedRemoteCatalog(manifest)) continue;

    const snapshots = await readPackageToolSnapshots(target);
    const listed = snapshots.flatMap((s) => s.tools.map((t) => t.name));
    const tools = undeclaredAmong(manifest, listed).sort();
    if (tools.length === 0) continue;
    audit.undeclaredListed.push({
      orgId: target.orgId,
      integrationId: target.packageId,
      system: target.packageOrgId === null,
      tools,
      count: tools.length,
    });
  }

  return audit;
}

/** jsonb read: narrow rather than cast, per the repo's JSONB convention. */
function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}
