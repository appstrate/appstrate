// SPDX-License-Identifier: Apache-2.0

/**
 * Shared wire types for the AFPS integration marketplace. Used on both
 * the backend (`apps/api/src/services/integration-connections.ts`) and
 * the frontend (`apps/web/src/hooks/use-integrations.ts`) so neither
 * side can drift the other.
 */

import type {
  ConnectionResolutionErrorCode,
  ConnectionResolutionSource,
  ConnectionScopeFit,
  GovernanceLevel,
  IntegrationManifest,
} from "@appstrate/core/integration";
import type { ResolutionFieldError } from "@appstrate/core/api-errors";
import type { CredentialDeathCause } from "@appstrate/core/sidecar-types";

export type IntegrationManifestView = IntegrationManifest;
export type IntegrationManifestAuth = NonNullable<IntegrationManifest["auths"]>[string];

/**
 * An agent's integration declaration flattened by `parseManifestIntegrations`:
 * the version from `dependencies.integrations[id]` (§4.1) merged with the
 * optional `integrations_configuration[id]` tool/scope/auth selection (§4.4).
 * Structurally identical to core's `ManifestIntegrationEntry` (the return shape
 * of that parser), so it is
 * re-exported under the agent-facing name rather than duplicated — backend
 * (`AgentDetail`) and frontend read one definition that cannot drift.
 */
export type { ManifestIntegrationEntry as AgentIntegrationEntry } from "@appstrate/core/dependencies";
export type { GovernanceLevel } from "@appstrate/core/integration";

export interface IntegrationSummary {
  id: string;
  manifest: IntegrationManifestView;
  orgId: string | null;
  source: "local" | "system";
  /** True when a space_packages row exists for this (space, integration). */
  active?: boolean;
  /** Admin-only per-(space, integration) lock; defaults to false when inactive. */
  block_user_connections?: boolean;
  /** This space's own refusal of connections granting more than an agent asks. */
  refuse_broader_connections?: boolean;
}

/**
 * Whether a connection row belongs to the organization or to one space, fixed when it is created.
 * `org`: a member's own connection; it serves its owner in each space its minting OAuth client
 * reaches, and other members where it is shared, always within that reach. `space`: owned by an
 * end user or created by a delegated credential (API key, third-party token); it lives in its
 * `spaceId` alone.
 */
export const CONNECTION_SCOPES = ["org", "space"] as const;
export type ConnectionScope = (typeof CONNECTION_SCOPES)[number];

/** Actions a caller may take on a connection, listed per row on the list surfaces. */
export const CONNECTION_ACTIONS = [
  "rename",
  "reconnect",
  "share",
  "share_all_team_spaces",
  "unshare_here",
] as const;
export type ConnectionAction = (typeof CONNECTION_ACTIONS)[number];

/** Where a connection reaches, as one reader sees it. */
export interface ConnectionReach {
  scope: ConnectionScope;
  /** The one space a space-scoped connection lives in; null for an org-scoped one. */
  spaceId: string | null;
  /** Shared into the space the request is made from; false where none is (account surface, connect responses). */
  shared_here: boolean;
  /** The owner only (absent otherwise): every space it reaches, within its credential's binding. */
  shared_space_ids?: string[];
  /** The owner only: its access as `PUT …/access` takes it (the chosen spaces within that binding). */
  access?: ReachAccessWire;
  /** The owner only (absent otherwise): where an org-scoped row was connected from, within that binding. */
  origin_space_id?: string | null;
}

export interface IntegrationConnection extends ConnectionReach {
  id: string;
  integration_package_id: string;
  auth_key: string;
  /** Multi-account discriminator extracted at connect time. */
  account_id: string;
  /** Identity claims extracted via `extractTokenIdentity` (e.g. `sub`, `email`). */
  identity_claims: Record<string, unknown> | null;
  scopes_granted: string[];
  /** The owner's only: scopes a server asked for that this connection does not hold. */
  requested_scopes?: string[];
  needs_reconnection: boolean;
  /** Why the credential died; null while healthy, or when the cause is not recorded. */
  needs_reconnection_cause: CredentialDeathCause | null;
  /** When it died (RFC 3339); null under the same conditions as the cause. */
  needs_reconnection_at: string | null;
  expiresAt: string | null;
  owner_type: "user" | "end_user";
  owner_id: string;
  /**
   * Display name of the owner (member name, or end-user name falling back to
   * `externalId`); `null` when the owner row was deleted. Present on the
   * *list* surfaces — which return org-shared rows the caller does not own,
   * and so must say whose they are — and absent on the single-connection
   * write responses, where the row is the caller's own by construction.
   */
  owner_name?: string | null;
  /**
   * What binds this connection for every member of the space — an admin pin
   * (takes precedence) or an org default — or `null` when nothing does. While
   * locked, unsharing or deleting it is refused with 409 `connection_pinned`.
   * Present on the *list* surfaces only, like `owner_name`.
   */
  locked_by?: "admin_pin" | "org_default" | null;
  /**
   * Where the pin or default of `locked_by` is stored: this space's own (`space`), or the
   * organization's a team space inherits (`organization`); `null` when unlocked. With `locked_by`.
   */
  locked_by_level?: GovernanceLevel | null;
  /**
   * Display name, set at creation: the extracted identity (email/login) when
   * available, else "Connexion N". Stable for the connection's lifetime and
   * user-editable. The UI renders it verbatim.
   */
  label: string;
  /**
   * The registered OAuth client that minted this connection — a flat client id
   * (system env id or `integration_oauth_clients.id`). `null` for non-oauth2
   * auths (no client). A connection is bound to it (token refresh uses the same
   * client), so changing it requires reconnecting. Can be resolved against the
   * clients list to show which client minted each connection.
   */
  client_ref: string | null;
  /** Connection variables (AFPS §7.12); `null` when the integration declares none. */
  variables: Record<string, string> | null;
  /** Actions the caller may take on this row. Present on the list surfaces only, like `owner_name`. */
  allowed_actions?: ConnectionAction[];
  /**
   * Why `reconnect` is not allowed from the listing's space; `null` when it is. The owner's, on the
   * list surfaces only.
   */
  reconnect_blocked_by?: "unidentified_account" | "this_space" | null;
  /** Spaces the caller may share this row into. The owner's, on the list surfaces only. */
  shareable_spaces?: { id: string; name: string }[];
  createdAt: string;
  /** Last user-initiated reconnect; `null` when none is recorded. */
  reconnected_at: string | null;
  /**
   * Newest call journaled with the connection, `null` when none is recorded. List items only,
   * and only where the caller owns the row or configures the space: absent otherwise.
   */
  lastUsedAt?: string | null;
  updatedAt: string;
}

export interface IntegrationAuthStatus {
  auth_key: string;
  type: IntegrationManifestAuth["type"];
  required: boolean;
  /** Scopes declared in the manifest (the ones the connect button requests). */
  scopes: string[];
  /**
   * RFC 8707 resource indicator declared by the manifest
   * (`auths.{key}.resource`). AFPS §7.3 name — matches the RFC.
   */
  resource: string | null;
  /** Connections the calling actor has for this auth (multi-account = >1). */
  connections: IntegrationConnection[];
  /**
   * Server-authoritative usability: true when ≥1 connection here is not flagged
   * for reconnection. Single source so UIs (chat connect card, …) never
   * re-derive connection state. Agent-agnostic — a run's authoritative
   * readiness still comes from the resolver via `validateInlineRun`.
   */
  ready: boolean;
  /**
   * True when this auth has an admin-registered OAuth2 client (oauth2 only), one
   * that adopted a platform client included.
   */
  has_oauth_client: boolean;
  /**
   * The shared OAuth clients the platform provides for this auth
   * (`SYSTEM_INTEGRATIONS`, oauth2 only), which an administrator may ADOPT when
   * registering a client. Offered, never used on their own: an auth with one and
   * no registered client is not connectable.
   */
  system_clients: IntegrationSystemClientOption[];
  /**
   * True for an oauth2 auth declaring `token_endpoint_auth_method: "none"` on a
   * remote MCP integration (`source.kind: "remote"`) or with an authorization
   * server chosen per connection. Its OAuth client is provisioned at connect
   * time — authorization server discovery (RFC 9728 → RFC 8414), then RFC 7591
   * dynamic registration of a public client — so the UI treats the auth as
   * connectable without a pre-registered client.
   */
  client_auto_provisioned: boolean;
}

/** A platform OAuth client an administrator may adopt for an auth; never its `client_id`. */
export interface IntegrationSystemClientOption {
  /** The id to send as `system_client_ref` when registering a client. */
  system_client_ref: string;
  /** False for a public client (PKCE alone). */
  has_client_secret: boolean;
  /** The method the platform declares for it; `null`: the manifest's. */
  token_endpoint_auth_method: string | null;
}

/**
 * A whole access on the wire, as `PUT …/access` takes it: whether every team space, present and
 * future, is reached, and the spaces chosen one by one.
 */
export interface ReachAccessWire {
  all_team_spaces: boolean;
  /** Chosen spaces, sorted; empty while `all_team_spaces` is on. A reader sees the ones it can see. */
  space_ids: string[];
}

/** Writes a caller may make on an OAuth client, listed on every client read. */
export const OAUTH_CLIENT_ACTIONS = ["edit", "delete", "manage_access"] as const;
export type OAuthClientAction = (typeof OAUTH_CLIENT_ACTIONS)[number];

export interface IntegrationOAuthClient {
  /** Row UUID — the `client_ref` handle for rotate / delete / default-client. */
  id: string;
  /** Where it serves beside its integration's home space, as `PUT …/access` takes it. */
  access: ReachAccessWire;
  /** The writes THIS caller may make on it. */
  allowed_actions: OAuthClientAction[];
  /**
   * The org default while another manual client reaches every space: deleting or narrowing it is
   * refused (409 `default_client_in_use`) until that one is made the default.
   */
  default_in_use: boolean;
  integration_package_id: string;
  auth_key: string;
  /**
   * The id of the platform client this one adopts, or `null` for a client that
   * holds its own credentials.
   */
  system_client_ref: string | null;
  /** The registered `client_id`; `null` for an adopted platform client (a deployment secret). */
  client_id: string | null;
  /** An adopted platform client's opaque `sys_…` fingerprint; `null` for an own client or once unavailable. */
  client_id_fingerprint: string | null;
  /** The last refresh failure the provider blamed on this client, cleared by the next success; `null` if none. */
  last_refresh_error: string | null;
  last_refresh_error_at: string | null;
  /** True when the client carries a secret (confidential client). */
  has_client_secret: boolean;
  /**
   * `token_endpoint_auth_method` declared for THIS client, overriding the
   * manifest's. `"none"` means the admin registered a PUBLIC client — the app
   * has no secret at the provider and authenticates by `client_id` alone.
   * `null` means undeclared: the manifest's value applies.
   *
   * Read by the UI's "public client" checkbox, which used to render
   * `!has_client_secret` — a guess that could not distinguish "declared
   * public" from "secret not yet entered", and left the secret field disabled
   * on every revisit of a client saved without one.
   */
  token_endpoint_auth_method: string | null;
  redirect_uri: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * One connection an actor can pick from for a given (space,
 * integration): own + shared into the space, with caller-facing display fields.
 * Base wire shape for the annotated candidate list surfaced by
 * `GET /api/agents/:scope/:name/connection-readiness`
 * (extended by `IntegrationCandidate`).
 */
export interface AccessibleIntegrationConnection extends ConnectionReach {
  id: string;
  auth_key: string;
  account_id: string;
  label: string;
  owner_user_id: string | null;
  owner_end_user_id: string | null;
  /** Display name of the connection's creator (null if owner row deleted). */
  owner_name: string | null;
  /** OAuth scopes granted to this connection (empty for api_key/basic). */
  scopes_granted: string[];
  needs_reconnection: boolean;
  /** What the caller may do with this connection, as on the integration's connection list. */
  allowed_actions: ConnectionAction[];
}

/**
 * A connection pin (`integration_pins`). Wire shape for the
 * `/api/integrations/:packageId/pins` surface (admin pins) and for the
 * member pin write of `/api/me/integration-pins/...`.
 */
export interface IntegrationPin {
  agent_package_id: string;
  integration_package_id: string;
  /** An admin pin's floor, bound by every run of the agent; a member pin's selection. */
  connection_ids: string[];
  /** Admin pin: whether the run's selection may add to the floor. Never on `[]` nor a member pin. */
  allow_additional_connections: boolean;
  /** Whether the pin's agent is active in the space; a pin of an inactive agent still stands. */
  agent_active: boolean;
  /** Where the pin is stored: the space's own row, or the organization's a team space inherits. */
  level: GovernanceLevel;
  createdAt: string;
  updatedAt: string;
}

/** An admin pin's set and openness: what a space overriding the organization's sets. */
export interface AdminPinValue {
  connection_ids: string[];
  allow_additional_connections: boolean;
}

/** A connection an organization pin or default may name: of the organization, shared with every team space. */
export interface OrgNameableConnection {
  id: string;
  label: string;
  owner_name: string | null;
}

/**
 * The organization's level of an agent's admin pin for an integration: its set (`null`: none),
 * the team spaces overriding it with their own, and the connections it may name.
 */
export interface OrgIntegrationPinView {
  connection_ids: string[] | null;
  allow_additional_connections: boolean;
  /** The team spaces whose own admin pin replaces it; `can_reset`: the caller may delete it. */
  overrides: { id: string; name: string; value: AdminPinValue; can_reset: boolean }[];
  connections: OrgNameableConnection[];
}

/**
 * The default connection set in force in a space for an integration (every consuming agent): the
 * space's own, or the organization's it inherits. `enforce: true` locks members; `false` is a soft
 * default they can override with their own pin. See the resolver cascade.
 */
export interface SpaceIntegrationDefault {
  integration_package_id: string;
  connection_ids: string[];
  enforce: boolean;
  /** Where the default in force is stored: the space's own row, or the organization's a team space inherits. */
  level: GovernanceLevel;
  createdAt: string;
  updatedAt: string;
}

/**
 * The organization's level of an integration's default connection set: its set (`null`: none),
 * the team spaces overriding it with their own, and the connections it may name.
 */
export interface OrgIntegrationDefaultView {
  connection_ids: string[] | null;
  enforce: boolean;
  /** The team spaces whose own default replaces it; `can_reset`: the caller may delete it. */
  overrides: {
    id: string;
    name: string;
    value: Pick<SpaceIntegrationDefault, "connection_ids" | "enforce">;
    can_reset: boolean;
  }[];
  connections: OrgNameableConnection[];
}

/**
 * An agent ACTIVE in the space — placed here and switched on, or on by the
 * deployment's default — that declares a given integration as a dependency.
 */
export interface ConsumingAgentSummary {
  agent_package_id: string;
  display_name: string;
}

/**
 * One accessible connection annotated for the agent-page picker — adds the
 * scopes the agent's selected tools require that the connection lacks, how its
 * grant fits that selection, the scopes it grants beyond it (`broader` only) and whether the
 * integration refuses it for them, and whether the calling actor owns it. Listed least privilege first.
 */
export interface IntegrationCandidate extends AccessibleIntegrationConnection {
  missing_scopes: string[];
  scope_fit: ConnectionScopeFit;
  extra_scopes: string[];
  refused_broader: boolean;
  is_own: boolean;
}

/**
 * The picker verdict for a given (agent, integration, actor). Computed
 * server-side by the same resolver cascade the runtime uses, so the
 * agent-page dropdown never re-implements (and never drifts from) the
 * "which connection does this run use?" logic.
 *
 * The verdict is the resolver's own vocabulary, three fields:
 *  - `source`     — the layer that bound the set's FIRST connection (under
 *                   governance the floor's; per-connection provenance is in the
 *                   run's `resolved_connections`), or the layer whose set failed
 *                   (an unreachable or unhealthy member); `null` when no layer
 *                   bound anything (the fallback's `not_connected` /
 *                   `must_choose_connection`, `auth_key_mismatch`,
 *                   `auth_key_serves_no_selected_tool`,
 *                   `auth_key_on_unauthenticated_integration`) or when
 *                   there is no verdict.
 *  - `error_code` — why the run would be refused on this integration; `null`
 *                   when the set binds (or there is no verdict).
 *  - `warning`    — why the run would start without this integration: the
 *                   launch's `warnings[]` item itself, else `null`.
 * All three `null` with nothing resolved: an inert integration nothing binds,
 * or one whose manifest could not be loaded.
 *
 * Under governance the floor is `admin_pinned_connection_ids`, else the enforced
 * `org_default_connection_ids`; any other id of `resolved_connection_ids` is the
 * member pin's addition.
 */
export interface IntegrationAgentResolution {
  source: ConnectionResolutionSource | null;
  /** The level of the admin pin or default `source` names; `null` on any other source. */
  level: GovernanceLevel | null;
  error_code: ConnectionResolutionErrorCode | null;
  warning: ResolutionFieldError | null;
  /** The set the next run binds (the whole failing set when a member fails its health check). */
  resolved_connection_ids: string[];
  /** Missing scopes on the one connection an under-scoped verdict names; else empty. */
  resolved_missing_scopes: string[];
  /** This agent's admin pin set; `null` when there is no pin, `[]` when it pins none. */
  admin_pinned_connection_ids: string[] | null;
  /** The actor's own member pin set; `null` when there is no pin, `[]` when it pins none. */
  member_pinned_connection_ids: string[] | null;
  /**
   * Org-wide default connection set for this integration (all agents),
   * `null` when unset (never empty). `org_default_enforced` distinguishes a hard lock
   * (members can't override — surfaced like an admin pin) from a soft
   * default the member can still override with their own pick.
   */
  org_default_connection_ids: string[] | null;
  org_default_enforced: boolean;
  /** An admin pin open to additions, with no enforced org default: `false` with nothing imposed. */
  additional_connections_allowed: boolean;
  /** Whether the actor may add a connection (admin OR not blocked). */
  can_add_connection: boolean;
  /** Own + shared connections on an auth serving the selected tools, annotated for the dropdown. */
  candidates: IntegrationCandidate[];
}
