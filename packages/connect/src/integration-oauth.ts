// SPDX-License-Identifier: Apache-2.0

/**
 * OAuth2 authorization-code + PKCE flow for AFPS integration `auths.{key}` of
 * type `oauth2` (AFPS §7.3).
 *
 * Pure module: takes pre-resolved endpoints + a client reference + an
 * {@link OAuthStateStore}, returns either an authorization URL (initiate)
 * or a parsed token response (callback). No DB, no HTTP-fetch
 * sourcing — the platform layer (`apps/api/src/services/integration-connections.ts`)
 * loads the manifest, resolves the registered OAuth client, and feeds
 * us. The state never holds a client secret: the callback re-resolves the
 * client by `clientRef` through an injected {@link OAuthClientResolver}.
 *
 * Notable AFPS inputs:
 *   - `resource` (RFC 8707) is sent on both the authorize URL and the token
 *     request — some IdPs only honour it on one of the two.
 *   - `code_challenge_methods_supported`: manifest > discovered > `["S256"]`, S256
 *     preferred over `plain`, `[]` disables PKCE — except on a remote MCP server,
 *     where the caller imposes S256 (`OAuth2Strategy.begin`).
 *   - `issuer` (optional) enables discovery-first endpoint resolution
 *     (RFC 8414 / OIDC). Discovery is best-effort; explicit endpoints always
 *     override the discovered ones.
 *
 * Refresh lives in `./token-refresh.ts` (`performRefreshTokenExchange`; the
 * `integration_connections` write-back wraps it in apps/api). A refresh POSTs
 * `grant_type=refresh_token` to the same `token_endpoint` (RFC 6749 §6).
 */

import { jsonText } from "@appstrate/afps-shared/json-text";
import { normalizeHttpUrl } from "@appstrate/core/url";
import type { Actor, OAuthClientResolver, OAuthStateRecord, OAuthStateStore } from "./types.ts";
import { servesClient } from "./client-server.ts";
import { OAuthCallbackError } from "./oauth.ts";
import { randomBase64Url, sha256Base64Url } from "./pkce.ts";
import { exchangeAuthorizationCode } from "./token-exchange.ts";
import { withProvenScopes } from "./token-utils.ts";
import { resolveOAuthEndpoints, type OAuthEndpointResolution } from "./oauth-discovery.ts";

/** How long an authorization request can still complete at the callback. */
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;

/**
 * Subject-id sentinel embedded in the {@link OAuthStateRecord} `subjectId`
 * for integration auth states. The callback reads the `integration`
 * field for the authoritative exchange params; this sentinel just makes
 * the state record self-describing for audit logging.
 */
function integrationSubjectIdSentinel(packageId: string, authKey: string): string {
  return `__integration__:${packageId}:${authKey}`;
}

/** PKCE-S256 marker as it appears in `code_challenge_methods_supported`. */
const PKCE_S256 = "S256";
/** PKCE-plain marker. RFC 7636 §4.2 — only used when the IdP does not advertise S256. */
const PKCE_PLAIN = "plain";

interface InitiateIntegrationOAuthInput {
  /** Integration package id (e.g. `@official/gmail`). */
  packageId: string;
  /** Auth key as declared in `manifest.auths.{key}`. */
  authKey: string;
  /**
   * Authorization endpoint (`auths.{key}.authorization_endpoint`). Optional
   * when `issuer` is supplied for discovery — discovery then fills it in,
   * but an explicit value always wins.
   */
  authorizationEndpoint?: string;
  /**
   * Token endpoint (`auths.{key}.token_endpoint`). Carried into the state for
   * the callback. Optional when `issuer` is supplied for discovery.
   */
  tokenEndpoint?: string;
  /**
   * Issuer (`auths.{key}.issuer`) for discovery-first endpoint resolution
   * (RFC 8414 / OIDC `/.well-known/openid-configuration`). Best-effort — when
   * discovery fails, the manifest's explicit endpoints (if any) are used.
   */
  issuer?: string;
  /** OAuth2 client id registered by the admin — sent on the authorize URL. */
  clientId: string;
  /** Scopes requested in the authorize URL (joined per `scopeSeparator`). */
  scopes?: string[];
  /** Scope joiner (`_meta["dev.appstrate/oauth"].scope_separator`) — defaults to single space (OAuth2 standard). */
  scopeSeparator?: string;
  /** RFC 8707 `resource` parameter (`auths.{key}.resource`). */
  resource?: string;
  /**
   * Manifest-declared PKCE methods the IdP advertises
   * (`code_challenge_methods_supported`).
   *
   * Precedence: manifest (this field) > RFC 8414 discovery projection >
   * default `["S256"]`. Method selection within the effective list prefers
   * `"S256"` and falls back to `"plain"` only when `"S256"` is unavailable
   * (RFC 7636 §4.2). Empty array `[]` disables PKCE entirely.
   */
  codeChallengeMethodsSupported?: string[];
  /**
   * Extra static query params merged verbatim into the authorize URL
   * (from `manifest.auths.{key}.authorization_params`). Used by IdPs that
   * gate refresh-token issuance on an authorize-time flag (e.g. Google's
   * `access_type=offline` + `prompt=consent`). Merged last, so a manifest
   * value wins over a platform one.
   */
  authorizationParams?: Record<string, unknown>;
  /**
   * Query params the manifest adds to the authorize URL of a NEW connection only
   * (`_meta["dev.appstrate/oauth"].new_connection_params`), e.g. `prompt=select_account` so the
   * IdP asks which account instead of taking the one the browser is signed in to. Never sent on
   * a reconnect, which already names its account. A platform param of the same name wins; a
   * `prompt` also set in {@link authorizationParams} is unioned (see {@link mergePromptValues}).
   */
  newConnectionParams?: Record<string, string>;
  /** Platform redirect URI — same callback for all integration flows. */
  redirectUri: string;
  /** The registered client this flow uses; the callback re-resolves its credentials by it. */
  clientRef: string;
  /** Org / space / actor context — propagated to the callback handler. */
  orgId: string;
  spaceId: string;
  actor: Actor;
  /**
   * Reconnect / upgrade-scopes target. Threaded into the OAuth state so
   * the callback updates the named row instead of inserting a duplicate.
   * Absent on fresh connects — which is what makes
   * {@link newConnectionParams} apply.
   */
  connectionId?: string;
  /** Carried to the callback: see {@link OAuthStateRecord}. */
  delegated?: boolean;
  /** Carried to the callback: see {@link OAuthStateRecord}. */
  redirectTag?: string;
  /**
   * The authorization server the caller chose its client for, from the validated metadata it read
   * to decide (RFC 8414 `issuer`, RFC 9207 `authorization_response_iss_parameter_supported`).
   * When set, the state's issuer is this one and its `iss` requirement holds whatever this call's
   * discovery answers: a second discovery here — after a cache expiry, against a server free to
   * answer differently — can add the requirement, never lower one the client choice relied on.
   * Absent: both come from this call's discovery.
   */
  authorizationServer?: AuthorizationServerBinding;
  variables?: Record<string, string>;
  /**
   * Optional discovery hook injection (testing seam). Production callers omit
   * it; the default fetches `${issuer}/.well-known/openid-configuration`.
   */
  discover?: typeof resolveOAuthEndpoints;
}

/** An authorization server as a client choice was made for it: see `authorizationServer`. */
export interface AuthorizationServerBinding {
  issuer: string;
  issParameterSupported: boolean;
}

interface InitiateIntegrationOAuthResult {
  authUrl: string;
  state: string;
}

/** The state's issuer (the caller's binding, else this call's discovery) and `iss` requirement. */
function bindingOf(
  decided: AuthorizationServerBinding | undefined,
  discovered: OAuthEndpointResolution,
): { issuer?: string; issParameterSupported?: true } {
  const issuer = decided?.issuer ?? discovered.issuer;
  if (issuer === undefined) return {};
  // Either answer can only add the requirement, never remove it.
  const required =
    decided?.issParameterSupported === true ||
    discovered.authorizationResponseIssParameterSupported === true;
  return { issuer, ...(required ? { issParameterSupported: true as const } : {}) };
}

/**
 * The `prompt` to send when a manifest sets one in `authorization_params` and another in its
 * new-connection params.
 *
 * OpenID Connect Core §3.1.2.1: `prompt` is a space-delimited list, so both intents hold at once
 * (`consent` + `select_account` → `consent select_account`, the always-sent values first). `none`
 * is the one value the spec forbids combining: a manifest declaring it is sent as written.
 */
function mergePromptValues(always: string, newConnection: string | null): string {
  const declared = always.split(" ").filter(Boolean);
  if (!newConnection || declared.includes("none")) return always;
  return [...new Set([...declared, ...newConnection.split(" ").filter(Boolean)])].join(" ");
}

/**
 * Build the PKCE-protected authorize URL and persist the matching state
 * record. The state record carries the endpoints, resource and client
 * reference the callback needs — never the client secret.
 */
export async function initiateIntegrationOAuth(
  store: OAuthStateStore,
  input: InitiateIntegrationOAuthInput,
): Promise<InitiateIntegrationOAuthResult> {
  const scopeSeparator = input.scopeSeparator ?? " ";
  const uniqueScopes = [...new Set(input.scopes ?? [])];
  const scopeString = uniqueScopes.join(scopeSeparator);

  // Discovery-first endpoint resolution (RFC 8414 / OIDC). Manual endpoints
  // always override the discovered ones; discovery is best-effort and only
  // attempted when an `issuer` is declared and an endpoint is missing.
  const endpoints: OAuthEndpointResolution = await (input.discover ?? resolveOAuthEndpoints)({
    issuer: input.issuer,
    authorizationEndpoint: input.authorizationEndpoint,
    tokenEndpoint: input.tokenEndpoint,
  });
  // Metadata that did not answer may on a retry; an endpoint nothing names is the manifest's to add.
  const missingEndpoint = endpoints.metadataUnreachable ? "transient" : "misconfigured";
  if (!endpoints.authorizationEndpoint) {
    throw new OAuthCallbackError(
      "No authorization_endpoint resolved (declare it on the auth or supply a discoverable issuer)",
      missingEndpoint,
      integrationSubjectIdSentinel(input.packageId, input.authKey),
    );
  }
  if (!endpoints.tokenEndpoint) {
    throw new OAuthCallbackError(
      "No token_endpoint resolved (declare it on the auth or supply a discoverable issuer)",
      missingEndpoint,
      integrationSubjectIdSentinel(input.packageId, input.authKey),
    );
  }
  const authorizationEndpoint = normalizeHttpUrl(endpoints.authorizationEndpoint);
  if (!authorizationEndpoint) {
    throw new OAuthCallbackError(
      "The authorization_endpoint is not an http(s) URL",
      "misconfigured",
      integrationSubjectIdSentinel(input.packageId, input.authKey),
    );
  }

  // PKCE-method precedence (AFPS §7.3 + RFC 8414 §2):
  //   1. Manifest-declared `code_challenge_methods_supported` (authoritative).
  //   2. Discovery-projected `code_challenge_methods_supported` (RFC 8414 — a
  //      manifest that only declares an `issuer` rides on whatever the IdP
  //      advertises).
  //   3. Default `["S256"]` — MCP-spec parity + public-client code-binding.
  // Within the effective list, prefer S256; fall back to plain only when S256
  // is unavailable (RFC 7636 §4.2 — should be rare for modern IdPs).
  const pkceMethods = input.codeChallengeMethodsSupported ??
    endpoints.codeChallengeMethodsSupported ?? [PKCE_S256];
  const pkceMethod = pkceMethods.includes(PKCE_S256)
    ? PKCE_S256
    : pkceMethods.includes(PKCE_PLAIN)
      ? PKCE_PLAIN
      : null;
  const usePkce = pkceMethod !== null;

  const state = crypto.randomUUID();
  const codeVerifier = usePkce ? randomBase64Url(32) : "";
  const codeChallenge = !usePkce
    ? ""
    : pkceMethod === PKCE_S256
      ? sha256Base64Url(codeVerifier)
      : codeVerifier;

  const now = new Date();
  const record: OAuthStateRecord = {
    state,
    orgId: input.orgId,
    userId: input.actor.type === "user" ? input.actor.id : null,
    endUserId: input.actor.type === "end_user" ? input.actor.id : null,
    spaceId: input.spaceId,
    subjectId: integrationSubjectIdSentinel(input.packageId, input.authKey),
    codeVerifier,
    scopesRequested: uniqueScopes,
    redirectUri: input.redirectUri,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + OAUTH_STATE_TTL_SECONDS * 1000).toISOString(),
    integration: {
      packageId: input.packageId,
      authKey: input.authKey,
      tokenEndpoint: endpoints.tokenEndpoint,
      resource: input.resource,
      clientRef: input.clientRef,
      ...(input.connectionId ? { connectionId: input.connectionId } : {}),
      ...(input.delegated ? { delegated: true as const } : {}),
      ...bindingOf(input.authorizationServer, endpoints),
      ...(input.redirectTag ? { redirectTag: input.redirectTag } : {}),
      ...(input.variables ? { variables: input.variables } : {}),
    },
  };
  await store.set(state, record, OAUTH_STATE_TTL_SECONDS);

  const params = new URLSearchParams({
    ...(input.connectionId ? {} : input.newConnectionParams),
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: "code",
    state,
    ...(usePkce ? { code_challenge: codeChallenge, code_challenge_method: pkceMethod! } : {}),
    ...(scopeString ? { scope: scopeString } : {}),
    // RFC 8707 — bind the resulting token to a specific resource server.
    // Some IdPs require this on the authorize URL too (not just on the
    // token request); harmless when accepted-but-ignored.
    ...(input.resource ? { resource: input.resource } : {}),
  });
  // Set last: a manifest's authorization_params (e.g. Google's access_type=offline) win over
  // the platform's own. `prompt` is the one list-valued parameter, so it is unioned with the
  // new-connection one: `consent` keeps refresh-token issuance, `select_account` keeps the picker.
  for (const [key, value] of Object.entries(input.authorizationParams ?? {})) {
    if (value === undefined || value === null) continue;
    // OIDC `claims` is JSON-in-a-parameter; JSON is the only unambiguous encoding of a non-string.
    const text = jsonText(value);
    params.set(key, key === "prompt" ? mergePromptValues(text, params.get("prompt")) : text);
  }

  const authUrl = `${authorizationEndpoint}${authorizationEndpoint.includes("?") ? "&" : "?"}${params.toString()}`;
  return { authUrl, state };
}

export interface IntegrationOAuthCallbackResult {
  packageId: string;
  authKey: string;
  orgId: string;
  spaceId: string;
  actor: Actor;
  accessToken: string;
  refreshToken?: string;
  expiresAt: string | null;
  scopesGranted: string[];
  /** Scopes sent on the authorize URL, from the signed state. */
  scopesRequested: string[];
  /**
   * Raw token-response JSON for callers that need extra claims
   * (`id_token`, custom IdP fields, …). The platform layer's identity
   * extraction (`identity_claims` JSONPaths) reads from here.
   */
  tokenResponse: Record<string, unknown>;
  /**
   * Pass-through of the reconnect/upgrade target id set at initiate
   * time. The callback handler hands this to `saveIntegrationConnection`
   * so the existing row is updated instead of a duplicate inserted.
   */
  connectionId?: string;
  /** Pass-through: see {@link OAuthStateRecord}. */
  delegated?: true;
  /**
   * Pass-through of the minting client id set at initiate time (system env id or
   * custom `integration_oauth_clients.id`). Stamped on the connection row so
   * token refresh resolves the same client credentials.
   */
  clientRef: string;
  issuer?: string;
  /** RFC 8707 `resource` of the authorize and token requests; refresh sends it again. */
  resource?: string;
  variables?: Record<string, string>;
}

/**
 * The `redirectTag` prefix of a Client ID Metadata Document client's redirect URI
 * (`…/callback/cimd/<tag>`). Any authorization server can fetch any document, so a response on
 * that path is only trusted with `iss` naming the server the request went to: a state carrying
 * such a tag without an issuer and the RFC 9207 requirement is refused outright.
 */
export const CLIENT_METADATA_REDIRECT_TAG_PREFIX = "cimd/";

/** Whether a `redirectTag` is a metadata-document client's. */
function isClientMetadataRedirectTag(tag: string): boolean {
  return tag.startsWith(CLIENT_METADATA_REDIRECT_TAG_PREFIX);
}

/** Where an authorization response arrived (`null` = `/callback`) and its RFC 9207 `iss`. */
export interface IntegrationAuthorizationResponse {
  iss?: string;
  redirectTag: string | null;
}

/**
 * RFC 9700 §4.4 mix-up defence (AFPS §7.3): the response arrived at the redirect URI of the server
 * the request went to, and carries that server's `iss` when it carries one or the server says so.
 */
function mixUpRefusal(
  integration: NonNullable<OAuthStateRecord["integration"]>,
  response: IntegrationAuthorizationResponse,
): string | null {
  if ((integration.redirectTag ?? null) !== response.redirectTag) {
    return "The authorization response arrived at the redirect URI of another authorization server";
  }
  if (
    integration.redirectTag !== undefined &&
    isClientMetadataRedirectTag(integration.redirectTag) &&
    (integration.issuer === undefined || integration.issParameterSupported !== true)
  ) {
    return "The authorization response arrived at a client metadata document's redirect URI for a flow that does not require the authorization server's iss";
  }
  if (response.iss !== undefined) {
    if (integration.issuer !== undefined && response.iss !== integration.issuer) {
      return "The authorization response names another authorization server (iss)";
    }
  } else if (integration.issParameterSupported) {
    return "The authorization response carries no iss although the authorization server advertises it";
  }
  return null;
}

/** The stored flow a response answers, {@link mixUpRefusal} passed; a refused one spends the state. */
async function flowOfResponse(
  store: OAuthStateStore,
  state: string,
  response: IntegrationAuthorizationResponse,
) {
  const stateRow = await store.get(state);
  if (!stateRow) {
    throw new OAuthCallbackError(
      "Invalid or expired OAuth state",
      "transient",
      // OAuthCallbackError carries a `subjectId`; use the sentinel
      // pattern so audit logs make sense.
      "__integration__:unknown",
    );
  }
  if (!stateRow.integration) {
    throw new OAuthCallbackError(
      "OAuth state is not an integration state — dispatcher mismatch",
      "transient",
      stateRow.subjectId,
    );
  }

  const integration = stateRow.integration;
  const sentinel = integrationSubjectIdSentinel(integration.packageId, integration.authKey);
  const refusal = mixUpRefusal(integration, response);
  if (refusal) {
    await store.delete(state);
    throw new OAuthCallbackError(refusal, "issuer_mismatch", sentinel);
  }
  return { stateRow, integration, sentinel };
}

/**
 * End the flow an error response (RFC 6749 §4.1.2.1) answers. Throws when it is not from that
 * flow's server: its `error` is then neither acted on nor shown (MCP authorization 2026-07-28).
 */
export async function handleIntegrationOAuthError(
  store: OAuthStateStore,
  state: string,
  response: IntegrationAuthorizationResponse,
): Promise<void> {
  await flowOfResponse(store, state, response);
  await store.delete(state);
}

/**
 * Exchange the authorization code for tokens using the endpoints,
 * client credentials, and PKCE verifier we stored at initiate time.
 * Throws {@link OAuthCallbackError} with the same `kind` discrimination
 * across the connect surface so the routes layer can apply identical
 * UX (revoked → "please reconnect", transient → "retry").
 */
export async function handleIntegrationOAuthCallback(
  store: OAuthStateStore,
  resolveClient: OAuthClientResolver,
  code: string,
  state: string,
  /**
   * Injectable egress fetch, threaded into the token exchange. Defaults to the
   * SSRF-guarded `oauthEgressFetch`. Tests inject a stub here rather than
   * patching the global `fetch` — the guarded default resolves DNS, which
   * would (correctly) fail-close on non-resolvable test hostnames.
   */
  fetchImpl?: typeof fetch,
  response: IntegrationAuthorizationResponse = { redirectTag: null },
): Promise<IntegrationOAuthCallbackResult> {
  const { stateRow, integration, sentinel } = await flowOfResponse(store, state, response);
  const client = await resolveClient({
    clientRef: integration.clientRef,
    packageId: integration.packageId,
    authKey: integration.authKey,
    orgId: stateRow.orgId,
    spaceId: stateRow.spaceId,
  });
  if (!client) {
    await store.delete(state);
    throw new OAuthCallbackError(
      "The OAuth client this connection was started with no longer exists",
      "client_unavailable",
      sentinel,
    );
  }
  // AFPS §7.3 client binding: a client is never presented to another server.
  if (client.issuer !== undefined && client.issuer !== integration.issuer) {
    await store.delete(state);
    throw new OAuthCallbackError(
      "The OAuth client this connection was started with belongs to another authorization server",
      "issuer_mismatch",
      sentinel,
    );
  }
  if (!servesClient(client.registeredAt, integration)) {
    await store.delete(state);
    throw new OAuthCallbackError(
      "The credentials of the OAuth client this connection was started with were entered for another authorization server",
      "client_server_changed",
      sentinel,
    );
  }

  const { parsed, raw: tokenData } = await exchangeAuthorizationCode({
    tokenEndpoint: integration.tokenEndpoint,
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    // AFPS (CC-10, §7.3): absent → `client_secret_basic`, the RFC 8414 §2 /
    // RFC 7591 §2 default.
    tokenEndpointAuthMethod: client.tokenEndpointAuthMethod ?? "client_secret_basic",
    codeVerifier: stateRow.codeVerifier || undefined,
    redirectUri: stateRow.redirectUri,
    code,
    // RFC 8707 — re-bind on the token request even if we sent it on the
    // authorize URL; some IdPs only honour it here.
    ...(integration.resource ? { extraTokenParams: { resource: integration.resource } } : {}),
    errorLabel: sentinel,
    state,
    store,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  await store.delete(state);

  const actor: Actor = stateRow.endUserId
    ? { type: "end_user", id: stateRow.endUserId }
    : { type: "user", id: stateRow.userId! };

  return {
    packageId: integration.packageId,
    authKey: integration.authKey,
    orgId: stateRow.orgId,
    spaceId: stateRow.spaceId,
    actor,
    accessToken: parsed.accessToken,
    refreshToken: parsed.refreshToken,
    expiresAt: parsed.expiresAt,
    // RFC 6749 §5.1: an omitted `scope` is the requested one.
    scopesGranted: parsed.scopesReturned
      ? withProvenScopes(parsed.scopesReturned, stateRow.scopesRequested, {
          refreshToken: tokenData.refresh_token,
          idToken: tokenData.id_token,
        })
      : stateRow.scopesRequested,
    scopesRequested: stateRow.scopesRequested,
    tokenResponse: tokenData,
    ...(integration.connectionId ? { connectionId: integration.connectionId } : {}),
    ...(integration.delegated ? { delegated: true as const } : {}),
    clientRef: integration.clientRef,
    ...(integration.issuer ? { issuer: integration.issuer } : {}),
    ...(integration.resource ? { resource: integration.resource } : {}),
    ...(integration.variables ? { variables: integration.variables } : {}),
  };
}
