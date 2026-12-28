// SPDX-License-Identifier: Apache-2.0

import { Hono, type Context } from "hono";
import { z } from "zod";
import { MODEL_CONFIG_PROVIDED_BY } from "@appstrate/db/schema";
import { toPgSafe } from "@appstrate/db/pg-safe";
import type { AppEnv } from "../types/index.ts";
import { listResponse } from "@appstrate/core/list-query";
import { readJsonBody } from "@appstrate/core/request-body";
import { requirePermission } from "../middleware/require-permission.ts";
import { endpointUrlSchema } from "../lib/endpoint-url.ts";
import { internalError, notFound } from "../lib/errors.ts";
import { recordAuditFromContext } from "../services/audit.ts";
import { requestPayerUserId } from "../services/model-providers/credential-chain.ts";
import {
  credentialDeletedAudit,
  requestModelCredentialCaller,
} from "../services/model-providers/credentials.ts";
import {
  createModelConfig,
  deleteModelConfig,
  getModelConfigInfo,
  listModelConfigs,
  updateModelConfig,
} from "../services/model-configs.ts";

const modelConfigProvidedBySchema = z.enum(MODEL_CONFIG_PROVIDED_BY);

export const createModelConfigSchema = z
  .object({
    providerId: z.string().min(1, "providerId is required"),
    label: z.string().overwrite(toPgSafe).trim().min(1).max(120).optional(),
    /** Required for a gateway provider (its endpoint), refused for any other. */
    base_url: endpointUrlSchema.optional(),
    /** Which side's connections serve it (default `organization`). */
    provided_by: modelConfigProvidedBySchema.optional(),
  })
  .strict();

export const updateModelConfigSchema = z
  .object({
    label: z.string().overwrite(toPgSafe).trim().min(1).max(120).optional(),
    /** A gateway's endpoint; refused for any other provider. Cannot move while the configuration has connections. */
    base_url: endpointUrlSchema.optional(),
    /** Cannot change while the configuration has connections of the side it leaves. */
    provided_by: modelConfigProvidedBySchema.optional(),
  })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: "Set at least one of label, base_url, provided_by",
  });

/** The configuration as the caller reads it; `undefined` once gone (deleted meanwhile). */
function configResponse(c: Context<AppEnv>, id: string) {
  return getModelConfigInfo(c.get("orgId"), id, requestModelCredentialCaller(c));
}

export function createModelConfigsRouter() {
  const router = new Hono<AppEnv>();

  // GET /api/model-configs — every configuration of the organization
  router.get("/", requirePermission("models", "read"), async (c) => {
    const configs = await listModelConfigs(c.get("orgId"), requestModelCredentialCaller(c));
    return c.json(listResponse(configs));
  });

  // POST /api/model-configs — create a configuration
  router.post("/", requirePermission("models", "write"), async (c) => {
    const data = await readJsonBody(c, createModelConfigSchema);
    const id = await createModelConfig(c.get("orgId"), c.get("user").id, {
      providerId: data.providerId,
      label: data.label,
      baseUrl: data.base_url,
      providedBy: data.provided_by,
    });
    // Just inserted: a missing row is a server-side inconsistency.
    const config = await configResponse(c, id);
    if (!config) throw internalError();
    await recordAuditFromContext(c, {
      action: "model_config.created",
      resourceType: "model_config",
      resourceId: id,
      after: {
        providerId: config.providerId,
        label: config.label,
        baseUrl: config.base_url,
        providedBy: config.provided_by,
      },
    });
    return c.json(config, 201);
  });

  // PATCH /api/model-configs/:id — rename, move a gateway's endpoint, change who provides it
  router.patch("/:id", requirePermission("models", "write"), async (c) => {
    const id = c.req.param("id")!;
    const data = await readJsonBody(c, updateModelConfigSchema);
    await updateModelConfig(c.get("orgId"), id, {
      label: data.label,
      baseUrl: data.base_url,
      providedBy: data.provided_by,
    });
    await recordAuditFromContext(c, {
      action: "model_config.updated",
      resourceType: "model_config",
      resourceId: id,
      after: {
        ...(data.label !== undefined ? { label: data.label } : {}),
        ...(data.base_url !== undefined ? { baseUrl: data.base_url } : {}),
        ...(data.provided_by !== undefined ? { providedBy: data.provided_by } : {}),
      },
    });
    // A concurrent delete may have removed it since the update.
    const config = await configResponse(c, id);
    if (!config) throw notFound("Model configuration not found");
    return c.json(config);
  });

  // DELETE /api/model-configs/:id — delete it with its connections and models. It removes
  // connections and models, so it takes both delete permissions and audits each removal.
  router.delete(
    "/:id",
    requirePermission("models", "delete"),
    requirePermission("model-provider-credentials", "delete"),
    async (c) => {
      const id = c.req.param("id")!;
      const orgId = c.get("orgId");
      const removed = await deleteModelConfig(orgId, id);
      const payerUserId = requestPayerUserId(c);
      for (const connection of removed.connections) {
        await recordAuditFromContext(
          c,
          credentialDeletedAudit({ ...connection, configId: id }, payerUserId),
        );
      }
      for (const model of removed.models) {
        await recordAuditFromContext(c, {
          action: "model.deleted",
          resourceType: "model",
          resourceId: model.id,
          before: { modelId: model.modelId, label: model.label, configId: id },
        });
      }
      await recordAuditFromContext(c, {
        action: "model_config.deleted",
        resourceType: "model_config",
        resourceId: id,
        before: { providerId: removed.config.providerId, label: removed.config.label },
      });
      return c.body(null, 204);
    },
  );

  return router;
}
