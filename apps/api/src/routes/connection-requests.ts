// SPDX-License-Identifier: Apache-2.0

/**
 * Connection requests: a space governor asks members to connect an integration auth with a scope
 * set, and follows the answers. A recipient reads and declines their own requests with
 * `integrations:connect`; `services/connection-requests.ts` answers 404 to anyone else.
 */

import { Hono, type Context } from "hono";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { z } from "zod";
import { listResponse, parseListPagination, parseStrictQuery } from "@appstrate/core/list-query";
import { readJsonBody } from "@appstrate/core/request-body";
import { scopedNameRegex } from "@appstrate/core/validation";
import type { AppEnv } from "../types/index.ts";
import { getSpaceScope } from "../lib/scope.ts";
import { notFound } from "../lib/errors.ts";
import { packageIdFilter, parseEmptyQuery } from "../lib/list-query.ts";
import { requirePermission } from "../middleware/require-permission.ts";
import { requireDashboardSession } from "../middleware/require-dashboard-session.ts";
import { rateLimit } from "../middleware/rate-limit.ts";
import { recordAuditFromContext } from "../services/audit.ts";
import {
  cancelConnectionRequest,
  createConnectionRequest,
  declineConnectionRequest,
  listConnectionRequestCandidates,
  listConnectionRequests,
  listReceivedConnectionRequests,
} from "../services/connection-requests.ts";

const RECIPIENTS_MAX = 50;
const MESSAGE_MAX = 500;

const packageIdSchema = z
  .string()
  .regex(scopedNameRegex, { error: "integration_package_id must be a package id (@scope/name)" });

export const connectionRequestCreateSchema = z
  .object({
    integration_package_id: packageIdSchema,
    auth_key: z.string().min(1),
    scope_set_id: z.uuid(),
    recipient_user_ids: z
      .array(z.string().min(1))
      .min(1)
      .max(RECIPIENTS_MAX)
      .refine((ids) => new Set(ids).size === ids.length, {
        message: "recipient_user_ids must not contain duplicates",
      }),
    message: z.string().overwrite(toPgSafe).trim().max(MESSAGE_MAX).optional(),
  })
  .strict();

const listQuerySchema = z
  .object({
    packageId: packageIdFilter,
    // Checked by `parseListPagination`.
    limit: z.string().optional(),
    offset: z.string().optional(),
  })
  .strict();

const receivedQuerySchema = z
  .object({ limit: z.string().optional(), offset: z.string().optional() })
  .strict();

export function createConnectionRequestsRouter() {
  const router = new Hono<AppEnv>();
  const read = requirePermission("connection-requests", "read");
  const write = requirePermission("connection-requests", "write");
  const connect = requirePermission("integrations", "connect");
  // Requests go to dashboard members; an end-user principal is nobody's recipient.
  const recipientId = (c: Context<AppEnv>) => (c.get("endUser") ? null : c.get("user").id);

  router.get("/", read, async (c) => {
    const { packageId } = parseStrictQuery(c, listQuerySchema);
    const { limit, offset } = parseListPagination(c, { defaultLimit: 50, maxLimit: 200 });
    const { data, hasMore } = await listConnectionRequests(getSpaceScope(c), {
      packageId,
      limit,
      offset,
    });
    return c.json(listResponse(data, { hasMore }));
  });

  router.get("/recipients", write, async (c) => {
    parseEmptyQuery(c);
    return c.json(listResponse(await listConnectionRequestCandidates(getSpaceScope(c).spaceId)));
  });

  router.get("/received", connect, async (c) => {
    parseStrictQuery(c, receivedQuerySchema);
    const page = parseListPagination(c, { defaultLimit: 200, maxLimit: 200 });
    const userId = recipientId(c);
    if (userId === null) return c.json(listResponse([]));
    const { data, hasMore } = await listReceivedConnectionRequests(getSpaceScope(c), userId, page);
    return c.json(listResponse(data, { hasMore }));
  });

  // Creating and cancelling are a person's act on the dashboard, as the tool-policy writes.
  router.post("/", write, requireDashboardSession, rateLimit(20), async (c) => {
    const body = await readJsonBody(c, connectionRequestCreateSchema);
    const request = await createConnectionRequest(getSpaceScope(c), c.get("user").id, {
      packageId: body.integration_package_id,
      authKey: body.auth_key,
      scopeSetId: body.scope_set_id,
      recipientUserIds: body.recipient_user_ids,
      message: body.message || null,
    });
    await recordAuditFromContext(c, {
      action: "integration.connection_request.created",
      resourceType: "connection_request",
      resourceId: request.id,
      after: {
        packageId: request.integration_package_id,
        authKey: request.auth_key,
        scopeSetId: request.scope_set.id,
        recipientUserIds: request.recipients.map((r) => r.userId),
      },
    });
    return c.json(request, 201);
  });

  router.delete("/:id", write, requireDashboardSession, async (c) => {
    const id = c.req.param("id");
    const removed = await cancelConnectionRequest(getSpaceScope(c), id);
    await recordAuditFromContext(c, {
      action: "integration.connection_request.cancelled",
      resourceType: "connection_request",
      resourceId: id,
      before: removed,
    });
    return c.body(null, 204);
  });

  router.post("/:id/decline", connect, async (c) => {
    const userId = recipientId(c);
    if (userId === null) throw notFound("Connection request not found");
    const id = c.req.param("id");
    await declineConnectionRequest(getSpaceScope(c), id, userId);
    await recordAuditFromContext(c, {
      action: "integration.connection_request.declined",
      resourceType: "connection_request",
      resourceId: id,
    });
    return c.body(null, 204);
  });

  return router;
}
