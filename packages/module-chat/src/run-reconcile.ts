// SPDX-License-Identifier: Apache-2.0

/**
 * Reconciliation of a run that OUTLIVES the chat turn that launched it: a turn cut by its deadline
 * leaves its run working, and the run's files are attached to the run, so the conversation says
 * nothing of them.
 *
 * What it adds is a MESSAGE, not a change of ownership: `files.run_id` and
 * `files.chat_session_id` are an exclusive container pair
 * (`chk_files_single_container`), so there is no re-parenting a run's
 * deliverable into the conversation. It reads which conversation launched the
 * run from `runs.origin_chat_session_id`, which the platform writes at creation
 * from the server-side origin of the chat's in-process dispatch (never from a
 * request, so "write a message into a chat session" is not reachable from the
 * public run routes), and {@link reconcileChatRun}, on the terminal
 * `onRunStatusChange` event, posts a notice naming the run and its published
 * files when that session has no live turn.
 *
 * Liveness is `noLiveTurn` (`turn-claim.ts`): `chat_sessions.active_stream_id` is
 * null, or older than the turn deadline plus a teardown allowance, a dead
 * process's. That column is the platform's existing single source of truth for
 * "a turn is generating" (the session DTO's `generating` flag reads the twin,
 * `liveTurn`), set when a turn starts and cleared when it ends. It is also the SAFE condition
 * rather than merely the convenient one: chat persistence is single-writer, and
 * a notice inserted while a turn is mid-flight would chain onto the in-progress
 * user message and race the assistant message that turn is about to persist.
 * This module does NOT evaluate it — `persistNotice` does, inside the same
 * transaction as the insert and behind a row lock. Reading it here first and
 * writing after would be exactly the read-then-write the rule exists to
 * prevent: `setActiveStream` can start a turn in the gap between the two.
 *
 * Consequences, accepted deliberately:
 *  - a run still being awaited by its own live turn is skipped — that turn's
 *    `run_and_wait` receives the result and the model reports it (the turn
 *    budget guarantees the wait cannot outlive the turn), so a notice would
 *    duplicate what the user is already reading;
 *  - if a NEWER turn happens to be generating at the instant the orphan
 *    finalizes, the notice is skipped and not retried. The deliverable is still
 *    reachable (run page, files gallery). Retrying would mean a queue, a
 *    worker or a table — all three out of proportion for this.
 */

import { and, asc, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { files, runs } from "@appstrate/db/schema";
import { persistNotice, runNoticeTurnId } from "./persistence.ts";
import type { ChatPlatformDeps } from "./platform-services.ts";
import { logger } from "./logger.ts";

/**
 * Post the reconciliation notice for a terminal run, when it is owed. Returns
 * true only when a notice was actually written — every other outcome is a
 * deliberate skip:
 *
 *  - the run was not launched from a chat session;
 *  - the run published no file, so there is nothing to announce;
 *  - `persistNotice` refused: the session is gone, a turn is generating on it
 *    (see the liveness rationale above), or the notice is already in the
 *    transcript.
 */
export async function reconcileChatRun(input: {
  runId: string;
  orgId: string;
  transcript: ChatPlatformDeps["transcript"];
}): Promise<boolean> {
  const [run] = await db
    .select({
      chatSessionId: runs.originChatSessionId,
      packageId: runs.packageId,
      status: runs.status,
      spaceId: runs.spaceId,
    })
    .from(runs)
    .where(and(eq(runs.id, input.runId), eq(runs.orgId, input.orgId)))
    .limit(1);
  const chatSessionId = run?.chatSessionId;
  if (!run || !chatSessionId) return false;

  const published = await db
    .select({ id: files.id, name: files.name, size: files.size })
    .from(files)
    .where(
      and(
        eq(files.runId, input.runId),
        eq(files.orgId, input.orgId),
        eq(files.purpose, "agent_output"),
      ),
    )
    .orderBy(asc(files.createdAt));
  if (published.length === 0) return false;

  const posted = await persistNotice({
    transcript: input.transcript,
    sessionId: chatSessionId,
    orgId: input.orgId,
    turnId: runNoticeTurnId(input.runId),
    notice: {
      runId: input.runId,
      spaceId: run.spaceId,
      packageId: run.packageId,
      status: run.status,
      files: published,
    },
  });
  if (posted) {
    logger.info("chat: announced an orphaned run's files in its session", {
      runId: input.runId,
      chatSessionId,
      files: published.length,
    });
  }
  return posted;
}
