// SPDX-License-Identifier: Apache-2.0

/**
 * Replying to a run of one's assistant: a conversation whose head is that run, so that its first
 * message continues it. For the person it was launched for alone, from the dashboard.
 */

import type { Context } from "hono";
import { and, eq, sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import { runs, spaces } from "@appstrate/db/schema";
import type { ReplyOrigin } from "@appstrate/core/module";
import type { RunStatus } from "@appstrate/core/run-status";
import { readableSpaceIds } from "@appstrate/shared-types/chat/conversation-spaces";
import { getActor } from "../../lib/actor.ts";
import { conflict, notFound, type ApiError } from "../../lib/errors.ts";
import { getModules } from "../../lib/modules/module-loader.ts";
import { reachedSpaces } from "../../lib/reachable-spaces.ts";
import { isDashboardSession } from "../../middleware/require-dashboard-session.ts";
import type { AppEnv } from "../../types/index.ts";
import { answerRefusal, askingColumns } from "../run-answer.ts";
import { isChatMessage } from "./is-chat-message.ts";
import { pathTo } from "./path.ts";

/** What a reply to `runId` starts from, or the refusal of one. */
async function judgeReply(
  c: Context<AppEnv>,
  orgId: string,
  runId: string,
): Promise<ReplyOrigin | ApiError> {
  const unknown = notFound("Run not found");
  if (!getModules().has("chat") || !isDashboardSession(c) || c.get("viewAs")) return unknown;
  const [run] = await db
    .select({
      ...askingColumns,
      ofAssistant: runs.ofAssistant,
      ownerUserId: spaces.ownerUserId,
      // What a message reads of it: a run always opens on its task.
      transcript: sql<boolean>`EXISTS (SELECT 1 FROM transcript_entries e
        WHERE e.run_id = ${runs.id} AND e.kind = 'message' AND e.entry ->> 'role' = 'user')`,
    })
    .from(runs)
    .innerJoin(spaces, eq(spaces.id, runs.spaceId))
    .where(and(eq(runs.id, runId), eq(runs.orgId, orgId), eq(runs.userId, c.get("user").id)))
    .limit(1);
  if (!run?.ofAssistant || isChatMessage(run) || run.ownerUserId !== c.get("user").id) {
    return unknown;
  }
  if (!TERMINAL_RUN_STATUSES.has(run.status)) {
    return conflict("run_in_progress", "This run has not ended yet: reply to it once it has.");
  }
  if (!run.transcript) {
    return conflict(
      "run_not_continuable",
      "This run no longer has its transcript: it cannot be continued.",
    );
  }
  const [spaceIds, { spaces: reached }] = await Promise.all([
    spacesOfExchange(orgId, runId),
    reachedSpaces(c, orgId),
  ]);
  // Its author would not open the conversation.
  const readable = new Set(readableSpaceIds(reached));
  if (spaceIds.some((id) => !readable.has(id))) return unknown;
  // A run that asked is answered once: the first message would be refused (`claim.ts`).
  if (run.status === "input_required") {
    const refusal = await answerRefusal(db, orgId, run, { actor: getActor(c), runId: null });
    if (refusal) return refusal;
  }
  return { headRunId: runId, spaceIds };
}

/**
 * The spaces the exchange `runId` ends acted in, which the conversation gives back whole. Of each of
 * its runs: its own, those its calls named, and those of the runs and of the integration calls below
 * it. A run records none by itself; what it only found in a search is not known.
 */
async function spacesOfExchange(orgId: string, runId: string): Promise<string[]> {
  const rows = toRows<{ id: string }>(
    await db.execute(sql`
      WITH exchange AS ${pathTo(orgId, runId)}, tree AS (
        SELECT id, space_id FROM runs
        WHERE org_id = ${orgId} AND (id = ANY(ARRAY(SELECT id FROM exchange))
          OR root_run_id = ANY(ARRAY(SELECT id FROM exchange)))
      )
      SELECT s.id FROM spaces s WHERE s.org_id = ${orgId} AND s.id IN (
        SELECT space_id FROM tree
        UNION
        SELECT call.space_id FROM connection_calls call JOIN tree ON call.run_id = tree.id
        UNION
        SELECT jsonb_path_query(e.entry::jsonb,
          '$.parts[*] ? (@.type == "tool_call").arguments.space_id ? (@.type() == "string")') #>> '{}'
        FROM transcript_entries e JOIN tree ON e.run_id = tree.id
        WHERE e.kind = 'message' AND e.entry ->> 'role' = 'assistant'
      ) ORDER BY s.id`),
  );
  return rows.map(({ id }) => id);
}

/** Where a reply to `runId` starts; throws the refusal of one the caller may not write. */
export async function replyOrigin(
  c: Context<AppEnv>,
  orgId: string,
  runId: string,
): Promise<ReplyOrigin> {
  const judged = await judgeReply(c, orgId, runId);
  if ("headRunId" in judged) return judged;
  throw judged;
}

/** Whether the caller may reply to `run`, for the page of a run: one still going, polled, asks nothing. */
export async function canReply(
  c: Context<AppEnv>,
  run: { id: string; orgId: string; status: RunStatus },
): Promise<boolean> {
  if (!TERMINAL_RUN_STATUSES.has(run.status)) return false;
  return "headRunId" in (await judgeReply(c, run.orgId, run.id));
}
