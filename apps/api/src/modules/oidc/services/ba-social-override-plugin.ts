// SPDX-License-Identifier: Apache-2.0

/**
 * Better Auth plugin — run every social sign-in of a `level=space` flow on the
 * space's own OAuth App, and refuse the ones the space has not configured.
 *
 * The `socialProviders` block in `packages/db/src/auth.ts` exposes `clientId`
 * and `clientSecret` as getters that first consult an AsyncLocalStorage
 * override (`getSocialOverride()`) and otherwise read the instance env
 * (`GOOGLE_CLIENT_*` / `GITHUB_CLIENT_*`). This plugin is where that override
 * gets set: a `before` hook matching BA's social sign-in + callback endpoints
 * reads the pending-client cookie, resolves the space's creds for the
 * requested provider, and calls `enterSocialOverride()`. Every downstream BA
 * method that touches `options.clientId` / `options.clientSecret` (verified
 * lazy-read across `@better-auth/core/social-providers/{google,github}.mjs`,
 * `oauth2/*.mjs` in version 1.6.2) then sees the tenant's creds instead of
 * the env's.
 *
 * Matchers (BA hands hooks the endpoint's route pattern as `ctx.path`):
 *  - `/sign-in/social` — outbound leg (redirect to the provider); the
 *    provider is `body.provider`
 *  - `/callback/:id` — return leg (token exchange + profile fetch); the
 *    provider is `params.id`
 *
 * Refusal: when the pending client is `level=space` and the requested
 * provider has no readable `space_social_providers` row for its space, the
 * hook throws `APIError(FORBIDDEN, social_provider_not_configured)` before
 * BA reaches the provider. Hiding the button on the login/register pages is
 * not the barrier — a direct `POST /api/auth/sign-in/social` (or a callback)
 * naming such a provider would otherwise run on the platform's OAuth App,
 * through the env fallback of the getters or through a provider registered
 * at instance level only. Neither BA path redirects a `before`-hook error
 * to `errorCallbackURL`: the caller gets the JSON error.
 *
 * AsyncLocalStorage propagation invariant: BA dispatches `before` hooks
 * synchronously within the Hono request stack, and the downstream provider
 * factory (`@better-auth/core/social-providers/{google,github}.mjs`) reads
 * `options.clientId` / `options.clientSecret` lazily inside the same async
 * context. Because Node's `AsyncLocalStorage` propagates across all awaited
 * continuations rooted in the hook's execution, the `enterSocialOverride()`
 * call below remains visible for the entire request — no explicit `run()`
 * wrapper is required.
 *
 * No-op when the pending-client cookie is missing or the referenced client is
 * not `level=space`: org and instance flows keep the env creds.
 */

import { APIError, createAuthMiddleware } from "better-auth/api";
import { enterSocialOverride } from "@appstrate/db/auth";
import { logger } from "../../../lib/logger.ts";
import { EncryptionKeyUnavailableError } from "../../../lib/stored-credential.ts";
import { getClientCached } from "./oauth-admin.ts";
import { readPendingClientCookieFromHeaders } from "./pending-client-cookie.ts";
import {
  resolveSocialProviderForClient,
  SOCIAL_PROVIDER_IDS,
  type SocialProviderId,
} from "./social.ts";

interface SocialHookContext {
  path?: string;
  request?: Request;
  body?: unknown;
  params?: Record<string, string | undefined>;
}

/** The provider the request names: the body on the outbound leg, the path on the return leg. */
function requestedProvider(ctx: SocialHookContext): unknown {
  if (ctx.path === "/sign-in/social") {
    return (ctx.body as { provider?: unknown } | undefined)?.provider;
  }
  return ctx.params?.id;
}

function isSocialProviderId(value: unknown): value is SocialProviderId {
  return (SOCIAL_PROVIDER_IDS as readonly unknown[]).includes(value);
}

function refuse(
  ctx: SocialHookContext,
  clientId: string,
  spaceId: string,
  provider: unknown,
): never {
  logger.info("oidc: refused a social sign-in the space has not configured", {
    module: "oidc",
    clientId,
    spaceId,
    provider: typeof provider === "string" ? provider : null,
    path: ctx.path,
  });
  // `message` carries the code too: BA reads `.message` when it reports the error.
  throw new APIError("FORBIDDEN", {
    code: "social_provider_not_configured",
    message: "social_provider_not_configured",
  });
}

async function resolveOrUnavailable(
  client: Parameters<typeof resolveSocialProviderForClient>[0],
  provider: SocialProviderId,
): ReturnType<typeof resolveSocialProviderForClient> {
  try {
    return await resolveSocialProviderForClient(client, provider);
  } catch (err) {
    // A missing key is an outage, not "not configured": answer 503, never the instance creds.
    if (err instanceof EncryptionKeyUnavailableError) {
      throw new APIError("SERVICE_UNAVAILABLE", { code: err.code, message: err.message });
    }
    throw err;
  }
}

async function applyOverride(ctx: SocialHookContext): Promise<void> {
  const pendingClientId = readPendingClientCookieFromHeaders(ctx.request?.headers ?? null);
  if (!pendingClientId) return;

  const client = await getClientCached(pendingClientId);
  if (!client || client.level !== "space" || !client.referencedSpaceId) return;
  const spaceId = client.referencedSpaceId;

  const provider = requestedProvider(ctx);
  if (!isSocialProviderId(provider)) refuse(ctx, pendingClientId, spaceId, provider);
  const resolved = await resolveOrUnavailable(client, provider);
  if (!resolved) refuse(ctx, pendingClientId, spaceId, provider);

  enterSocialOverride({
    [provider]: { clientId: resolved.clientId, clientSecret: resolved.clientSecret },
  });
}

function matchesSocialPath(path?: string): boolean {
  return path === "/sign-in/social" || path === "/callback/:id";
}

/**
 * Build the social override plugin. Returned shape mirrors the pattern used
 * by `oidcGuardsPlugin` — a minimal `{ id, hooks.before }` object, no
 * dependency on `@better-auth/core` types at this layer.
 */
export function socialOverridePlugin() {
  return {
    id: "oidc-social-override",
    hooks: {
      before: [
        {
          matcher: (ctx: { path?: string }) => matchesSocialPath(ctx.path),
          handler: createAuthMiddleware(async (ctx) => {
            await applyOverride(ctx as SocialHookContext);
          }),
        },
      ],
    },
  };
}
