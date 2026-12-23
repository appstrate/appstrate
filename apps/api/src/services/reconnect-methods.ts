// SPDX-License-Identifier: Apache-2.0

import type { IntegrationManifest } from "@appstrate/core/integration";
import { db } from "@appstrate/db/client";
import { integrationOauthClients as clients, packages, spaces } from "@appstrate/db/schema";
import { and, eq, inArray, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Actor } from "../lib/actor.ts";
import { ownUsableInSpace, replaceableIn } from "./connection-reach.ts";
import { spacesConnectionsAreUsedIn, spacesWhereConnections } from "./integration-connections.ts";
import {
  governingIntegrationManifest,
  readPublishedIntegrationManifests,
} from "./integration-service.ts";
import { resolveSpaceDefaults } from "./oauth-client-defaults.ts";
import { listPackagePlacements } from "./space-packages.ts";
import {
  listSystemIntegrationClientsFor,
  resolveSystemClientForAuth,
} from "./integration-client-registry.ts";
import {
  isClientChoosable,
  usesAutoProvisionedClient,
  type AfpsManifestAuth,
} from "./integration-manifest-helpers.ts";
import { clientReachesSpaceSql, spacesClientsReach } from "./oauth-client-reach.ts";

/**
 * The clients usable in these spaces, one entry per client and space of `spaceIds` it reaches
 * (`clientReachesSpaceSql`), without reading any client secrets: an adoption of a platform client
 * the deployment does not provide serves no connect, so it is left out.
 */
export async function readOAuthClientRegistrations(
  orgId: string,
  packageIds: string[],
  spaceIds: string[],
) {
  if (packageIds.length === 0 || spaceIds.length === 0) return [];
  const rows = await db
    .selectDistinct({
      packageId: clients.integrationId,
      authKey: clients.authKey,
      spaceId: spaces.id,
      clientId: clients.id,
      autoProvisioned: clients.autoProvisioned,
      systemClientRef: clients.systemClientRef,
    })
    .from(clients)
    .innerJoin(spaces, and(eq(spaces.orgId, clients.orgId), inArray(spaces.id, spaceIds)))
    .where(
      and(
        eq(clients.orgId, orgId),
        inArray(clients.integrationId, packageIds),
        clientReachesSpaceSql(spaces.id),
      ),
    );
  return rows.filter(
    (r) =>
      r.systemClientRef === null ||
      resolveSystemClientForAuth(r.systemClientRef, r.packageId, r.authKey) !== null,
  );
}

/** A connection row as {@link reconnectableIn} reads it. */
export interface ReconnectRow {
  connectionId: string;
  packageId: string;
  authKey: string;
  userId: string | null;
  endUserId: string | null;
  spaceId: string | null;
  originSpaceId: string | null;
}

/**
 * Of `rows` (one organization's, owned by `actor`), the space of `spaceIds` (where the caller may
 * connect) each can be reconnected from: the integration is placed there, the row serves its owner
 * there, the connect manifest still declares the row's auth, and an OAuth auth needing a registered
 * client resolves one there (`resolveSpaceDefaults`: several clients and no default is the
 * connect's 409) that the deployment can serve (else 409 `system_client_unavailable`) and that
 * reaches every space the row is used in (else the reconnect's 409 `client_reach_too_narrow`); where
 * `choosesIn` holds (the caller may name the client, `client_ref`), any registered client meeting
 * the same two conditions does. The row's own or origin space first. A bounded number of
 * statements, whatever the number of rows.
 */
export function reconnectableIn(
  orgId: string,
  actor: Actor,
  rows: readonly ReconnectRow[],
  spaceIds: readonly string[],
  choosesIn: (spaceId: string) => boolean,
): Promise<Map<string, string>> {
  return sessionSpaces(orgId, rows, spaceIds, {
    choosesIn,
    servesIn: (spaceId) => ownUsableInSpace(spaceId, actor),
    usedIn: () =>
      spacesConnectionsAreUsedIn(
        db,
        rows.map((r) => ({ ...r, id: r.connectionId })),
      ),
  });
}

/**
 * {@link reconnectableIn} for a new connection made in each row's place, through the space's default
 * client: the space need only admit it ({@link replaceableIn}), and nothing uses it yet, so its
 * client has no other space to reach.
 */
export function replacementSpaces(
  orgId: string,
  rows: readonly ReconnectRow[],
  spaceIds: readonly string[],
  lifts: Parameters<typeof replaceableIn>[1],
): Promise<Map<string, string>> {
  return sessionSpaces(orgId, rows, spaceIds, {
    choosesIn: () => false,
    servesIn: (spaceId) => replaceableIn(spaceId, lifts),
    usedIn: async () => new Map(),
  });
}

/** Per row, the space a connect session can open in; `usedIn` names those its client must reach. */
async function sessionSpaces(
  orgId: string,
  rows: readonly ReconnectRow[],
  spaceIds: readonly string[],
  rule: {
    choosesIn: (spaceId: string) => boolean;
    servesIn: (spaceId: SQLWrapper) => SQL;
    usedIn: () => Promise<Map<string, string[]>>;
  },
): Promise<Map<string, string>> {
  const { choosesIn, servesIn } = rule;
  const out = new Map<string, string>();
  if (rows.length === 0 || spaceIds.length === 0) return out;
  const packageIds = [...new Set(rows.map((r) => r.packageId))];
  const [placements, published, drafts, defaultOf, usedIn, registrations] = await Promise.all([
    listPackagePlacements(orgId, packageIds, [...spaceIds], "integration"),
    readPublishedIntegrationManifests(packageIds, orgId),
    db
      .select({ id: packages.id, draftManifest: packages.draftManifest })
      .from(packages)
      .where(inArray(packages.id, packageIds)),
    resolveSpaceDefaults(orgId, packageIds, spaceIds),
    rule.usedIn(),
    readOAuthClientRegistrations(orgId, packageIds, spaceIds.filter(choosesIn)),
  ]);
  // A classic auth's choice is among the manual clients (`resolveClientChoice`).
  const registeredIn = Map.groupBy(
    registrations.filter((r) => !r.autoProvisioned),
    (r) => `${r.spaceId}\u0000${r.packageId}\u0000${r.authKey}`,
  );
  const choosableIn = (spaceId: string, row: ReconnectRow) =>
    registeredIn.get(`${spaceId}\u0000${row.packageId}\u0000${row.authKey}`) ?? [];
  const draftOf = new Map(drafts.map((pkg) => [pkg.id, pkg.draftManifest]));
  const servedIn = await spacesWhereConnections(
    db,
    rows.map((r) => r.connectionId),
    [...new Set(placements.map((p) => p.spaceId))],
    servesIn,
  );
  const byPackage = Map.groupBy(placements, (p) => p.packageId);
  const clientIds = [
    ...new Set([
      ...rows.flatMap((row) =>
        (byPackage.get(row.packageId) ?? []).flatMap((p) => {
          const client = defaultOf(p.spaceId, row.packageId, row.authKey);
          return client?.available ? [client.id] : [];
        }),
      ),
      ...registrations.map((r) => r.clientId),
    ]),
  ];
  const usedSpaces = [...new Set([...usedIn.values()].flat())];
  const reach =
    clientIds.length > 0 && usedSpaces.length > 0
      ? await spacesClientsReach(db, clientIds, usedSpaces)
      : new Map<string, string[]>();
  for (const row of rows) {
    const manifest = governingIntegrationManifest(
      row.packageId,
      published,
      draftOf.get(row.packageId),
    );
    const auth = manifest?.auths?.[row.authKey];
    if (!manifest || !auth) continue;
    const needsClient = auth.type === "oauth2" && !usesAutoProvisionedClient(manifest, auth);
    const choosable = isClientChoosable(manifest, auth) ? choosableIn : () => [];
    const used = usedIn.get(row.connectionId) ?? [];
    const preferred = row.spaceId ?? row.originSpaceId;
    const spaceId = (byPackage.get(row.packageId) ?? [])
      .map((p) => p.spaceId)
      .filter((spaceId) => {
        if (!servedIn.get(row.connectionId)?.includes(spaceId)) return false;
        if (!needsClient) return true;
        const reachesUsed = (clientId: string) =>
          used.every((id) => reach.get(clientId)?.includes(id));
        const client = defaultOf(spaceId, row.packageId, row.authKey);
        if (client?.available && reachesUsed(client.id)) return true;
        return choosable(spaceId, row).some((r) => reachesUsed(r.clientId));
      })
      .sort((a, b) => Number(b === preferred) - Number(a === preferred))[0];
    if (spaceId) out.set(row.connectionId, spaceId);
  }
  return out;
}

/** What a connect of one auth can use, and the platform clients an administrator may adopt for it. */
export function authClientFlags(
  packageId: string,
  manifest: IntegrationManifest,
  authKey: string,
  auth: AfpsManifestAuth,
  registrations: Awaited<ReturnType<typeof readOAuthClientRegistrations>>,
) {
  // Provisioned at connect time (CIMD or DCR): connectable without a registered client.
  const autoProvisioned = usesAutoProvisionedClient(manifest, auth);
  return {
    // A classic auth chooses among the manual clients only (`loadScopeClients`), so a leftover
    // auto-provisioned row does not make it connectable.
    has_oauth_client: registrations.some(
      (r) =>
        r.packageId === packageId &&
        r.authKey === authKey &&
        (autoProvisioned || !r.autoProvisioned),
    ),
    client_auto_provisioned: autoProvisioned,
    // Offered, not used: none serves a connect until a space adopts it (it is then a registration).
    system_clients: autoProvisioned
      ? []
      : listSystemIntegrationClientsFor(packageId, authKey).map((c) => ({
          system_client_ref: c.id,
          has_client_secret: c.clientSecret !== undefined,
          token_endpoint_auth_method: c.tokenEndpointAuthMethod ?? null,
        })),
  };
}

/** A connect flow can start for the auth: non-oauth2 always, oauth2 with a usable client. */
export function isAuthConnectable(
  packageId: string,
  manifest: IntegrationManifest,
  authKey: string,
  auth: AfpsManifestAuth,
  registrations: Awaited<ReturnType<typeof readOAuthClientRegistrations>>,
): boolean {
  if (auth.type !== "oauth2") return true;
  const flags = authClientFlags(packageId, manifest, authKey, auth, registrations);
  return flags.has_oauth_client || flags.client_auto_provisioned;
}
