// SPDX-License-Identifier: Apache-2.0

/**
 * The integrations an agent may be given in its person's own personal space: those the activation
 * of a package accepts there, on or not, as far as the caller's credential lets it know of them.
 * Everything is read from what the platform stores, in a fixed number of queries.
 */

import type { Context } from "hono";
import { and, eq, inArray, sql } from "drizzle-orm";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import {
  displayAccountId,
  isConnectionOptional,
  isRuntimeBoundIntegration,
  isUnauthenticatedIntegration,
  replacedByIntegration,
  type IntegrationManifest,
  type IntegrationSourceKind,
} from "@appstrate/core/integration";
import { packageSightPermissions } from "@appstrate/core/permissions";
import { asRecord } from "@appstrate/core/safe-json";
import { db } from "@appstrate/db/client";
import { packages, runs } from "@appstrate/db/schema";
import { placementAccessSpaces, type PackageAccessSpace } from "../lib/package-access.ts";
import { notEphemeralFilter, orgOrSystemFilter } from "../lib/package-helpers.ts";
import { personStanding } from "../lib/person-standing.ts";
import type { AppEnv } from "../types/index.ts";
import { listReachableConnections } from "./integration-connections.ts";
import { sourceKindOrNone } from "./integration-manifest-helpers.ts";
import { readPublishedIntegrationManifests } from "./integration-service.ts";
import { loadEffectiveToolCatalogs } from "./integration-tool-catalog.ts";
import { activeHereSql, placedSql } from "./package-activation.ts";
import { listPackagePlacements } from "./space-packages.ts";
import { integrationIdentity, type IntegrationIdentity } from "./tool-presentation.ts";

/** An account of the person, as a proposal chooses one. */
export interface AccountFacts {
  id: string;
  label: string;
  /** `to_replace`: it no longer signs in, and nothing tells which account it is to reconnect it. */
  state: "connected" | "needs_reconnection" | "to_replace";
}

/** An integration that can be put on an agent's list and switched on in its person's own space. */
export interface AddableFacts extends IntegrationIdentity {
  /** Of the published version a list pins. */
  manifest: IntegrationManifest;
  description: string;
  source: IntegrationSourceKind;
  /** The integration its publisher recommends in its place, by package id. */
  replacedBy: string | null;
  /** Switched on in the personal space. */
  active: boolean;
  /**
   * `connected`: an account of the person serves it there; `needs_reconnection`: they have some, and
   * none signs in any more; `not_needed`: it is used without one.
   */
  account: "connected" | "needs_reconnection" | "none" | "not_needed";
  accounts: AccountFacts[];
  /** The personal space, where an account is connected; absent: out of the credential's reach. */
  connectIn?: string;
  /** The tools an agent may use, as far as they are known. */
  tools: { name: string; description?: string }[];
  /** How many more its server lists that the organization has yet to approve. */
  pendingTools: number;
}

export interface AddableIntegration extends AddableFacts {
  /** On the list of the agent whose run asks. */
  onList: boolean;
}

export interface AddableIntegrations {
  integrations: AddableIntegration[];
  /** The run that asks is of its person's assistant. */
  ofAssistant: boolean;
}

/**
 * Whether an assistant is given the integrations of its list, by what its person holds in their own
 * space: what a card that changes that list asks of them too.
 */
export const mayTakeIntegrations = (own: ReadonlySet<string>): boolean => own.has("agents:run");

/**
 * Why nothing can be proposed of an integration none of whose tools is known to be usable; `null`:
 * a proposal lists its server.
 */
export function whyNoTool({
  source,
  account,
  pendingTools,
}: Pick<AddableFacts, "source" | "account" | "pendingTools">): string | null {
  if (pendingTools > 0) {
    return "every tool its server lists waits for the approval of someone who manages the organization's integrations";
  }
  if (source !== "remote") {
    return "it declares no tool that can be used: only the person can choose one, on your page";
  }
  return account === "none" || account === "needs_reconnection"
    ? "its tools are known once an account signs in"
    : null;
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
    c.get("viewAs") ? null : personStanding(orgId, userId),
    readAgentList(orgId, runId),
  ]);
  const { ofAssistant, list } = agent;
  const personal = standing?.spaces.find((space) => space.personal);
  const own: ReadonlySet<string> = personal?.permissions ?? new Set();
  const permissions = ceiling ? own.intersection(ceiling) : own;
  if (!personal || !permissions.has("integrations:read")) {
    return { integrations: [], ofAssistant };
  }
  const facts = await readAddableFacts({ orgId, spaceId: personal.space.id }, userId, {
    permissions,
    spaces: await placementAccessSpaces(c),
  });
  return {
    ofAssistant,
    integrations: facts.map((integration) => ({
      ...integration,
      onList: list.has(integration.integration_package_id),
    })),
  };
}

/** What a credential lets who holds it know of a person's own personal space. */
export interface AddableSight {
  /** What it holds in that space. */
  permissions: ReadonlySet<string>;
  /** The spaces it reaches: what a team space shares with the personal one is known through it. */
  spaces: readonly Pick<PackageAccessSpace, "id" | "permissions">[];
}

/**
 * The integrations the activation of a package accepts in `scope`, the personal space of `userId`,
 * on or not, as far as `sight` lets know of them; of `ids` alone when given.
 */
export async function readAddableFacts(
  { orgId, spaceId }: { orgId: string; spaceId: string },
  userId: string,
  sight: AddableSight,
  ids?: readonly string[],
): Promise<AddableFacts[]> {
  if (!sight.permissions.has("integrations:read") || ids?.length === 0) return [];
  const placed = await db
    .select({
      id: packages.id,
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
        ids && inArray(packages.id, [...ids]),
      ),
    );
  const seeing = packageSightPermissions("integration");
  const shared = await listPackagePlacements(
    orgId,
    placed.flatMap((row) => (row.own ? [] : [row.id])),
    sight.spaces.flatMap(({ id, permissions }) =>
      seeing.some((permission) => permissions.has(permission)) ? [id] : [],
    ),
    "integration",
  );
  const inSight = new Set(shared.map((row) => row.packageId));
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
  ).filter((row) => Object.hasOwn(manifests.get(row.integrationId)?.auths ?? {}, row.authKey));
  const accountsOf = Map.groupBy(connections, (row) => row.integrationId);
  const catalogs = await loadEffectiveToolCatalogs(
    { orgId, spaceId },
    new Map(rows.map((row) => [row.id, row.manifest])),
    [null, ...connections.flatMap((row) => (row.needsReconnection ? [] : [row.id]))],
  );

  const reached = sight.spaces.some((space) => space.id === spaceId);
  return rows.map(({ id, active, manifest }) => {
    const { catalog } = catalogs.get(id)!;
    const accounts = accountsOf.get(id) ?? [];
    return {
      ...integrationIdentity(id, manifest),
      manifest,
      description: typeof manifest.description === "string" ? manifest.description : "",
      source: sourceKindOrNone(manifest),
      replacedBy: replacedByIntegration(manifest),
      active,
      account:
        accounts.length > 0
          ? accounts.every((row) => row.needsReconnection)
            ? "needs_reconnection"
            : "connected"
          : isUnauthenticatedIntegration(manifest) || isConnectionOptional(manifest)
            ? "not_needed"
            : "none",
      accounts: accounts.map((row) => ({
        id: row.id,
        label: row.label,
        state: !row.needsReconnection
          ? "connected"
          : displayAccountId(row.accountId) === null
            ? "to_replace"
            : "needs_reconnection",
      })),
      ...(reached ? { connectIn: spaceId } : {}),
      tools: catalog.flatMap(({ name, description, status }) =>
        status === "available" ? [{ name, ...(description ? { description } : {}) }] : [],
      ),
      pendingTools: catalog.filter(({ status }) => status === "pending").length,
    };
  });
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
