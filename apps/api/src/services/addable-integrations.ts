// SPDX-License-Identifier: Apache-2.0

/**
 * The integrations an agent may be given in its person's own personal space: those the activation
 * of a package accepts there, on or not, as far as the caller's credential lets it know of them.
 * Everything is read from what the platform stores, in a fixed number of queries.
 */

import type { Context } from "hono";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import {
  isConnectionOptional,
  isRuntimeBoundIntegration,
  isUnauthenticatedIntegration,
  type IntegrationManifest,
  type IntegrationSourceKind,
} from "@appstrate/core/integration";
import { asRecord } from "@appstrate/core/safe-json";
import { db } from "@appstrate/db/client";
import {
  integrationToolApprovals,
  integrationToolSnapshots,
  packages,
  runs,
} from "@appstrate/db/schema";
import { packagesInSight, placementAccessSpaces } from "../lib/package-access.ts";
import { notEphemeralFilter, orgOrSystemFilter } from "../lib/package-helpers.ts";
import { personStanding } from "../lib/person-standing.ts";
import type { AppEnv } from "../types/index.ts";
import { listReachableConnections } from "./integration-connections.ts";
import { sourceKindOrNone } from "./integration-manifest-helpers.ts";
import { readPublishedIntegrationManifests } from "./integration-service.ts";
import {
  judgeToolSpacePolicy,
  loadBlockedTools,
  resolveEffectiveToolCatalog,
} from "./integration-tool-catalog.ts";
import { activeHereSql, placedSql } from "./package-activation.ts";
import { integrationIdentity, type IntegrationIdentity } from "./tool-presentation.ts";

export interface AddableIntegration extends IntegrationIdentity {
  description: string;
  source: IntegrationSourceKind;
  /** On the list of the agent whose run asks. */
  onList: boolean;
  /** Switched on in the personal space. */
  active: boolean;
  /** `connected`: an account of the person serves it there; `not_needed`: it is used without one. */
  account: "connected" | "none" | "not_needed";
  /** The tools an agent may use, as far as they are known. */
  tools: { name: string; description?: string }[];
  /** How many more its server lists that the organization has yet to approve. */
  pendingTools: number;
}

export interface AddableIntegrations {
  integrations: AddableIntegration[];
  /** The run that asks is of its person's assistant, whose list a proposal changes. */
  ofAssistant: boolean;
}

/** The {@link AddableIntegrations} of the person of `c`; `runId`: the run that asks, if any. */
export async function readAddableIntegrations(
  c: Context<AppEnv>,
  runId: string | undefined,
): Promise<AddableIntegrations> {
  const orgId = c.get("orgId");
  const userId = c.get("user").id;
  const ceiling = c.get("scopeCeiling");
  // A role preview acts as nobody: it has no personal space.
  const [standing, agent] = await Promise.all([
    c.get("viewAs")
      ? null
      : personStanding(orgId, userId, { permissions: ceiling ? [...ceiling] : null }),
    readAgentList(orgId, runId),
  ]);
  const { ofAssistant } = agent;
  const personal = standing?.spaces.find((space) => space.personal);
  if (!personal?.permissions.has("integrations:read")) return { integrations: [], ofAssistant };
  const spaceId = personal.space.id;

  const placed = await db
    .select({
      id: packages.id,
      type: packages.type,
      source: packages.source,
      homeSpaceId: packages.homeSpaceId,
      active: sql<boolean>`${activeHereSql(spaceId)}`,
      /** Placed there by the space itself, not derived from a team space of its owner. */
      own: sql<boolean>`${placedSql(spaceId, { derived: false })}`,
    })
    .from(packages)
    .where(
      and(
        eq(packages.type, "integration"),
        orgOrSystemFilter(orgId),
        notEphemeralFilter(),
        placedSql(spaceId),
      ),
    );
  // What comes from a team space is known through that space, which a credential bound to a set
  // may not reach.
  const inSight = await packagesInSight(
    orgId,
    placed.filter((row) => !row.own),
    await placementAccessSpaces(c),
  );
  const known = placed.filter((row) => row.own || inSight.has(row.id));

  // An agent's list pins a published version.
  const { manifests } = await readPublishedIntegrationManifests(
    known.map((row) => row.id),
    orgId,
  );
  const rows = known.flatMap((row) => {
    const manifest = manifests.get(row.id);
    return manifest && !isRuntimeBoundIntegration(manifest) ? [{ ...row, manifest }] : [];
  });
  const connections = (
    await listReachableConnections(
      { spaceId, actor: { type: "user", id: userId } },
      "usable",
      rows.map((row) => row.id),
    )
  ).filter(
    (row) =>
      !row.needsReconnection &&
      Object.hasOwn(manifests.get(row.integrationId)?.auths ?? {}, row.authKey),
  );
  const connected = new Set(connections.map((row) => row.integrationId));
  const catalogs = await readToolCatalogs(
    { orgId, spaceId },
    new Map(rows.map((row) => [row.id, row.manifest])),
    connections.map((row) => row.id),
  );

  return {
    ofAssistant,
    integrations: rows.map(({ manifest, ...row }) => {
      const catalog = catalogs.get(row.id)!;
      return {
        ...integrationIdentity(row.id, manifest),
        description: typeof manifest.description === "string" ? manifest.description : "",
        source: sourceKindOrNone(manifest),
        onList: agent.list.has(row.id),
        active: row.active,
        account: connected.has(row.id)
          ? "connected"
          : isUnauthenticatedIntegration(manifest) || isConnectionOptional(manifest)
            ? "not_needed"
            : "none",
        tools: catalog.flatMap(({ name, description, status }) =>
          status === "available" ? [{ name, ...(description ? { description } : {}) }] : [],
        ),
        pendingTools: catalog.filter(({ status }) => status === "pending").length,
      };
    }),
  };
}

/** The integrations the agent of `runId` is given, and whether it is its person's assistant. */
async function readAgentList(orgId: string, runId: string | undefined) {
  const [run] =
    runId === undefined
      ? []
      : await db
          .select({
            ofAssistant: runs.ofAssistant,
            versions: runs.resolvedIntegrationVersions,
            manifest: packages.draftManifest,
          })
          .from(runs)
          .leftJoin(packages, eq(packages.id, runs.packageId))
          .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)))
          .limit(1);
  // The assistant has no version but its draft, the list its owner sees and changes; any other
  // agent runs the list its run was launched with.
  const list = run?.ofAssistant
    ? parseManifestIntegrations(asRecord(run.manifest)).map(({ id }) => id)
    : Object.keys(run?.versions ?? {});
  return { ofAssistant: run?.ofAssistant ?? false, list: new Set(list) };
}

/** The tools of each of `manifests` as the space's policy judges the last stored listings. */
async function readToolCatalogs(
  scope: { orgId: string; spaceId: string },
  manifests: ReadonlyMap<string, IntegrationManifest>,
  connectionIds: readonly string[],
) {
  const ids = [...manifests.keys()];
  if (ids.length === 0) return new Map<string, never[]>();
  const [approvals, blocks, snapshots] = await Promise.all([
    db
      .select({
        packageId: integrationToolApprovals.packageId,
        tool_name: integrationToolApprovals.toolName,
        fingerprint: integrationToolApprovals.fingerprint,
      })
      .from(integrationToolApprovals)
      .where(
        and(
          eq(integrationToolApprovals.orgId, scope.orgId),
          inArray(integrationToolApprovals.packageId, ids),
        ),
      )
      .orderBy(desc(integrationToolApprovals.approvedAt)),
    loadBlockedTools(scope, ids),
    db
      .select({
        packageId: integrationToolSnapshots.packageId,
        connectionId: integrationToolSnapshots.connectionId,
        truncated: integrationToolSnapshots.truncated,
        // A definition's schemas are most of a listing, and none is read here.
        tools: sql`(
          SELECT coalesce(jsonb_agg(
            (tool - 'definition') ||
            jsonb_build_object('definition', jsonb_build_object('description', tool->'definition'->'description'))
          ), '[]'::jsonb)
          FROM jsonb_array_elements(${integrationToolSnapshots.tools}) tool
        )`.mapWith(integrationToolSnapshots.tools),
      })
      .from(integrationToolSnapshots)
      .where(
        and(
          eq(integrationToolSnapshots.orgId, scope.orgId),
          inArray(integrationToolSnapshots.packageId, ids),
          or(
            isNull(integrationToolSnapshots.connectionId),
            connectionIds.length > 0
              ? inArray(integrationToolSnapshots.connectionId, [...connectionIds])
              : undefined,
          ),
        ),
      ),
  ]);
  const approvalsOf = Map.groupBy(approvals, (row) => row.packageId);
  const snapshotsOf = Map.groupBy(snapshots, (row) => row.packageId);
  return new Map(
    [...manifests].map(([id, manifest]) => {
      const listed = snapshotsOf.get(id) ?? [];
      // The shared listing stands in for the accounts only when none of them has one.
      const ofAccounts = listed.filter((row) => row.connectionId !== null);
      return [
        id,
        resolveEffectiveToolCatalog({
          integration: manifest,
          policy: judgeToolSpacePolicy(
            {
              approvals: approvalsOf.get(id) ?? [],
              blocks: blocks.get(id) ?? [],
              organizationBlocks: [],
            },
            manifest,
          ),
          snapshots: ofAccounts.length > 0 ? ofAccounts : listed,
        }),
      ] as const;
    }),
  );
}
