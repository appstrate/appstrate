// SPDX-License-Identifier: Apache-2.0

import { eq } from "drizzle-orm";
import { connectionCalls } from "@appstrate/db/schema";
import {
  recordConnectionCalls,
  type ConnectionCall,
} from "../../src/services/credential-proxy/call-journal.ts";
import type { TestContext } from "./auth.ts";
import { db } from "./db.ts";

/**
 * Journal one `tools/call` of `integrationId` by `ctx`'s user in its default space, through the
 * journal's own writer. `at` moves the row back to when it would have been recorded, `tool: null`
 * makes it a plain HTTP call.
 */
export async function journalCall(
  ctx: TestContext,
  integrationId: string,
  {
    at,
    tool = "search",
    toolError = false,
    ...overrides
  }: Partial<ConnectionCall> & {
    at?: string | Date;
    tool?: string | null;
    toolError?: boolean | null;
  } = {},
): Promise<void> {
  const callId = crypto.randomUUID();
  await recordConnectionCalls([
    {
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      connectionId: null,
      integrationId,
      actor: { type: "user", id: ctx.user.id },
      apiKeyId: null,
      authMethod: "session",
      runId: null,
      chatSessionId: null,
      method: "POST",
      host: "api.example.com",
      outcome: "200",
      durationMs: 10,
      requestId: null,
      calledAt: new Date(at ?? Date.now()),
      callId,
      ...(tool === null
        ? {}
        : { mcp: { method: "tools/call", tool: { name: tool, error: toolError } } }),
      ...overrides,
    },
  ]);
  if (at) {
    await db
      .update(connectionCalls)
      .set({ createdAt: new Date(at) })
      .where(eq(connectionCalls.callId, callId));
  }
}
