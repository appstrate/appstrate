// SPDX-License-Identifier: Apache-2.0

import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../types/index.ts";
import { listResponse } from "@appstrate/core/list-query";
import { parseListPagination } from "@appstrate/core/list-query";
import { parseFieldSelection, paginate, projectFields } from "../lib/list-query.ts";
import { setOffsetLinkHeader } from "../lib/pagination-link.ts";
import { rateLimit } from "../middleware/rate-limit.ts";
import { requireAnyPermission, requirePermission } from "../middleware/require-permission.ts";
import { isSystemModelProviderCredential } from "../services/model-registry.ts";
import {
  mayProbeCredential,
  createApiKeyCredential,
  credentialOwnerTypeSchema,
  dedupeCredentialLabel,
  deriveCredentialLabel,
  deleteModelProviderCredential,
  getOrgModelProviderCredential,
  listOrgModelProviderCredentials,
  loadInferenceCredentials,
  MANAGE_CREDENTIALS,
  requestModelCredentialCaller,
  resolveCredentialOwner,
  updateModelProviderCredential,
  type ModelCredentialCaller,
} from "../services/model-providers/credentials.ts";
import { connectionFitsConfig } from "../services/model-providers/credential-chain.ts";
import { loadModelConfig } from "../services/model-configs.ts";
import { effectiveBaseUrl } from "../services/model-providers/credentials.ts";
import { getModelProvider, listModelProviders } from "../services/model-providers/registry.ts";
import { hasLiveModelSearch } from "../services/model-search.ts";
import { listServedModels } from "../services/model-providers/model-listing.ts";
import { describeServedModel } from "../services/model-providers/model-metadata.ts";
import { listCatalogModels } from "../services/model-catalog.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import type { ProviderRegistryEntry, ProviderRegistryModelEntry } from "@appstrate/shared-types";
import type { ModelProviderDefinition } from "@appstrate/core/module";
import { testModelConfig } from "../services/org-models.ts";
import { logger } from "../lib/logger.ts";
import {
  ApiError,
  invalidRequest,
  notFound,
  internalError,
  systemEntityForbidden,
} from "../lib/errors.ts";
import { endpointUrlSchema } from "../lib/endpoint-url.ts";
import { readJsonBody } from "@appstrate/core/request-body";
import { recordAuditFromContext } from "../services/audit.ts";

/** Read the credential list, the pickers and the probes: an org reader or a member with its own key. */
const VIEW_CREDENTIALS = ["model-provider-credentials:read", "model-provider-credentials:connect"];
/** Remove: an org manager, or a member for its own (`connect`). */
const REMOVE_CREDENTIALS = [
  "model-provider-credentials:delete",
  "model-provider-credentials:connect",
];

export const createSchema = z
  .object({
    /**
     * Optional. When omitted, the server derives the label from the provider's
     * `displayName`, prefixed with the endpoint host for a connection of a gateway
     * configuration (see {@link deriveCredentialLabel}). Either way it is
     * deduped against existing org credentials (suffixed ` (2)`, ` (3)`, … on
     * collision). See {@link dedupeCredentialLabel}.
     */
    label: z.string().min(1).optional(),
    providerId: z.string().min(1, "providerId is required"),
    api_key: z.string().min(1, "api_key is required"),
    /**
     * The configuration the connection joins. Absent: its provider's family
     * configuration, created when missing for a caller who holds `models:write`
     * (refused for a gateway, whose endpoint is a configuration's choice).
     */
    config_id: z.uuid().optional(),
    owner_type: credentialOwnerTypeSchema,
  })
  .strict();

/**
 * The protocol and endpoint are intentionally absent — they are pinned by the
 * canonical `providerId` selected at create time and cannot be mutated.
 * To switch providers, delete the credential and re-create it.
 */
export const updateSchema = z
  .object({
    label: z.string().min(1).optional(),
    api_key: z.string().min(1).optional(),
  })
  .strict();

/**
 * Exactly one of `credentialId` or inline `providerId` + `api_key`; the route enforces which.
 * An inline draft targets a stored configuration's endpoint (`config_id`) or, for a gateway
 * not configured yet, a draft endpoint (`base_url`).
 */
export const discoverSchema = z
  .object({
    credentialId: z.uuid().optional(),
    providerId: z.string().min(1).optional(),
    api_key: z.string().min(1).optional(),
    config_id: z.uuid().optional(),
    base_url: endpointUrlSchema.optional(),
  })
  .strict();

/** Resolved inference target for one discovery call. */
interface DiscoverTarget {
  providerId: string;
  apiShape: string;
  baseUrl: string;
  apiKey: string;
}

/**
 * Enumeration never spends a subscription token
 * (`docs/architecture/SUBSCRIPTION_COMPLIANCE.md`). The declaration that keeps
 * a credential off the listing path is `modelDiscovery: { mode: "static" }`,
 * not the auth mode:
 * the registry requires every oauth2 provider to declare it at boot
 * (`assertSubscriptionNeverEnumerated`), and an api-key provider that declares
 * it is asking for the same treatment.
 */
function assertEnumerableProvider(cfg: ModelProviderDefinition, param: string): void {
  if (cfg.modelDiscovery?.mode === "static") {
    throw invalidRequest(
      `Provider ${cfg.providerId} declares a static model list; its endpoint is not enumerated`,
      param,
    );
  }
}

/** Resolve the `POST /discover` body into the endpoint to enumerate. */
async function resolveDiscoverTarget(
  caller: ModelCredentialCaller,
  body: z.infer<typeof discoverSchema>,
): Promise<DiscoverTarget> {
  const inline =
    body.providerId !== undefined ||
    body.api_key !== undefined ||
    body.config_id !== undefined ||
    body.base_url !== undefined;

  if (body.credentialId !== undefined) {
    if (inline) {
      throw invalidRequest(
        "Provide either credentialId or an inline providerId + api_key, not both",
        "credentialId",
      );
    }
    if (isSystemModelProviderCredential(body.credentialId)) {
      throw systemEntityForbidden("model provider credential", body.credentialId);
    }
    // Another member's personal credential reads as absent, as on the test probes.
    if (!(await mayProbeCredential(caller, body.credentialId, "credentialId"))) {
      throw notFound("Model provider credential not found");
    }
    const creds = await loadInferenceCredentials(caller.orgId, body.credentialId);
    if (!creds) throw notFound("Model provider credential not found");
    const cfg = getModelProvider(creds.providerId);
    if (!cfg) throw invalidRequest(`Unknown providerId: ${creds.providerId}`, "credentialId");
    assertEnumerableProvider(cfg, "credentialId");
    return {
      providerId: creds.providerId,
      apiShape: creds.apiShape,
      baseUrl: creds.baseUrl,
      apiKey: creds.apiKey,
    };
  }

  if (!inline) {
    throw invalidRequest(
      "Provide either credentialId or an inline providerId + api_key",
      "credentialId",
    );
  }
  if (body.providerId === undefined) throw invalidRequest("providerId is required", "providerId");
  if (body.api_key === undefined) throw invalidRequest("api_key is required", "api_key");

  const cfg = getModelProvider(body.providerId);
  if (!cfg) throw invalidRequest(`Unknown providerId: ${body.providerId}`, "providerId");
  assertEnumerableProvider(cfg, "providerId");
  return {
    providerId: cfg.providerId,
    apiShape: cfg.apiShape,
    baseUrl: await draftBaseUrl(caller.orgId, cfg, body),
    apiKey: body.api_key,
  };
}

/** The endpoint an inline draft targets: its configuration's, a gateway's draft one, or the default. */
async function draftBaseUrl(
  orgId: string,
  cfg: ModelProviderDefinition,
  body: { config_id?: string; base_url?: string },
): Promise<string> {
  if (body.config_id !== undefined) {
    if (body.base_url !== undefined) {
      throw invalidRequest("Provide either config_id or base_url, not both", "base_url");
    }
    const config = await loadModelConfig(orgId, body.config_id);
    if (!config) throw notFound("Model configuration not found");
    if (!connectionFitsConfig(cfg.providerId, config.providerId)) {
      throw invalidRequest(
        `A ${cfg.providerId} connection does not fit the configuration '${config.label}'`,
        "config_id",
      );
    }
    return effectiveBaseUrl(cfg, config.baseUrl);
  }
  if (body.base_url !== undefined && !cfg.baseUrlOverridable) {
    throw invalidRequest(`Provider ${cfg.providerId} does not take a base URL`, "base_url");
  }
  return body.base_url ?? cfg.defaultBaseUrl;
}

/**
 * A draft key test. A gateway is probed at a stored configuration's endpoint (`config_id`);
 * a free `base_url` is for a caller who writes organization credentials.
 */
export const testInlineSchema = z
  .object({
    providerId: z.string().min(1),
    base_url: endpointUrlSchema.optional(),
    config_id: z.uuid().optional(),
    api_key: z.string().optional(),
    credentialId: z.string().optional(),
  })
  .strict();

const sameBaseUrl = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/**
 * Resolve the `POST /test` body into the endpoint to probe. A stored credential
 * supplies provider, api shape and base URL: `base_url` may differ from the stored one only
 * for a caller who writes organization credentials, with its own key, on a
 * `baseUrlOverridable` provider. A draft key on a gateway targets a stored configuration's
 * endpoint; a free `base_url` is for that same writer.
 */
async function resolveTestTarget(
  caller: ModelCredentialCaller,
  body: z.infer<typeof testInlineSchema>,
): Promise<DiscoverTarget & { accountId?: string; expiresAt?: number | null }> {
  const callerKey = body.api_key || undefined;
  if (body.credentialId !== undefined) {
    if (isSystemModelProviderCredential(body.credentialId)) {
      throw systemEntityForbidden("model provider credential", body.credentialId, "test");
    }
    // A credential the caller may not see reads as absent: the inline target then applies.
    const visible = await mayProbeCredential(caller, body.credentialId, "credentialId");
    const creds = visible ? await loadInferenceCredentials(caller.orgId, body.credentialId) : null;
    if (creds) {
      const overridable = getModelProvider(creds.providerId)?.baseUrlOverridable === true;
      const movesEndpoint =
        body.base_url !== undefined && !sameBaseUrl(body.base_url, creds.baseUrl);
      if (movesEndpoint && !(caller.writesOrg && callerKey && overridable)) {
        throw invalidRequest("base_url must be the credential's base URL", "base_url");
      }
      return {
        ...creds,
        baseUrl: movesEndpoint ? body.base_url! : creds.baseUrl,
        apiKey: callerKey ?? creds.apiKey,
      };
    }
  }
  if (!callerKey) throw invalidRequest("API key is required", "api_key");
  const cfg = getModelProvider(body.providerId);
  if (!cfg) throw invalidRequest(`Unknown providerId: ${body.providerId}`, "providerId");
  return {
    providerId: cfg.providerId,
    apiShape: cfg.apiShape,
    baseUrl: await draftTestBaseUrl(caller, cfg, body),
    apiKey: callerKey,
  };
}

/** The endpoint a draft key test probes. */
async function draftTestBaseUrl(
  caller: ModelCredentialCaller,
  cfg: ModelProviderDefinition,
  body: { config_id?: string; base_url?: string },
): Promise<string> {
  if (!cfg.baseUrlOverridable) {
    if (body.config_id !== undefined) return draftBaseUrl(caller.orgId, cfg, body);
    if (body.base_url !== undefined && !sameBaseUrl(body.base_url, cfg.defaultBaseUrl)) {
      throw invalidRequest(
        `Provider ${cfg.providerId} does not accept a base URL override`,
        "base_url",
      );
    }
    return cfg.defaultBaseUrl;
  }
  if (body.config_id !== undefined) return draftBaseUrl(caller.orgId, cfg, body);
  if (body.base_url === undefined) {
    throw invalidRequest(
      `Provider ${cfg.providerId} is probed at a configuration's endpoint: pass config_id`,
      "config_id",
    );
  }
  if (!caller.writesOrg) {
    throw invalidRequest(
      "A free base_url needs model-provider-credentials:write: pass the config_id of the configuration to probe",
      "base_url",
    );
  }
  return body.base_url;
}

/**
 * Build the picker-facing model list for one provider: its catalog offer
 * (Pi's records of its Pi provider on its `apiShape`), ids in
 * `featuredModels` flagged `featured: true`. A gateway offers nothing: the
 * picker falls back to a typed model id or its own live-search UI.
 *
 * A subscription (OAuth) provider's live-catalog records are flagged
 * `subscription_unverified`: the producer proves their request builds
 * offline, which cannot show that the vendor serves them to a subscription
 * (`docs/architecture/MODEL_CATALOG.md`, "What it does not do"). They stay
 * offered; an API-key provider's are not flagged.
 */
function serializeProviderModels(p: ModelProviderDefinition): ProviderRegistryModelEntry[] {
  const featuredSet = new Set(p.featuredModels);
  const bundledIds =
    p.authMode === "oauth2" ? new Set(listCatalogModels(p, "bundled").map((m) => m.id)) : null;
  return listCatalogModels(p).map((m) => ({
    ...m,
    featured: featuredSet.has(m.id),
    ...(bundledIds && !bundledIds.has(m.id) ? { subscription_unverified: true as const } : {}),
  }));
}

export function createModelProviderCredentialsRouter() {
  const router = new Hono<AppEnv>();

  // GET /api/model-provider-credentials/registry — surfaces the in-code
  // MODEL_PROVIDERS registry so the UI can render a provider picker without
  // hard-coding the catalog client-side. Read-only, behind the same `read` or
  // `connect` permission as the listing (the catalog itself is non-sensitive
  // metadata — the gate is for surface uniformity, not the data).
  // Allowlisted projection keys for the `fields` selector. `models` is the
  // heavy field — the full per-provider catalog offer (hundreds of models
  // across the registry). A caller asking only "which providers exist" can request
  // `?fields=providerId,authMode` and skip catalog serialization entirely.
  const REGISTRY_FIELDS = [
    "providerId",
    "displayName",
    "iconUrl",
    "description",
    "docsUrl",
    "apiShape",
    "defaultBaseUrl",
    "baseUrlOverridable",
    "authMode",
    "featured",
    "live_model_search",
    "models",
  ] as const;

  router.get("/registry", requireAnyPermission(VIEW_CREDENTIALS), (c) => {
    const fields = parseFieldSelection(c, REGISTRY_FIELDS);
    const pagination = parseListPagination(c, { defaultLimit: 100 });
    // Only pay the catalog serialization cost when `models` is actually
    // requested (absent `fields` = full shape = include it).
    const includeModels = fields === null || fields.has("models");

    const all: ProviderRegistryEntry[] = listModelProviders().map((p) => ({
      providerId: p.providerId,
      displayName: p.displayName,
      iconUrl: p.iconUrl,
      description: p.description ?? null,
      docsUrl: p.docsUrl ?? null,
      apiShape: p.apiShape,
      defaultBaseUrl: p.defaultBaseUrl,
      baseUrlOverridable: p.baseUrlOverridable,
      authMode: p.authMode,
      featured: p.featured ?? false,
      live_model_search: hasLiveModelSearch(p.providerId),
      models: includeModels ? serializeProviderModels(p) : [],
    }));

    const { page, total, hasMore } = paginate(all, pagination);
    const projected = page.map((entry) => projectFields(entry, fields, ["providerId"]));
    setOffsetLinkHeader({ c, limit: pagination.limit, offset: pagination.offset, total });
    return c.json(listResponse(projected, { hasMore, total }));
  });

  // GET /api/model-provider-credentials
  router.get("/", requireAnyPermission(VIEW_CREDENTIALS), async (c) => {
    const keys = await listOrgModelProviderCredentials(requestModelCredentialCaller(c));
    return c.json(listResponse(keys));
  });

  // POST /api/model-provider-credentials
  router.post("/", rateLimit(10), requireAnyPermission(MANAGE_CREDENTIALS), async (c) => {
    const caller = requestModelCredentialCaller(c);
    const user = c.get("user");
    const data = await readJsonBody(c, createSchema);
    const { providerId, api_key: apiKey } = data;
    const ownerUserId = resolveCredentialOwner(c, data.owner_type);

    const cfg = getModelProvider(providerId);
    if (!cfg) {
      throw invalidRequest(`Unknown providerId: ${providerId}`, "providerId");
    }
    if (cfg.authMode !== "api_key") {
      throw invalidRequest(
        `Provider ${providerId} requires OAuth; use the OAuth pairing flow instead`,
        "providerId",
      );
    }

    // Names the endpoint a gateway connection's label shows; the service re-reads it under lock.
    const config = data.config_id ? await loadModelConfig(caller.orgId, data.config_id) : null;
    if (data.config_id && !config) throw notFound("Model configuration not found");
    // Always dedupe — a user-supplied label is suffixed on collision too, so
    // labels stay unique within the org (same scheme as org models).
    const label = await dedupeCredentialLabel(
      caller.orgId,
      data.label?.trim() || deriveCredentialLabel(cfg, config?.baseUrl ?? null),
      ownerUserId,
    );

    try {
      const id = await createApiKeyCredential({
        orgId: caller.orgId,
        userId: user.id,
        label,
        providerId,
        apiKey,
        ...(config ? { configId: config.id } : {}),
        mayCreateConfig: caller.createsConfigs,
        ownerUserId,
      });
      await recordAuditFromContext(c, {
        action: "model_provider_credential.created",
        resourceType: "model_provider_credential",
        resourceId: id,
        after: {
          label,
          providerId,
          configId: data.config_id ?? null,
          ownerType: data.owner_type,
        },
      });
      // Return the bare created resource — the public, non-secret
      // `ModelProviderCredentialInfo` projection (same as GET/list). The api
      // key is NEVER echoed back.
      const credential = await getOrgModelProviderCredential(caller, id);
      if (!credential) throw internalError();
      return c.json(credential, 201);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      logger.error("Model provider credential create failed", {
        error: getErrorMessage(err),
      });
      throw internalError();
    }
  });

  // POST /api/model-provider-credentials/test — inline test (before saving)
  router.post("/test", rateLimit(5), requireAnyPermission(VIEW_CREDENTIALS), async (c) => {
    const target = await resolveTestTarget(
      requestModelCredentialCaller(c),
      await readJsonBody(c, testInlineSchema),
    );
    try {
      const result = await testModelConfig({ ...target, modelId: "_test" });
      return c.json(result);
    } catch (err) {
      logger.error("Model provider credential inline test failed", {
        error: getErrorMessage(err),
      });
      throw internalError();
    }
  });

  // POST /api/model-provider-credentials/discover — what an endpoint serves,
  // described from its listing and the catalog, BEFORE a credential exists.
  // Writes no model state and never echoes the key — the probe itself is
  // audited, since it spends a key on an operator-supplied URL. The listing is
  // followed across its pages, and `truncated` says when a cap cut the read
  // short rather than letting a partial list pass for a whole one.
  router.post(
    "/discover",
    rateLimit(6),
    requirePermission("model-provider-credentials", "write"),
    async (c) => {
      const caller = requestModelCredentialCaller(c);
      const body = await readJsonBody(c, discoverSchema);
      const target = await resolveDiscoverTarget(caller, body);
      const listing = await listServedModels(target);
      // The probe spends a key on an operator-supplied URL, so it leaves the
      // same trail the create/update/delete routes do — the endpoint reached
      // and what came back, never the key.
      await recordAuditFromContext(c, {
        action: "model_provider_credential.discovered",
        resourceType: "model_provider_credential",
        resourceId: body.credentialId ?? null,
        after: {
          providerId: target.providerId,
          baseUrl: target.baseUrl,
          outcome: listing.ok ? "ok" : listing.error.toLowerCase(),
          modelCount: listing.ok ? listing.models.length : 0,
          truncated: listing.ok && listing.truncated,
        },
      });
      if (!listing.ok) {
        return c.json({
          outcome: listing.error.toLowerCase(),
          models: [],
          truncated: false,
          message: listing.message,
        });
      }
      return c.json({
        outcome: "ok",
        truncated: listing.truncated,
        models: listing.models.map(({ id, hints }) => {
          const described = describeServedModel(target.providerId, id, hints);
          return {
            id,
            label: described.label,
            context_window: described.contextWindow,
            max_tokens: described.maxTokens,
            input: described.input,
            reasoning: described.reasoning,
            source: described.source,
            endpoint_capabilities: {
              context_window: described.endpointCapabilities.contextWindow,
              max_tokens: described.endpointCapabilities.maxTokens,
              input: described.endpointCapabilities.input,
              reasoning: described.endpointCapabilities.reasoning,
            },
          };
        }),
        message: null,
      });
    },
  );

  // POST /api/model-provider-credentials/:id/test
  router.post("/:id/test", rateLimit(5), requireAnyPermission(VIEW_CREDENTIALS), async (c) => {
    const caller = requestModelCredentialCaller(c);
    const id = c.req.param("id")!;
    try {
      // A built-in key spends the platform's money: only an org reader may probe it.
      const visible = isSystemModelProviderCredential(id)
        ? caller.readsOrg
        : await mayProbeCredential(caller, id);
      if (!visible) throw notFound("Model provider credential not found");
      const creds = await loadInferenceCredentials(caller.orgId, id);
      if (!creds) {
        throw notFound("Model provider credential not found");
      }
      // OAuth providers reject the dummy `_test` model id: probe a featured one.
      const modelId = getModelProvider(creds.providerId)?.featuredModels[0] ?? "_test";
      const result = await testModelConfig({ ...creds, modelId });
      return c.json(result);
    } catch (err) {
      // Don't swallow our own structured errors — `notFound()` thrown
      // above must reach the global error handler as 404, not get
      // remapped to 500.
      if (err instanceof ApiError) throw err;
      logger.error("Model provider credential test failed", {
        id,
        error: getErrorMessage(err),
      });
      throw internalError();
    }
  });

  // PATCH /api/model-provider-credentials/:id
  router.patch("/:id", requireAnyPermission(MANAGE_CREDENTIALS), async (c) => {
    const caller = requestModelCredentialCaller(c);
    const id = c.req.param("id")!;
    if (isSystemModelProviderCredential(id)) {
      throw systemEntityForbidden("model provider credential", id);
    }
    const data = await readJsonBody(c, updateSchema);
    try {
      await updateModelProviderCredential(caller, id, {
        label: data.label,
        apiKey: data.api_key,
      });
      await recordAuditFromContext(c, {
        action: "model_provider_credential.updated",
        resourceType: "model_provider_credential",
        resourceId: id,
        after: {
          ...(data.label !== undefined ? { label: data.label } : {}),
          ...(data.api_key !== undefined ? { rotated: true } : {}),
        },
      });
      // Return the bare updated resource (non-secret
      // `ModelProviderCredentialInfo` projection, same as GET/list). The api
      // key is NEVER echoed back.
      const credential = await getOrgModelProviderCredential(caller, id);
      if (!credential) throw notFound("Model provider credential not found");
      return c.json(credential);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      logger.error("Model provider credential update failed", {
        id,
        error: getErrorMessage(err),
      });
      throw internalError();
    }
  });

  // DELETE /api/model-provider-credentials/:id
  router.delete("/:id", requireAnyPermission(REMOVE_CREDENTIALS), async (c) => {
    const caller = requestModelCredentialCaller(c);
    const id = c.req.param("id")!;
    if (isSystemModelProviderCredential(id)) {
      throw systemEntityForbidden("model provider credential", id, "delete");
    }
    try {
      const deleted = await deleteModelProviderCredential(caller, id);
      await recordAuditFromContext(c, {
        action: "model_provider_credential.deleted",
        resourceType: "model_provider_credential",
        resourceId: id,
        before: {
          ownerType: deleted.ownerUserId === null ? "org" : "user",
          ownerId: deleted.ownerUserId,
          providerId: deleted.providerId,
          label: deleted.label,
          ...(deleted.ownerUserId !== null && deleted.ownerUserId !== caller.userId
            ? { breakGlass: true }
            : {}),
        },
      });
      return c.body(null, 204);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      logger.error("Model provider credential delete failed", {
        id,
        error: getErrorMessage(err),
      });
      throw internalError();
    }
  });

  return router;
}
