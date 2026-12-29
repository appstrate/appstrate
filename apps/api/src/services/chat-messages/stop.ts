// SPDX-License-Identifier: Apache-2.0

/** Stopping the message a conversation is answering: what it wrote stays, and what it launched goes on. */

import { and, eq, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { withAssistant } from "@appstrate/db/conversation-spaces";
import { chatSessions, runs } from "@appstrate/db/schema";
import { getErrorMessage } from "@appstrate/core/errors";
import { activeRunStatusValues } from "@appstrate/core/run-status";
import { logger } from "../../lib/logger.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import { synthesiseFinalize } from "../run-event-ingestion.ts";
import { abortRun } from "../run-tracker.ts";
import { waitForRunTerminal } from "../run-wait.ts";
import type { ConversationRef } from "./conversation.ts";

/** What a loop has to store its last words and close its run, on whichever instance it goes on. */
const STOP_GRACE_MS = 10_000;

/** Stop the message in progress, if one is. Resolves once the stop is asked for. */
export async function stopConversation({ orgId, sessionId }: ConversationRef): Promise<void> {
  const [head] = await db
    .select({ id: runs.id, spaceId: runs.spaceId })
    .from(chatSessions)
    .innerJoin(runs, eq(runs.id, chatSessions.headRunId))
    .where(
      and(
        eq(chatSessions.id, sessionId),
        eq(chatSessions.orgId, orgId),
        withAssistant,
        eq(runs.messageSessionId, sessionId),
        inArray(runs.status, [...activeRunStatusValues]),
      ),
    );
  if (!head) return;
  abortRun(head.id);
  void closeStopped(head.id, { orgId, spaceId: head.spaceId }).catch((err: unknown) => {
    // Nothing beats for it any more: the watchdog closes it.
    logger.error("a stopped chat message was not closed", {
      runId: head.id,
      err: getErrorMessage(err),
    });
  });
}

/** The stopped loop closes its own run; one that hangs, or no longer lives, is closed here. */
async function closeStopped(runId: string, scope: SpaceScope) {
  await waitForRunTerminal({ runId, scope, timeoutMs: STOP_GRACE_MS });
  await synthesiseFinalize(runId, {
    status: "cancelled",
    error: { message: "Stopped by the user" },
  });
}
