// SPDX-License-Identifier: Apache-2.0

/**
 * A space's default client for an integration's OAuth auth, resolved at read time from what reaches
 * the space (`oauth-client-reach.ts`) and what it chose; who writes a default: `oauth-clients.ts`.
 */

import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { integrationOauthClients, spacePackages, spaces } from "@appstrate/db/schema";
import type { DbOrTx } from "../lib/db-helpers.ts";
import { resolveSystemClientForAuth } from "./integration-client-registry.ts";
import { clientReachesSpaceSql } from "./oauth-client-reach.ts";

/** Whether a client serves a connect: an adoption only while the deployment still provides it. */
export function clientAvailable(
  systemClientRef: string | null,
  integrationId: string,
  authKey: string,
) {
  return (
    systemClientRef === null ||
    resolveSystemClientForAuth(systemClientRef, integrationId, authKey) !== null
  );
}

/**
 * The one rule of a space's default among the manual clients `reaching` it: the org default when
 * the organization enforces it (the space's stored choice is ignored, and applies again once
 * released), else the space's choice, else the org default (it reaches the space, being among
 * them), else the client reaching it when it is the only one; `null` when several reach it and
 * none is designated.
 */
export function resolveSpaceDefault<
  C extends { id: string; isDefault: boolean; defaultEnforced: boolean },
>(reaching: readonly C[], choiceId: string | null): { client: C; inherited: boolean } | null {
  const orgDefault = reaching.find((c) => c.isDefault);
  if (orgDefault?.defaultEnforced) return { client: orgDefault, inherited: true };
  const chosen = reaching.find((c) => c.id === choiceId);
  if (chosen) return { client: chosen, inherited: false };
  const inherited = orgDefault ?? (reaching.length === 1 ? reaching[0] : null);
  return inherited ? { client: inherited, inherited: true } : null;
}

/**
 * {@link resolveSpaceDefault} of every space of `spaceIds` for every auth of `packageIds`, in two
 * statements whatever their number: the default client's id, and whether it serves a connect (an
 * adoption of a platform client the deployment no longer provides answers 409
 * `system_client_unavailable`); `null` when the space has none.
 */
export async function resolveSpaceDefaults(
  orgId: string,
  packageIds: readonly string[],
  spaceIds: readonly string[],
  executor: DbOrTx = db,
): Promise<
  (spaceId: string, packageId: string, authKey: string) => { id: string; available: boolean } | null
> {
  if (packageIds.length === 0 || spaceIds.length === 0) return () => null;
  const [reaching, choices] = await Promise.all([
    executor
      .select({
        id: integrationOauthClients.id,
        isDefault: integrationOauthClients.isDefault,
        defaultEnforced: integrationOauthClients.defaultEnforced,
        packageId: integrationOauthClients.integrationId,
        authKey: integrationOauthClients.authKey,
        systemClientRef: integrationOauthClients.systemClientRef,
        spaceId: spaces.id,
      })
      .from(integrationOauthClients)
      .innerJoin(
        spaces,
        and(eq(spaces.orgId, integrationOauthClients.orgId), inArray(spaces.id, [...spaceIds])),
      )
      .where(
        and(
          eq(integrationOauthClients.orgId, orgId),
          inArray(integrationOauthClients.integrationId, [...packageIds]),
          eq(integrationOauthClients.autoProvisioned, false),
          clientReachesSpaceSql(spaces.id),
        ),
      )
      .orderBy(asc(integrationOauthClients.createdAt), asc(integrationOauthClients.id)),
    executor
      .select({
        spaceId: spacePackages.spaceId,
        packageId: spacePackages.packageId,
        choices: spacePackages.oauthClientDefaults,
      })
      .from(spacePackages)
      .where(
        and(
          inArray(spacePackages.spaceId, [...spaceIds]),
          inArray(spacePackages.packageId, [...packageIds]),
        ),
      ),
  ]);
  const key = (spaceId: string, packageId: string, authKey: string) =>
    `${spaceId}\u0000${packageId}\u0000${authKey}`;
  const bySpaceAuth = Map.groupBy(reaching, (c) => key(c.spaceId, c.packageId, c.authKey));
  const choiceOf = new Map(
    choices.map((row) => [`${row.spaceId}\u0000${row.packageId}`, row.choices]),
  );
  return (spaceId, packageId, authKey) => {
    const client = resolveSpaceDefault(
      bySpaceAuth.get(key(spaceId, packageId, authKey)) ?? [],
      choiceOf.get(`${spaceId}\u0000${packageId}`)?.[authKey] ?? null,
    )?.client;
    if (!client) return null;
    return {
      id: client.id,
      available: clientAvailable(client.systemClientRef, packageId, authKey),
    };
  };
}
