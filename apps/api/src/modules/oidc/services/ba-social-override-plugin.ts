// SPDX-License-Identifier: Apache-2.0

/**
 * Better Auth plugin — run every social sign-in of a `level=space` OIDC
 * transaction on the space's own OAuth App, and refuse the ones the space has
 * not configured.
 *
 * The `socialProviders` block in `packages/db/src/auth.ts` exposes `clientId`
 * and `clientSecret` as getters that first consult the request's social
 * override (`getSocialOverride()`) and otherwise read the instance env
 * (`GOOGLE_CLIENT_*` / `GITHUB_CLIENT_*`). This plugin is where that override
 * gets set: a `before` hook on BA's social endpoints decides which OIDC client
 * the transaction serves, resolves that space's creds for the requested
 * provider, and calls `enterSocialOverride()`. Every downstream BA method that
 * touches `options.clientId` / `options.clientSecret` (verified lazy-read in
 * `@better-auth/core/social-providers/{google,github}.mjs` 1.7.28) then sees
 * the tenant's creds instead of the env's. The override only reaches the
 * endpoint because the `/api/auth/*` mount wraps each request in
 * `runWithSocialOverrideScope` (`lib/auth-pipeline.ts`): this hook sets it
 * after `await`s, where an `AsyncLocalStorage.enterWith` would be lost.
 *
 * Scopes: the space's stored `scopes` replace `body.scopes` on the outbound
 * leg, the only one that requests any. BA adds `body.scopes` to the provider's
 * defaults, so a space extends what the sign-in needs and never narrows it.
 *
 * Authority: the transaction's destination, the same one the realm resolver
 * and the sign-in audience check read (`analyzeOAuthCallbackURL`, see
 * `oauth-transaction-binding.ts`) — never a cookie the browser holds. A
 * destination that is not the authorize endpoint is a platform flow
 * (dashboard sign-in, account linking): env creds.
 *
 * Matchers (BA hands hooks the endpoint's route pattern as `ctx.path`):
 *  - `/sign-in/social`, `/link-social` — outbound leg. The destination is
 *    `body.callbackURL`, which BA stores as the transaction's state; the
 *    provider is `body.provider`. An `idToken` request has no transaction:
 *    it stays on the env creds, and the sign-in audience check
 *    (`packages/db/src/auth.ts`) lets it open or link platform accounts only,
 *    whatever `callbackURL` it names.
 *  - `/callback/:id` — return leg. The destination is the stored state's
 *    `callbackURL`, read here without consuming it (BA parses and checks it,
 *    state cookie included, right after this hook); the provider is
 *    `params.id`. The token exchange must use the creds the code was minted
 *    for, which the outbound leg chose from that same destination.
 *
 * Refusals, for a destination naming a `level=space` client:
 *  - a provider BA registers but the space has no readable
 *    `space_social_providers` row for (absent, undecryptable, or a provider
 *    only the instance can configure, such as Microsoft):
 *    `social_provider_not_configured` —
 *    a JSON 403 on the outbound leg, a redirect to the transaction's error
 *    page on the callback (the space's configuration went away mid-flow, or
 *    the state was replayed on another provider's callback). A provider BA
 *    does not register is left to BA's own `PROVIDER_NOT_FOUND`.
 *  - a secret under a missing key: `503 encryption_key_unavailable`.
 * An authorize destination without a resolvable client serves no space: it
 * gets no override (the instance's OAuth App), and the callback's realm
 * resolution and audience check refuse it, so no identity is issued for it.
 */

import { getAuthStateVerificationIdentifier } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { enterSocialOverride } from "@appstrate/db/auth";
import { logger } from "../../../lib/logger.ts";
import { EncryptionKeyUnavailableError } from "../../../lib/stored-credential.ts";
import { getClientCached, type OAuthClientRecord } from "./oauth-admin.ts";
import { analyzeOAuthCallbackURL } from "./oauth-transaction-binding.ts";
import {
  resolveSocialProviderForClient,
  socialProviderIdSchema,
  type ResolvedSocialProvider,
} from "./social.ts";

const OUTBOUND_PATHS = new Set(["/sign-in/social", "/link-social"]);
const CALLBACK_PATH = "/callback/:id";
const NOT_CONFIGURED = { code: "social_provider_not_configured" } as const;

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/**
 * The `level=space` client a transaction headed for `callbackURL` serves, or `null` when it
 * serves none: a platform destination, an org/instance client, or an authorize destination
 * without a resolvable client.
 */
async function spaceClientOf(callbackURL: string): Promise<OAuthClientRecord | null> {
  const analyzed = analyzeOAuthCallbackURL(callbackURL);
  if (analyzed.kind !== "oidc") return null;
  const client = await getClientCached(analyzed.clientId);
  return client?.level === "space" && client.referencedSpaceId ? client : null;
}

/**
 * Set the override for a transaction headed for `callbackURL` that names `provider`:
 * the space's config when it serves a space with creds for it, `"not_configured"` when that space has
 * none it can use for a provider BA registers, `"not_space"` when the transaction serves no space
 * or BA does not register the provider (the instance's creds, or BA's own refusal).
 */
async function applySpaceCreds(
  ctx: HookContext,
  callbackURL: string,
  provider: unknown,
): Promise<ResolvedSocialProvider | "not_configured" | "not_space"> {
  const client = await spaceClientOf(callbackURL);
  if (!client || !ctx.context.socialProviders.some((p) => p.id === provider)) return "not_space";
  const parsed = socialProviderIdSchema.safeParse(provider);
  let resolved: Awaited<ReturnType<typeof resolveSocialProviderForClient>> = null;
  if (parsed.success) {
    try {
      resolved = await resolveSocialProviderForClient(client, parsed.data);
    } catch (err) {
      // A missing key is an outage, not "not configured": answer 503, never the instance creds.
      if (err instanceof EncryptionKeyUnavailableError) {
        throw new APIError("SERVICE_UNAVAILABLE", { code: err.code, message: err.message });
      }
      throw err;
    }
  }
  if (!parsed.success || !resolved) {
    logger.info("oidc: refused a social sign-in the space has not configured", {
      module: "oidc",
      clientId: client.clientId,
      spaceId: client.referencedSpaceId,
      provider: typeof provider === "string" ? provider : null,
      path: ctx.path,
    });
    return "not_configured";
  }
  enterSocialOverride({
    [parsed.data]: { clientId: resolved.clientId, clientSecret: resolved.clientSecret },
  });
  return resolved;
}

async function onOutbound(
  ctx: HookContext,
): Promise<{ context: { body: { scopes: string[] } } } | undefined> {
  const body = (ctx.body ?? {}) as { provider?: unknown; callbackURL?: unknown; idToken?: unknown };
  // Without a `callbackURL` BA heads the transaction for its base URL: a platform flow.
  if (body.idToken !== undefined || typeof body.callbackURL !== "string") return;
  const applied = await applySpaceCreds(ctx, body.callbackURL, body.provider);
  if (applied === "not_configured") {
    // `message` carries the code too: BA reads `.message` when it reports the error.
    throw new APIError("FORBIDDEN", { ...NOT_CONFIGURED, message: NOT_CONFIGURED.code });
  }
  if (applied === "not_space" || !applied.scopes?.length) return;
  return { context: { body: { scopes: applied.scopes } } };
}

/**
 * The stored state of this callback, read without consuming it; `null` when BA will reject it
 * (absent, expired or unreadable), so BA's own refusal answers.
 */
async function peekCallbackState(
  ctx: HookContext,
): Promise<{ callbackURL: string; errorURL?: string } | null> {
  const query = (ctx.query ?? {}) as { state?: unknown };
  const body = (ctx.body ?? {}) as { state?: unknown };
  const state = query.state ?? body.state;
  if (typeof state !== "string") return null;
  if (ctx.context.oauthConfig.storeStateStrategy !== "database") {
    // The cookie strategy keeps the state where this hook cannot read it; the platform always
    // configures a database, so reaching this is a configuration change to handle, not a fallback.
    throw new Error("oidc: social override needs Better Auth's database state strategy");
  }
  const row = await ctx.context.internalAdapter.findVerificationValue(
    getAuthStateVerificationIdentifier(state),
  );
  if (!row || row.expiresAt <= new Date()) return null;
  try {
    const parsed = JSON.parse(row.value) as { callbackURL?: unknown; errorURL?: unknown };
    if (typeof parsed.callbackURL !== "string") return null;
    return {
      callbackURL: parsed.callbackURL,
      ...(typeof parsed.errorURL === "string" ? { errorURL: parsed.errorURL } : {}),
    };
  } catch {
    return null;
  }
}

async function onCallback(ctx: HookContext): Promise<void> {
  const state = await peekCallbackState(ctx);
  if (!state) return;
  if ((await applySpaceCreds(ctx, state.callbackURL, ctx.params?.id)) === "not_configured") {
    // The error page BA itself redirects a failed callback to, with BA's own fallback. Its
    // `appendQueryParams` sits behind `@better-auth/core/*`, which the lint keeps out of reach.
    const errorURL =
      state.errorURL ??
      (ctx.context.options.onAPIError?.errorURL || `${ctx.context.baseURL}/error`);
    const target = new URL(errorURL, ctx.context.baseURL);
    target.searchParams.set("error", NOT_CONFIGURED.code);
    throw ctx.redirect(target.toString());
  }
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
          matcher: (ctx: { path?: string }) =>
            !!ctx.path && (OUTBOUND_PATHS.has(ctx.path) || ctx.path === CALLBACK_PATH),
          handler: createAuthMiddleware(async (ctx) => {
            if (ctx.path !== CALLBACK_PATH) return onOutbound(ctx);
            await onCallback(ctx);
          }),
        },
      ],
    },
  };
}
