// SPDX-License-Identifier: Apache-2.0

/**
 * Better Auth plugin — run every social sign-in of a `level=space` OIDC
 * transaction on the space's own OAuth App, and refuse the ones the space has
 * not configured.
 *
 * The `socialProviders` block in `packages/db/src/auth.ts` exposes `clientId`
 * and `clientSecret` as getters that first consult an AsyncLocalStorage
 * override (`getSocialOverride()`) and otherwise read the instance env
 * (`GOOGLE_CLIENT_*` / `GITHUB_CLIENT_*`). This plugin is where that override
 * gets set: a `before` hook on BA's social endpoints decides which OIDC client
 * the transaction serves, resolves that space's creds for the requested
 * provider, and calls `enterSocialOverride()`. Every downstream BA method that
 * touches `options.clientId` / `options.clientSecret` (verified lazy-read in
 * `@better-auth/core/social-providers/{google,github}.mjs` 1.7.28) then sees
 * the tenant's creds instead of the env's.
 *
 * Authority: the transaction's destination, the same one the realm resolver
 * and the sign-in audience check read (`analyzeOAuthCallbackURL`, see
 * `oauth-transaction-binding.ts`) — never the `oidc_pending_client` cookie,
 * which the browser can withhold or a second tab can overwrite. A destination
 * that is not the authorize endpoint is a platform flow (dashboard sign-in,
 * account linking): env creds, whatever cookie rides along.
 *
 * Matchers (BA hands hooks the endpoint's route pattern as `ctx.path`):
 *  - `/sign-in/social`, `/link-social` — outbound leg. The destination is
 *    `body.callbackURL`, which BA stores as the transaction's state; the
 *    provider is `body.provider`. An `idToken` request has no transaction
 *    and no destination: it stays on the env creds.
 *  - `/callback/:id` — return leg. The destination is the stored state's
 *    `callbackURL`, read here without consuming it (BA parses and checks it,
 *    state cookie included, right after this hook); the provider is
 *    `params.id`. The token exchange must use the creds the code was minted
 *    for, which the outbound leg chose from that same destination.
 *
 * Refusals, for a destination naming a `level=space` client:
 *  - a provider BA registers but the space has no readable
 *    `space_social_providers` row for (absent, undecryptable, or a provider
 *    only the instance can configure): `social_provider_not_configured` —
 *    a JSON 403 on the outbound leg, a redirect to the transaction's
 *    `errorURL` on the callback (the space's configuration went away
 *    mid-flow). A provider BA does not register is left to BA's own
 *    `PROVIDER_NOT_FOUND`.
 *  - a secret under a missing key: `503 encryption_key_unavailable`.
 * An authorize destination without a resolvable client serves no space: it
 * gets no override, and the callback's realm resolution and audience check
 * refuse it.
 *
 * AsyncLocalStorage propagation invariant: BA dispatches `before` hooks
 * within the request's async context, and the provider factory reads
 * `options.clientId` / `options.clientSecret` lazily inside the same context,
 * so the `enterSocialOverride()` call below stays visible for the rest of the
 * request — no explicit `run()` wrapper is required.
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
  SOCIAL_PROVIDER_IDS,
  type SocialProviderId,
} from "./social.ts";

const OUTBOUND_PATHS = new Set(["/sign-in/social", "/link-social"]);
const CALLBACK_PATH = "/callback/:id";
const NOT_CONFIGURED = "social_provider_not_configured";

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/**
 * The `level=space` client a transaction headed for `callbackURL` serves, or `null` when it
 * serves none: a platform destination, an org/instance client (env creds), or an authorize
 * destination without a resolvable client (no override; the callback's realm resolution and
 * audience check refuse it, redirecting to the transaction's error page).
 */
async function spaceClientOf(callbackURL: string): Promise<OAuthClientRecord | null> {
  const analyzed = analyzeOAuthCallbackURL(callbackURL);
  if (analyzed.kind !== "oidc") return null;
  const client = await getClientCached(analyzed.clientId);
  return client?.level === "space" && client.referencedSpaceId ? client : null;
}

function isSocialProviderId(value: unknown): value is SocialProviderId {
  return (SOCIAL_PROVIDER_IDS as readonly unknown[]).includes(value);
}

function isRegisteredProvider(ctx: HookContext, provider: unknown): boolean {
  return ctx.context.socialProviders.some((p) => p.id === provider);
}

/** The space's creds for `provider`, or `null` when it has none it can use. */
async function spaceCreds(
  client: OAuthClientRecord,
  provider: unknown,
): Promise<{ provider: SocialProviderId; clientId: string; clientSecret: string } | null> {
  if (!isSocialProviderId(provider)) return null;
  try {
    const resolved = await resolveSocialProviderForClient(client, provider);
    return resolved
      ? { provider, clientId: resolved.clientId, clientSecret: resolved.clientSecret }
      : null;
  } catch (err) {
    // A missing key is an outage, not "not configured": answer 503, never the instance creds.
    if (err instanceof EncryptionKeyUnavailableError) {
      throw new APIError("SERVICE_UNAVAILABLE", { code: err.code, message: err.message });
    }
    throw err;
  }
}

function logRefusal(ctx: HookContext, client: OAuthClientRecord, provider: unknown): void {
  logger.info("oidc: refused a social sign-in the space has not configured", {
    module: "oidc",
    clientId: client.clientId,
    spaceId: client.referencedSpaceId,
    provider: typeof provider === "string" ? provider : null,
    path: ctx.path,
  });
}

async function onOutbound(ctx: HookContext): Promise<void> {
  const body = (ctx.body ?? {}) as { provider?: unknown; callbackURL?: unknown; idToken?: unknown };
  if (body.idToken !== undefined) return;
  // Without one BA heads the transaction for its base URL: a platform flow.
  if (typeof body.callbackURL !== "string" || body.callbackURL === "") return;

  const client = await spaceClientOf(body.callbackURL);
  if (!client || !isRegisteredProvider(ctx, body.provider)) return;
  const creds = await spaceCreds(client, body.provider);
  if (!creds) {
    logRefusal(ctx, client, body.provider);
    // `message` carries the code too: BA reads `.message` when it reports the error.
    throw new APIError("FORBIDDEN", {
      code: "social_provider_not_configured",
      message: "social_provider_not_configured",
    });
  }
  enterSocialOverride({
    [creds.provider]: { clientId: creds.clientId, clientSecret: creds.clientSecret },
  });
}

/** The stored state of this callback, read without consuming it; `null` when BA will reject it. */
async function peekCallbackState(
  ctx: HookContext,
): Promise<{ callbackURL: string; errorURL?: string } | null> {
  const query = (ctx.query ?? {}) as { state?: unknown };
  const body = (ctx.body ?? {}) as { state?: unknown };
  const state = query.state ?? body.state;
  if (typeof state !== "string" || state === "") return null;
  if (ctx.context.oauthConfig.storeStateStrategy !== "database") {
    // The cookie strategy keeps the state where this hook cannot read it; the platform always
    // configures a database, so reaching this is a configuration change to handle, not a fallback.
    throw new Error("oidc: social override needs Better Auth's database state strategy");
  }
  const row = await ctx.context.internalAdapter.findVerificationValue(
    getAuthStateVerificationIdentifier(state),
  );
  if (!row) return null;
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
  const client = await spaceClientOf(state.callbackURL);
  const provider = ctx.params?.id;
  if (!client || !isRegisteredProvider(ctx, provider)) return;
  const creds = await spaceCreds(client, provider);
  if (!creds) {
    logRefusal(ctx, client, provider);
    const target = new URL(state.errorURL ?? "/", ctx.context.baseURL);
    target.searchParams.set("error", NOT_CONFIGURED);
    throw ctx.redirect(target.toString());
  }
  enterSocialOverride({
    [creds.provider]: { clientId: creds.clientId, clientSecret: creds.clientSecret },
  });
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
            if (ctx.path === CALLBACK_PATH) await onCallback(ctx);
            else await onOutbound(ctx);
          }),
        },
      ],
    },
  };
}
