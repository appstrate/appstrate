// SPDX-License-Identifier: Apache-2.0

/**
 * Per-space social auth: resolver + admin CRUD.
 *
 * Resolver:
 *  - `level=space` → reads `space_social_providers` for the
 *    referenced space. Absent → `null` (that provider's button is hidden on the
 *    tenant's login pages; no fallback to env creds).
 *  - `level=org` / `level=instance` → NOT handled here. The env-based creds
 *    baked into the BA singleton at boot (see `packages/db/src/auth.ts`)
 *    continue to apply; a `null` return from this resolver means "no per-space
 *    override" and the env getters take over.
 *
 * Admin:
 *  - CRUD keyed by (spaceId, provider). Views never expose the client
 *    secret. Mutations invalidate the resolver cache.
 *
 * Rotation:
 *  - Ciphertexts are self-describing `v1:<kid>:` envelopes (`@appstrate/connect`).
 *    Key rotation rides the connect keyring; a row whose kid is no longer in
 *    the keyring fails decryption and surfaces as "not configured".
 */

import { eq, and } from "drizzle-orm";
import { z } from "zod";
import { db } from "@appstrate/db/client";
import { decryptCredentials, encryptCredentials } from "@appstrate/connect";
import { createCache } from "@appstrate/core/cache";
import type { SocialProviderId, SocialProviderView } from "@appstrate/shared-types";
import { spaceSocialProviders } from "@appstrate/db/schema";
import type { OAuthClientRecord } from "./oauth-admin.ts";
import { decryptStoredCredential } from "../../../lib/stored-credential.ts";

export type { SocialProviderId };

export interface ResolvedSocialProvider {
  clientId: string;
  clientSecret: string;
  scopes: string[] | null;
  source: "per-space";
}

interface UpsertSocialProviderInput {
  clientId: string;
  clientSecret: string;
  scopes?: string[] | null;
}

/**
 * Canonical runtime list of every supported social provider. Single source of
 * truth for iterating over providers (e.g. cache invalidation) instead of
 * hardcoding the pair at each callsite. The compile-time assertion below fails
 * the build if `SocialProviderId` gains a member that is not listed here, so
 * the list can never silently drift out of sync with the type.
 */
const SOCIAL_PROVIDER_IDS = ["google", "github"] as const satisfies readonly SocialProviderId[];
// If this line errors, a new SocialProviderId was added — append it above.
type _AssertAllProvidersListed =
  Exclude<SocialProviderId, (typeof SOCIAL_PROVIDER_IDS)[number]> extends never ? true : never;
const _assertAllProvidersListed: _AssertAllProvidersListed = true;
void _assertAllProvidersListed;

/** A provider a space can configure — the route parameter and the social override both parse with it. */
export const socialProviderIdSchema = z.enum(SOCIAL_PROVIDER_IDS);

const cache = createCache<ResolvedSocialProvider | null>({
  name: "oidc-space-social",
  ttlMs: 60_000,
});

function cacheKey(spaceId: string, provider: SocialProviderId): string {
  return `${spaceId}:${provider}`;
}

export interface SpiedSocialResolve {
  spaceId: string;
  provider: SocialProviderId;
  hit: boolean;
}
let socialResolveSpy: ((e: SpiedSocialResolve) => void) | null = null;
export function _setSocialSpy(fn: ((e: SpiedSocialResolve) => void) | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("_setSocialSpy is test-only");
  socialResolveSpy = fn;
}

type SocialRow = typeof spaceSocialProviders.$inferSelect;

function mapRow(row: SocialRow): SocialProviderView {
  return {
    spaceId: row.spaceId,
    provider: row.provider,
    client_id: row.clientId,
    scopes: row.scopes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function resolvePerApp(
  spaceId: string,
  provider: SocialProviderId,
): Promise<ResolvedSocialProvider | null> {
  const key = cacheKey(spaceId, provider);
  const load = async (): Promise<ResolvedSocialProvider | null> => {
    const [row] = await db
      .select()
      .from(spaceSocialProviders)
      .where(
        and(eq(spaceSocialProviders.spaceId, spaceId), eq(spaceSocialProviders.provider, provider)),
      )
      .limit(1);
    if (!row) return null;
    // An unreadable blob reads as unconfigured; a missing key throws the 503 (never cached),
    // so the instance credentials are not silently used in its place.
    const decrypted = decryptStoredCredential(
      () => decryptCredentials<{ clientSecret: string }>(row.clientSecretEncrypted),
      { spaceId, provider },
    );
    if (!decrypted) return null;
    return {
      clientId: row.clientId,
      clientSecret: decrypted.clientSecret,
      scopes: row.scopes,
      source: "per-space",
    };
  };
  const value = await cache.get(key, load, { store: (v) => v !== null });
  if (socialResolveSpy) socialResolveSpy({ spaceId, provider, hit: value !== null });
  return value;
}

/** Resolve per-space OAuth creds. Returns `null` for non-space clients or when absent. */
export async function resolveSocialProviderForClient(
  client: Pick<OAuthClientRecord, "level" | "referencedSpaceId">,
  provider: SocialProviderId,
): Promise<ResolvedSocialProvider | null> {
  if (client.level !== "space") return null;
  if (!client.referencedSpaceId) return null;
  return resolvePerApp(client.referencedSpaceId, provider);
}

/** Invalidate cached entries for a space (both providers when `provider` omitted). */
export function invalidateSocialCache(spaceId: string, provider?: SocialProviderId): void {
  for (const p of provider ? [provider] : SOCIAL_PROVIDER_IDS)
    cache.invalidate(cacheKey(spaceId, p));
}

/** Test-only: clear the entire cache. */
export function _clearSocialCacheForTesting(): void {
  cache.clear();
}

// ───────────────────────── Admin CRUD ─────────────────────────

export async function getSocialProvider(
  spaceId: string,
  provider: SocialProviderId,
): Promise<SocialProviderView | null> {
  const [row] = await db
    .select()
    .from(spaceSocialProviders)
    .where(
      and(eq(spaceSocialProviders.spaceId, spaceId), eq(spaceSocialProviders.provider, provider)),
    )
    .limit(1);
  return row ? mapRow(row) : null;
}

export async function upsertSocialProvider(
  spaceId: string,
  provider: SocialProviderId,
  input: UpsertSocialProviderInput,
): Promise<SocialProviderView> {
  const clientSecretEncrypted = encryptCredentials({ clientSecret: input.clientSecret });
  const now = new Date();
  const values = {
    spaceId,
    provider,
    clientId: input.clientId,
    clientSecretEncrypted,
    scopes: input.scopes ?? null,
    updatedAt: now,
  };
  const [row] = await db
    .insert(spaceSocialProviders)
    .values({ ...values, createdAt: now })
    .onConflictDoUpdate({
      target: [spaceSocialProviders.spaceId, spaceSocialProviders.provider],
      set: values,
    })
    .returning();
  invalidateSocialCache(spaceId, provider);
  return mapRow(row!);
}

export async function deleteSocialProvider(
  spaceId: string,
  provider: SocialProviderId,
): Promise<boolean> {
  const deleted = await db
    .delete(spaceSocialProviders)
    .where(
      and(eq(spaceSocialProviders.spaceId, spaceId), eq(spaceSocialProviders.provider, provider)),
    )
    .returning({ spaceId: spaceSocialProviders.spaceId });
  invalidateSocialCache(spaceId, provider);
  return deleted.length > 0;
}
