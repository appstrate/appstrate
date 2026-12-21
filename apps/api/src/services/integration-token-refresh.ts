// SPDX-License-Identifier: Apache-2.0

/**
 * OAuth2 token refresh for `integration_connections` rows ({@link refreshConnectionCredential}).
 * Lives in apps/api: connect stays free of `@appstrate/db` so the sidecar can consume it.
 */

import { eq } from "drizzle-orm";
import { integrationConnections } from "@appstrate/db/schema";
import { db } from "@appstrate/db/client";
import {
  RefreshError,
  ClientAuthInvariantError,
  performRefreshTokenExchange,
  decryptCredentialsToStringMap,
  resolveOAuthEndpoints,
  UnknownKeyIdError,
  withProvenScopes,
} from "@appstrate/connect";
import type {
  RefreshContext as IntegrationRefreshContext,
  RefreshExchangeResult,
} from "@appstrate/connect";
import {
  isFixedAuthorizationServer,
  type AfpsManifestAuth,
} from "./integration-manifest-helpers.ts";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { isVariableTemplate } from "@appstrate/afps-shared/connection-variables";
import type { Actor } from "../lib/actor.ts";
import { logger } from "../lib/logger.ts";
import { dedupedRefresh } from "../lib/deduped-refresh.ts";
import { encryptionKeyUnavailable } from "../lib/stored-credential.ts";
import { recordAudit, trackAudit } from "./audit.ts";
import { OAUTH_REFRESH_LEAD_MS, type CredentialFailureCause } from "@appstrate/core/sidecar-types";
import {
  credentialRevision,
  persistCredentialBundle,
  markIntegrationConnectionNeedsReconnection,
  recordIntegrationRefreshFailure,
  recordUnrefreshableRejection,
} from "./integration-connections.ts";
import { recordClientRefreshError, resolveIntegrationClientById } from "./oauth-clients.ts";
import { checkEgressUrl } from "../lib/egress-host-guard.ts";
import { getEnv } from "@appstrate/env";
import { getErrorMessage } from "@appstrate/core/errors";

interface IntegrationRefreshResult {
  /** Decrypted credentials — snake_case wire keys only (`toCredentialStringMap`). */
  fields: Record<string, string>;
  /** Parsed `expires_at` from the token response, or `null` if upstream did not return `expires_in`. */
  expiresAt: Date | null;
  /** Of the stored credential these fields are: the one an upstream rejection would name. */
  credentialRevision: string;
}

/** A refresh's verdict, thrown out of `dedupedRefresh`. `flaggedBefore`: before the lock. */
class RefreshVerdictError extends Error {
  readonly flaggedBefore: boolean;
  constructor(
    readonly status: "retry" | "dead",
    readonly failure: CredentialFailureCause,
    options: { flaggedBefore?: boolean; cause?: unknown } = {},
  ) {
    super(`${status}: ${failure}`, { cause: options.cause });
    this.name = "RefreshVerdictError";
    this.flaggedBefore = options.flaggedBefore ?? false;
  }
}

/**
 * A connection as its caller read it. The refresh context was built from its upstream (`clientRef`,
 * `oauthResource`; a reconnect cannot move its variables to another instance, AFPS §7.12), so the
 * refresh runs only while the row, re-read under the lock, still names that upstream.
 */
export interface RefreshTarget {
  id: string;
  /** The row's own scope: its OAuth client resolves there, whoever triggers the refresh. */
  orgId: string;
  spaceId: string | null;
  credentialsEncrypted: string;
  clientRef: string | null;
  oauthResource: string | null;
}

/** `forced` (an upstream 401) skips the freshness short-circuit after the lock. */
async function refreshUnderLock(
  connection: RefreshTarget,
  packageIdForLog: string,
  authKeyForLog: string,
  refreshContext: IntegrationRefreshContext,
  forced: boolean,
): Promise<IntegrationRefreshResult> {
  const { id: connectionId, credentialsEncrypted } = connection;

  let freshCiphertext = credentialsEncrypted;
  let heldScopes: readonly string[] = [];
  // Callers that read different upstreams of the row never share a flight's result.
  const upstream = JSON.stringify([connection.clientRef, connection.oauthResource]);
  return dedupedRefresh<IntegrationRefreshResult>(`${connectionId}:${upstream}`, {
    lockKey: `intg-refresh:${connectionId}`,
    lockLabel: "intg-refresh",
    force: forced,
    reReadFreshness: async ({ force }) => {
      const [row] = await db
        .select({
          credentialsEncrypted: integrationConnections.credentialsEncrypted,
          credentialRevision,
          expiresAt: integrationConnections.expiresAt,
          scopesGranted: integrationConnections.scopesGranted,
          clientRef: integrationConnections.clientRef,
          oauthResource: integrationConnections.oauthResource,
          needsReconnection: integrationConnections.needsReconnection,
        })
        .from(integrationConnections)
        .where(eq(integrationConnections.id, connectionId))
        .limit(1);
      if (row?.needsReconnection) {
        // A flagged row's write-back cannot land: an exchange would only spend its refresh token.
        throw new RefreshVerdictError("dead", "connection_flagged", { flaggedBefore: true });
      }
      if (
        !row ||
        row.clientRef !== connection.clientRef ||
        row.oauthResource !== connection.oauthResource
      ) {
        throw new RefreshVerdictError("retry", "connection_changed");
      }
      // Read even when forced: the exchange must spend the freshest stored refresh_token.
      freshCiphertext = row.credentialsEncrypted;
      heldScopes = row.scopesGranted;
      if (force) return null;
      if (row.expiresAt && row.expiresAt.getTime() - Date.now() > OAUTH_REFRESH_LEAD_MS) {
        return {
          fields: decryptCredentialsToStringMap(row.credentialsEncrypted),
          expiresAt: row.expiresAt,
          credentialRevision: row.credentialRevision,
        };
      }
      return null;
    },
    doRefresh: () =>
      doRefresh(
        connection,
        packageIdForLog,
        authKeyForLog,
        freshCiphertext,
        heldScopes,
        refreshContext,
      ),
  });
}

async function doRefresh(
  { id: connectionId, orgId, spaceId, clientRef }: RefreshTarget,
  packageId: string,
  authKey: string,
  credentialsEncrypted: string,
  heldScopes: readonly string[],
  ctx: IntegrationRefreshContext,
): Promise<IntegrationRefreshResult> {
  const current = decryptCredentialsToStringMap(credentialsEncrypted);
  const refreshToken = current.refresh_token;
  if (!refreshToken) {
    // Throw rather than serve the stored token: the sidecar would re-inject the credential that
    // 401'd and answer 200. (Google issues none without `access_type=offline`.)
    logger.warn(
      "Integration connection unrefreshable — no refresh_token; flagging needsReconnection",
      {
        packageId,
        authKey,
        connectionId,
      },
    );
    await markIntegrationConnectionNeedsReconnection(connectionId, "refresh_token_missing");
    throw new RefreshVerdictError("dead", "refresh_token_missing");
  }

  let parsed: RefreshExchangeResult["parsed"];
  let tokenData: Record<string, unknown>;
  try {
    ({ parsed, raw: tokenData } = await performRefreshTokenExchange(ctx, refreshToken, {
      label: `Integration token refresh for '${packageId}' auth '${authKey}'`,
    }));
  } catch (err) {
    if (err instanceof ClientAuthInvariantError) {
      logger.error("Integration refresh aborted — incoherent client auth", {
        packageId,
        authKey,
        connectionId,
        err: String(err),
      });
    }
    if (!(err instanceof RefreshError)) throw err;
    throw await exchangeFailureVerdict(err, { packageId, authKey, connectionId, orgId, clientRef });
  }

  // `parseTokenResponse` may return `undefined` for refreshToken on flows
  // that don't rotate it — preserve whatever the current ciphertext held in
  // that case so the next refresh still works.
  const finalRefreshToken = parsed.refreshToken ?? refreshToken;
  const expiresAt = parsed.expiresAt ? new Date(parsed.expiresAt) : null;

  const responseScopes =
    parsed.scopesReturned &&
    withProvenScopes(parsed.scopesReturned, heldScopes, {
      refreshToken: finalRefreshToken,
      idToken: tokenData.id_token ?? current.id_token,
    });

  // The stored outputs, with what this response carries: a field the IdP does not
  // send again (`token_type`, `id_token`, `scope`) keeps the value the connect stored.
  const newCreds: Record<string, string> = {
    ...current,
    access_token: parsed.accessToken,
    refresh_token: finalRefreshToken,
    ...(typeof tokenData.token_type === "string" ? { token_type: tokenData.token_type } : {}),
    ...(typeof tokenData.id_token === "string" ? { id_token: tokenData.id_token } : {}),
    ...(responseScopes !== null ? { scope: responseScopes.join(" ") } : {}),
  };

  // Converged write — the single credential writer. `scopesGranted` is passed
  // only when the IdP authoritatively echoed a `scope` field (RFC 6749 §5.1: an
  // omitted `scope` means unchanged), so persistCredentialBundle keeps the stored grant.
  // accountId/identityClaims are likewise omitted → never clobbered by refresh.
  // Compare-and-set: a row reconnected (or flagged) meanwhile keeps what it holds.
  const written = await persistCredentialBundle(
    { kind: "update-by-id", connectionId, expect: { clientRef, credentialsEncrypted } },
    {
      credentials: newCreds,
      expiresAt,
      ...(responseScopes !== null ? { scopesGranted: responseScopes } : {}),
    },
  );
  if (!written) {
    const [row] = await db
      .select({ needsReconnection: integrationConnections.needsReconnection })
      .from(integrationConnections)
      .where(eq(integrationConnections.id, connectionId))
      .limit(1);
    throw row?.needsReconnection
      ? new RefreshVerdictError("dead", "connection_flagged")
      : new RefreshVerdictError("retry", "connection_changed");
  }

  if (responseScopes !== null) {
    auditScopeChange({ connectionId, orgId, spaceId }, heldScopes, responseScopes);
  }
  await recordClientRefreshError(orgId, clientRef, null);
  return { fields: newCreds, expiresAt, credentialRevision: written.credentialRevision };
}

/** A grant the provider changed on its own reaches every agent the connection serves. Not awaited: hot path. */
function auditScopeChange(
  connection: { connectionId: string; orgId: string; spaceId: string | null },
  held: readonly string[],
  granted: readonly string[],
): void {
  const before = [...new Set(held)].sort();
  const after = [...new Set(granted)].sort();
  if (before.length === after.length && before.every((scope, i) => scope === after[i])) return;
  void trackAudit(
    recordAudit({
      orgId: connection.orgId,
      spaceId: connection.spaceId,
      actorType: "system",
      action: "integration.connection.scopes_changed",
      resourceType: "integration_connection",
      resourceId: connection.connectionId,
      before: { scopesGranted: before },
      after: { scopesGranted: after },
    }),
  );
}

async function exchangeFailureVerdict(
  err: RefreshError,
  log: {
    packageId: string;
    authKey: string;
    connectionId: string;
    orgId: string;
    clientRef: string | null;
  },
): Promise<RefreshVerdictError> {
  switch (err.kind) {
    case "revoked":
      await markIntegrationConnectionNeedsReconnection(log.connectionId, "refresh_token_revoked");
      return new RefreshVerdictError("dead", "refresh_token_revoked", { cause: err });
    case "client_rejected":
    case "misconfigured": {
      // A manifest or client defect (RFC 6749 §5.2): a reconnect cannot fix it, so never counted.
      logger.error(
        "Integration refresh refused — the token endpoint rejected the OAuth client or request",
        {
          ...log,
          oauthError: err.oauthError,
          error: err.message,
        },
      );
      if (err.oauthError !== undefined) {
        await recordClientRefreshError(log.orgId, log.clientRef, err.oauthError);
      }
      return new RefreshVerdictError(
        "retry",
        err.kind === "client_rejected" ? "oauth_client_rejected" : "oauth_request_misconfigured",
        { cause: err },
      );
    }
    case "transient": {
      const env = getEnv();
      const counted = await recordIntegrationRefreshFailure(
        log.connectionId,
        env.INTEGRATION_REFRESH_MAX_FAILURES,
        { graceSeconds: env.INTEGRATION_REFRESH_GRACE_SECONDS },
      );
      return counted?.needsReconnection
        ? new RefreshVerdictError("dead", "refresh_failures_exhausted", { cause: err })
        : new RefreshVerdictError("retry", "upstream_transient", { cause: err });
    }
  }
}

/**
 * What {@link refreshConnectionCredential} concluded; callers only translate it, the row is
 * already written. `refreshed`: the new credential; `kept`: the stored one stands; `retry`: still
 * usable; `dead`: flagged. `detail` is for logs.
 */
type ConnectionRefreshOutcome =
  | {
      status: "refreshed";
      fields: Record<string, string>;
      expiresAt: Date | null;
      credentialRevision: string;
    }
  | { status: "kept"; cause?: CredentialFailureCause; detail?: string }
  | {
      status: "retry";
      cause: CredentialFailureCause;
      detail?: string;
      rejections?: { failures: number; maxFailures: number };
    }
  | { status: "dead"; cause: CredentialFailureCause; detail?: string };

export type RefreshTrigger =
  | { kind: "expiring" }
  /** Upstream rejected the credential of `revision`; `null`: the one the connection holds. */
  | {
      kind: "rejected";
      revision: string | null;
      /** The caller a counted rejection is attributed to; a background refresh has none. */
      reach: { spaceId: string; actor: Actor };
    };

/**
 * The one decision over a connection's credential. A rejection is evidence only against the
 * credential it names: one the connection no longer holds is treated as a read, nothing counted.
 * A narrowed grant is stored as is: run resolution refuses an agent it no longer covers.
 *
 * Throws only what is not a verdict on the connection (missing key id → 503, a database fault).
 */
export async function refreshConnectionCredential(input: {
  connection: RefreshTarget & {
    authKey: string;
    expiresAt: Date | null;
    credentialRevision: string;
  };
  integrationId: string;
  /** The caller's manifest, and the declaration of the connection's auth in it. */
  manifest: IntegrationManifest;
  authDef: AfpsManifestAuth;
  trigger: RefreshTrigger;
}): Promise<ConnectionRefreshOutcome> {
  const { connection, integrationId, manifest, authDef, trigger } = input;
  const { authKey } = connection;
  const rejection =
    trigger.kind === "rejected" &&
    (trigger.revision === null || trigger.revision === connection.credentialRevision)
      ? trigger
      : null;
  const forced = rejection !== null;
  if (!forced && !expiresWithinLeadWindow(connection.expiresAt)) return { status: "kept" };

  // One 401 on a call can be a transient upstream fault, or a permission error the agent provoked,
  // so a forced refresh nothing can perform is counted: `retry` until the threshold, then `dead`.
  const unrefreshable = async (detail: string): Promise<ConnectionRefreshOutcome> => {
    const cause = "unrefreshable";
    if (!rejection) return { status: "kept", cause, detail };
    const counted = await recordUnrefreshableRejection(
      connection.id,
      integrationId,
      rejection.reach,
      connection.credentialRevision,
      getEnv().INTEGRATION_REFRESH_MAX_FAILURES,
    );
    if (!counted) return { status: "kept" };
    if (counted.needsReconnection) return { status: "dead", cause, detail };
    const { failures, maxFailures } = counted;
    return { status: "retry", cause, detail, rejections: { failures, maxFailures } };
  };

  if (authDef.type !== "oauth2") {
    return unrefreshable(`auth type '${authDef.type}' is not refreshable`);
  }

  let refreshContext: IntegrationRefreshContext | null;
  try {
    refreshContext = await buildIntegrationOAuthRefreshContext(
      integrationId,
      authKey,
      manifest,
      authDef,
      { orgId: connection.orgId, spaceId: connection.spaceId },
      connection,
    );
  } catch (err) {
    if (!(err instanceof RefreshError && err.kind === "transient")) throw err;
    // Never terminal; a proactive refresh has no evidence against the stored token.
    return { status: forced ? "retry" : "kept", cause: "discovery_transient", detail: err.message };
  }
  if (!refreshContext) return unrefreshable("no OAuth client or token endpoint");

  let refreshed: IntegrationRefreshResult;
  try {
    refreshed = await refreshUnderLock(connection, integrationId, authKey, refreshContext, forced);
  } catch (err) {
    if (err instanceof RefreshVerdictError) {
      // A proactive refresh has no evidence against the token a flag set elsewhere left in place.
      if (err.flaggedBefore && !forced) return { status: "kept", cause: err.failure };
      return {
        status: err.status,
        cause: err.failure,
        ...(err.cause !== undefined ? { detail: getErrorMessage(err.cause) } : {}),
      };
    }
    if (err instanceof UnknownKeyIdError) {
      throw encryptionKeyUnavailable(err, {
        connectionId: connection.id,
        packageId: integrationId,
        authKey,
      });
    }
    throw err;
  }
  return { status: "refreshed", ...refreshed };
}

function expiresWithinLeadWindow(expiresAt: Date | null): boolean {
  return expiresAt !== null && expiresAt.getTime() - Date.now() < OAUTH_REFRESH_LEAD_MS;
}

/**
 * Build the OAuth2 {@link IntegrationRefreshContext} for an integration
 * auth from the connection's pinned client (org or space row, or metadata document). Returns
 * `null` (the auth is not refreshable) for: non-oauth2 auths, auths without a
 * `tokenUrl`, a pinned client that no longer resolves, and an unreadable client secret
 * (a missing key throws the 503).
 *
 * Public clients (`token_endpoint_auth_method: "none"`, RFC 7591 §2) ARE
 * supported — the refresh helper sends `client_id` in the body with no
 * `client_secret` (RFC 6749 §6 + §3.2.1). Single source of truth, read by
 * {@link refreshConnectionCredential}.
 */
export async function buildIntegrationOAuthRefreshContext(
  packageId: string,
  authKey: string,
  /** The current manifest, and the declaration of the connection's auth in it. */
  manifest: IntegrationManifest,
  authDef: AfpsManifestAuth,
  /** Where the client resolves: the connection's own scope (at connect, the space it is made in). */
  clientScope: { orgId: string; spaceId: string | null },
  /** The minting client (`client_ref`) and RFC 8707 `resource` pinned on the connection. */
  connection: { clientRef: string | null; oauthResource: string | null },
  /** Seam for tests. */
  discover: typeof resolveOAuthEndpoints = resolveOAuthEndpoints,
): Promise<IntegrationRefreshContext | null> {
  if (authDef.type !== "oauth2") return null;
  const { clientRef, oauthResource } = connection;

  // Resolve the SAME client that minted the connection by its pinned id (a space/org
  // row, adopted platform client included, or a metadata document), with the cross-scope
  // escalation guard.
  // Null → since-removed / remapped / cross-scope id: skip (needs_reconnection).
  const client =
    clientRef === null
      ? null
      : await resolveIntegrationClientById(
          clientRef,
          clientScope,
          packageId,
          authKey,
          authDef.token_endpoint_auth_method,
        );

  // AFPS §7.3: refresh POSTs to the token endpoint of the server the connection was acquired from —
  // the one its client is bound to (metadata only), else the manifest's, discovered from an
  // issuer-only declaration (Drive/OneDrive). A templated issuer names no server by itself.
  const boundIssuer = client?.issuer;
  const issuer = boundIssuer ?? (isVariableTemplate(authDef.issuer) ? undefined : authDef.issuer);
  const { tokenEndpoint } = await discover({
    issuer,
    ...(boundIssuer === undefined && !isVariableTemplate(authDef.issuer)
      ? { tokenEndpoint: authDef.token_endpoint }
      : {}),
  });
  if (!tokenEndpoint) {
    // An `issuer`-only manifest (Drive/OneDrive …) whose discovery yielded no
    // `token_endpoint` is NOT terminal — discovery is best-effort and a routine
    // IdP/network blip would otherwise brick refresh and falsely flag the
    // connection `needsReconnection`. Surface it as TRANSIENT so the caller
    // keeps the cached credential and retries later (resolveOAuthEndpoints does
    // not cache metadata that did not answer, so the next attempt re-discovers). Only a
    // manifest with neither `issuer` NOR `token_endpoint` is genuinely
    // unrefreshable (terminal → null).
    if (issuer) {
      throw new RefreshError(
        `Integration '${packageId}' auth '${authKey}' token_endpoint discovery yielded none (transient)`,
        "transient",
      );
    }
    logger.info("Integration auth refresh skipped — no token_endpoint and no issuer", {
      packageId,
      authKey,
    });
    return null;
  }

  // The token endpoint of a client's bound server is re-checked (its metadata may have changed):
  // https is waived only for the server the manifest fixes, as at connect. Any other bound server —
  // the user's (AFPS §8.7), even under a manifest since republished as fixed — needs it. An
  // unresolvable host is a blip; any other refusal is terminal.
  if (boundIssuer !== undefined) {
    const egress = await checkEgressUrl(tokenEndpoint, {
      requireHttpsForUntrustedHost: !isFixedAuthorizationServer(boundIssuer, manifest, authDef),
    });
    if (!egress.ok) {
      if (egress.detail === "resolution-failed") {
        throw new RefreshError(
          `Integration '${packageId}' auth '${authKey}' token endpoint did not resolve (transient)`,
          "transient",
        );
      }
      logger.warn("Integration auth refresh skipped — token endpoint refused by egress controls", {
        packageId,
        authKey,
        tokenEndpoint,
        reason: egress.reason,
      });
      return null;
    }
  }

  // INVARIANT: an oauth2 connection always pins its minting client. A null here
  // means a non-oauth2 row reached this oauth2-only path — a bug, not a state to
  // tolerate. Skip safely (surfaces needs_reconnection at expiry) rather than
  // guessing a client.
  if (clientRef === null) {
    logger.warn("Integration oauth2 connection has no client_ref — skipping refresh", {
      packageId,
      authKey,
    });
    return null;
  }
  if (!client) {
    logger.info("Integration auth refresh skipped — pinned client unresolved", {
      packageId,
      authKey,
      clientRef,
    });
    return null;
  }
  // The resolver returns the method already paired with the secret it hands
  // back — a public client comes back as `"none"` with no secret — so refresh
  // posts what it was given rather than re-deriving from the manifest.
  const { issuer: _boundIssuer, ...credentials } = client;
  return {
    tokenEndpoint,
    ...credentials,
    ...(oauthResource !== null ? { resource: oauthResource } : {}),
  };
}
