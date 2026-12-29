// SPDX-License-Identifier: Apache-2.0

/**
 * The named conversations: an exchange of an agent's runs, under the name its person gives it. What
 * one holds is read from its runs (`GET /api/runs`), and those with the assistant are the chat's.
 */

import { Hono } from "hono";
import { z } from "zod";
import { readJsonBody } from "@appstrate/core/request-body";
import { toPgSafe } from "@appstrate/db/pg-safe";
import type { AppEnv } from "../types/index.ts";
import { requireRunsRead } from "../lib/run-visibility.ts";
import { getSpaceScope } from "../lib/scope.ts";
import { requireDashboardSession } from "../middleware/require-dashboard-session.ts";
import { updateNamedConversation } from "../services/named-conversations.ts";

export const updateConversationSchema = z
  .object({
    title: z.string().overwrite(toPgSafe).trim().min(1).max(200).optional(),
    /** Whether its person's chat list holds it; their next reply puts it back. */
    listed: z.boolean().optional(),
  })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    error: "title or listed is required",
  });

export function createConversationsRouter() {
  const router = new Hono<AppEnv>();

  // What a person keeps, and under which name, is theirs to say: no agent renames or hides it.
  router.patch("/:id", requireRunsRead, requireDashboardSession, async (c) => {
    const change = await readJsonBody(c, updateConversationSchema);
    await updateNamedConversation(getSpaceScope(c), c.req.param("id"), c.get("user").id, change);
    return c.body(null, 204);
  });

  return router;
}
