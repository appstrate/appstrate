// SPDX-License-Identifier: Apache-2.0

/**
 * OAuth-subscription run policy for the run launcher.
 *
 * Every run — API-key AND OAuth subscription (Claude Pro/Max, ChatGPT Codex) —
 * executes on the SINGLE Pi engine (`@earendil-works/pi-coding-agent`). Pi's SDK
 * (`@earendil-works/pi-ai`) natively speaks the subscription request shapes: for
 * an Anthropic OAuth token it emits the Claude Code fingerprint (bearer,
 * `anthropic-beta: oauth-2025-04-20`, the `claude-cli` user-agent, the
 * "You are Claude Code" system prelude); for a ChatGPT Codex token it emits the
 * codex-responses shape (bearer + `chatgpt-account-id`). The request-shape
 * fingerprint is therefore Pi's, not the platform's — the platform forges
 * nothing and delegates subscription request formatting to Pi. Subscription use
 * remains an operator opt-in grey-zone (see
 * docs/architecture/SUBSCRIPTION_COMPLIANCE.md).
 *
 * This module owns what still differs for an OAuth run: its inference route
 * (`sidecar`: the loop holds the subscription token itself, an API-key run is
 * served by the platform LLM proxy instead), the stored credential it needs,
 * and the refusal of an aliased model.
 */

import { isOAuthModelProvider } from "../model-providers/registry.ts";
import type { InferenceRoute } from "@appstrate/db/schema";

/**
 * Thrown when a run resolves to an OAuth provider (`authMode: "oauth2"`) with
 * NO stored credential id. That configuration is invalid, never a downgrade:
 * an OAuth token is only ever read, and refreshed, from a
 * `model_provider_credentials` row — treating the run as an API-key run would
 * hand the loop a subscription token nothing can refresh.
 */
export class OauthProviderMissingCredentialError extends Error {
  constructor(public readonly providerId: string) {
    super(
      `Provider "${providerId}" declares authMode "oauth2" but the run resolved no stored ` +
        `credential id. OAuth subscription tokens are read from a stored model provider ` +
        `credential — they can never run as static API keys (nothing could refresh ` +
        `them). Bind the model to a stored ` +
        `OAuth credential; SYSTEM_PROVIDER_KEYS cannot carry OAuth providers.`,
    );
    this.name = "OauthProviderMissingCredentialError";
  }
}

/**
 * `runs.inference_route`: an OAuth subscription keeps its own request shape,
 * sent by the run's loop with the subscription token (`sidecar`).
 */
export function inferenceRouteOf(model: { providerId: string }): InferenceRoute {
  return isOAuthModelProvider(model.providerId) ? "sidecar" : "proxy";
}

/**
 * The run's {@link inferenceRouteOf}, with the stored credential a sidecar run
 * swaps in. An OAuth provider without one throws rather than falling to the
 * proxy, which cannot use a subscription token.
 */
export function resolveCredentialDelivery(model: {
  providerId: string;
  credentialId?: string | null;
}): { readonly route: "proxy" } | { readonly route: "sidecar"; readonly credentialId: string } {
  const route = inferenceRouteOf(model);
  if (route === "proxy") return { route };
  if (!model.credentialId) throw new OauthProviderMissingCredentialError(model.providerId);
  return { route, credentialId: model.credentialId };
}

/**
 * Thrown when an OAuth-subscription run resolves to an ALIASED model. A
 * subscription run's loop calls its upstream with the token alone — nothing
 * rewrites the request/response body, so the alias could neither reach the upstream under
 * its real id nor stay masked on the way back. Alias creation already rejects
 * oauth-backed credentials (`checkAliasInvariants` → `oauth_provider`); this
 * launch-time guard fail-closes any row that predates that rule.
 */
export class OauthAliasedModelUnsupportedError extends Error {
  constructor(public readonly providerId: string) {
    super(
      `Provider "${providerId}" uses an OAuth subscription credential: its run calls the ` +
        `upstream with the token alone and never rewrites the request body, so a model ` +
        `alias cannot be swapped there. Bind the alias to an API-key credential, or run ` +
        `this agent on the un-aliased subscription model.`,
    );
    this.name = "OauthAliasedModelUnsupportedError";
  }
}

/**
 * Fail-closed alias guard for OAuth-subscription runs. Throws
 * {@link OauthAliasedModelUnsupportedError} when the resolved model is an
 * alias backed by an oauth credential. API-key aliases are unaffected.
 */
export function assertOauthRunNotAliased(params: {
  isOauthCredential: boolean;
  aliased: boolean;
  providerId: string;
}): void {
  const { isOauthCredential, aliased, providerId } = params;
  if (isOauthCredential && aliased) {
    throw new OauthAliasedModelUnsupportedError(providerId);
  }
}
