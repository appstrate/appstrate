// SPDX-License-Identifier: Apache-2.0

/** Fixtures for `proxyCall()` integration tests: a placed integration and its connections. */

import type { IntegrationManifest } from "@appstrate/core/integration";
import { spacePackages, integrationConnections } from "@appstrate/db/schema";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { db } from "./db.ts";
import type { TestContext } from "./auth.ts";
import { seedPackage, seedPublishedVersion } from "./seed.ts";

/**
 * Seed a local integration, publish its manifest as `latest` (the version the proxy reads), and
 * switch it on, or off when not `enabled`, in the space it is at home in: `homeSpaceId`, the
 * context's default one unless given. The OFFER is the PLACEMENT: a `space_packages` row
 * only speaks for a space the package is placed in, so both writes are needed for it to be active.
 */
export async function seedProxyIntegration(
  ctx: TestContext,
  manifest: IntegrationManifest,
  { homeSpaceId = ctx.defaultSpaceId, enabled = true } = {},
): Promise<void> {
  await seedPackage({
    id: manifest.name,
    orgId: ctx.orgId,
    type: "integration",
    source: "local",
    homeSpaceId,
    draftManifest: manifest,
  });
  await seedPublishedVersion(manifest.name, manifest.version);
  await db
    .insert(spacePackages)
    .values({ enabled, spaceId: homeSpaceId, packageId: manifest.name });
}

/** Add a connection owned by the context user on `authKey`, labelled `accountId`; returns its id. */
export async function seedProxyConnection(
  ctx: TestContext,
  packageId: string,
  authKey: string,
  fields: Record<string, string>,
  accountId = "acct-1",
): Promise<string> {
  const [row] = await db
    .insert(integrationConnections)
    .values({
      integrationId: packageId,
      authKey,
      accountId,
      label: accountId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: fields }),
      scopesGranted: [],
    })
    .returning({ id: integrationConnections.id });
  return row!.id;
}

/** An oauth2 auth with a consent screen, its access token sent as a Bearer to `authorizedUris`. */
export function bearerOauthAuth(authorizedUris: string[]): Record<string, unknown> {
  return {
    type: "oauth2",
    authorization_endpoint: "https://idp.example.com/authorize",
    token_endpoint: "https://idp.example.com/token",
    authorized_uris: authorizedUris,
    delivery: {
      http: {
        in: "header",
        name: "Authorization",
        prefix: "Bearer ",
        value: "{$credential.access_token}",
      },
    },
  };
}

/** An api_key auth whose `token` field is sent as a Bearer to `authorizedUris`. */
export function bearerApiKeyAuth(authorizedUris: string[]) {
  return {
    type: "api_key" as const,
    authorizedUris,
    credentialFields: ["token"],
    requiredCredentialFields: ["token"],
    delivery: {
      http: {
        in: "header" as const,
        name: "Authorization",
        prefix: "Bearer ",
        value: "{$credential.token}",
      },
    },
  };
}
