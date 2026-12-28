// SPDX-License-Identifier: Apache-2.0

/**
 * OAuth2Strategy — authorization-code + PKCE acquisition. `begin` resolves the client and endpoints
 * and builds the PKCE authorize URL (state in Redis); `complete` extracts identity from the result
 * the stateless /callback route exchanged, and persists. An auth acquiring by `connect.login`
 * (AFPS §7.7) has no `begin`: `complete` posts the grant rendered from the submitted fields with
 * the auth's client. Refresh is `refreshConnectionCredential`'s.
 */

import { decodeJwtPayload } from "@appstrate/core/jwt";
import { db } from "@appstrate/db/client";
import {
  acquiresByConnectLogin,
  getAppstrateOAuthMeta,
  getRemoteSource,
} from "@appstrate/core/integration";
import {
  initiateIntegrationOAuth,
  OAuthCallbackError,
  performTokenRequest,
  RefreshError,
  resolveOAuthEndpoints,
  oauthEgressFetch,
  servesClient,
  SsrfBlockedError,
  withOfflineAccess,
  type RefreshExchangeResult,
} from "@appstrate/connect";
import { LoginError, renderTokenGrant, type LoginConfig } from "@appstrate/connect/connect";
import { ApiError, invalidRequest } from "../../lib/errors.ts";
import { buildIntegrationOAuthRefreshContext } from "../integration-token-refresh.ts";
import { integrationCallbackUrl } from "../../lib/integration-callback-url.ts";
import {
  hasPerConnectionAuthServer,
  toSupportedTokenEndpointAuthMethod,
  usesRegisteredClient,
  type AfpsManifestAuth,
} from "../integration-manifest-helpers.ts";
import { resolveConnectionVariables, type ConnectionVariables } from "./connection-variables.ts";
import { logger } from "../../lib/logger.ts";
import { oauthStateStore } from "./oauth-state-store.ts";
import {
  assertEndpointsMatchMetadata,
  ensureIntegrationOAuthClient,
} from "../integration-oauth-provisioning.ts";
import {
  extractIdentity,
  getIntegrationConnectionCredentialFields,
  readIntegrationAuth,
  assertReconnectClientReach,
  connectionOwnClientRef,
  saveIntegrationConnection,
  type IntegrationConnectionSummary,
} from "../integration-connections.ts";
import {
  assertClientAllowedByEnforcement,
  authorizationServerUnreachable,
  requireUsableClient,
  resolveClientChoice,
  resolveConnectClient,
  serverDiscoveryFetch,
  type IntegrationOAuthClientWithSecret,
  type ResolvedConnectClient,
  type ResolvedOAuthConnect,
} from "../oauth-clients.ts";
import {
  assertCredentialsMatchSchema,
  loginInputUnencodable,
  loginRejected,
  loginUpstreamUnavailable,
  requireNonEmptyCredentials,
  type BeginOptions,
  type BeginResult,
  type ConnectContext,
  type ConnectCompleteInput,
  type IntegrationConnectStrategy,
} from "./strategy.ts";

/** The userinfo budget, tighter than the token exchange's: the credential is already in hand. */
const USERINFO_TIMEOUT_MS = 10_000;

/**
 * The identity source of `extractIdentity`, each layer filling only what earlier ones left:
 *   1. the token response's top level;
 *   2. the `id_token` claims, unverified hints on the authorization-code flow only (`readIdToken`):
 *      a `connect.login` grant has no nonce or authorization request to tie one to (OIDC Core
 *      §3.1.3.7), so its claims are not read;
 *   3. a `userinfoUrl` GET (non-OIDC providers) — without it, accounts collapse onto "default".
 */
async function identitySourceFor(
  tokenResponse: Record<string, unknown>,
  accessToken: string,
  userinfoUrl: string | undefined,
  log: { packageId: string; authKey: string },
  readIdToken: boolean,
): Promise<Record<string, unknown>> {
  const identitySource: Record<string, unknown> = { ...tokenResponse };
  const idToken = readIdToken ? tokenResponse.id_token : undefined;
  if (typeof idToken === "string") {
    const claims = decodeJwtPayload(idToken);
    if (claims) {
      for (const [k, v] of Object.entries(claims)) {
        if (identitySource[k] === undefined) identitySource[k] = v;
      }
    }
  }
  if (!userinfoUrl) return identitySource;
  try {
    // SSRF: a manifest-declared URL fetched with the user's token; `oauthEgressFetch` refuses
    // internal targets per hop (SsrfBlockedError, below) unless EGRESS_ALLOW_INTERNAL_HOSTS lists them.
    const res = await oauthEgressFetch(userinfoUrl, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        "User-Agent": "Appstrate",
      },
      // `oauthEgressFetch` has no deadline; a stalled userinfo must not lose the granted credential.
      signal: AbortSignal.timeout(USERINFO_TIMEOUT_MS),
    });
    if (res.ok) {
      const body = (await res.json()) as unknown;
      if (body && typeof body === "object") {
        for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
          if (identitySource[k] === undefined) identitySource[k] = v;
        }
      }
    } else {
      logger.warn("Integration userinfo fetch non-2xx", { ...log, status: res.status });
    }
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      // Best-effort: a blocked userinfo host skips enrichment (accountId
      // falls back to the manifest chain). Never log the access token.
      logger.warn("Integration userinfo URL blocked by SSRF guard", log);
    } else {
      logger.warn("Integration userinfo fetch failed", { ...log, err: String(err) });
    }
  }
  return identitySource;
}

type IntegrationManifestRead = Awaited<ReturnType<typeof readIntegrationAuth>>["manifest"];

/** The authorization server a connection is acquired from, as {@link authorizationServer} reads it. */
interface AuthorizationServer {
  issuer: string | undefined;
  /** The manifest's endpoints beside `issuer`, which discovery must not override. */
  declaredEndpoints: { authorizationEndpoint?: string; tokenEndpoint?: string };
  /** The manifest-declared `userinfo_endpoint`. */
  userinfoEndpoint: string | undefined;
}

/**
 * AFPS §7.3: a server chosen per connection is the validated issuer the flow carried
 * (`connectionIssuer`), the one the minting client is bound to, with no manifest endpoint beside
 * it; otherwise the manifest's issuer and endpoints.
 */
function authorizationServer(
  manifest: IntegrationManifestRead,
  auth: AfpsManifestAuth,
  connectionIssuer: string | undefined,
): AuthorizationServer {
  if (hasPerConnectionAuthServer(manifest, auth)) {
    return { issuer: connectionIssuer, declaredEndpoints: {}, userinfoEndpoint: undefined };
  }
  return {
    issuer: auth.issuer,
    declaredEndpoints: {
      ...(auth.authorization_endpoint
        ? { authorizationEndpoint: auth.authorization_endpoint }
        : {}),
      ...(auth.token_endpoint ? { tokenEndpoint: auth.token_endpoint } : {}),
    },
    userinfoEndpoint: auth.userinfo_endpoint,
  };
}

/**
 * The userinfo URL (AFPS §7.3): the manifest's `userinfo_endpoint`, else the discovered one, else
 * none (no enrichment).
 */
async function resolveUserinfoUrl(
  server: AuthorizationServer,
  log: { packageId: string; authKey: string },
): Promise<string | undefined> {
  if (server.userinfoEndpoint) return server.userinfoEndpoint;
  if (!server.issuer) return undefined;
  try {
    const discovered = await resolveOAuthEndpoints({
      issuer: server.issuer,
      ...server.declaredEndpoints,
    });
    return discovered.userinfoEndpoint;
  } catch (err) {
    // Best-effort: discovery failures fall through to "no userinfo".
    logger.warn("Integration userinfo discovery failed", { ...log, err: String(err) });
    return undefined;
  }
}

/** The stored oauth2 credential bundle of a token response (RFC 6749 §5.1). */
function oauthCredentials(
  tokens: { accessToken: string; refreshToken: string | undefined; scopesGranted: string[] },
  tokenResponse: Record<string, unknown>,
): Record<string, unknown> {
  return {
    access_token: tokens.accessToken,
    ...(tokens.refreshToken ? { refresh_token: tokens.refreshToken } : {}),
    ...(typeof tokenResponse.token_type === "string"
      ? { token_type: tokenResponse.token_type }
      : {}),
    ...(typeof tokenResponse.id_token === "string" ? { id_token: tokenResponse.id_token } : {}),
    scope: tokens.scopesGranted.join(" "),
  };
}

/** What a `connect.login` failure says once the token request may have reached the grant. */
const MAY_BE_REDEEMED =
  "The service may have redeemed the submitted grant: if a retry is refused, obtain a new one.";

/**
 * `err` once the token request may have redeemed the submitted grant: its detail says so, and the
 * RFC 9457 extension member `grant_may_be_redeemed: true` lets a client say it in its own words.
 */
function mayHaveRedeemed(err: ApiError): ApiError {
  return err.with({
    detail: `${err.message} ${MAY_BE_REDEEMED}`,
    extensions: { ...err.extensions, grant_may_be_redeemed: true },
    cause: err.cause ?? err,
  });
}

/** An auth this platform cannot connect yet: an administrator has something to set up. */
function connectionNotReady(detail: string): ApiError {
  return new ApiError({
    status: 409,
    code: "connection_not_ready",
    title: "Connection Not Ready",
    detail,
  });
}

/**
 * A failed `connect.login` token request as its API error. Unlike a refresh, a typed grant the
 * token endpoint answers with 400 or 401 (RFC 6749 §5.2) is unusable as submitted; any other 4xx
 * (a WAF's 403, a 429) or a request the egress guard never sent leaves the grant intact.
 */
function tokenRequestRefusal(err: RefreshError): ApiError {
  if (err.kind === "revoked") {
    return loginRejected(
      "The service refused the submitted grant: it is invalid, expired or already used.",
      { kind: "grant" },
    );
  }
  if (err.kind === "client_rejected") {
    return new ApiError({
      status: 502,
      code: "oauth_client_rejected",
      title: "OAuth Client Rejected",
      detail:
        "The service rejected this integration's OAuth client. Ask an administrator to check its client registration.",
    });
  }
  if (err.oauthError === "unsupported_token_type") {
    return mayHaveRedeemed(
      new ApiError({
        status: 502,
        code: "login_upstream_unavailable",
        title: "Login Upstream Unavailable",
        detail: "The service did not issue a bearer token usable by this integration.",
      }),
    );
  }
  if (
    err.kind === "misconfigured" ||
    err.oauthError === "invalid_request" ||
    err.oauthError === "insufficient_scope"
  ) {
    return connectionNotReady(
      "The service refused this integration's OAuth request. Ask an administrator to check its grant type, fields, scopes and resource.",
    );
  }
  const { status } = err;
  if (
    (status !== undefined && status >= 400 && status < 500) ||
    err.cause instanceof SsrfBlockedError
  ) {
    return loginUpstreamUnavailable(undefined);
  }
  // A timeout, a 5xx or an unusable 2xx may follow a redemption of a rotating grant.
  return mayHaveRedeemed(loginUpstreamUnavailable(undefined));
}

/** A grant the submitted fields cannot render, as its 400; a manifest fault stays the caller's 500. */
function grantRefusal(err: unknown): unknown {
  if (!(err instanceof LoginError)) return err;
  if (err.reason === "invalid_input") return loginInputUnencodable(err.field!);
  if (err.reason === "unresolved_placeholder") {
    return invalidRequest(
      `The submitted credentials leave the token request incomplete (${err.message}).`,
      "credentials",
    );
  }
  return err;
}

function serverLabel(issuer: string | null | undefined, tokenEndpoint: string): string {
  return issuer ? `${issuer} (token endpoint on ${tokenEndpoint})` : tokenEndpoint;
}

/** The 503 of a flow that needs what the authorization server's metadata did not answer. */
const metadataUnanswered = ({ integrationId, authKey }: ConnectContext) =>
  authorizationServerUnreachable(
    integrationId,
    authKey,
    "its metadata (RFC 8414) did not answer; retry shortly",
  );

/**
 * Refuse a client whose credentials were entered for another server than the auth declares. A token
 * endpoint nothing names is left to the flow, which refuses it by itself.
 */
async function assertClientOfServer(
  ctx: ConnectContext,
  auth: AfpsManifestAuth,
  { authorizationServer, serverMetadata }: ResolvedOAuthConnect,
  { clientRef, registeredAt }: ResolvedConnectClient,
): Promise<void> {
  if (!registeredAt) return;
  const issuer = auth.issuer ?? authorizationServer?.issuer;
  let tokenEndpoint = auth.token_endpoint;
  if (!tokenEndpoint) {
    const metadata =
      serverMetadata ??
      (await resolveOAuthEndpoints({ issuer, fetchImpl: serverDiscoveryFetch() }));
    if (metadata.metadataUnreachable) throw metadataUnanswered(ctx);
    ({ tokenEndpoint } = metadata);
  }
  if (!tokenEndpoint || servesClient(registeredAt, { issuer, tokenEndpoint })) return;
  throw new ApiError({
    status: 409,
    code: "oauth_client_server_changed",
    title: "OAuth Client Server Changed",
    detail:
      `The credentials of OAuth client '${clientRef}' were entered for the authorization server ` +
      `${serverLabel(registeredAt.issuer, registeredAt.tokenOrigin)}, but '${ctx.integrationId}' ` +
      `auth '${ctx.authKey}' now uses ${serverLabel(issuer, tokenEndpoint)}: they are not sent there. ` +
      `An administrator checks the new server, then saves the client's credentials again or, when ` +
      `that server issued another client_id, registers a new client and makes it the default.`,
  });
}

/**
 * The OAuth client of a connect: the caller's choice, else the space's default. A reconnect the
 * default cannot serve (unresolvable, or refused by `assertReconnectClientReach`) goes through the
 * connection's current client when that one serves it, else answers the default's refusal.
 */
async function connectClientFor(
  ctx: ConnectContext,
  manifest: IntegrationManifestRead,
  auth: AfpsManifestAuth,
  variables: ConnectionVariables,
  explicitChoice?: IntegrationOAuthClientWithSecret,
) {
  const pick = async (choice?: IntegrationOAuthClientWithSecret) => {
    const resolved: ResolvedOAuthConnect = await ensureIntegrationOAuthClient(
      ctx.scope,
      ctx.integrationId,
      ctx.authKey,
      manifest,
      auth,
      variables,
      choice,
    );
    const client = resolveConnectClient(ctx.integrationId, ctx.authKey, manifest, auth, resolved);
    await assertClientOfServer(ctx, auth, resolved, client);
    if (ctx.target) await assertReconnectClientReach(ctx.scope, ctx.target.id, client.clientRef);
    return { resolved, client };
  };
  if (!ctx.target || explicitChoice || !usesRegisteredClient(manifest, auth)) {
    return pick(explicitChoice);
  }
  try {
    return await pick();
  } catch (refusal) {
    if (!(refusal instanceof ApiError)) throw refusal;
    // No other client brings the server back.
    if (refusal.code === "authorization_server_unreachable") throw refusal;
    const current = await connectionOwnClientRef(ctx.scope, ctx.target.id);
    if (!current) throw refusal;
    try {
      return await pick(
        await requireUsableClient(ctx.scope, ctx.integrationId, ctx.authKey, current, db),
      );
    } catch (err) {
      throw err instanceof ApiError ? refusal : err;
    }
  }
}

export class OAuth2Strategy implements IntegrationConnectStrategy {
  async begin(ctx: ConnectContext, opts: BeginOptions): Promise<BeginResult> {
    const { manifest, auth: rawAuth } = await readIntegrationAuth(
      ctx.scope,
      ctx.integrationId,
      ctx.authKey,
    );
    const auth = rawAuth as unknown as AfpsManifestAuth;
    if (acquiresByConnectLogin(auth)) {
      throw invalidRequest(
        `Auth '${ctx.authKey}' acquires its first token by connect.login, not through an authorization flow — use the fields flow`,
      );
    }
    // AFPS §7.12: validated before anything leaves the platform; carried in the OAuth state and
    // persisted with the credential at the callback.
    const variables = await resolveConnectionVariables(manifest, auth, ctx.variables);
    const perConnection = hasPerConnectionAuthServer(manifest, auth);
    const oauthMeta = getAppstrateOAuthMeta(auth);
    // AFPS §7.3: an `issuer` or both explicit endpoints — unless a remote source's server is
    // discovered from `source.remote.url`.
    if (
      !auth.issuer &&
      !getRemoteSource(manifest) &&
      (!auth.authorization_endpoint || !auth.token_endpoint)
    ) {
      throw invalidRequest(
        "oauth2 auth must declare an issuer (for discovery) or explicit authorization_endpoint + token_endpoint for marketplace connect.",
      );
    }
    // A caller's choice is validated before any provisioning: an auto-provisioned auth refuses it.
    const explicitChoice = opts.clientRef
      ? await resolveClientChoice(
          ctx.scope,
          ctx.integrationId,
          ctx.authKey,
          manifest,
          auth,
          opts.clientRef,
        )
      : undefined;
    // The client, provisioned for a remote MCP auth, and the endpoints/resource (discovered, else
    // the manifest's), checked against the server's metadata. Its `clientRef` is pinned so refresh
    // resolves the same credentials.
    const {
      resolved,
      client: { clientId, redirectUri: clientRedirectUri, redirectTag, clientRef },
    } = await connectClientFor(ctx, manifest, auth, variables ?? {}, explicitChoice);
    // The shared callback, the very string the admin UI displays (`platform_redirect_uri`).
    const effectiveRedirectUri = clientRedirectUri ?? integrationCallbackUrl();
    const issuer = resolved.issuer ?? auth.issuer;
    const authorizationEndpoint = resolved.authorizationEndpoint ?? auth.authorization_endpoint;
    const tokenEndpoint = resolved.tokenEndpoint ?? auth.token_endpoint;
    // A server chosen per connection takes no declared resource.
    const resource = perConnection ? resolved.resource : (resolved.resource ?? auth.resource);
    const result = await initiateIntegrationOAuth(oauthStateStore, {
      packageId: ctx.integrationId,
      authKey: ctx.authKey,
      ...(issuer ? { issuer } : {}),
      ...(authorizationEndpoint ? { authorizationEndpoint } : {}),
      ...(tokenEndpoint ? { tokenEndpoint } : {}),
      clientId,
      clientRef,
      scopes: withOfflineAccess(opts.scopes ?? [], resolved.serverMetadata?.scopesSupported),
      ...(oauthMeta?.scope_separator ? { scopeSeparator: oauthMeta.scope_separator } : {}),
      ...(resource ? { resource } : {}),
      // MCP authorization 2026-07-28: S256 whatever the manifest declares.
      ...(getRemoteSource(manifest) !== null
        ? { codeChallengeMethodsSupported: ["S256"] }
        : auth.code_challenge_methods_supported
          ? { codeChallengeMethodsSupported: auth.code_challenge_methods_supported }
          : {}),
      ...(auth.authorization_params ? { authorizationParams: auth.authorization_params } : {}),
      ...(oauthMeta?.new_connection_params
        ? { newConnectionParams: oauthMeta.new_connection_params }
        : {}),
      redirectUri: effectiveRedirectUri,
      orgId: ctx.scope.orgId,
      spaceId: ctx.scope.spaceId,
      actor: ctx.actor,
      ...(ctx.target ? { connectionId: ctx.target.id } : {}),
      ...(ctx.delegated ? { delegated: true } : {}),
      // A per-server redirect URI (a server chosen per connection, or any metadata-document
      // client): the callback refuses a response that arrives through another path (mix-up).
      ...(redirectTag ? { redirectTag } : {}),
      // The server binding the client choice was made on, not a second discovery's answer.
      ...(resolved.authorizationServer
        ? { authorizationServer: resolved.authorizationServer }
        : {}),
      ...(variables ? { variables } : {}),
    }).catch((err: unknown) => {
      if (err instanceof OAuthCallbackError && err.kind === "transient") {
        throw metadataUnanswered(ctx);
      }
      if (err instanceof OAuthCallbackError && err.kind === "misconfigured") {
        throw connectionNotReady(err.message);
      }
      throw err;
    });
    return { redirectUrl: result.authUrl, state: result.state };
  }

  async complete(
    ctx: ConnectContext,
    input: ConnectCompleteInput,
  ): Promise<IntegrationConnectionSummary> {
    if (input.kind === "fields") return this.completeFromLogin(ctx, input.credentials);
    const result = input.result;
    const { manifest, auth } = await readIntegrationAuth(ctx.scope, ctx.integrationId, ctx.authKey);
    // The client was chosen when the flow started: an enforcement set since then still holds.
    await assertClientAllowedByEnforcement(
      ctx.scope,
      result.packageId,
      result.authKey,
      result.clientRef,
    );
    const server = authorizationServer(manifest, auth as AfpsManifestAuth, result.issuer);
    const { issuer, declaredEndpoints } = server;
    const log = { packageId: result.packageId, authKey: result.authKey };
    const identitySource = await identitySourceFor(
      result.tokenResponse,
      result.accessToken,
      await resolveUserinfoUrl(server, log),
      log,
      true,
    );

    const { accountId, identityLabel, identityClaims } = extractIdentity(
      manifest,
      result.authKey,
      identitySource,
    );

    // An IdP may omit `refresh_token` on re-consent (Google without `prompt=consent`): a reconnect
    // keeps the stored one, but only through the client it was issued to (RFC 6749 §6).
    const refreshToken =
      result.refreshToken ||
      (result.connectionId
        ? (
            await getIntegrationConnectionCredentialFields(result.connectionId, {
              mintedBy: result.clientRef,
            })
          )?.refresh_token || undefined
        : undefined);

    // A short-lived token without `refresh_token` is a misconfiguration (missing offline access)
    // only when the server can issue one: many MCP servers advertise no `refresh_token` grant
    // (RFC 8414 `grant_types_supported`), and their connection re-authorises at expiry.
    if (result.expiresAt && !refreshToken) {
      let refreshGrantSupported = true; // strict default when capability is unknown
      // The manifest's declaration is the fact discovery would report, for a provider that
      // publishes no metadata.
      if (getAppstrateOAuthMeta(auth)?.refresh_token_issuance === "not_supported") {
        refreshGrantSupported = false;
      } else if (issuer) {
        try {
          const disc = await resolveOAuthEndpoints({ issuer, ...declaredEndpoints });
          if (disc.grantTypesSupported) {
            refreshGrantSupported = disc.grantTypesSupported.includes("refresh_token");
          }
        } catch (err) {
          // Discovery failure → keep the strict default (refuse). Logged for triage.
          logger.warn("Integration refresh-grant capability discovery failed", {
            packageId: result.packageId,
            authKey: result.authKey,
            err: String(err),
          });
        }
      }
      if (refreshGrantSupported) {
        // Refuse BEFORE persistence so a born-dead row never lands in
        // `integration_connections`.
        logger.warn("Integration OAuth returned short-lived token with no refresh_token", {
          packageId: result.packageId,
          authKey: result.authKey,
          ...(result.connectionId ? { connectionId: result.connectionId } : {}),
        });
        throw invalidRequest(
          `'${result.packageId}' returned a short-lived access token but no refresh token, so ` +
            `the connection cannot be kept alive. The integration's OAuth configuration is missing ` +
            `offline access (for Google: access_type=offline + prompt=consent), or a prior grant ` +
            `must be revoked in your account settings and re-authorised.`,
        );
      }
      // Access-only by design: persisted, it is re-authorised at expiry.
      logger.info(
        "Integration OAuth connection persisted without a refresh token — authorization server advertises no refresh_token grant; re-authorisation required at expiry",
        {
          packageId: result.packageId,
          authKey: result.authKey,
          ...(result.connectionId ? { connectionId: result.connectionId } : {}),
        },
      );
    }

    return saveIntegrationConnection(ctx.scope, {
      packageId: result.packageId,
      authKey: result.authKey,
      accountId,
      identityLabel,
      credentials: oauthCredentials(
        { accessToken: result.accessToken, refreshToken, scopesGranted: result.scopesGranted },
        result.tokenResponse,
      ),
      identityClaims,
      scopesGranted: result.scopesGranted,
      expiresAt: result.expiresAt ? new Date(result.expiresAt) : null,
      actor: ctx.actor,
      ...(result.connectionId ? { connectionId: result.connectionId } : {}),
      ...(ctx.delegated ? { delegated: true } : {}),
      clientRef: result.clientRef,
      variables: result.variables ?? null,
      ...(result.resource ? { oauthResource: result.resource } : {}),
    });
  }

  /**
   * `connect.login` acquisition (AFPS §7.7): the grant rendered from the submitted fields is posted
   * to the token endpoint before anything is stored — a dead or mistyped grant is a 400 on the form,
   * never a born-dead connection — by the request every later refresh sends.
   */
  private async completeFromLogin(
    ctx: ConnectContext,
    submitted: Record<string, unknown>,
  ): Promise<IntegrationConnectionSummary> {
    const { manifest, auth: rawAuth } = await readIntegrationAuth(
      ctx.scope,
      ctx.integrationId,
      ctx.authKey,
    );
    const auth = rawAuth as unknown as AfpsManifestAuth;
    const login = auth.connect?.login;
    // Invariant: both fields routes send an oauth2 auth here only when it acquires by connect.login.
    if (!login) throw new Error(`Auth '${ctx.authKey}' declares no connect.login`);
    requireNonEmptyCredentials(submitted);
    const credentials = assertCredentialsMatchSchema(auth.credentials?.schema, submitted);
    let grant: Record<string, string>;
    try {
      grant = renderTokenGrant(login as LoginConfig["login"], credentials);
    } catch (err) {
      throw grantRefusal(err);
    }

    const variables = await resolveConnectionVariables(manifest, auth, ctx.variables);
    const {
      resolved,
      client: { clientRef },
    } = await connectClientFor(ctx, manifest, auth, variables ?? {});
    const oauthResource = resolved.resource ?? auth.resource ?? null;
    const log = { packageId: ctx.integrationId, authKey: ctx.authKey };
    let tokenContext: Awaited<ReturnType<typeof buildIntegrationOAuthRefreshContext>>;
    try {
      tokenContext = await buildIntegrationOAuthRefreshContext(
        ctx.integrationId,
        ctx.authKey,
        manifest,
        auth,
        ctx.scope,
        { clientRef, oauthResource },
      );
    } catch (err) {
      if (err instanceof RefreshError && err.kind === "transient") {
        throw loginUpstreamUnavailable(undefined);
      }
      throw err;
    }
    // The manifest schema guarantees a token endpoint, and the client resolution above refuses an
    // auth with no usable client (403); what is left is the chosen client gone by now.
    if (!tokenContext) {
      logger.warn("Integration connect.login: no token request context", log);
      throw connectionNotReady(
        "This integration is not ready to be connected. Ask an administrator to finish setting it up, then try again.",
      );
    }
    // A client authentication `performTokenRequest` does not implement (`private_key_jwt`,
    // `client_secret_jwt`, `tls_client_auth`, …) narrows to "unspecified", which would send Basic.
    const declaredMethod = auth.token_endpoint_auth_method;
    if (
      tokenContext.tokenEndpointAuthMethod === undefined &&
      declaredMethod !== undefined &&
      toSupportedTokenEndpointAuthMethod(declaredMethod) === undefined
    ) {
      throw connectionNotReady(
        `This integration's OAuth client authenticates with '${declaredMethod}', which this platform does not support. Ask an administrator to register a client using client_secret_basic, client_secret_post or none.`,
      );
    }
    const server = authorizationServer(manifest, auth, resolved.issuer);
    // AFPS §7.3 client binding: the client is presented only to its issuer's own token endpoint.
    if (server.issuer && !hasPerConnectionAuthServer(manifest, auth)) {
      const metadata = await resolveOAuthEndpoints({ issuer: server.issuer });
      // Unverifiable is not verified: nothing is sent until the issuer's metadata answers.
      if (metadata.issuer === undefined) {
        logger.warn("Integration connect.login: issuer metadata unavailable", log);
        throw loginUpstreamUnavailable(undefined);
      }
      assertEndpointsMatchMetadata(
        ctx.integrationId,
        ctx.authKey,
        { token_endpoint: tokenContext.tokenEndpoint },
        metadata,
      );
    }

    let exchanged: RefreshExchangeResult;
    try {
      exchanged = await performTokenRequest(tokenContext, grant, {
        requireTokenType: true,
        label: `Integration connect.login for '${ctx.integrationId}' auth '${ctx.authKey}'`,
        // RFC 6749 §6 / AFPS §7.7: a refresh-token grant answered without `refresh_token` keeps
        // the one it presented.
        ...(grant.grant_type === "refresh_token" && grant.refresh_token
          ? { keepRefreshToken: grant.refresh_token }
          : {}),
      });
    } catch (err) {
      // Every other throw is the request refused before sending (a malformed grant, an incoherent
      // client), as is the egress guard's. A client saved again since it was picked counts as sent.
      if (err instanceof RefreshError && !(err.cause instanceof SsrfBlockedError)) {
        ctx.onGrantPresented?.();
      }
      if (!(err instanceof RefreshError)) throw err;
      logger.warn("Integration connect.login token request refused", {
        ...log,
        kind: err.kind,
        status: err.status,
      });
      throw tokenRequestRefusal(err);
    }
    ctx.onGrantPresented?.();

    // The request may have redeemed the submitted grant (a rotating server invalidates a refresh
    // token), so a failure from here on must say so.
    const { parsed, raw } = exchanged;
    try {
      const identitySource = await identitySourceFor(
        raw,
        parsed.accessToken,
        await resolveUserinfoUrl(server, log),
        log,
        false,
      );
      const { accountId, identityLabel, identityClaims } = extractIdentity(
        manifest,
        ctx.authKey,
        identitySource,
      );

      // RFC 6749 §5.1: a response without `scope` granted the scope requested.
      const scopesGranted =
        parsed.scopesReturned ?? grant.scope?.split(" ").filter((s) => s !== "") ?? [];
      return await saveIntegrationConnection(ctx.scope, {
        packageId: ctx.integrationId,
        authKey: ctx.authKey,
        accountId,
        identityLabel,
        credentials: oauthCredentials(
          { accessToken: parsed.accessToken, refreshToken: parsed.refreshToken, scopesGranted },
          raw,
        ),
        identityClaims,
        scopesGranted,
        expiresAt: parsed.expiresAt ? new Date(parsed.expiresAt) : null,
        actor: ctx.actor,
        ...(ctx.target ? { connectionId: ctx.target.id } : {}),
        ...(ctx.delegated ? { delegated: true } : {}),
        clientRef,
        variables: variables ?? null,
        ...(oauthResource ? { oauthResource } : {}),
      });
    } catch (err) {
      logger.error("Integration connect.login: token request succeeded, connection not stored", {
        ...log,
        err: String(err),
      });
      throw mayHaveRedeemed(
        err instanceof ApiError
          ? err
          : new ApiError({
              status: 500,
              code: "internal_error",
              title: "Internal Error",
              detail: "The connection could not be stored.",
              cause: err,
            }),
      );
    }
  }
}
