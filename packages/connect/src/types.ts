// SPDX-License-Identifier: Apache-2.0

import type { ClientServer } from "./client-server.ts";

/** Actor identity — dashboard user or end-user (headless). Re-exported from `@appstrate/core/platform-types` to keep one canonical definition. */
export type { Actor } from "@appstrate/core/platform-types";

/**
 * OAuth2 token-endpoint client-auth methods supported across the connect
 * surface (`token_endpoint_auth_method`). `"none"` is the public-client case
 * (no client_secret). The canonical enum's JWT / mTLS methods are intentionally
 * out of scope here. Single source of truth. Declared in this low-level module
 * so it can be referenced without importing `token-exchange.ts` (which would
 * create a cycle, since that module imports `OAuthStateStore` from here).
 */
export type TokenEndpointAuthMethod = "client_secret_post" | "client_secret_basic" | "none";

export interface OAuthStateRecord {
  state: string;
  orgId: string;
  userId: string | null;
  endUserId?: string | null;
  spaceId: string;
  /**
   * Honest name for the OAuth-state subject across both branches:
   * a real model-provider id OR an integration-auth sentinel
   * (`integrationSubjectIdSentinel(packageId, authKey)`). For integration
   * flows the authoritative exchange details live in `integration` below;
   * this field is only used for self-describing audit logging.
   */
  subjectId: string;
  codeVerifier: string;
  scopesRequested: string[];
  redirectUri: string;
  createdAt: string;
  expiresAt: string;
  /**
   * Integration-specific exchange parameters, carried from
   * `POST /api/integrations/:pkgId/auths/:authKey/connect/oauth2` through
   * to `handleIntegrationOAuthCallback`. `subjectId` carries a sentinel
   * string for integration flows; the authoritative details live here.
   */
  integration?: {
    packageId: string;
    authKey: string;
    /**
     * Resolved token endpoint (`auths.{key}.token_endpoint`, possibly filled
     * by issuer discovery at initiate time). Carried so the callback never
     * re-resolves.
     */
    tokenEndpoint: string;
    /** Optional RFC 8707 `resource` parameter (`auths.{key}.resource`) for the token exchange. */
    resource?: string;
    /**
     * The registered client that minted this connection. The state carries this
     * reference, never the client's credentials ({@link OAuthClientResolver}).
     */
    clientRef: string;
    /**
     * Reconnect / upgrade-scopes target. When set, the callback hands
     * this id to `saveIntegrationConnection` so the existing row is
     * UPDATED in place (token refreshed, scopes possibly broadened)
     * instead of inserting a duplicate. Absent = fresh connect, always
     * INSERT.
     */
    connectionId?: string;
    /** Started by a delegated credential: the row it writes or reconnects is scoped to `spaceId`. */
    delegated?: true;
    /** The validated metadata's `issuer` (RFC 8414): a response's `iss` must name it (RFC 9207). */
    issuer?: string;
    issParameterSupported?: boolean;
    /** `/callback/<tag>` of a server chosen per connection (AFPS §7.3); absent = `/callback`. */
    redirectTag?: string;
    variables?: Record<string, string>;
  };
}

/** The credentials of a registered OAuth client, as the token request uses them. */
export interface ResolvedOAuthClient {
  clientId: string;
  /** Empty for a public client (`token_endpoint_auth_method=none`). */
  clientSecret: string;
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
  /** The server chosen per connection the client is bound to (AFPS §7.3). */
  issuer?: string;
  /** The server an administrator entered these credentials for; absent, it was not recorded. */
  registeredAt?: ClientServer;
}

/** A `clientRef` → its current credentials within the state's space; `null` = gone. */
export type OAuthClientResolver = (ref: {
  clientRef: string;
  packageId: string;
  authKey: string;
  orgId: string;
  spaceId: string;
}) => Promise<ResolvedOAuthClient | null>;

/**
 * Ephemeral OAuth state store — keyed by `state` (OAuth2).
 * Implementations are expected to enforce TTL; expired records must be treated as absent.
 * In-process Redis or local-memory impls are injected by the platform layer.
 */
export interface OAuthStateStore {
  set(key: string, record: OAuthStateRecord, ttlSeconds: number): Promise<void>;
  get(key: string): Promise<OAuthStateRecord | null>;
  delete(key: string): Promise<void>;
}
