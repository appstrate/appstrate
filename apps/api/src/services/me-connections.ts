// SPDX-License-Identifier: Apache-2.0

/**
 * Unified user-scope connection aggregator backing `GET /api/me/connections`.
 *
 * Returns integration connections in a single shape, grouped by their
 * "source" (the package they connect to).
 *
 * Scope depends on the caller's principal, not just their identity:
 *   - A `person` principal crosses orgs and spaces — the connection list
 *     belongs to the person, not to any single org context — unless its
 *     credential carries a space allowlist (the chat's bearer), which binds it
 *     like a delegated one to that org and those spaces.
 *   - A `delegated` principal authenticates as its issuer but is bound; its
 *     listing is hard-scoped to that binding at the SQL level so a leaked
 *     credential can never enumerate the issuer's connections elsewhere
 *     ({@link ConnectionPrincipal}).
 */

import { db } from "@appstrate/db/client";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import {
  spacePackages,
  integrationConnections,
  integrationPins,
  organizationMembers,
  organizations,
  packages,
  schedules,
  spaces,
} from "@appstrate/db/schema";
import { actorFilter, type Actor } from "../lib/actor.ts";
import { displayAccountId, type IntegrationManifest } from "@appstrate/core/integration";
import { boundSpacesOf, type ConnectionPrincipal } from "../lib/connection-principal.ts";
import type { MeConnectionEntry, MeConnectionSourceGroup } from "@appstrate/shared-types";
import { asRecord } from "@appstrate/core/safe-json";
import { toISORequired } from "../lib/date-helpers.ts";
import {
  getPackageDisplayName,
  notEphemeralFilter,
  orgOrSystemFilter,
} from "../lib/package-helpers.ts";
import { activeHereSql } from "./package-activation.ts";
import { listPackagePlacements } from "./space-packages.ts";
import { readOAuthClientRegistrations, reconnectMethods } from "./reconnect-methods.ts";
import { usesAutoProvisionedClient } from "./integration-manifest-helpers.ts";
import { resolveSpaceDefaults } from "./oauth-clients.ts";
import { spacesClientsReach } from "./oauth-client-reach.ts";
import {
  governingIntegrationManifest,
  readPublishedIntegrationManifests,
} from "./integration-service.ts";
import { placementRowJoin } from "./package-placement.ts";
import {
  connectionLocks,
  connectionReach,
  connectionViewOf,
  loadConnectionShares,
  planConnectionForget,
  spacesConnectionsAreUsedIn,
} from "./integration-connections.ts";
import { pinLayer, schedulesLeftUnnamedWithout } from "./schedules-named-by-layer.ts";
import {
  connectionActions,
  meConnectionAuthorityFilter,
  withinSpaces,
  ownUsableInSpace,
  type ConnectionCaller,
} from "./connection-reach.ts";
import { shareableSpaces } from "./connection-shares.ts";
import { listSpacesForPrincipal } from "./space-lookup.ts";
import { spacePermissions } from "../lib/space-role.ts";
import type { OrgRole } from "@appstrate/core/permissions";

/** The same binding over `schedules`, which carry both columns. */
function scheduleAuthorityFilter(principal: ConnectionPrincipal): SQL | undefined {
  const { binding } = principal;
  if (!binding) return undefined;
  return and(
    eq(schedules.orgId, binding.orgId),
    withinSpaces(binding.spaceIds, (spaceId) => eq(schedules.spaceId, spaceId)),
  );
}

/** Its spaces over member pins — a pin of the connection is in the connection's org already. */
function pinAuthorityFilter(principal: ConnectionPrincipal): SQL | undefined {
  return withinSpaces(boundSpacesOf(principal), (spaceId) => eq(integrationPins.spaceId, spaceId));
}

/**
 * The integration ids ONE agent's draft manifest declares, projected as a
 * `text[]` — so the reuse count below never pulls a whole `draft_manifest`
 * across the wire, and needs no LATERAL join outside the query builder.
 */
const declaredIntegrationIds = sql<string[]>`ARRAY(
  SELECT jsonb_object_keys(
    COALESCE(${packages.draftManifest} -> 'dependencies' -> 'integrations', '{}'::jsonb)
  )
)`;

/**
 * For each of the user's rows, the spaces they run agents in (`agents:run`) where the row is
 * {@link ownUsableInSpace}: one listing per org, one query per space, never one per connection.
 */
async function spacesServedToOwner(
  actor: Actor,
  orgRoles: ReadonlyMap<string, OrgRole>,
): Promise<{ byConnection: Map<string, string[]>; orgOfSpace: Map<string, string> }> {
  const byConnection = new Map<string, string[]>();
  const orgOfSpace = new Map<string, string>();
  if (actor.type !== "user") return { byConnection, orgOfSpace };
  const listed = await Promise.all(
    [...orgRoles].map(([orgId, role]) => listSpacesForPrincipal(orgId, role, actor.id, actor.id)),
  );
  const runnable = listed
    .flat()
    .filter(({ role }) => spacePermissions(role).has("agents:run"))
    .map(({ space }) => space);
  await Promise.all(
    runnable.map(async (space) => {
      const usable = await db
        .select({ id: integrationConnections.id })
        .from(integrationConnections)
        .where(ownUsableInSpace(space.id, actor));
      if (usable.length > 0) orgOfSpace.set(space.id, space.orgId);
      for (const { id } of usable) {
        byConnection.set(id, [...(byConnection.get(id) ?? []), space.id]);
      }
    }),
  );
  return { byConnection, orgOfSpace };
}

/**
 * Choose a space where the hosted session can open: the caller may connect there, the integration
 * is placed there, the row serves its owner there, the connect manifest still declares the row's
 * auth, and an OAuth auth needing a registered client resolves one there (`resolveSpaceDefaults`:
 * several clients and no default is the connect's 409) that reaches every space the row is used
 * in (else the reconnect's 409 `client_reach_too_narrow`). The row's own or origin space first.
 * A bounded number of statements per organization, whatever the number of rows and spaces.
 */
async function reconnectSpaces(
  caller: ConnectionCaller,
  rows: readonly {
    connectionId: string;
    orgId: string;
    packageId: string;
    authKey: string;
    userId: string | null;
    endUserId: string | null;
    spaceId: string | null;
    originSpaceId: string | null;
    accountId: string;
  }[],
  orgRoles: ReadonlyMap<string, OrgRole>,
  drafts: ReadonlyMap<string, unknown>,
): Promise<Map<string, string>> {
  const renewable = rows.filter((r) => connectionActions(r, caller, false).includes("reconnect"));
  const byOrg = Map.groupBy(renewable, (row) => row.orgId);
  const out = new Map<string, string>();
  const actor = caller.principal.actor;
  await Promise.all(
    [...byOrg].map(async ([orgId, connections]) => {
      const seen = await caller.spacesSeen(orgId, orgRoles.get(orgId));
      const spaceIds = seen
        .filter((s) => s.permissions.has("integrations:connect"))
        .map((s) => s.id);
      if (!spaceIds.length) return;
      const packageIds = [...new Set(connections.map((r) => r.packageId))];
      const [placements, published, registrations, defaultOf, usedIn] = await Promise.all([
        listPackagePlacements(orgId, packageIds, spaceIds, "integration"),
        readPublishedIntegrationManifests(packageIds, orgId),
        readOAuthClientRegistrations(orgId, packageIds, spaceIds),
        resolveSpaceDefaults(orgId, packageIds, spaceIds),
        spacesConnectionsAreUsedIn(
          db,
          connections.map((r) => ({ ...r, id: r.connectionId })),
        ),
      ]);
      const manifests = new Map<string, IntegrationManifest>();
      for (const id of packageIds) {
        const manifest = governingIntegrationManifest(id, published, drafts.get(id));
        if (manifest) manifests.set(id, manifest);
      }
      const ids = connections.map((r) => r.connectionId);
      const servedIn = new Map<string, Set<string>>();
      await Promise.all(
        [...new Set(placements.map((p) => p.spaceId))].map(async (spaceId) => {
          const usable = await db
            .select({ id: integrationConnections.id })
            .from(integrationConnections)
            .where(and(inArray(integrationConnections.id, ids), ownUsableInSpace(spaceId, actor)));
          for (const { id } of usable)
            servedIn.set(id, (servedIn.get(id) ?? new Set()).add(spaceId));
        }),
      );
      const byPackage = Map.groupBy(placements, (p) => p.packageId);
      const methodAvailable = reconnectMethods(manifests, registrations);
      const defaults = new Map<string, string | null>();
      for (const row of connections) {
        for (const p of byPackage.get(row.packageId) ?? []) {
          defaults.set(
            `${p.spaceId} ${row.connectionId}`,
            defaultOf(p.spaceId, row.packageId, row.authKey),
          );
        }
      }
      const defaultIds = [...new Set([...defaults.values()].filter((id) => id !== null))];
      const usedSpaces = [...new Set([...usedIn.values()].flat())];
      const reach =
        defaultIds.length > 0 && usedSpaces.length > 0
          ? await spacesClientsReach(db, defaultIds, usedSpaces)
          : new Map<string, string[]>();
      for (const row of connections) {
        const manifest = manifests.get(row.packageId);
        const auth = manifest?.auths?.[row.authKey];
        if (!manifest || !auth) continue;
        const needsClient = auth.type === "oauth2" && !usesAutoProvisionedClient(manifest, auth);
        const used = usedIn.get(row.connectionId) ?? [];
        const preferred = row.spaceId ?? row.originSpaceId;
        const spaceId = (byPackage.get(row.packageId) ?? [])
          .map((p) => p.spaceId)
          .filter((spaceId) => {
            if (!servedIn.get(row.connectionId)?.has(spaceId)) return false;
            if (!methodAvailable(row.packageId, row.authKey, spaceId)) return false;
            if (!needsClient) return true;
            const client = defaults.get(`${spaceId} ${row.connectionId}`);
            return !!client && used.every((id) => reach.get(client)?.includes(id));
          })
          .sort((a, b) => Number(b === preferred) - Number(a === preferred))[0];
        if (spaceId) out.set(row.connectionId, spaceId);
      }
    }),
  );
  return out;
}

/**
 * Every connection the caller owns, within its credential's binding, grouped by integration; the
 * connections of a group keep the order of the query. The route derives the principal from the
 * credential, so a delegated credential is scoped to its own binding while a `person` principal
 * keeps the cross-org dashboard view. Groups sorted by display name.
 */
export async function listMeConnections(
  caller: ConnectionCaller,
): Promise<MeConnectionSourceGroup[]> {
  const principal = caller.principal;
  const actor = principal.actor;
  const rows = await db
    .select({
      connectionId: integrationConnections.id,
      packageId: integrationConnections.integrationId,
      authKey: integrationConnections.authKey,
      accountId: integrationConnections.accountId,
      orgId: integrationConnections.orgId,
      userId: integrationConnections.userId,
      endUserId: integrationConnections.endUserId,
      spaceId: integrationConnections.spaceId,
      originSpaceId: integrationConnections.originSpaceId,
      allTeamSpaces: integrationConnections.allTeamSpaces,
      scopesGranted: integrationConnections.scopesGranted,
      requestedScopes: integrationConnections.requestedScopes,
      needsReconnection: integrationConnections.needsReconnection,
      needsReconnectionCause: integrationConnections.needsReconnectionCause,
      needsReconnectionAt: integrationConnections.needsReconnectionAt,
      expiresAt: integrationConnections.expiresAt,
      label: integrationConnections.label,
      identityClaims: integrationConnections.identityClaims,
      createdAt: integrationConnections.createdAt,
    })
    .from(integrationConnections)
    .where(and(actorFilter(actor, integrationConnections), meConnectionAuthorityFilter(principal)));

  if (rows.length === 0) return [];

  // Resolve org display names
  const uniqueOrgIds = [...new Set(rows.map((r) => r.orgId))];
  const orgRows = await db
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .where(inArray(organizations.id, uniqueOrgIds));
  const orgNameMap = new Map(orgRows.map((o) => [o.id, o.name]));

  // For dashboard users, additionally filter to orgs they're still a member of.
  // (An integration connection survives the user leaving the org via on-delete cascade,
  // but if no cascade fired we still don't want stale rows.)
  const orgRoles = new Map<string, OrgRole>();
  if (actor.type === "user") {
    const memberOrgs = await db
      .select({ orgId: organizationMembers.orgId, role: organizationMembers.role })
      .from(organizationMembers)
      .where(eq(organizationMembers.userId, actor.id));
    const memberRoles = new Map(memberOrgs.map((m) => [m.orgId, m.role]));
    for (const id of uniqueOrgIds) {
      const role = memberRoles.get(id);
      if (role) orgRoles.set(id, role);
      else orgNameMap.delete(id);
    }
  }

  const shares = await loadConnectionShares(
    db,
    rows.map((r) => r.connectionId),
  );
  const reaches = new Map(
    rows.map((r) => [
      r.connectionId,
      connectionReach(r, connectionViewOf(principal, r, null, shares.get(r.connectionId) ?? [])),
    ]),
  );
  // The shares each row's caller sees (all of them, or its bound space's).
  const sharesOf = (connectionId: string) => reaches.get(connectionId)!.shared_space_ids ?? [];
  // The spaces each row reaches by name: its home (its space, else its origin) and its shares.
  const reachedSpaces = (r: (typeof rows)[number]) => {
    const home = r.spaceId ?? reaches.get(r.connectionId)!.origin_space_id ?? null;
    return [...new Set([...(home ? [home] : []), ...sharesOf(r.connectionId)])];
  };
  const shareable = await shareableSpaces(
    caller,
    rows.map((r) => ({ ...r, id: r.connectionId })),
    orgRoles,
  );
  const uniqueSpaceIds = [...new Set(rows.flatMap(reachedSpaces))];
  const spaceRows =
    uniqueSpaceIds.length === 0
      ? []
      : await db
          .select({ id: spaces.id, name: spaces.name, orgId: spaces.orgId })
          .from(spaces)
          .where(inArray(spaces.id, uniqueSpaceIds));
  const spaceById = new Map(spaceRows.map((sp) => [sp.id, sp]));
  const spaceRef = (id: string | null) => {
    const sp = id ? spaceById.get(id) : undefined;
    return sp ? { id: sp.id, name: sp.name } : null;
  };

  // Resolve integration display names + icons
  const uniquePackageIds = [...new Set(rows.map((r) => r.packageId))];
  const pkgRows = await db
    .select({ id: packages.id, draftManifest: packages.draftManifest })
    .from(packages)
    .where(inArray(packages.id, uniquePackageIds));

  const renewIn = await reconnectSpaces(
    caller,
    rows,
    orgRoles,
    new Map(pkgRows.map((pkg) => [pkg.id, pkg.draftManifest])),
  );
  const packageInfo = new Map<string, { displayName: string; logo: string }>();
  for (const pkg of pkgRows) {
    const manifest = asRecord(pkg.draftManifest);
    packageInfo.set(pkg.id, {
      displayName: getPackageDisplayName(pkg),
      logo: typeof manifest.icon === "string" ? manifest.icon : "",
    });
  }

  // Where a row serves agents: for the owner, every space they run in that it is usable in (within
  // the spaces a bound person's credential names); for a delegated credential, its home and shares
  // within the binding. Share targets count either way.
  const served =
    principal.kind === "person"
      ? await spacesServedToOwner(actor, orgRoles)
      : { byConnection: new Map<string, string[]>(), orgOfSpace: new Map<string, string>() };
  const bound = boundSpacesOf(principal);
  const servingSpaces = (r: (typeof rows)[number]) =>
    principal.kind === "person"
      ? [
          ...new Set([
            ...(served.byConnection.get(r.connectionId) ?? []),
            ...sharesOf(r.connectionId),
          ]),
        ].filter((id) => bound === null || bound.includes(id))
      : reachedSpaces(r);
  const orgOfSpace = new Map([
    ...spaceRows.map((sp) => [sp.id, sp.orgId] as const),
    ...served.orgOfSpace,
  ]);
  const countedSpaces = [...new Set(rows.flatMap(servingSpaces))].flatMap((id) => {
    const orgId = orgOfSpace.get(id);
    return orgId ? [{ id, orgId }] : [];
  });

  // Count the agents each space RUNS that declare this integration in their
  // dependencies — "reused by N agents" is a statement about runs, so the
  // question is the ONE activation rule ({@link activeHereSql}) and not the
  // presence of a `space_packages` row: a deactivated agent executes nowhere
  // and reuses nothing.
  //
  // That rule is per-space, so this is ONE query per space a row serves
  // (never per connection, never per integration), written in
  // the query builder so the predicate is CONJOINED rather than hand-copied
  // into SQL — a hand copy is the drift this rule exists to remove. An agent run
  // in two of a row's spaces is one agent.
  const agentsBySpace = new Map(
    await Promise.all(
      countedSpaces.map(
        async (sp) =>
          [
            sp.id,
            await db
              .select({ id: packages.id, integrationIds: declaredIntegrationIds })
              .from(packages)
              .leftJoin(spacePackages, placementRowJoin(packages.id, sp.id))
              .where(
                and(
                  eq(packages.type, "agent"),
                  orgOrSystemFilter(sp.orgId),
                  notEphemeralFilter(),
                  activeHereSql(sp.id),
                ),
              ),
          ] as const,
      ),
    ),
  );
  const reusingAgents = (r: (typeof rows)[number]) =>
    new Set(
      servingSpaces(r).flatMap((spaceId) =>
        (agentsBySpace.get(spaceId) ?? [])
          .filter((agent) => agent.integrationIds?.includes(r.packageId))
          .map((agent) => agent.id),
      ),
    ).size;

  const locks = await connectionLocks(
    db,
    rows.map((r) => r.connectionId),
  );

  // Group by integration package
  const groups = new Map<string, MeConnectionSourceGroup>();
  for (const row of rows) {
    const orgName = orgNameMap.get(row.orgId);
    if (!orgName) continue; // membership filtered out

    let group = groups.get(row.packageId);
    if (!group) {
      const info = packageInfo.get(row.packageId);
      group = {
        kind: "integration",
        source_id: row.packageId,
        display_name: info?.displayName ?? row.packageId,
        logo: info?.logo ?? "",
        total_connections: 0,
        connections: [],
      };
      groups.set(row.packageId, group);
    }

    const reach = reaches.get(row.connectionId)!;
    const claims = asRecord(row.identityClaims);
    const identity =
      typeof claims.account_email === "string"
        ? claims.account_email
        : typeof claims.email === "string"
          ? claims.email
          : typeof claims.sub === "string"
            ? claims.sub
            : (displayAccountId(row.accountId) ?? row.label);

    const reconnectSpaceId = renewIn.get(row.connectionId) ?? null;
    const entry: MeConnectionEntry = {
      connection_id: row.connectionId,
      kind: "integration",
      label: row.label,
      scopes_granted: row.scopesGranted ?? [],
      requested_scopes: row.requestedScopes,
      connected_at: toISORequired(row.createdAt),
      needs_reconnection: row.needsReconnection,
      needs_reconnection_cause: row.needsReconnectionCause,
      needs_reconnection_at: row.needsReconnectionAt?.toISOString() ?? null,
      expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
      identity,
      auth_key: row.authKey,
      scope: reach.scope,
      shared_spaces: sharesOf(row.connectionId).flatMap((id) => spaceRef(id) ?? []),
      access: reach.access!,
      allowed_actions: connectionActions(row, caller, false, orgRoles.get(row.orgId)).filter(
        (action) => action !== "reconnect" || reconnectSpaceId !== null,
      ),
      shareable_spaces: shareable.get(row.connectionId) ?? [],
      reconnect_space_id: reconnectSpaceId,
      locked_by: locks.get(row.connectionId) ?? null,
      reused_by_agents: reusingAgents(row),
      org: { id: row.orgId, name: orgName },
      space: spaceRef(row.spaceId),
      origin_space: spaceRef(reach.origin_space_id ?? null),
    };
    group.connections.push(entry);
    group.total_connections += 1;
  }

  return [...groups.values()].sort((a, b) => a.display_name.localeCompare(b.display_name));
}

/** One of the caller's member pins that deleting a connection would shrink. */
interface OwnPinHoldingConnection {
  agent_package_id: string;
  agent_display_name: string;
  integration_package_id: string;
  /** Size of the stored set today; the delete leaves `connection_count - 1` (0 drops the pin). */
  connection_count: number;
  /** The caller's schedules the dropped pin leaves unnamed: the delete disables them. */
  schedules_disabled_count: number;
}

/** One of the caller's schedules whose override set for an integration names the connection. */
interface OwnScheduleHoldingConnection {
  scheduleId: string;
  schedule_name: string | null;
  agent_package_id: string;
  agent_display_name: string;
  integration_package_id: string;
  /**
   * Size of that set today; the delete leaves `connection_count - 1`. 0 drops the integration's
   * override and disables the schedule (never a silent fall-back for an unattended run).
   */
  connection_count: number;
  /** True when the delete disables this schedule: it is enabled and one of its sets empties. */
  disables: boolean;
}

/** Everything of the caller's that deleting a connection rewrites. */
export interface ConnectionDeleteImpact {
  pins: OwnPinHoldingConnection[];
  schedules: OwnScheduleHoldingConnection[];
  /** How many enabled schedules of other actors name the connection: the delete disables them. */
  other_schedules_disabled_count: number;
}

/** The impact of a delete that rewrites nothing the caller may see; a fresh value each call. */
export function noConnectionDeleteImpact(): ConnectionDeleteImpact {
  return { pins: [], schedules: [], other_schedules_disabled_count: 0 };
}

/**
 * The plan `deleteOwnConnection` applies ({@link planConnectionForget}), one entry per pin
 * and per (schedule, integration) naming `connectionId`, plus the number of other actors' schedules
 * it disables. Empty for an unknown connection, one the caller does not own, or one outside a bound
 * credential's org (and space); a bound credential sees only the pins and schedules of its org (and
 * space), though the delete rewrites the others too. A pinned connection is listed: its delete is a 409.
 */
export async function getConnectionDeleteImpact(
  principal: ConnectionPrincipal,
  connectionId: string,
): Promise<ConnectionDeleteImpact> {
  const actor = principal.actor;
  const [row] = await db
    .select({ id: integrationConnections.id })
    .from(integrationConnections)
    .where(
      and(
        eq(integrationConnections.id, connectionId),
        actorFilter(actor, integrationConnections),
        meConnectionAuthorityFilter(principal),
      ),
    )
    .limit(1);
  if (!row) return noConnectionDeleteImpact();
  const plan = await planConnectionForget(
    db,
    { id: row.id, owner: actor },
    {
      scheduleFilter: scheduleAuthorityFilter(principal),
      pinFilter: pinAuthorityFilter(principal),
    },
  );
  // The schedules of a pin are of its space, which `pinFilter` narrows.
  const unnamedByPin = new Map<string, number>();
  for (const pin of plan.pins) {
    if (pin.nextConnectionIds.length > 0) continue;
    const unnamed = await schedulesLeftUnnamedWithout(pinLayer(pin, actor.id));
    unnamedByPin.set(pin.id, unnamed.length);
  }
  const agentIds = [...new Set([...plan.pins, ...plan.schedules].map((r) => r.agentPackageId))];
  const agents =
    agentIds.length === 0
      ? []
      : await db
          .select({ id: packages.id, draftManifest: packages.draftManifest })
          .from(packages)
          .where(inArray(packages.id, agentIds));
  const displayNames = new Map(agents.map((pkg) => [pkg.id, getPackageDisplayName(pkg)]));
  // The id stands in for an agent deleted between the two reads.
  const displayName = (id: string) => displayNames.get(id) ?? id;
  return {
    pins: plan.pins.map((pin) => ({
      agent_package_id: pin.agentPackageId,
      agent_display_name: displayName(pin.agentPackageId),
      integration_package_id: pin.integrationId,
      connection_count: pin.connectionIds.length,
      schedules_disabled_count: unnamedByPin.get(pin.id) ?? 0,
    })),
    schedules: plan.schedules.flatMap((schedule) =>
      schedule.entries.map((entry) => ({
        scheduleId: schedule.id,
        schedule_name: schedule.name,
        agent_package_id: schedule.agentPackageId,
        agent_display_name: displayName(schedule.agentPackageId),
        integration_package_id: entry.integrationId,
        connection_count: entry.connectionCount,
        disables: schedule.disables,
      })),
    ),
    other_schedules_disabled_count: plan.foreignScheduleIds.length,
  };
}
