// SPDX-License-Identifier: Apache-2.0

import type { IntegrationManifest } from "@appstrate/core/integration";
import { db } from "@appstrate/db/client";
import { integrationOauthClients as clients } from "@appstrate/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import {
  listSystemIntegrationClientsFor,
  resolveSystemClientForAuth,
} from "./integration-client-registry.ts";
import {
  usesAutoProvisionedClient,
  type AfpsManifestAuth,
} from "./integration-manifest-helpers.ts";
import { loadChosenSpaces } from "./oauth-client-reach.ts";
import { loadReachSpaces, reachesSpace } from "./space-reach.ts";

/**
 * The clients usable in these spaces, one entry per client and space of `spaceIds` it reaches,
 * without reading any client secrets: an adoption of a platform client the deployment does not
 * provide serves no connect, so it is left out.
 */
export async function readOAuthClientRegistrations(
  orgId: string,
  packageIds: string[],
  spaceIds: string[],
) {
  if (packageIds.length === 0 || spaceIds.length === 0) return [];
  const rows = await db
    .select({
      id: clients.id,
      packageId: clients.integrationId,
      authKey: clients.authKey,
      homeSpaceId: clients.homeSpaceId,
      allPersonalSpaces: clients.allPersonalSpaces,
      allTeamSpaces: clients.allTeamSpaces,
      autoProvisioned: clients.autoProvisioned,
      systemClientRef: clients.systemClientRef,
    })
    .from(clients)
    .where(and(eq(clients.orgId, orgId), inArray(clients.integrationId, packageIds)));
  const usable = rows.filter(
    (r) =>
      r.systemClientRef === null ||
      resolveSystemClientForAuth(r.systemClientRef, r.packageId, r.authKey) !== null,
  );
  if (usable.length === 0) return [];
  const [chosen, all] = await Promise.all([
    loadChosenSpaces(
      usable.map((r) => r.id),
      db,
    ),
    loadReachSpaces(orgId, db),
  ]);
  const asked = all.filter((space) => spaceIds.includes(space.id));
  return usable.flatMap((r) => {
    const reach = { ...r, spaceIds: chosen.get(r.id) ?? [] };
    return asked
      .filter((space) => reachesSpace(reach, space))
      .map((space) => ({
        packageId: r.packageId,
        authKey: r.authKey,
        spaceId: space.id,
        autoProvisioned: r.autoProvisioned,
        systemClientRef: r.systemClientRef,
      }));
  });
}

/**
 * The spaces where each method can renew an existing connection: a manual client reaching the
 * space, or (`null`) a method needing none. Discovery and provisioning belong to connect itself.
 */
export function reconnectMethods(
  manifests: ReadonlyMap<string, IntegrationManifest>,
  registrations: Awaited<ReturnType<typeof readOAuthClientRegistrations>>,
) {
  const methods = new Map<string, Map<string, Set<string | null>>>();
  for (const [packageId, manifest] of manifests) {
    const auths = new Map<string, Set<string | null>>();
    for (const [key, auth] of Object.entries(manifest.auths ?? {})) {
      const scopes = new Set<string | null>();
      if (auth.type !== "oauth2" || usesAutoProvisionedClient(manifest, auth)) scopes.add(null);
      auths.set(key, scopes);
    }
    methods.set(packageId, auths);
  }
  for (const row of registrations) {
    if (!row.autoProvisioned) methods.get(row.packageId)?.get(row.authKey)?.add(row.spaceId);
  }
  /** `spaceId`: the space the reconnect would run from. */
  return (packageId: string, authKey: string, spaceId: string): boolean => {
    const scopes = methods.get(packageId)?.get(authKey);
    return scopes !== undefined && (scopes.has(null) || scopes.has(spaceId));
  };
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
    // A classic auth chooses among the manual rows only (`loadClientTiers`), so a leftover
    // auto-provisioned row does not make it connectable.
    has_oauth_client: registrations.some(
      (r) =>
        r.packageId === packageId &&
        r.authKey === authKey &&
        (autoProvisioned || !r.autoProvisioned),
    ),
    client_auto_provisioned: autoProvisioned,
    // Offered, not used: none serves a connect until a tier adopts it (it is then a registration).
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
