// SPDX-License-Identifier: Apache-2.0

/**
 * AFPS integration marketplace REST surface.
 *
 * Routes (all mounted under `/api/integrations`, space-scoped):
 *
 *   - `GET    /`                                     — list available + active status
 *   - `GET    /calls`                                — admin: the credential proxy's calls made in this space
 *   - `GET    /:packageId/usage`                     — admin: what the integration's calls add up to over a period
 *   - `GET    /:packageId/unused-access`             — admin: the agents and tools no recorded call has used
 *   - `POST   /discover`                             — a manifest proposal from a remote MCP server URL
 *
 * Activating and deactivating an integration are NOT here: they are the same
 * act as activating any other package type, on the one pair of doors that
 * spells it — `POST /api/spaces/{id}/packages` and
 * `DELETE /api/spaces/{id}/packages/{scope}/{name}` (RBAC spec §6.10).
 *   - `GET    /:packageId`                           — manifest + per-auth status for caller
 *   - `POST   /:packageId/discover`                  — the connected server's identity, as a manifest proposal
 *   - `POST   /:packageId/tool-snapshot/refresh`     — list the server's tools again, now, into the snapshot
 *   - `GET    /:packageId/tool-policy`               — the tools listed, what the org approved, what the space and the org blocked
 *   - `POST   /:packageId/tool-policy/blocks`        — admin, dashboard session: block tools in the space (a space only restricts)
 *   - `DELETE /:packageId/tool-policy/blocks/:toolName`    — admin, dashboard session: lift a block
 *   - `GET    /:packageId/auths/:authKey/scope-sets` — the organization's scope sets of one auth
 *   - `GET    /:packageId/auths/:authKey/clients`    — the OAuth clients reaching the space
 *   - `PUT    /:packageId/auths/:authKey/default-client` — admin: choose the space's default client
 *   - `POST   /:packageId/auths/:authKey/oauth-clients`  — its integration's governor: register a custom OAuth client
 *   - `PATCH  /:packageId/oauth-clients/:clientId`   — its governor: update a custom OAuth client
 *   - `PUT    /:packageId/oauth-clients/:clientId/access` — its governor: set where it serves
 *   - `DELETE /:packageId/oauth-clients/:clientId`   — its governor: delete an OAuth client
 *   - `POST   /:packageId/auths/:authKey/connect/session` — Porte A: mint a hosted
 *       Connect portal session (interactive, auth-type-agnostic). Primary surface.
 *   - `POST   /:packageId/auths/:authKey/connect/oauth2`  — Porte B (programmatic):
 *       headless OAuth2 start — returns an `auth_url` the caller redirects to itself.
 *   - `POST   /:packageId/auths/:authKey/connect/fields`  — Porte B (programmatic):
 *       import a connection by submitting api_key/basic/custom credentials directly.
 *   - `GET    /callback`                              — OAuth2 callback handler
 *
 * Two connection-establishment surfaces, mirroring the Nango split:
 *   - Porte A — the hosted **Connect** portal: the end-user enters the secret on a
 *     platform-hosted form (or the provider's OAuth screen). The secret never
 *     transits the caller, the model, or the chat bundle. Use from agents/UI.
 *   - Porte B — the **programmatic/headless** surface for backends that already
 *     hold the credential (`connect/fields` = "import a connection") or want to
 *     drive the OAuth redirect themselves (`connect/oauth2`). Server-to-server.
 *
 * Destructive connection delete is not on this surface: it is owner-scoped, on
 * `DELETE /api/me/connections/:connectionId`, as the single entry point. From
 * here members switch an agent's pick via member pins, which is a different
 * operation from deleting the shared row.
 *
 * The OAuth2 callback renders a popup-close HTML page so the dashboard's
 * connect-window handler can detect completion and refresh.
 */

import { Hono, type Context, type Next } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  handleIntegrationOAuthCallback,
  handleIntegrationOAuthError,
  OAuthCallbackError,
  type IntegrationOAuthCallbackResult,
  type OAuthClientResolver,
} from "@appstrate/connect";
import type { AppEnv } from "../types/index.ts";
import { logger } from "../lib/logger.ts";
import { ApiError, badGateway, invalidRequest, internalError, notFound } from "../lib/errors.ts";
import { readJsonBody } from "@appstrate/core/request-body";
import { listResponse, parseListPagination, parseStrictQuery } from "@appstrate/core/list-query";
import { parseFieldSelection, paginate, projectFields } from "../lib/list-query.ts";
import { INTEGRATION_LIST_FIELDS } from "../lib/projection-fields.ts";
import { setOffsetLinkHeader } from "../lib/pagination-link.ts";
import { popupHtmlClose, popupHtmlError } from "../lib/oauth-popup-html.ts";
import { negotiatePopupLanguage, popupText, type PopupKey } from "../lib/popup-i18n.ts";
import {
  respondConnectionUsage,
  respondSpaceConnectionCalls,
  respondUnusedAccess,
} from "./connection-calls-handler.ts";
import { normalizeOAuthErrorCode, oauthDiagnosticSuffix } from "../lib/oauth-error-diagnostic.ts";
import { assertPermission, requirePermission } from "../middleware/require-permission.ts";
import { requireDashboardSession } from "../middleware/require-dashboard-session.ts";
import { rateLimit, rateLimitByIp } from "../middleware/rate-limit.ts";
import { db } from "@appstrate/db/client";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { connectionPrincipal, writesDelegated } from "../lib/connection-principal.ts";
import {
  callerPermissionsInSpace,
  credentialAdmitsSpace,
  credentialConfinedToSpaces,
  callerPersonalOwnerId,
  effectiveInSpace,
  orgHalfFor,
  personaFor,
  personaMemberships,
} from "../lib/view-as.ts";
import { callerPermissions, callerSpaceGrant, ceilingAllows } from "../lib/permissions.ts";
import { assertSpaceId } from "../lib/ids.ts";
import type { OrgRole } from "@appstrate/core/permissions";
import type { ConnectionCaller, SpaceSeen } from "../services/connection-reach.ts";
import { listSpacesForPrincipal } from "../services/space-lookup.ts";
import { withRunToolDescriptions } from "../services/run-tools-mcp.ts";
import { getSpaceScope, type OrgScope, type SpaceScope } from "../lib/scope.ts";
import type { AuditPayload } from "@appstrate/core/module";
import {
  auditDiff,
  recordAuditAs,
  recordAuditFromContext,
  recordAuditsFromContext,
  recordReachChange,
} from "./../services/audit.ts";
import {
  listIntegrations,
  listIntegrationsAtRemoteUrls,
  readIntegrationIdentity,
} from "../services/integration-service.ts";
import { discoverRemoteIntegration } from "../services/integration-discovery.ts";
import { syncIntegrationFromServer } from "../services/integration-server-sync.ts";
import { levelName, loadBlockedTools } from "../services/integration-tool-catalog.ts";
import { assertScopesInAuthCatalog, listScopeSets } from "../services/integration-scope-sets.ts";
import { readToolSnapshots } from "../services/integration-tool-snapshot-reads.ts";
import {
  blockTools,
  getToolPolicy,
  unblockTool,
  type ToolPolicyTarget,
} from "../services/integration-tool-policy.ts";
import { observedToolNameSchema } from "@appstrate/core/sidecar-types";
import {
  listRemoteTools,
  loadStreamableRemote,
} from "../services/credential-proxy/remote-tools.ts";
import { remoteToolsCaller } from "../lib/remote-tools-caller.ts";
import { proxyCaller } from "../services/credential-proxy/call-journal.ts";
import {
  reachOutsideRun,
  reachOutsideRunIfPermitted,
} from "../services/credential-proxy/access.ts";
import {
  assertPackageMutationAccess,
  blockBindsCaller,
  callerBlockLifts,
  configuresOrgIntegrations,
  packageAccessSpaces,
} from "../lib/package-access.ts";
import { packageAvailabilityIn } from "../services/package-library.ts";
import { getActor } from "../lib/actor.ts";
import {
  assertIsIntegration,
  connectTarget,
  assertReconnectClientReach,
  reconnectClientNeeds,
  type ReconnectClientNeeds,
  getIntegrationAuthStatuses,
  getIntegrationConnectionCredentialFields,
  getReconnectedConnection,
  listIntegrationConnections,
  loadConnectionShares,
  readIntegrationAuth,
  resolveIntegrationActivations,
  serializeIntegrationConnection,
  connectionViewOf,
  type IntegrationConnectionSummary,
  type ReconnectTarget,
} from "../services/integration-connections.ts";
import {
  type ClientGovernor,
  auditedClient,
  createIntegrationOAuthClient,
  adoptSystemIntegrationClient,
  deleteIntegrationOAuthClient,
  listIntegrationClients,
  listSpaceClientChoices,
  resolveClientChoice,
  resolveIntegrationClientById,
  setIntegrationOAuthClientAccess,
  setSpaceDefaultIntegrationClient,
  publicClient,
  updateIntegrationOAuthClient,
} from "../services/oauth-clients.ts";
import { overridesAmong, type VisibleSpace } from "../services/org-package-settings.ts";
import { reachAccessSchema } from "../lib/reach-axes.ts";
import { reachAccessFromBody, reachAccessWire } from "../services/space-reach.ts";
import { resolveStrategy } from "../services/connect/registry.ts";
import type {
  ConnectCompleteInput,
  ConnectContext,
  IntegrationConnectStrategy,
} from "../services/connect/strategy.ts";
import {
  authWithoutMintedCredentials,
  handoffStepsFor,
  provisionCredentials,
  readProvisioning,
} from "../services/connect/provisioning.ts";
import { createConnectRunExecutor } from "../services/connect/connect-run-launcher.ts";
import { readReconnectTarget } from "../services/integration-scope-resolver.ts";
import { removeScheduleJobs } from "../services/scheduler.ts";
import {
  CLIENT_SECRET_REQUIRED_MESSAGE,
  PUBLIC_CLIENT_WITH_SECRET_MESSAGE,
  getVariablesSchema,
  usesAutoProvisionedClient,
} from "../services/integration-manifest-helpers.ts";
import {
  acquiresByConnectLogin,
  authRequiredScopes,
  defaultConnectionScopes,
  displayAccountId,
  scopesNotCovered,
  scopesUnrequested,
  scopeTokenSchema,
} from "@appstrate/core/integration";
import { connectionIdSetSchema, nonEmptyConnectionIdSetSchema } from "../lib/connection-set.ts";
import { CONNECTION_LABEL_MAX, connectionLabelProblem } from "../lib/connection-label.ts";
import {
  deletePin,
  listAgentsConsumingIntegration,
  listIntegrationPins,
  adminPinAudit,
  pinAuditResourceId,
  setConnectionSwitches,
  upsertIntegrationPin,
  type PurgedMemberPin,
} from "../services/integration-pins-service.ts";
import {
  CONNECTION_SWITCH_AUDITS,
  type ConnectionSwitch,
} from "../services/package-settings-audit.ts";
import {
  renameConnection,
  setConnectionAccess,
  shareConnection,
  unshareConnection,
} from "../services/connection-shares.ts";
import { connectionAudience } from "../services/connection-audience.ts";
import {
  getSpaceDefault,
  upsertSpaceDefault,
  deleteSpaceDefault,
} from "../services/space-integration-defaults-service.ts";
import { oauthStateStore } from "../services/connect/oauth-state-store.ts";
import { clientMetadataRedirectTag } from "../lib/integration-callback-url.ts";
import {
  buildConnectUrl,
  connectClaimsFor,
  readConnectToken,
  consumeJti,
  releaseJti,
  setConnectPageCookie,
  readConnectPageCookie,
  clearConnectPageCookie,
  scopeFromClaims,
  actorFromClaims,
  csrfMatches,
  CONNECT_CSRF_HEADER,
} from "../services/connect/connect-session.ts";
import { agentWriter } from "../services/assistant/lock.ts";

// ─────────────────────────────────────────────
// Zod schemas
// ─────────────────────────────────────────────

// `credentials` is intentionally typed `Record<string, unknown>` here. JSON
// Schema 2020-12 §7.5 permits credential field values of any JSON type
// (numbers, booleans, objects, arrays), and the Zod check at the route layer
// is purely *structural* — tighter shape validation happens against the
// integration manifest's `credentials.schema` (AJV) downstream. Narrowing to
// `Record<string, string>` here would silently reject every well-formed
// non-string credential shape before AJV ever got to see it.
// Connection variables (AFPS §7.12): non-secret strings choosing the upstream. Names, values and
// the manifest's `variables.schema` are checked by `resolveConnectionVariables`; this bounds size.
const connectionVariablesSchema = z.record(z.string().max(64), z.string().max(2048));

// Porte B programmatic import — the backend already holds the credential and
// submits it directly ("import a connection", Nango `POST /connection`).
export const importConnectionSchema = z
  .object({
    credentials: z.record(z.string(), z.unknown()).refine((c) => Object.keys(c).length > 0, {
      message: "credentials must contain at least one field",
    }),
    // Renew an identifiable account in place (api_key/PAT/custom): the OAuth
    // flow smuggles this on `needs_reconnection`; the fields flow takes the same
    // id so the write UPDATEs the dead row instead of INSERTing a duplicate
    // (single-writer contract, integration-connections.ts:persistCredentialBundle).
    connection_id: z.uuid().optional(),
    // Required iff the integration declares variables, a reconnect included.
    variables: connectionVariablesSchema.optional(),
  })
  .strict();

export const connectOAuthSchema = z
  .object({
    scopes: z.array(scopeTokenSchema).optional(),
    connection_id: z.uuid().optional(),
    variables: connectionVariablesSchema.optional(),
    // The OAuth client to connect through instead of the default; client managers only.
    client_ref: z.uuid().optional(),
  })
  .strict();

// Mint a hosted-connect-portal session — auth-type-agnostic. The
// caller scopes the connect (optional OAuth scopes + reconnect target); the
// server dispatches OAuth vs credential-form when the URL is opened.
export const connectSessionSchema = z
  .object({
    scopes: z.array(scopeTokenSchema).optional(),
    connection_id: z.uuid().optional(),
    // The OAuth client to connect through instead of the default; client managers only.
    client_ref: z.uuid().optional(),
  })
  .strict();

// Hosted-form submit — credentials (none for an oauth2 auth) and connection variables; all
// context comes from the page cookie.
export const connectSubmitSchema = z
  .object({
    credentials: z
      .record(z.string(), z.unknown())
      .refine((c) => Object.keys(c).length > 0, {
        message: "credentials must contain at least one field",
      })
      .optional(),
    variables: connectionVariablesSchema.optional(),
  })
  .strict();

export const setDefaultClientSchema = z
  .object({
    // The client the space makes its default: a `client_ref` of `GET .../auths/:authKey/clients`;
    // `null` drops the choice, the space inherits the organization's default.
    client_ref: z.uuid().nullable(),
  })
  .strict();

export const setOrgDefaultClientSchema = z
  .object({
    // The organization's default: a `client_ref` of `GET /api/org-integrations/.../clients`.
    client_ref: z.uuid(),
  })
  .strict();

/** A switch not sent is left as stored; a body sends at least one. */
export const updateSettingsSchema = z
  .object({
    block_user_connections: z.boolean().optional(),
    refuse_broader_connections: z.boolean().optional(),
  })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: "Send `block_user_connections`, `refuse_broader_connections` or both",
  });

export const setPinSchema = z
  .object({
    connection_ids: connectionIdSetSchema,
    // PUT replaces: absent is a closed pin, whatever was stored.
    allow_additional_connections: z.boolean().default(false),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.allow_additional_connections && body.connection_ids.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["allow_additional_connections"],
        message: "cannot open a pin to no connection: an empty floor imposes nothing to add to",
      });
    }
  });

export const setIntegrationDefaultSchema = z
  .object({
    connection_ids: nonEmptyConnectionIdSetSchema,
    enforce: z.boolean().default(false),
  })
  .strict();

export const discoverIntegrationSchema = z
  .object({
    // Credentials in a URL would reach logs and the stored manifest. Zod 4 runs a refinement
    // after a failed `url` check too: an unparsable value is left to that check.
    url: z.url().refine((url) => {
      const parsed = URL.parse(url);
      return !parsed || (parsed.username === "" && parsed.password === "");
    }, "The URL must not carry a username or password."),
  })
  .strict();

export const blockToolsSchema = z
  .object({ tools: z.array(observedToolNameSchema).min(1).max(100) })
  .strict();

export const connectionIdBodySchema = z.object({ connection_id: z.uuid().optional() }).strict();

export const updateConnectionSchema = z
  .object({
    label: z
      .string()
      .min(1)
      .max(CONNECTION_LABEL_MAX)
      .superRefine((label, ctx) => {
        const problem = connectionLabelProblem(label);
        if (problem) ctx.addIssue({ code: "custom", message: `label ${problem}` });
      })
      .overwrite(toPgSafe),
  })
  .strict();

/** The `spaceId` path segment of a share door; 400 when it is not a space id. */
export function readShareSpaceId(c: Context<AppEnv>): string {
  const spaceId = c.req.param("spaceId")!;
  assertSpaceId(spaceId, "spaceId");
  return spaceId;
}

/** A connection id hits a `uuid` column: anything else cannot exist → 404, never a PG 500. */
export function readConnectionId(c: Context<AppEnv>): string {
  const connectionId = c.req.param("connectionId")!;
  if (!z.uuid().safeParse(connectionId).success) {
    throw notFound(`Connection '${connectionId}' not found`);
  }
  return connectionId;
}

const oauthClientSchema = z
  .object({
    client_id: z.string().min(1),
    /**
     * Shared shape only — the concrete bodies below layer their own semantics on
     * top with refinements (create: required unless public; update: absent means
     * PRESERVE). Deliberately optional here so no derived schema can inherit a
     * default that manufactures a secret nobody typed.
     */
    client_secret: z.string().optional(),
    /**
     * The admin's explicit declaration for THIS client, overriding the
     * manifest's. `"none"` registers a PUBLIC client — the app has no secret at
     * the provider and authenticates by `client_id` alone.
     *
     * Explicit rather than inferred from an empty `client_secret`: that
     * inference could not tell "declared public" from "secret not supplied", and
     * silently produced a token request carrying `client_secret=` that providers
     * like Dropbox reject with `invalid_client`.
     */
    token_endpoint_auth_method: z
      .enum(["client_secret_post", "client_secret_basic", "none"])
      .optional(),
    redirect_uri: z.url().optional(),
  })
  .strict();

/**
 * Shared by both bodies below: `"none"` declares a PUBLIC client, so a secret
 * sent alongside it means the caller resolved a credential and then said it
 * would not be used.
 */
const noSecretWithPublicClient = (b: {
  token_endpoint_auth_method?: string;
  client_secret?: string;
}) => !(b.token_endpoint_auth_method === "none" && (b.client_secret ?? "").length > 0);

/**
 * Registration body. A public client is DECLARED
 * (`token_endpoint_auth_method: "none"`), never inferred from an absent or
 * blank `client_secret` — so both directions of the pair are guarded:
 *
 *   - `"none"` WITH a secret → the caller resolved a credential and then said
 *     it would not be used;
 *   - a secret-based method (or no method at all, which means "the manifest's
 *     method applies") WITHOUT a secret → the request that cannot succeed.
 *     This is the one that used to return 201: `client_secret` defaulted to
 *     `""` and the storage encoder read that emptiness as "public", so an
 *     admin who declared `client_secret_basic` and forgot the secret got a
 *     PUBLIC client back and a token endpoint answering HTTP 400 later.
 */
const ownOAuthClientCreateSchema = oauthClientSchema
  .extend({ access: reachAccessSchema.optional() })
  .refine(noSecretWithPublicClient, {
    message: PUBLIC_CLIENT_WITH_SECRET_MESSAGE,
    path: ["client_secret"],
  })
  .refine((b) => b.token_endpoint_auth_method === "none" || (b.client_secret ?? "").length > 0, {
    message: CLIENT_SECRET_REQUIRED_MESSAGE,
    path: ["client_secret"],
  });

/**
 * Adoption body: the client is one the platform provides (`system_clients` of the
 * auth's status), named by its id. It carries nothing else: the credentials stay
 * the deployment's.
 */
const adoptedOAuthClientCreateSchema = z
  .object({
    system_client_ref: z.string().regex(/^[\w.-]+$/, "must be a platform client id"),
    access: reachAccessSchema.optional(),
  })
  .strict();

/** A client is registered with its own credentials, or by adopting a platform client. */
export const oauthClientCreateSchema = z.union([
  adoptedOAuthClientCreateSchema,
  ownOAuthClientCreateSchema,
]);

/**
 * Update body, merge semantics: absent = unchanged, `null` clears `redirect_uri`.
 * `client_secret` and `token_endpoint_auth_method` are written as a pair. No
 * `client_id`: a new `client_id` is a new client.
 */
export const oauthClientUpdateSchema = oauthClientSchema
  .omit({ client_id: true })
  .extend({ redirect_uri: z.url().nullable().optional() })
  .refine(noSecretWithPublicClient, {
    message: PUBLIC_CLIENT_WITH_SECRET_MESSAGE,
    path: ["client_secret"],
  })
  // An EXPLICIT empty string is a destructive statement — it clears the stored
  // ciphertext — so it is only accepted alongside the declaration that makes it
  // coherent. Absence stays untouched by this rule: it is the preserve path.
  .refine((b) => !(b.client_secret === "" && b.token_endpoint_auth_method !== "none"), {
    message:
      "an empty client_secret clears the stored credential and is only accepted together with token_endpoint_auth_method='none'; omit the field entirely to preserve the stored secret",
    path: ["client_secret"],
  });

function toOAuthClientCreateInput(body: z.infer<typeof ownOAuthClientCreateSchema>) {
  return {
    clientId: body.client_id,
    // `?? ""` is reachable only for a declared public client: the schema
    // refuses an absent secret under any other method, so the blank never
    // stands in for one the admin meant to supply.
    clientSecret: body.client_secret ?? "",
    ...(body.token_endpoint_auth_method !== undefined
      ? { tokenEndpointAuthMethod: body.token_endpoint_auth_method }
      : {}),
    ...(body.redirect_uri !== undefined ? { redirectUri: body.redirect_uri } : {}),
  };
}

function toOAuthClientUpdateInput(body: z.infer<typeof oauthClientUpdateSchema>) {
  return {
    ...(body.client_secret !== undefined ? { clientSecret: body.client_secret } : {}),
    ...(body.token_endpoint_auth_method !== undefined
      ? { tokenEndpointAuthMethod: body.token_endpoint_auth_method }
      : {}),
    ...(body.redirect_uri !== undefined ? { redirectUri: body.redirect_uri } : {}),
  };
}

/** The `:clientId` path param: a row UUID, anything else cannot exist → 404. */
function clientIdOf(c: Context<AppEnv>): string {
  const clientId = c.req.param("clientId")!;
  if (!z.uuid().safeParse(clientId).success) {
    throw notFound(`OAuth client '${clientId}' not found`);
  }
  return clientId;
}

/**
 * The caller of an OAuth client door, from one listing of the spaces it sees: what it holds
 * (`org-integrations:configure`, and `integrations:configure` in an integration's home, read for
 * the request space from its permissions and for any other from its permissions there), and those
 * spaces (`seen`; `spaces` with their name and whether the caller configures integrations there),
 * among which a client read names its chosen spaces and an organization list the spaces holding a
 * choice of their own. Every client door, the organization's list and an integration's home move
 * (`routes/packages.ts`) included, judges its client with it.
 */
export async function clientCaller(
  c: Context<AppEnv>,
): Promise<{ governor: ClientGovernor; seen: Set<string>; spaces: VisibleSpace[] }> {
  const here = c.get("spaceId");
  const listed = await callerSpacesSeen(c, c.get("orgId"), c.get("orgRole"));
  const governor: ClientGovernor = {
    configuresOrg: configuresOrgIntegrations(c, callerPermissions(c)),
    configuresSpace: (spaceId) =>
      spaceId === here
        ? canConfigureIntegrations(c)
        : (listed
            .find((space) => space.id === spaceId)
            ?.permissions.has("integrations:configure") ?? false),
  };
  return {
    governor,
    seen: new Set(listed.map((space) => space.id)),
    spaces: listed.map(({ id, name }) => ({
      id,
      name,
      canReset: governor.configuresSpace(id),
    })),
  };
}

/**
 * The client list envelope: the clients, the default a connect uses and the org default. An org
 * list adds `overrides`, the spaces holding a choice of their own, as every organization setting
 * lists them: only those the caller sees (another member's personal space is not one).
 */
export async function clientList(
  c: Context<AppEnv>,
  scope: SpaceScope | OrgScope,
  packageId: string,
  authKey: string,
  reconnect?: ReconnectClientNeeds,
) {
  const { governor, seen, spaces } = await clientCaller(c);
  const { clients, ...defaults } = await listIntegrationClients(
    scope,
    packageId,
    authKey,
    governor,
    seen,
    reconnect,
  );
  const list = { ...listResponse(clients), ...defaults };
  if ("spaceId" in scope) return list;
  const choices = await listSpaceClientChoices(
    scope,
    packageId,
    authKey,
    spaces.map((space) => space.id),
  );
  return { ...list, overrides: overridesAmong(spaces, choices, (choice) => choice.clientRef) };
}

const clientListQuerySchema = z.strictObject({ connection_id: z.string().optional() });

/**
 * `?connection_id=` of a space's client list: the caller's own connection to reconnect from that
 * space, whose new client must meet its {@link ReconnectClientNeeds}; 404 for a connection the
 * caller could not reconnect.
 */
async function reconnectReach(
  c: Context<AppEnv>,
  scope: SpaceScope | OrgScope,
  packageId: string,
  authKey: string,
): Promise<ReconnectClientNeeds | undefined> {
  const { connection_id: connectionId } = parseStrictQuery(c, clientListQuerySchema);
  if (connectionId === undefined) return undefined;
  if (!("spaceId" in scope)) {
    throw invalidRequest("connection_id filters a space's client list only", "connection_id");
  }
  if (!z.uuid().safeParse(connectionId).success) throw notFound("Connection not found");
  const target = await connectTarget(
    { spaceId: scope.spaceId, integrationId: packageId, authKey, connectionId },
    connectWriter(c),
  );
  return (
    (await reconnectClientNeeds(db, scope, target!.id)) ?? {
      spaceIds: [scope.spaceId],
      orgLevel: null,
    }
  );
}

/**
 * The two client reads of a level, registered on the same paths by this router (a space: the
 * clients reaching it, its default) and `routes/org-integrations.ts` (the organization: every
 * client, its default); the audit row's `level` tells them apart. Each router registers them
 * itself so the `verify:openapi` route scan sees every path.
 */
export function oauthClientListHandlers(
  scopeOf: (c: Context<AppEnv>) => SpaceScope | OrgScope,
  packageIdOf: (c: Context<AppEnv>) => string,
  setDefaultClient: (c: Context<AppEnv>, packageId: string, authKey: string) => Promise<void>,
) {
  return {
    async list(c: Context<AppEnv>) {
      const packageId = packageIdOf(c);
      const authKey = c.req.param("authKey")!;
      const scope = scopeOf(c);
      // 404 an unknown integration/auth rather than list nothing (the org level's service does).
      if ("spaceId" in scope) await readIntegrationAuth(scope, packageId, authKey);
      const reconnect = await reconnectReach(c, scope, packageId, authKey);
      return c.json(await clientList(c, scope, packageId, authKey, reconnect));
    },

    async setDefault(c: Context<AppEnv>) {
      const packageId = packageIdOf(c);
      const authKey = c.req.param("authKey")!;
      await setDefaultClient(c, packageId, authKey);
      const scope = scopeOf(c);
      const list = await clientList(c, scope, packageId, authKey);
      await recordAuditFromContext(c, {
        action: "integration.default_client.set",
        resourceType: "integration",
        resourceId: `${packageId}#${authKey}`,
        // `clientRef: null`: the space has no choice of its own; its default is resolved when read.
        after: {
          clientRef: list.default && !list.default.inherited ? list.default.client_ref : null,
          level: "spaceId" in scope ? "space" : "org",
        },
      });
      return c.json(list);
    },
  };
}

/**
 * The writes on one client, by id: registered, edited, given its access, deleted. Each is judged
 * against the caller ({@link clientCaller}) by its integration's governance, and recorded under its
 * integration's home (the organization for a system integration), whatever space the request named.
 */
const oauthClientWriteHandlers = {
  async create(c: Context<AppEnv>) {
    const packageId = c.req.param("packageId")!;
    const authKey = c.req.param("authKey")!;
    const body = await readJsonBody(c, oauthClientCreateSchema);
    const { governor, seen } = await clientCaller(c);
    const opts = {
      governor,
      seen,
      ...(body.access ? { access: reachAccessFromBody(body.access) } : {}),
    };
    const client =
      "system_client_ref" in body
        ? await adoptSystemIntegrationClient(
            getSpaceScope(c),
            packageId,
            authKey,
            body.system_client_ref,
            opts,
          )
        : await createIntegrationOAuthClient(
            getSpaceScope(c),
            packageId,
            authKey,
            toOAuthClientCreateInput(body),
            opts,
          );
    await recordAuditFromContext(c, {
      action: "integration.oauth_client.created",
      resourceType: "integration",
      resourceId: `${packageId}#${authKey}#${client.id}`,
      after: { ...auditedClient(client), ...client.access },
      spaceIdOverride: client.integrationHomeSpaceId,
    });
    return c.json(await publicClient(c.get("orgId"), client, governor, seen), 201);
  },

  async update(c: Context<AppEnv>) {
    const packageId = c.req.param("packageId")!;
    const clientId = clientIdOf(c);
    const body = await readJsonBody(c, oauthClientUpdateSchema);
    const { governor, seen } = await clientCaller(c);
    const { previous, client } = await updateIntegrationOAuthClient(
      c.get("orgId"),
      packageId,
      clientId,
      toOAuthClientUpdateInput(body),
      governor,
      seen,
    );
    await recordAuditFromContext(c, {
      action: "integration.oauth_client.updated",
      resourceType: "integration",
      resourceId: `${packageId}#${client.auth_key}#${clientId}`,
      before: auditedClient(previous),
      after: {
        ...auditedClient(client),
        clientSecretReplaced: body.client_secret !== undefined,
      },
      spaceIdOverride: client.integrationHomeSpaceId,
    });
    return c.json(await publicClient(c.get("orgId"), client, governor, seen));
  },

  async setAccess(c: Context<AppEnv>) {
    const packageId = c.req.param("packageId")!;
    const clientId = clientIdOf(c);
    const requested = reachAccessFromBody(await readJsonBody(c, reachAccessSchema));
    const { governor, seen } = await clientCaller(c);
    const change = await setIntegrationOAuthClientAccess(
      c.get("orgId"),
      packageId,
      clientId,
      requested,
      governor,
      seen,
    );
    await removeScheduleJobs(change.disabledScheduleIds);
    if (change.changed) {
      await recordReachChange(c, {
        prefix: "integration.oauth_client",
        resourceType: "integration",
        resourceId: `${packageId}#${change.client.auth_key}#${change.client.id}`,
        homeSpaceId: change.client.integrationHomeSpaceId,
        before: { ...change.previous.access },
        after: { ...change.client.access },
        left: change.left,
        entered: change.entered,
        disabledScheduleIds: change.disabledScheduleIds,
      });
    }
    const { access } = change.client;
    return c.json(
      reachAccessWire({ ...access, spaceIds: access.spaceIds.filter((id) => seen.has(id)) }),
    );
  },

  async remove(c: Context<AppEnv>) {
    const packageId = c.req.param("packageId")!;
    const clientId = clientIdOf(c);
    const { governor, seen } = await clientCaller(c);
    const { client, deletedConnections, disabledScheduleIds } = await deleteIntegrationOAuthClient(
      c.get("orgId"),
      packageId,
      clientId,
      governor,
      seen,
    );
    await removeScheduleJobs(disabledScheduleIds);
    await recordAuditFromContext(c, {
      action: "integration.oauth_client.deleted",
      resourceType: "integration",
      resourceId: `${packageId}#${client.auth_key}#${clientId}`,
      before: { ...auditedClient(client), ...client.access },
      after: { deletedConnections, disabledScheduleIds },
      spaceIdOverride: client.integrationHomeSpaceId,
    });
    return c.body(null, 204);
  },
};

// ─────────────────────────────────────────────
// Guards
// ─────────────────────────────────────────────

function connectWriter(c: Context<AppEnv>) {
  const principal = connectionPrincipal(c);
  return {
    actor: principal.actor,
    delegated: writesDelegated(principal),
    lifts: callerBlockLifts(c),
  };
}

/** A caller-chosen OAuth client is honoured only for who may manage the clients of the space. */
function assertMayChooseClient(c: Context<AppEnv>): void {
  if (!canConfigureIntegrations(c)) {
    throw new ApiError({
      status: 403,
      code: "oauth_client_choice_forbidden",
      title: "Forbidden",
      detail: "Choosing the OAuth client of a connection requires integrations:configure",
    });
  }
}

/**
 * The audited effect of a governance write or removal: its level (`spaceId` null for the
 * organization's), the member pins it purged, the schedules it disabled.
 */
export function governanceEffectAudit(
  spaceId: string | null,
  effect: { memberPinsCleared: PurgedMemberPin[]; disabledScheduleIds?: string[] },
): AuditPayload {
  const { memberPinsCleared, disabledScheduleIds = [] } = effect;
  return {
    level: levelName(spaceId),
    memberPinsCleared,
    ...(disabledScheduleIds.length > 0 ? { disabledScheduleIds } : {}),
  };
}

/** The audited view of a default, the space's or the organization's. */
export function integrationDefaultAudit(
  def: { connection_ids: string[]; enforce: boolean } | null,
): AuditPayload | null {
  return def ? { connectionIds: def.connection_ids, enforce: def.enforce } : null;
}

type ConnectAudit = Parameters<typeof recordAuditAs>[2];

/**
 * Complete a connect door's write and build its audit events. Both record the OAuth client the
 * credential was minted through, when there is one, and the scopes an OAuth consent was asked for.
 * A creation records the granted scopes. A reconnect renews the credential in place and records them
 * when it changed them, since they reach every agent the connection serves.
 */
async function completeConnect(
  strategy: IntegrationConnectStrategy,
  ctx: ConnectContext,
  input: ConnectCompleteInput,
) {
  const target = ctx.target;
  const conn = await strategy.complete(ctx, input);
  const after = {
    packageId: ctx.integrationId,
    authKey: ctx.authKey,
    accountId: conn.account_id,
    // The OAuth client that minted the credential: the default, or an administrator's choice.
    ...(conn.client_ref ? { clientRef: conn.client_ref } : {}),
    ...(input.kind === "oauth2-result"
      ? { scopesRequested: [...input.result.scopesRequested].sort() }
      : {}),
  };
  const scopes =
    target &&
    auditDiff({
      scopesGranted: [[...target.scopesGranted].sort(), [...conn.scopes_granted].sort()],
    });
  const audits: ConnectAudit[] = [
    target
      ? {
          action: "integration.connection.reconnected",
          resourceType: "integration_connection",
          resourceId: conn.id,
          ...(scopes ? { before: scopes.before, after: { ...after, ...scopes.after } } : { after }),
        }
      : {
          action: "integration.connection.created",
          resourceType: "integration_connection",
          resourceId: conn.id,
          after: { ...after, scopesGranted: [...conn.scopes_granted].sort() },
        },
  ];
  return { conn, audits };
}

/**
 * The reconnect target a signed connect context names, read once; 404 when the row is gone or out
 * of the actor's reach.
 */
async function signedReconnectTarget(
  ctx: Pick<ConnectContext, "scope" | "actor" | "integrationId" | "authKey">,
  connectionId: string | undefined,
): Promise<ReconnectTarget | undefined> {
  if (!connectionId) return undefined;
  const target = await readReconnectTarget({
    ...ctx,
    spaceId: ctx.scope.spaceId,
    connectionId,
  });
  if (!target) throw notFound("Connection not found");
  return target;
}

/** The OAuth state holds only `clientRef`; the callback resolves it as token refresh does. */
const resolveCallbackClient: OAuthClientResolver = async (ref) => {
  const { auth } = await readIntegrationAuth(
    { orgId: ref.orgId, spaceId: ref.spaceId },
    ref.packageId,
    ref.authKey,
  );
  return resolveIntegrationClientById(
    ref.clientRef,
    { orgId: ref.orgId },
    ref.packageId,
    ref.authKey,
    auth.token_endpoint_auth_method,
  );
};

type IntegrationAuthDef = Awaited<ReturnType<typeof readIntegrationAuth>>["auth"];
type IntegrationManifestDef = Awaited<ReturnType<typeof readIntegrationAuth>>["manifest"];
type ConnectSessionClaims = NonNullable<ReturnType<typeof readConnectToken>>;

/**
 * The scopes a connect requests: the auth's `required_scopes`, the caller's, and — on a reconnect —
 * those already granted on the target connection, so an upgrade never silently shrinks. A new
 * connection whose caller sends no `scopes` takes those the integration's `default_tools` not
 * blocked in the space require; an empty list asks for the required ones alone.
 */
async function connectScopes(
  { scope, integrationId, authKey }: Pick<ConnectContext, "scope" | "integrationId" | "authKey">,
  manifest: IntegrationManifestDef,
  requested: readonly string[] | undefined,
  target: ReconnectTarget | null,
): Promise<string[]> {
  const baseline =
    target || requested
      ? authRequiredScopes(manifest, authKey)
      : defaultConnectionScopes(
          manifest,
          authKey,
          (await loadBlockedTools(scope, [integrationId])).get(integrationId)!,
        );
  return [...new Set([...baseline, ...(requested ?? []), ...(target?.scopesGranted ?? [])])];
}

/**
 * The authorization-server refusals a hosted-connect page names, with the dashboard's sentence for
 * their code: the cause is safe and useful to name to the person on the page. Every other
 * refusal's detail names operator artefacts, so it stays generic. `reopen`: an administrator or
 * time can lift it, so a link it left unspent is worth opening again.
 */
const NAMED_CONNECT_REFUSALS: ReadonlyMap<string, { sentence: PopupKey; reopen: boolean }> =
  new Map([
    [
      "authorization_server_pkce_unsupported",
      { sentence: "apiError.authorization_server_pkce_unsupported", reopen: false },
    ],
    [
      "authorization_server_unreachable",
      { sentence: "apiError.authorization_server_unreachable", reopen: true },
    ],
    [
      "oauth_client_server_changed",
      { sentence: "apiError.oauth_client_server_changed", reopen: true },
    ],
  ]);

/** What the page of a refused `/connect/start` says: the cause when it is named, then the link's fate. */
function connectRefusalText(
  say: (key: PopupKey) => string,
  refused: ApiError,
  reusable: boolean,
): string {
  const named = NAMED_CONNECT_REFUSALS.get(refused.code);
  if (!named) return say(reusable ? "connectPopup.notReadyReusable" : "connectPopup.notReadyNew");
  if (!reusable) return `${say(named.sentence)} ${say("connectPopup.spentLink")}`;
  return named.reopen
    ? `${say(named.sentence)} ${say("connectPopup.reopenLink")}`
    : say(named.sentence);
}

type HostedOAuthBegin =
  | { redirectUrl: string }
  /** A client-side or a named refusal; `reusable` when it provably preceded any egress. */
  | { refused: ApiError; reusable: boolean }
  /** The connection named at the mint is gone or out of the actor's reach: 404, as the write is. */
  | { connectionGone: true }
  /** Any other failure; retryable only when nothing was sent yet. */
  | { failed: true; beforeEgress: boolean };

/**
 * Begin the oauth2 flow of a hosted-connect session whose jti the caller spent; the caller renders
 * the outcome. An auto-provisioned client may have registered upstream before refusing.
 */
async function beginHostedOAuth(
  claims: ConnectSessionClaims,
  manifest: IntegrationManifestDef,
  auth: IntegrationAuthDef,
  variables?: Record<string, string>,
): Promise<HostedOAuthBegin> {
  const ctx = {
    scope: scopeFromClaims(claims),
    actor: actorFromClaims(claims),
    integrationId: claims.package_id,
    authKey: claims.auth_key,
  };
  const log = { packageId: claims.package_id, authKey: claims.auth_key };
  let scopes: string[];
  let target: ReconnectTarget | null;
  let begin: NonNullable<ReturnType<typeof resolveStrategy>["begin"]>;
  try {
    target = claims.connection_id
      ? await readReconnectTarget({
          ...ctx,
          spaceId: ctx.scope.spaceId,
          connectionId: claims.connection_id,
        })
      : null;
    if (claims.connection_id && !target) return { connectionGone: true };
    scopes = await connectScopes(ctx, manifest, claims.scopes, target);
    const strategy = resolveStrategy(auth);
    if (!strategy.begin) throw new Error(`auth type '${auth.type}' has no begin`);
    begin = strategy.begin.bind(strategy);
  } catch (err) {
    logger.error("Hosted connect scope resolution failed", { err: String(err), ...log });
    return { failed: true, beforeEgress: true };
  }
  try {
    const result = await begin(
      {
        ...ctx,
        ...(target ? { target } : {}),
        ...(claims.delegated ? { delegated: true } : {}),
        ...(variables ? { variables } : {}),
      },
      {
        scopes,
        ...(claims.client_ref ? { clientRef: claims.client_ref } : {}),
      },
    );
    return { redirectUrl: result.redirectUrl };
  } catch (err) {
    if (
      err instanceof ApiError &&
      ((err.status >= 400 && err.status < 500) || NAMED_CONNECT_REFUSALS.has(err.code))
    ) {
      // The detail names operator artefacts: logged, never rendered.
      logger.warn("Hosted connect OAuth begin refused", {
        status: err.status,
        code: err.code,
        detail: err.message,
        ...log,
      });
      return { refused: err, reusable: !usesAutoProvisionedClient(manifest, auth) };
    }
    logger.error("Hosted connect OAuth begin failed", { err: String(err), ...log });
    return { failed: true, beforeEgress: false };
  }
}

// ─────────────────────────────────────────────
// Router
// ─────────────────────────────────────────────

async function integrationDetail(
  c: Context<AppEnv>,
  scope: SpaceScope,
  packageId: string,
  permission: "read" | "configure",
) {
  const [status, availability, identity] = await Promise.all([
    getIntegrationAuthStatuses(
      scope,
      packageId,
      ...spaceListCaller(c),
      reachOutsideRunIfPermitted(callerPermissions(c), c.get("space")!),
    ),
    packageAvailabilityIn(c, packageId, scope.spaceId, `integrations:${permission}`),
    readIntegrationIdentity(scope.orgId, packageId),
  ]);
  if (!identity) throw notFound(`Integration '${packageId}' not found`);
  return {
    ...withRunToolDescriptions(status),
    ...identity,
    active: availability.state === "active",
    availability,
    user_connections_blocked: blockBindsCaller(
      {
        space: status.block_user_connections,
        organization: status.organization.block_user_connections,
      },
      callerBlockLifts(c),
    ),
  };
}

/** What every tool-policy write mounts: the rate limit, the level's permission, a dashboard session. */
export const toolPolicyWriteGuards = <
  P extends readonly ((c: Context<AppEnv>, next: Next) => Promise<unknown>)[],
>(
  ...permission: P
) => [rateLimit(30), ...permission, requireDashboardSession] as const;

/** The audit rows of tool-policy decisions, `level` saying whose. */
export const auditToolPolicy = (
  c: Context<AppEnv>,
  target: Pick<ToolPolicyTarget, "level" | "packageId">,
  action: string,
  entries: readonly { toolName: string; fingerprint?: string }[],
) =>
  recordAuditsFromContext(
    c,
    entries.map((entry) => ({
      action,
      resourceType: "integration",
      resourceId: target.packageId,
      after: { ...entry, level: levelName(target.level.spaceId) },
      // A space's decision is recorded in that space, whichever door it came through.
      ...(target.level.spaceId !== null && { spaceIdOverride: target.level.spaceId }),
    })),
  );

/** The `:toolName` path parameter, as a tool name. */
export const toolNameParam = (c: Context<AppEnv>) => {
  const parsed = observedToolNameSchema.safeParse(c.req.param("toolName")!);
  if (!parsed.success) throw invalidRequest("toolName is not a tool name", "toolName");
  return parsed.data;
};

/**
 * The tool-policy handlers both levels serve (the read and the blocks), registered by this router
 * (a space) and `routes/org-integrations.ts` (the organization, which alone approves) with the
 * level's target; the audit row's `level` tells them apart. Each router registers them itself so
 * the `verify:openapi` route scan sees every path.
 */
export function toolPolicyHandlers(targetOf: (c: Context<AppEnv>) => Promise<ToolPolicyTarget>) {
  return {
    async read(c: Context<AppEnv>) {
      return c.json(await getToolPolicy(await targetOf(c)));
    },
    async block(c: Context<AppEnv>) {
      const target = await targetOf(c);
      const body = await readJsonBody(c, blockToolsSchema);
      const blocked = await blockTools(target, body.tools, c.get("user")!.id);
      await auditToolPolicy(
        c,
        target,
        "integration.tool.blocked",
        blocked.map((toolName) => ({ toolName })),
      );
      return c.body(null, 204);
    },
    async unblock(c: Context<AppEnv>) {
      const target = await targetOf(c);
      const toolName = toolNameParam(c);
      if (await unblockTool(target, toolName)) {
        await auditToolPolicy(c, target, "integration.tool.unblocked", [{ toolName }]);
      }
      return c.body(null, 204);
    },
  };
}

export function createIntegrationsRouter() {
  const router = new Hono<AppEnv>();

  // ─── List + detail ─────────────────────────

  // Allowlisted projection keys for the `fields` selector — `manifest` is the
  // heavy field (full AFPS manifest per row); dropping it lets a caller that
  // only needs "which integrations exist" fetch a fraction of the payload.
  /**
   * `id` is a form array (`id=@a/x,@b/y`, OpenAPI `style: form, explode: false`),
   * bounded like a page so one request answers it.
   */
  const listIntegrationsQuerySchema = z.strictObject({
    limit: z.string().optional(),
    offset: z.string().optional(),
    fields: z.string().optional(),
    q: z.string().max(200).trim().optional(),
    id: z
      .string()
      .optional()
      .transform((raw) =>
        raw === undefined
          ? undefined
          : [...new Set(raw.split(",").map((part) => part.trim()))].filter(Boolean),
      )
      .pipe(z.array(z.string()).max(100).optional()),
  });

  router.get("/", requirePermission("integrations", "read"), async (c) => {
    const scope = getSpaceScope(c);
    const fields = parseFieldSelection(c, INTEGRATION_LIST_FIELDS);
    const pagination = parseListPagination(c, { defaultLimit: 100 });
    const query = parseStrictQuery(c, listIntegrationsQuerySchema);
    const summaries = await listIntegrations(scope, {
      ...(query.id ? { ids: query.id } : {}),
      ...(query.q ? { search: query.q } : {}),
    });
    // Decorate with `active` + the connection switches for the current
    // space via the shared resolver — the single source of truth, also
    // used by the agent-editor detail endpoint, so the two surfaces can never
    // diverge.
    const activations = await resolveIntegrationActivations(
      summaries.map((s) => s.id),
      scope.spaceId,
    );
    const lifts = callerBlockLifts(c);
    const enriched = summaries.map((s) => {
      const a = activations.get(s.id)!;
      return {
        ...s,
        active: a.active,
        block_user_connections: a.blockUserConnections,
        refuse_broader_connections: a.refuseBroaderConnections,
        organization: {
          block_user_connections: a.organizationBlocksUserConnections,
          refuse_broader_connections: a.organizationRefusesBroaderConnections,
        },
        user_connections_blocked: blockBindsCaller(
          { space: a.blockUserConnections, organization: a.organizationBlocksUserConnections },
          lifts,
        ),
      };
    });
    const { page, total, hasMore } = paginate(enriched, pagination);
    const projected = page.map((row) => projectFields(row, fields, ["id"]));
    setOffsetLinkHeader({ c, limit: pagination.limit, offset: pagination.offset, total });
    return c.json(listResponse(projected, { hasMore, total }));
  });

  // One handler for the shared `/callback`, the per-authorization-server
  // `/callback/:tag` of a DCR client of a server chosen per connection (AFPS
  // §7.3) and the `/callback/cimd/:tag` of a metadata-document client: the
  // state names which one the response must arrive at, every way.
  const oauthCallback = async (c: Context<AppEnv>, redirectTag: string | null) => {
    const code = c.req.query("code");
    const state = c.req.query("state");
    const error = c.req.query("error");
    const language = negotiatePopupLanguage(c);
    const say = (key: PopupKey) => popupText(language, key);
    const iss = c.req.query("iss");
    const response = { redirectTag, ...(iss !== undefined ? { iss } : {}) };
    const refused = (err: unknown) => {
      if (err instanceof OAuthCallbackError) {
        // Append the provider's OAuth error code (never its free-text
        // description — see `oauth-error-diagnostic.ts`). Without it every
        // token-exchange failure reads identically, and the two an operator
        // can actually fix — a `redirect_uri` the provider does not know, a
        // rejected `token_endpoint_auth_method` — are invisible.
        const diagnostic = oauthDiagnosticSuffix(err.oauthError, err.status);
        const reasonKeys: Record<OAuthCallbackError["kind"], PopupKey> = {
          revoked: "connectPopup.callbackRevoked",
          client_unavailable: "connectPopup.callbackClientUnavailable",
          client_rejected: "connectPopup.callbackClientRejected",
          client_server_changed: "connectPopup.callbackClientServerChanged",
          misconfigured: "connectPopup.callbackMisconfigured",
          transient: "connectPopup.callbackTransient",
          issuer_mismatch: "connectPopup.callbackIssuerMismatch",
        };
        const reason = say(reasonKeys[err.kind]);
        const userMessage = `${reason}${diagnostic}`;
        logger.error("Integration OAuth callback failed", {
          subjectId: err.subjectId,
          kind: err.kind,
          status: err.status,
          oauthError: err.oauthError,
          oauthErrorDescription: err.oauthErrorDescription,
        });
        return c.html(popupHtmlError(language, userMessage, { state }));
      }
      // Not an `OAuthCallbackError`, so nothing authored this message for a
      // reader: it is a DB fault, a TypeError, an SSRF refusal. Same rule as
      // the branch above and as `/connect/start` — this page is
      // session-less, so the text goes to the log and the user gets the
      // generic sentence.
      logger.error("Integration OAuth callback threw", { err: String(err) });
      return c.html(popupHtmlError(language, say("connectPopup.callbackFailed"), { state }));
    };
    if (error) {
      logger.warn("Integration OAuth callback received error", { error });
      // Authorization-endpoint failure (user denied, unregistered redirect URI,
      // unknown scope): the provider redirects back with `error` instead of
      // `code`. Shown as the provider's only once the response is known to be
      // from it, and normalized to a code-shaped token: the query string is
      // attacker-reachable, and a page that renders arbitrary text from it is a
      // phishing surface even when the text is HTML-escaped.
      try {
        await handleIntegrationOAuthError(oauthStateStore, state ?? "", response);
      } catch (err) {
        return refused(err);
      }
      const code = normalizeOAuthErrorCode(error);
      return c.html(
        popupHtmlError(
          language,
          code
            ? popupText(language, "connectPopup.oauthError", { code })
            : say("connectPopup.providerRefused"),
          { state },
          3000,
        ),
      );
    }
    if (!code || !state) {
      return c.html(popupHtmlError(language, say("connectPopup.missingParams"), { state }, 3000));
    }
    let result: IntegrationOAuthCallbackResult;
    try {
      result = await handleIntegrationOAuthCallback(
        oauthStateStore,
        resolveCallbackClient,
        code,
        state,
        undefined,
        response,
      );
    } catch (err) {
      return refused(err);
    }

    // Persist via the OAuth2 strategy. The exchange above reconstructed the
    // actor/scope context from the signed state; the strategy does identity
    // extraction (token response + id_token + userinfo) + persist through the
    // single credential writer.
    let scopesDenied: string[];
    let unrequested: string[];
    try {
      const scope = { orgId: result.orgId, spaceId: result.spaceId };
      const { manifest, auth } = await readIntegrationAuth(scope, result.packageId, result.authKey);
      const strategy = resolveStrategy(auth);
      const base = {
        scope,
        actor: result.actor,
        integrationId: result.packageId,
        authKey: result.authKey,
      };
      const target = await signedReconnectTarget(base, result.connectionId);
      const ctx: ConnectContext = {
        ...base,
        ...(target ? { target } : {}),
        ...(result.delegated ? { delegated: true } : {}),
        ...(result.variables ? { variables: result.variables } : {}),
      };
      const { conn, audits } = await completeConnect(strategy, ctx, {
        kind: "oauth2-result",
        result,
      });
      // A partial consent: the connection stands, short of what the flow asked for.
      scopesDenied = scopesNotCovered(
        result.scopesRequested,
        result.scopesGranted,
        manifest,
        result.authKey,
      );
      if (scopesDenied.length > 0) {
        audits.push({
          action: "integration.connection.scopes_denied",
          resourceType: "integration_connection",
          resourceId: conn.id,
          after: { scopesRequested: [...result.scopesRequested].sort(), scopesDenied },
        });
      }
      unrequested = scopesUnrequested(
        result.scopesRequested,
        result.scopesGranted,
        manifest,
        result.authKey,
      );
      for (const audit of audits) {
        await recordAuditAs(
          c,
          { ...scope, actorType: result.actor.type, actorId: result.actor.id },
          audit,
        );
      }
      logger.info("Integration OAuth callback success", {
        packageId: result.packageId,
        authKey: result.authKey,
        scopesDenied,
        scopesUnrequested: unrequested,
      });
    } catch (err) {
      const code = err instanceof ApiError ? err.code : undefined;
      // A refusal over the account itself says why: the person can sign in with another one.
      const accountRefusal =
        code === "identity_mismatch" || code === "identity_claims_missing" ? code : null;
      logger[accountRefusal ? "warn" : "error"]("Integration OAuth callback persistence failed", {
        err: String(err),
      });
      const sentence = say(
        accountRefusal ? `apiError.${accountRefusal}` : "connectPopup.saveFailed",
      );
      return c.html(popupHtmlError(language, sentence, { state, packageId: result.packageId }));
    }
    return c.html(
      popupHtmlClose(language, { state, packageId: result.packageId }, scopesDenied, unrequested),
    );
  };
  router.get("/callback", (c) => oauthCallback(c, null));
  router.get("/callback/:tag", (c) => oauthCallback(c, c.req.param("tag")));
  router.get("/callback/cimd/:tag", (c) =>
    oauthCallback(c, clientMetadataRedirectTag(c.req.param("tag"))),
  );

  // The credential proxy's journal for this space: every call made here, whatever the connection
  // and whoever owns it. Under `configure`, the permission that governs which credential the
  // space resolves to.
  router.get("/calls", rateLimit(60), requirePermission("integrations", "configure"), (c) =>
    respondSpaceConnectionCalls(c, getSpaceScope(c).orgId, [callerSpaceGrant(c)]),
  );
  router.get(
    "/:packageId{@[^/]+/[^/]+}/usage",
    rateLimit(60),
    requirePermission("integrations", "configure"),
    async (c) => {
      const packageId = c.req.param("packageId")!;
      const scope = getSpaceScope(c);
      await assertIsIntegration(scope, packageId);
      return respondConnectionUsage(c, scope.orgId, [callerSpaceGrant(c)], packageId);
    },
  );
  // Names the tools an agent's definition selects: agent content, hence the second guard.
  router.get(
    "/:packageId{@[^/]+/[^/]+}/unused-access",
    rateLimit(60),
    requirePermission("integrations", "configure"),
    requirePermission("agents", "read"),
    async (c) => {
      const packageId = c.req.param("packageId")!;
      const scope = getSpaceScope(c);
      await assertIsIntegration(scope, packageId);
      return respondUnusedAccess(c, scope.orgId, [callerSpaceGrant(c)], packageId);
    },
  );

  // What a remote MCP server URL says about the integration it would back, before
  // one exists: a manifest proposal for the editor. Reaches a caller-supplied
  // URL, hence the egress guard inside and the rate limit here; persists nothing.
  router.post("/discover", rateLimit(10), requirePermission("integrations", "write"), async (c) => {
    const { url } = await readJsonBody(c, discoverIntegrationSchema);
    const proposal = await discoverRemoteIntegration(
      { url, orgSlug: c.get("orgSlug") },
      { signal: c.req.raw.signal },
    );
    // What the caller can already reach at this URL or the endpoint it led to, as the listing shows.
    const existing = await listIntegrationsAtRemoteUrls(getSpaceScope(c), [url, proposal.endpoint]);
    return c.json({
      manifest: proposal.manifest,
      icon_source: proposal.iconSource,
      provenance: proposal.provenance,
      warnings: proposal.warnings,
      existing: existing.map(({ id, manifest }) => ({
        integration_package_id: id,
        display_name: manifest.display_name || id,
      })),
    });
  });

  // What the connected server says about this integration (serverInfo, instructions), for its
  // editor; its tools are read only by the tool snapshot. Editing the result needs write
  // authority on the package's home. An authenticated
  // draft's MCP exchange rides the credential proxy, under the proxy's own permission outside a
  // run; an unauthenticated one (AFPS §7.2) reaches its server directly and asks no proxy right.
  router.post("/:packageId{@[^/]+/[^/]+}/discover", rateLimit(10), async (c) => {
    const packageId = c.req.param("packageId")!;
    await assertPackageMutationAccess(c, packageId, "write");
    const scope = getSpaceScope(c);
    await assertIsIntegration(scope, packageId);
    const body = await readJsonBody(c, connectionIdBodySchema, { allowEmpty: true });
    const proposal = await syncIntegrationFromServer({
      scope,
      actor: getActor(c),
      packageId,
      ...(body.connection_id ? { connectionId: body.connection_id } : {}),
      proxyReach: () => {
        assertPermission(c, "credential-proxy", "call-own");
        return reachOutsideRun(callerPermissions(c), c.get("space")!);
      },
      caller: proxyCaller(c, null),
      signal: c.req.raw.signal,
    });
    return c.json({
      manifest: proposal.manifest,
      icon_source: proposal.iconSource,
      instructions: proposal.instructions,
      warnings: proposal.warnings,
    });
  });

  // The server's tools, listed again now, into the snapshot: what the editor and a space's policy
  // read. Read access to the integration plus the right to call outside a run, whether or not the
  // server is authenticated: the listing is a call of the caller's, written to a snapshot others read.
  // A server read: with no connection in reach, listed without a credential.
  router.post(
    "/:packageId{@[^/]+/[^/]+}/tool-snapshot/refresh",
    rateLimit(10),
    requirePermission("integrations", "read"),
    requirePermission("credential-proxy", "call-own"),
    async (c) => {
      const packageId = c.req.param("packageId")!;
      const scope = getSpaceScope(c);
      await assertIsIntegration(scope, packageId);
      const body = await readJsonBody(c, connectionIdBodySchema, { allowEmpty: true });
      const manifest = await loadStreamableRemote(scope, packageId);
      const catalog = await listRemoteTools({
        ...remoteToolsCaller(c),
        integrationId: packageId,
        manifest,
        ...(body.connection_id ? { connectionId: body.connection_id } : {}),
        fresh: true,
        serverRead: true,
      });
      if (!catalog.listed) {
        const detail = `The server of integration '${packageId}' could not be listed${catalog.listingFailure ? ` (${catalog.listingFailure})` : ""}.`;
        // RFC 9110 §15.6.5: the server did not answer in time.
        if (catalog.listingFailure === "timeout") {
          throw new ApiError({ status: 504, code: "timeout", title: "Gateway Timeout", detail });
        }
        throw badGateway(detail);
      }
      const [snapshot] = await readToolSnapshots({
        orgId: scope.orgId,
        packageId,
        connectionIds: [catalog.connectionId],
      });
      if (!snapshot) throw internalError();
      return c.json({
        tool_snapshot: {
          connection_id: snapshot.connectionId,
          listed_at: snapshot.listedAt.toISOString(),
          truncated: snapshot.truncated,
          tool_count: snapshot.tools.length,
        },
      });
    },
  );

  // ─── Space tool policy ─────────────────────

  const toolPolicy = toolPolicyHandlers(async (c) => {
    const scope = getSpaceScope(c);
    const packageId = c.req.param("packageId")!;
    await assertIsIntegration(scope, packageId);
    return { level: scope, packageId, actor: connectionPrincipal(c).actor };
  });
  const toolPolicyWrite = toolPolicyWriteGuards(requirePermission("integrations", "configure"));
  const toolPolicyPath = "/:packageId{@[^/]+/[^/]+}/tool-policy";
  router.get(toolPolicyPath, requirePermission("integrations", "read"), toolPolicy.read);
  router.post(`${toolPolicyPath}/blocks`, ...toolPolicyWrite, toolPolicy.block);
  router.delete(`${toolPolicyPath}/blocks/:toolName`, ...toolPolicyWrite, toolPolicy.unblock);

  router.get("/:packageId{@[^/]+/[^/]+}", requirePermission("integrations", "read"), async (c) => {
    const packageId = c.req.param("packageId")!;
    const scope = getSpaceScope(c);
    await assertIsIntegration(scope, packageId);
    return c.json(await integrationDetail(c, scope, packageId, "read"));
  });

  // The organization's scope sets of one auth, for the person connecting.
  router.get(
    "/:packageId{@[^/]+/[^/]+}/auths/:authKey/scope-sets",
    requirePermission("integrations", "read"),
    async (c) => {
      const scope = getSpaceScope(c);
      const packageId = c.req.param("packageId")!;
      return c.json(listResponse(await listScopeSets(scope, packageId, c.req.param("authKey")!)));
    },
  );

  // ─── OAuth client registration (admin) ─────

  // The OAuth clients reaching this space and the org default it inherits; new connections use the
  // effective default unless a caller who manages the clients chooses one (`client_ref` of the
  // connect doors). A client is created, edited, given its access or deleted by its integration's
  // governor, whatever space the request names (`clientCaller`). Deleting a client deletes the
  // connections it minted.
  const clients = oauthClientListHandlers(
    getSpaceScope,
    (c) => c.req.param("packageId")!,
    async (c, packageId, authKey) => {
      const body = await readJsonBody(c, setDefaultClientSchema);
      await setSpaceDefaultIntegrationClient(getSpaceScope(c), packageId, authKey, body.client_ref);
    },
  );
  const configure = requirePermission("integrations", "configure");
  const read = requirePermission("integrations", "read");
  router.get("/:packageId{@[^/]+/[^/]+}/auths/:authKey/clients", read, clients.list);
  router.put(
    "/:packageId{@[^/]+/[^/]+}/auths/:authKey/default-client",
    configure,
    clients.setDefault,
  );
  router.post(
    "/:packageId{@[^/]+/[^/]+}/auths/:authKey/oauth-clients",
    read,
    oauthClientWriteHandlers.create,
  );
  router.patch(
    "/:packageId{@[^/]+/[^/]+}/oauth-clients/:clientId",
    read,
    oauthClientWriteHandlers.update,
  );
  router.put(
    "/:packageId{@[^/]+/[^/]+}/oauth-clients/:clientId/access",
    read,
    oauthClientWriteHandlers.setAccess,
  );
  router.delete(
    "/:packageId{@[^/]+/[^/]+}/oauth-clients/:clientId",
    read,
    oauthClientWriteHandlers.remove,
  );

  // ─── Connect flows ─────────────────────────

  // Porte B — import a connection (programmatic). The caller submits the
  // credential it already holds; the connection is created directly. No hosted
  // form, no end-user interaction. The interactive path is the Connect portal
  // (`connect/session`) — use that whenever a human/agent supplies the secret.
  //
  // No provisioner runs here, so a provisioned auth (`@appstrate/ssh`) never
  // connects through this door: a platform-minted name is refused below (see
  // `services/connect/provisioning.ts`), and omitting it fails `required`.
  // Runtime invariants therefore live in the auth's `credentials.schema`,
  // validated on both doors — not in the provisioner.
  router.post(
    "/:packageId{@[^/]+/[^/]+}/auths/:authKey/connect/fields",
    requirePermission("integrations", "connect"),
    async (c) => {
      const packageId = c.req.param("packageId")!;
      const authKey = c.req.param("authKey")!;
      const scope = getSpaceScope(c);
      const writer = connectWriter(c);
      const body = await readJsonBody(c, importConnectionSchema);
      const target = await connectTarget(
        {
          spaceId: scope.spaceId,
          integrationId: packageId,
          authKey,
          connectionId: body.connection_id,
        },
        writer,
      );
      try {
        const { auth } = await readIntegrationAuth(scope, packageId, authKey);
        if (auth.type === "oauth2" && !acquiresByConnectLogin(auth)) {
          throw invalidRequest(
            `Auth '${authKey}' is type '${auth.type}' — use the OAuth flow, not the fields flow`,
          );
        }
        const minted = readProvisioning(packageId, authKey)?.provides.find(
          (name) => name in body.credentials,
        );
        if (minted) {
          throw invalidRequest(
            `\`${minted}\` is minted by the platform, not submitted — create this connection ` +
              "through the connect portal (`connect/session`)",
          );
        }
        // A `custom` + `connect.tool` (runAt:"link") auth resolves to the
        // OrchestratedStrategy, which needs the connect-run substrate to run
        // the untrusted login tool. Supply it lazily so the plain
        // paste-the-bag / declarative paths don't construct an executor.
        const ctx: ConnectContext = {
          scope,
          actor: writer.actor,
          integrationId: packageId,
          authKey,
          ...(target ? { target } : {}),
          delegated: writer.delegated,
          ...(body.variables ? { variables: body.variables } : {}),
        };
        const strategy = resolveStrategy(auth, { connectToolExecutor: createConnectRunExecutor() });
        const { conn, audits } = await completeConnect(strategy, ctx, {
          kind: "fields",
          credentials: body.credentials,
        });
        for (const audit of audits) await recordAuditFromContext(c, audit);
        return c.json(conn);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        logger.error("Integration fields connect failed", { err: String(err) });
        throw internalError();
      }
    },
  );

  // Rate-limited: each call may discover a server the caller chose and register a client there.
  router.post(
    "/:packageId{@[^/]+/[^/]+}/auths/:authKey/connect/oauth2",
    rateLimit(30),
    requirePermission("integrations", "connect"),
    async (c) => {
      const packageId = c.req.param("packageId")!;
      const authKey = c.req.param("authKey")!;
      const scope = getSpaceScope(c);
      const writer = connectWriter(c);
      const body = await readJsonBody(c, connectOAuthSchema, { allowEmpty: true });
      // The connection_id is carried into the OAuth state and honored at callback-time write.
      const target = await connectTarget(
        {
          spaceId: scope.spaceId,
          integrationId: packageId,
          authKey,
          connectionId: body.connection_id,
        },
        writer,
      );
      if (body.client_ref) assertMayChooseClient(c);
      const { auth, manifest } = await readIntegrationAuth(scope, packageId, authKey);
      if (auth.type !== "oauth2" || acquiresByConnectLogin(auth)) {
        throw invalidRequest(
          auth.type === "oauth2"
            ? `Auth '${authKey}' acquires its first token by connect.login — use the fields flow instead`
            : `Auth '${authKey}' is type '${auth.type}' — use the fields flow instead`,
        );
      }
      assertScopesInAuthCatalog(auth, authKey, body.scopes);
      // The kickoff deliberately does NOT walk the space's agents: scope upgrades are an explicit,
      // per-agent action. Endpoint validation + client lookup live in OAuth2Strategy.begin.
      const scopes = await connectScopes(
        { scope, integrationId: packageId, authKey },
        manifest,
        body.scopes,
        target,
      );
      const strategy = resolveStrategy(auth);
      if (!strategy.begin) {
        throw internalError();
      }
      const result = await strategy.begin(
        {
          scope,
          actor: writer.actor,
          integrationId: packageId,
          authKey,
          ...(target ? { target } : {}),
          delegated: writer.delegated,
          ...(body.variables ? { variables: body.variables } : {}),
        },
        {
          scopes,
          ...(body.client_ref ? { clientRef: body.client_ref } : {}),
        },
      );
      return c.json({ auth_url: result.redirectUrl, state: result.state });
    },
  );

  // ─── Hosted connect portal ────
  //
  // Unified, auth-type-agnostic connect surface. The agent (or any client)
  // mints a session here and receives ONE `connect_url`; opening it dispatches
  // to the provider's OAuth screen (oauth2) or the hosted credential form
  // (api_key/basic/mtls/custom). The credential secret never transits the model
  // or the chat bundle — it is entered directly on the hosted form.
  router.post(
    "/:packageId{@[^/]+/[^/]+}/auths/:authKey/connect/session",
    requirePermission("integrations", "connect"),
    async (c) => {
      const packageId = c.req.param("packageId")!;
      const authKey = c.req.param("authKey")!;
      const scope = getSpaceScope(c);
      const writer = connectWriter(c);
      const body = await readJsonBody(c, connectSessionSchema, { allowEmpty: true });
      // The connection_id is minted into the hosted-connect capability token and honored at write.
      const target = await connectTarget(
        {
          spaceId: scope.spaceId,
          integrationId: packageId,
          authKey,
          connectionId: body.connection_id,
        },
        writer,
      );
      // `scopes` and the client choice are checked HERE, at the mint: `/connect/start` replays
      // our own signed claims, so it re-checks no permission.
      if (body.client_ref) assertMayChooseClient(c);
      // Validate the auth exists (404/409 surfaced now, not after the redirect).
      const { auth, manifest } = await readIntegrationAuth(scope, packageId, authKey);
      assertScopesInAuthCatalog(auth, authKey, body.scopes);
      if (body.client_ref) {
        await resolveClientChoice(scope, packageId, authKey, manifest, auth, body.client_ref);
        // A reconnect's client must serve every space the connection is used in.
        if (target) await assertReconnectClientReach(scope, target.id, body.client_ref);
      }
      const { connectUrl, expiresAt } = buildConnectUrl(
        connectClaimsFor({
          scope,
          actor: writer.actor,
          packageId,
          authKey,
          ...(body.connection_id ? { connectionId: body.connection_id } : {}),
          delegated: writer.delegated,
          ...(body.scopes ? { scopes: body.scopes } : {}),
          ...(body.client_ref ? { clientRef: body.client_ref } : {}),
        }),
      );
      return c.json({ connect_url: connectUrl, expiresAt });
    },
  );

  // GET /connect/start?token=… — the single dispatch entry point. Verifies the
  // capability token, consumes its jti (single-use), pins a page cookie, then
  // redirects: oauth2 → provider screen; else → the hosted SPA form at /connect.
  //
  // Rate-limited per IP: no session, the signed token is the only credential,
  // and a refusal that hands the jti back leaves the link replayable for its
  // 10-minute TTL. The 429 is the platform's standard
  // problem+json, not a popup page: it answers abuse, not a flow failure.
  router.get("/connect/start", rateLimitByIp(60), async (c) => {
    // The single-use capability token rides this request's query string. Strip
    // the Referer entirely so the token can never leak to the provider (oauth2
    // redirect) or any downstream navigation — defence in depth on top of the
    // single-use jti + short TTL (the modern default policy already drops the
    // query cross-origin, but `no-referrer` removes the origin too).
    c.header("Referrer-Policy", "no-referrer");
    const language = negotiatePopupLanguage(c);
    const say = (key: PopupKey) => popupText(language, key);
    const token = c.req.query("token");
    if (!token)
      return c.html(popupHtmlError(language, say("connectPopup.missingToken"), {}, 4000), 400);
    const claims = readConnectToken(token);
    if (!claims) return c.html(popupHtmlError(language, say("connectPopup.linkInvalid"), {}), 410);
    const scope = scopeFromClaims(claims);
    // Every completion this handler emits must name the integration:
    // a completion identifying nothing matches every card by contract
    // (`completionMatches`), and `packageId` is the only identifier a
    // hosted-connect page holds — the OAuth `state` is minted later.
    const completionDetail = { packageId: claims.package_id };
    // Resolve the integration BEFORE consuming the jti — if the auth no longer
    // exists, the capability token stays unburned so the caller can retry once
    // the integration is back, rather than being forced to re-mint.
    let auth: IntegrationAuthDef;
    let manifest: IntegrationManifestDef;
    try {
      ({ auth, manifest } = await readIntegrationAuth(scope, claims.package_id, claims.auth_key));
    } catch {
      return c.html(
        popupHtmlError(language, say("connectPopup.integrationUnavailable"), completionDetail),
        410,
      );
    }
    // Single-use: burn the jti only once we know the link is actionable.
    if (!(await consumeJti(claims.jti, claims.exp))) {
      return c.html(popupHtmlError(language, say("connectPopup.linkUsed"), completionDetail), 410);
    }

    // An integration declaring connection variables (AFPS §7.12) collects them on the hosted form
    // first: its oauth2 begins from `/connect/submit`, once the user has chosen the upstream.
    if (
      auth.type === "oauth2" &&
      !acquiresByConnectLogin(auth) &&
      getVariablesSchema(manifest) === null
    ) {
      const begun = await beginHostedOAuth(claims, manifest, auth);
      if ("redirectUrl" in begun) return c.redirect(begun.redirectUrl);
      if ("connectionGone" in begun) {
        return c.html(
          popupHtmlError(language, say("connectPopup.connectionGone"), completionDetail),
          404,
        );
      }
      if ("refused" in begun) {
        // Named when its cause is safe and useful to show, else generic; with the refusal's own status.
        if (begun.reusable) await releaseJti(claims.jti);
        return c.html(
          popupHtmlError(
            language,
            connectRefusalText(say, begun.refused, begun.reusable),
            completionDetail,
          ),
          begun.refused.status as ContentfulStatusCode,
        );
      }
      // Nothing sent upstream yet: the very same link works once the fault passes.
      // Otherwise the flow may have gone half way, and the burn stops a replay re-entering it.
      if (begun.beforeEgress) await releaseJti(claims.jti);
      return c.html(
        popupHtmlError(
          language,
          `${say("connectPopup.startFailed")} ${say(begun.beforeEgress ? "connectPopup.tryAgain" : "connectPopup.spentLink")}`,
          completionDetail,
        ),
        begun.beforeEgress ? 500 : 502,
      );
    }

    // Non-oauth, oauth2 acquired by connect.login, or oauth2 with connection
    // variables → hand off to the hosted SPA form. Pin the page cookie so the
    // form can read context via GET /connect/context (no token in the URL).
    setConnectPageCookie(c, claims);
    return c.redirect("/connect");
  });

  // GET /connect/context — the hosted SPA form reads its render context here
  // (page cookie). Returns the auth manifest + display metadata, never a secret.
  router.get("/connect/context", async (c) => {
    const claims = readConnectPageCookie(c);
    if (!claims) throw notFound("No active connect session");
    const scope = scopeFromClaims(claims);
    const [{ manifest, auth }, identity] = await Promise.all([
      readIntegrationAuth(scope, claims.package_id, claims.auth_key),
      readIntegrationIdentity(scope.orgId, claims.package_id),
    ]);
    if (!identity) throw notFound(`Integration '${claims.package_id}' not found`);
    const variablesSchema = getVariablesSchema(manifest);
    // A reconnect names the connection it renews and shows the values it was made with;
    // `connection_id` rides signed claims minted after `connectTarget`.
    const renewed = claims.connection_id
      ? await getReconnectedConnection(claims.connection_id)
      : null;
    return c.json({
      packageId: claims.package_id,
      auth_key: claims.auth_key,
      ...identity,
      auth: authWithoutMintedCredentials(claims.package_id, claims.auth_key, auth),
      connection_id: claims.connection_id ?? null,
      reconnecting: renewed
        ? { label: renewed.label, account_id: displayAccountId(renewed.accountId) }
        : null,
      csrf: claims.csrf ?? null,
      variables: variablesSchema
        ? { schema: variablesSchema, values: renewed?.variables ?? {} }
        : null,
    });
  });

  /**
   * Ends the page session on a refusal, and says so with the RFC 9457 extension member
   * `connect_session_ended: true`: a resubmission would meet no session, so the form must not
   * offer one — the connection restarts from the application.
   */
  function endConnectSession(c: Context<AppEnv>, err: ApiError): ApiError {
    clearConnectPageCookie(c);
    return err.with({ extensions: { ...err.extensions, connect_session_ended: true } });
  }

  // POST /connect/submit — hosted-form credential submit. Context + actor come
  // from the page cookie; the request carries only the credentials + CSRF nonce.
  // Rate-limited per IP like `/connect/start`: no session, and an oauth2 submit
  // reaches a server the submitter chose.
  router.post("/connect/submit", rateLimitByIp(20), async (c) => {
    const claims = readConnectPageCookie(c);
    if (!claims) throw notFound("No active connect session");
    // Double-submit CSRF: the nonce minted into the page cookie must match the
    // header the SPA echoes back (read from GET /connect/context). Compared in
    // constant time so the nonce can't be recovered by timing.
    if (!csrfMatches(claims, c.req.header(CONNECT_CSRF_HEADER))) {
      throw invalidRequest("Invalid or missing CSRF token");
    }
    const scope = scopeFromClaims(claims);
    const actor = actorFromClaims(claims);
    const body = await readJsonBody(c, connectSubmitSchema, { allowEmpty: true });
    // An oauth2 `connect.login` submission spends the page cookie's jti like an authorization
    // flow: a rotating grant presented twice is redeemed once and refused once.
    const loginJti = { consumed: false, grantPresented: false };
    try {
      const { manifest, auth } = await readIntegrationAuth(
        scope,
        claims.package_id,
        claims.auth_key,
      );
      if (auth.type === "oauth2" && !acquiresByConnectLogin(auth)) {
        if (body.credentials) {
          throw invalidRequest(
            "This integration uses OAuth: submit its connection variables only",
            "credentials",
          );
        }
        // The capability token's jti was burned by `/connect/start`; the page cookie's own jti
        // is spent here, so one link starts one authorization request.
        if (!(await consumeJti(claims.jti, claims.exp))) {
          throw notFound("No active connect session");
        }
        const begun = await beginHostedOAuth(claims, manifest, auth, body.variables);
        if ("redirectUrl" in begun) {
          clearConnectPageCookie(c);
          return c.json({ ok: true, redirect_url: begun.redirectUrl });
        }
        if ("connectionGone" in begun) {
          throw endConnectSession(c, notFound("Connection not found"));
        }
        if ("refused" in begun && begun.refused.code === "validation_failed") {
          // A variable to fix, shown beside its field: the form may be submitted again.
          await releaseJti(claims.jti);
          throw begun.refused;
        }
        const reusable = "refused" in begun ? begun.reusable : begun.beforeEgress;
        if (reusable) await releaseJti(claims.jti);
        if ("refused" in begun) {
          const { code, title, status } = begun.refused;
          const named = NAMED_CONNECT_REFUSALS.get(code);
          const refusal = named
            ? new ApiError({ status, code, title, detail: popupText("en", named.sentence) })
            : new ApiError({
                status,
                code: "connection_not_ready",
                title: "Connection Not Ready",
                detail: `This integration is not ready to be connected. Ask an administrator to finish setting it up, then ${
                  reusable ? "submit this form again" : "request a new connection link"
                }.`,
              });
          throw reusable ? refusal : endConnectSession(c, refusal);
        }
        if (begun.beforeEgress) throw internalError();
        throw endConnectSession(
          c,
          new ApiError({
            status: 502,
            code: "connect_start_failed",
            title: "Bad Gateway",
            detail: "Could not start the connection. Please request a new connection link.",
          }),
        );
      }
      if (auth.type === "oauth2") {
        if (!(await consumeJti(claims.jti, claims.exp))) {
          throw notFound("No active connect session");
        }
        loginJti.consumed = true;
      }
      if (!body.credentials) {
        throw invalidRequest("credentials payload cannot be empty", "credentials");
      }
      const submittedCredentials = body.credentials;
      const provisioning = readProvisioning(claims.package_id, claims.auth_key);
      // On a reconnect, the stored bundle, so the provisioner can reuse the key
      // already installed on the target. Decrypted only for a provisioning
      // auth; safe because `connection_id` rides SIGNED claims minted after
      // `connectTarget` (`connect/session` above).
      const existing =
        provisioning && claims.connection_id
          ? await getIntegrationConnectionCredentialFields(claims.connection_id)
          : null;
      // Before `complete`, so minted values share the envelope and a
      // provisioning failure is a 400 on the form, not an unusable connection.
      const provisioned = await provisionCredentials(
        claims.package_id,
        claims.auth_key,
        submittedCredentials,
        existing,
      );
      const credentials = provisioned
        ? { ...submittedCredentials, ...provisioned }
        : submittedCredentials;

      const base = {
        scope,
        actor,
        integrationId: claims.package_id,
        authKey: claims.auth_key,
      };
      const target = await signedReconnectTarget(base, claims.connection_id);
      const ctx: ConnectContext = {
        ...base,
        ...(target ? { target } : {}),
        ...(claims.delegated ? { delegated: true } : {}),
        ...(body.variables ? { variables: body.variables } : {}),
        ...(loginJti.consumed
          ? {
              onGrantPresented: () => {
                loginJti.grantPresented = true;
              },
            }
          : {}),
      };
      const strategy = resolveStrategy(auth, { connectToolExecutor: createConnectRunExecutor() });
      const { conn, audits } = await completeConnect(strategy, ctx, {
        kind: "fields",
        credentials,
      });
      for (const audit of audits) {
        await recordAuditAs(c, { ...scope, actorType: actor.type, actorId: actor.id }, audit);
      }
      clearConnectPageCookie(c);
      // Carried on the response, not fetched: the page cookie that authenticates
      // the portal was just cleared, and the end-user may hold no session.
      return c.json({
        ok: true,
        connection: conn,
        ...(provisioning
          ? { handoff_steps: handoffStepsFor(claims.package_id, claims.auth_key, credentials) }
          : {}),
      });
    } catch (err) {
      if (!(err instanceof ApiError))
        logger.error("Hosted connect submit failed", { err: String(err) });
      const apiErr = err instanceof ApiError ? err : internalError();
      if (loginJti.consumed) {
        // Refused before the grant left the platform: the form can be fixed and submitted again.
        if (loginJti.grantPresented) throw endConnectSession(c, apiErr);
        await releaseJti(claims.jti);
      }
      throw apiErr;
    }
  });

  router.get(
    "/:packageId{@[^/]+/[^/]+}/connections",
    requirePermission("integrations", "read"),
    async (c) => {
      const packageId = c.req.param("packageId")!;
      const scope = getSpaceScope(c);
      const items = await listIntegrationConnections(scope, packageId, ...spaceListCaller(c));
      return c.json(listResponse(items));
    },
  );

  // The per-integration agent-resolution verdict is now served in bulk by
  // GET /api/agents/:scope/:name/connection-readiness (one call per agent).

  // ─── Admin: connection switches + pins + connection metadata ──

  router.patch(
    "/:packageId{@[^/]+/[^/]+}/settings",
    requirePermission("integrations", "configure"),
    async (c) => {
      const packageId = c.req.param("packageId")!;
      const scope = getSpaceScope(c);
      await assertIsIntegration(scope, packageId);
      const body = await readJsonBody(c, updateSettingsSchema);
      const written = await setConnectionSwitches(scope, packageId, {
        blockUserConnections: body.block_user_connections,
        refuseBroaderConnections: body.refuse_broader_connections,
      });
      await recordAuditsFromContext(
        c,
        (Object.keys(written) as ConnectionSwitch[]).map((name) => ({
          action: CONNECTION_SWITCH_AUDITS[name].action,
          resourceType: "integration",
          resourceId: packageId,
          after: CONNECTION_SWITCH_AUDITS[name].after(written[name]!),
        })),
      );
      return c.json(await integrationDetail(c, scope, packageId, "configure"));
    },
  );

  router.get(
    "/:packageId{@[^/]+/[^/]+}/pins",
    requirePermission("integrations", "read"),
    async (c) => {
      const packageId = c.req.param("packageId")!;
      const scope = getSpaceScope(c);
      const items = await listIntegrationPins(scope, packageId);
      return c.json(listResponse(items));
    },
  );

  /**
   * R2 — the space's agents that declare this integration
   * in their dependencies. Drives the "pin a new agent" picker on the
   * integration detail page so admins can manage pins from one place.
   */
  router.get(
    "/:packageId{@[^/]+/[^/]+}/consuming-agents",
    requirePermission("integrations", "read"),
    async (c) => {
      const packageId = c.req.param("packageId")!;
      const scope = getSpaceScope(c);
      const items = await listAgentsConsumingIntegration(scope, packageId);
      return c.json(listResponse(items));
    },
  );

  router.put(
    "/:packageId{@[^/]+/[^/]+}/pins/:agentPackageId{@[^/]+/[^/]+}",
    requirePermission("integrations", "configure"),
    async (c) => {
      const packageId = c.req.param("packageId")!;
      const agentPackageId = c.req.param("agentPackageId")!;
      const scope = getSpaceScope(c);
      const body = await readJsonBody(c, setPinSchema);
      const { previous, pin, memberPinsCleared } = await upsertIntegrationPin(
        agentWriter(c),
        scope,
        packageId,
        {
          agentPackageId,
          connectionIds: body.connection_ids,
          allowAdditionalConnections: body.allow_additional_connections,
        },
      );
      await recordAuditFromContext(c, {
        action: "integration.pin.upserted",
        resourceType: "integration_pin",
        resourceId: pinAuditResourceId(agentPackageId, packageId),
        before: previous,
        after: {
          ...adminPinAudit(pin),
          ...governanceEffectAudit(scope.spaceId, { memberPinsCleared }),
        },
      });
      return c.json(pin);
    },
  );

  router.delete(
    "/:packageId{@[^/]+/[^/]+}/pins/:agentPackageId{@[^/]+/[^/]+}",
    requirePermission("integrations", "configure"),
    async (c) => {
      const packageId = c.req.param("packageId")!;
      const agentPackageId = c.req.param("agentPackageId")!;
      const scope = getSpaceScope(c);
      const removed = await deletePin(agentWriter(c), scope, agentPackageId, packageId, null);
      await removeScheduleJobs(removed.disabledScheduleIds);
      if (removed.previous) {
        await recordAuditFromContext(c, {
          action: "integration.pin.deleted",
          resourceType: "integration_pin",
          resourceId: pinAuditResourceId(agentPackageId, packageId),
          before: removed.previous,
          after: governanceEffectAudit(scope.spaceId, removed),
        });
      }
      return c.json({ schedules_disabled_count: removed.disabledScheduleIds.length });
    },
  );

  // ─── Space default connection (cross-agent governance; `org_default` on the wire) ───
  // One default connection set per (space, integration) — the resolver
  // baseline for every consuming agent of the space (enforce → space-wide lock;
  // soft → overridable by member pins). Admin-only.

  router.get(
    "/:packageId{@[^/]+/[^/]+}/default",
    requirePermission("integrations", "read"),
    async (c) => {
      const packageId = c.req.param("packageId")!;
      const scope = getSpaceScope(c);
      const item = await getSpaceDefault(scope, packageId);
      // Bare resource, or 204 when no default is set — the resource PUT
      // answers (plus its `schedules_disabled_count`), as the models
      // default endpoint does.
      if (!item) return c.body(null, 204);
      return c.json(item);
    },
  );

  router.put(
    "/:packageId{@[^/]+/[^/]+}/default",
    requirePermission("integrations", "configure"),
    async (c) => {
      const packageId = c.req.param("packageId")!;
      const scope = getSpaceScope(c);
      const body = await readJsonBody(c, setIntegrationDefaultSchema);
      const written = await upsertSpaceDefault(scope, packageId, {
        connectionIds: body.connection_ids,
        enforce: body.enforce,
      });
      const { stored, disabledScheduleIds } = written;
      await removeScheduleJobs(disabledScheduleIds);
      await recordAuditFromContext(c, {
        action: "integration.org_default.upserted",
        resourceType: "integration_org_default",
        resourceId: packageId,
        before: integrationDefaultAudit(written.previous),
        after: {
          ...integrationDefaultAudit(stored),
          ...governanceEffectAudit(scope.spaceId, written),
        },
      });
      return c.json({ ...stored, schedules_disabled_count: disabledScheduleIds.length });
    },
  );

  router.delete(
    "/:packageId{@[^/]+/[^/]+}/default",
    requirePermission("integrations", "configure"),
    async (c) => {
      const packageId = c.req.param("packageId")!;
      const scope = getSpaceScope(c);
      const removed = await deleteSpaceDefault(scope, packageId);
      await removeScheduleJobs(removed.disabledScheduleIds);
      if (removed.previous) {
        await recordAuditFromContext(c, {
          action: "integration.org_default.deleted",
          resourceType: "integration_org_default",
          resourceId: packageId,
          before: integrationDefaultAudit(removed.previous),
          after: governanceEffectAudit(scope.spaceId, removed),
        });
      }
      return c.json({ schedules_disabled_count: removed.disabledScheduleIds.length });
    },
  );

  router.patch(
    "/:packageId{@[^/]+/[^/]+}/connections/:connectionId",
    requirePermission("integrations", "connect"),
    async (c) => {
      const body = await readJsonBody(c, updateConnectionSchema);
      return c.json(await applyConnectionRename(c, spaceEdit(c), readConnectionId(c), body.label));
    },
  );

  router.put(
    "/:packageId{@[^/]+/[^/]+}/connections/:connectionId/access",
    requirePermission("integrations", "connect"),
    async (c) => {
      const body = await readJsonBody(c, reachAccessSchema);
      return c.json(await applyConnectionAccess(c, spaceEdit(c), readConnectionId(c), body));
    },
  );

  router.get(
    "/:packageId{@[^/]+/[^/]+}/connections/:connectionId/audience",
    requirePermission("integrations", "connect"),
    async (c) =>
      c.json(await connectionAudience({ ...spaceEdit(c), connectionId: readConnectionId(c) })),
  );

  router.put(
    "/:packageId{@[^/]+/[^/]+}/connections/:connectionId/shares/:spaceId",
    requirePermission("integrations", "connect"),
    async (c) => {
      await applyConnectionShare(c, spaceEdit(c), readConnectionId(c), readShareSpaceId(c));
      return c.body(null, 204);
    },
  );

  router.delete(
    "/:packageId{@[^/]+/[^/]+}/connections/:connectionId/shares/:spaceId",
    requirePermission("integrations", "connect"),
    async (c) => {
      await applyConnectionUnshare(c, spaceEdit(c), readConnectionId(c), readShareSpaceId(c));
      return c.body(null, 204);
    },
  );

  return router;
}

/**
 * Does the caller govern this space's integrations?
 *
 * `integrations:configure` is deliberately absent from the API-key allowlist,
 * so an API key can never hold it however it was minted — which is what keeps
 * the space-wide governance mutations (settings gate, agent pins, org default)
 * session-only. Used for the in-handler branches; the routes that are wholly
 * governance mutations carry `requirePermission("integrations", "configure")`
 * as middleware instead.
 */
function canConfigureIntegrations(c: import("hono").Context<AppEnv>): boolean {
  return c.get("permissions")?.has("integrations:configure") ?? false;
}

/**
 * {@link callerPermissionsInSpace} for every space of `orgId` the caller sees, from one listing:
 * the role the persona previews, if any, over the caller's real org role `orgRole`.
 */
async function callerSpacesSeen(
  c: Context<AppEnv>,
  orgId: string,
  orgRole: OrgRole | undefined,
): Promise<SpaceSeen[]> {
  if (c.get("principalKind") === "end_user") {
    if (orgId !== c.get("orgId")) return [];
    const [space] = await packageAccessSpaces(c);
    if (!space || space.ownerUserId !== null || !credentialAdmitsSpace(c, space.id)) return [];
    // An impersonating key also needs its creator's live grants in the pinned space.
    // An end-user token's fixed grants are already the whole set there.
    const permissions = c.get("orgRole")
      ? await callerPermissionsInSpace(c, space.id, orgId)
      : space.permissions;
    return [{ id: space.id, name: space.name, permissions }];
  }
  const userId = c.get("user")?.id;
  if (!orgRole || !userId) return [];
  const persona = personaFor(c, orgId);
  const listed = await listSpacesForPrincipal(
    orgId,
    persona?.orgRole ?? orgRole,
    userId,
    callerPersonalOwnerId(c, orgId),
    personaMemberships(persona),
  );
  const orgHalf = orgHalfFor(c, orgId, orgRole).orgPermissions;
  return listed.flatMap(({ space, role }) =>
    credentialAdmitsSpace(c, space.id)
      ? [{ id: space.id, name: space.name, permissions: effectiveInSpace(c, role, orgHalf) }]
      : [],
  );
}

/** The caller of a connection door, from the request space or, on `/me`, from none (`null`). */
export function connectionCaller(c: Context<AppEnv>, spaceId: string | null): ConnectionCaller {
  return {
    principal: connectionPrincipal(c),
    spaceId,
    canConnect:
      spaceId === null
        ? ceilingAllows(c, "integrations:connect")
        : (c.get("permissions")?.has("integrations:connect") ?? false),
    governs: spaceId !== null && canConfigureIntegrations(c),
    liftsOrgBlock: (permissions = callerPermissions(c)) =>
      configuresOrgIntegrations(c, permissions),
    // `integrations:connect` is already `canConnect`, which `connectionActions` requires first.
    // Consent to every space is not given by a credential confined to some of them.
    canShareAllTeamSpaces: (orgId) =>
      !personaFor(c, orgId) &&
      !credentialConfinedToSpaces(c) &&
      ceilingAllows(c, "integrations:configure"),
    admitsSpace: (target) => credentialAdmitsSpace(c, target),
    permissionsIn: (target, orgId) => callerPermissionsInSpace(c, target, orgId),
    spacesSeen: (orgId, orgRole) => callerSpacesSeen(c, orgId, orgRole),
  };
}

/** A space list's caller and its real org role there (`null`: none, an end-user token). */
export function spaceListCaller(c: Context<AppEnv>): [ConnectionCaller, OrgRole | null] {
  return [connectionCaller(c, getSpaceScope(c).spaceId), c.get("orgRole") ?? null];
}

/** The caller of a space door's connection edit, which names its integration. */
function spaceEdit(c: Context<AppEnv>): ConnectionEdit {
  return {
    caller: connectionCaller(c, getSpaceScope(c).spaceId),
    integrationId: c.req.param("packageId")!,
  };
}

/** Who edits a connection, and the integration the door names (`null` on `/me`, which names none). */
export interface ConnectionEdit {
  caller: ConnectionCaller;
  integrationId: string | null;
}

/** Both rename doors: rename, audit, return the row as its caller sees it. */
export async function applyConnectionRename(
  c: Context<AppEnv>,
  edit: ConnectionEdit,
  connectionId: string,
  label: string,
): Promise<IntegrationConnectionSummary> {
  const connection = await renameConnection({ ...edit, connectionId, label });
  // `/me/*` carries no org context: the audit names the connection's org.
  await recordAuditFromContext(c, {
    action: "integration.connection.metadata.updated",
    resourceType: "integration_connection",
    resourceId: connectionId,
    after: { label },
    orgIdOverride: connection.orgId,
  });
  const shares = (await loadConnectionShares(db, [connectionId])).get(connectionId) ?? [];
  return serializeIntegrationConnection(
    connection,
    connectionViewOf(edit.caller.principal, connection, edit.caller.spaceId, shares),
  );
}

/**
 * Both whole-access doors: the owner's one atomic replacement of the flag and the shares, recorded
 * in the connection's space (the organization for an org-scoped row) and in each space it entered
 * or left. Drops the jobs of the schedules it disabled. Answers the access representation.
 */
export async function applyConnectionAccess(
  c: Context<AppEnv>,
  edit: ConnectionEdit,
  connectionId: string,
  body: z.infer<typeof reachAccessSchema>,
) {
  const change = await setConnectionAccess({
    ...edit,
    connectionId,
    access: reachAccessFromBody(body),
  });
  await removeScheduleJobs(change.disabledScheduleIds);
  if (change.changed) {
    await recordReachChange(c, {
      prefix: "integration.connection",
      resourceType: "integration_connection",
      resourceId: connectionId,
      orgId: change.orgId,
      homeSpaceId: change.homeSpaceId,
      before: { ...change.before },
      after: { ...change.after },
      left: change.left,
      entered: change.entered,
      disabledScheduleIds: change.disabledScheduleIds,
    });
  }
  // As GET does: the spaces the credential cannot name stay out of the answer.
  return reachAccessWire({
    ...change.after,
    spaceIds: change.after.spaceIds.filter((id) => edit.caller.admitsSpace(id)),
  });
}

/**
 * A one-space change of a connection's access, recorded as the whole-access door records it:
 * `access_changed` in the connection's space (the organization for an org-scoped row) and
 * `space_entered` / `space_left` in the space. The item doors refuse while `all_team_spaces` is on,
 * so the axis stands off on both ends; the shares are read once the change is committed.
 */
async function recordConnectionSpaceChange(
  c: Context<AppEnv>,
  connection: { id: string; orgId: string; spaceId: string | null },
  change: { spaceId: string; entered: boolean; disabledScheduleIds: readonly string[] },
): Promise<void> {
  const { spaceId, entered, disabledScheduleIds } = change;
  const current = (await loadConnectionShares(db, [connection.id])).get(connection.id) ?? [];
  const others = current.filter((id) => id !== spaceId);
  const withSpace = [...others, spaceId].sort();
  const [before, after] = entered ? [others, withSpace] : [withSpace, others];
  await recordReachChange(c, {
    prefix: "integration.connection",
    resourceType: "integration_connection",
    resourceId: connection.id,
    orgId: connection.orgId,
    homeSpaceId: connection.spaceId,
    before: { allTeamSpaces: false, spaceIds: before },
    after: { allTeamSpaces: false, spaceIds: after },
    left: entered ? [] : [spaceId],
    entered: entered ? [spaceId] : [],
    disabledScheduleIds,
  });
}

/** Both share doors; recorded as the whole-access door records a space it enters. */
export async function applyConnectionShare(
  c: Context<AppEnv>,
  edit: ConnectionEdit,
  connectionId: string,
  spaceId: string,
): Promise<void> {
  const { connection, added } = await shareConnection({ ...edit, connectionId, spaceId });
  if (!added) return;
  await recordConnectionSpaceChange(c, connection, {
    spaceId,
    entered: true,
    disabledScheduleIds: [],
  });
}

/** Both withdrawal doors: drop disabled schedules' jobs; recorded as the whole-access door records a space it leaves. */
export async function applyConnectionUnshare(
  c: Context<AppEnv>,
  edit: ConnectionEdit,
  connectionId: string,
  spaceId: string,
): Promise<void> {
  const { connection, removed, disabledScheduleIds } = await unshareConnection({
    ...edit,
    connectionId,
    spaceId,
  });
  await removeScheduleJobs(disabledScheduleIds);
  if (!removed) return;
  await recordConnectionSpaceChange(c, connection, {
    spaceId,
    entered: false,
    disabledScheduleIds,
  });
}
