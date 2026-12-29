// SPDX-License-Identifier: Apache-2.0

/**
 * The run of one message in this process: stopped, watched and finalised by what does it for every
 * hosted run (`run-tracker.ts`, `run-loop/hosted-run.ts`, `run-event-ingestion.ts`), around the
 * loop that answers (`loop.ts`).
 */

import { emptyRunResult, type TerminalRunResult } from "@appstrate/afps-runtime/runner";
import type { RunPlatformCeiling } from "@appstrate/db/schema";
import { ApiError } from "@appstrate/core/api-errors";
import { ASK_USER_TOOL_NAME } from "@appstrate/core/question";
import { getErrorMessage } from "@appstrate/core/errors";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import type { TranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";
import { injectedSkills } from "@appstrate/shared-types/chat/skills";
import { logger } from "../../lib/logger.ts";
import { openConversationBearer } from "../../lib/run-bearer.ts";
import { writtenBy } from "../run-launcher/run-history.ts";
import { hostRun, type HostedRun } from "../run-loop/hosted-run.ts";
import {
  openInProcessEventSink,
  withSinkRetry,
  type InProcessEventSink,
} from "../run-loop/in-process-sink.ts";
import type { RunToolHost } from "../run-loop/tool-sources/index.ts";
import { holdRunTreeScope, specApiAccess, specTools } from "../run-tree.ts";
import { abortLocalRun, trackRun, untrackRun } from "../run-tracker.ts";
import { RunClosedError, warningStep } from "../state/transcript.ts";
import { openTranscriptLive, type TranscriptLiveHost } from "../transcript-live.ts";
import type { MessageAuthor } from "./author.ts";
import { storeMessageEntry, tellEnds, type ConversationRef } from "./conversation.ts";
import type {
  MessageEnding,
  MessageLoopInput,
  MessageOutcome,
  MessageSink,
  runMessageLoop,
  TurnPrompt,
} from "./loop.ts";
import { platformMcpSurfaceKey } from "./mcp-surface-cache.ts";
import type { MessageTools } from "./message-tools.ts";
import type { MessageModel, PickedModel } from "./model.ts";
import type { AppstrateMcpAccess } from "../run-loop/tool-sources/appstrate-client.ts";
import { platformMcpAccess } from "./platform-connection.ts";
import type { MessageSkills } from "./prompt.ts";
import { ASK_USER_TOOL } from "../run-question.ts";
import type { Reach } from "./reach.ts";
import type { PiChatSlot } from "./seats.ts";
import { START_RUN_TOOL, type OpeningRun } from "./run-tools.ts";
import type { TurnSpaces } from "./turn-spaces.ts";

/** A message's run held by this process, and reachable by a stop until it is released. */
export interface HostedMessage extends HostedRun {
  /** Aborted by a stop, or once the run was closed elsewhere. */
  signal: AbortSignal;
  /** The run stays held past its {@link release} until `work`, which never rejects, settles. */
  holdUntil(work: Promise<void>): void;
}

export function hostMessage(runId: string): HostedMessage {
  const { signal } = trackRun(runId);
  const hosted = hostRun(runId);
  let held: Promise<void> | undefined;
  return {
    ...hosted,
    signal,
    holdUntil: (work) => void (held = work),
    release: () => {
      void hosted.quiet();
      const letGo = () => {
        untrackRun(runId);
        hosted.release();
      };
      if (held) void held.then(letGo);
      else letGo();
    },
  };
}

/** What a message acts on the platform with. */
export interface MessageRights {
  access: AppstrateMcpAccess;
  close(): void;
}

/** Opened with the message's run held: a run it launches is held to what the message is told it has. */
export function openMessageRights({
  run: { id: runId, platformCeiling: ceiling },
  conversation: { orgId, sessionId },
  author,
  reach,
  skills,
  tools,
}: Pick<
  AnswerInput,
  "run" | "conversation" | "author" | "reach" | "skills" | "tools"
>): MessageRights {
  const bearer = openConversationBearer({
    run: {
      id: runId,
      ceiling,
      asksQuestions: tools.names.has(ASK_USER_TOOL_NAME),
      message: { chatSessionId: sessionId, injectedSkills: { skills: injectedSkills(skills) } },
    },
    ceiling,
    orgId,
    spaceId: reach.origin?.id ?? null,
    user: author.user,
    conversationSpaces: reach.spaces.map((space) => space.id),
  });
  const releaseHoldings = holdRunTreeScope(runId, {
    integrationVersions: tools.integrationVersions,
    connections: tools.resolved,
    tools: specTools(tools.specs),
    apiAccess: specApiAccess(tools.specs),
    skills: new Set(),
  });
  return {
    access: platformMcpAccess(orgId, bearer.authorization),
    close() {
      bearer.close();
      releaseHoldings();
    },
  };
}

export interface AnswerInput {
  /** The loop (`runMessageLoop`); tests script another. */
  runLoop: typeof runMessageLoop;
  hosted: HostedMessage;
  slot: PiChatSlot;
  author: MessageAuthor;
  conversation: ConversationRef;
  /** The message's run, as its tools act for it. */
  run: RunToolHost & { platformCeiling: RunPlatformCeiling };
  rights: MessageRights;
  /** The run that was given the person's reply on a card. */
  opening?: OpeningRun | undefined;
  tools: MessageTools;
  picked: PickedModel;
  model: MessageModel;
  /** The settings the person chose with the model: what its inline runs take too. */
  inlineRunModel?: { modelId: string; generation?: ModelGenerationSettings };
  history: readonly TranscriptEntry[];
  /** What served the turns of the history. */
  turns: Parameters<typeof writtenBy>[1];
  prompt: TurnPrompt;
  /** The runs whose end the prompt tells. */
  toldRunIds: readonly string[];
  system: string;
  skills: MessageSkills;
  skillDrafts: boolean;
  reach: Reach;
  turnSpaces: TurnSpaces;
  readAttachment: MessageLoopInput["readAttachment"];
  requestId?: string;
}

/** Answer the message; everything it held is released once this settles. Never rejects. */
export async function answerMessage(input: AnswerInput): Promise<MessageOutcome | undefined> {
  const { hosted, slot, author, conversation, run, rights, tools, picked, model, reach } = input;
  const { access } = rights;
  const { id: runId } = run;
  const { orgId, sessionId } = conversation;
  let live: TranscriptLiveHost | undefined;
  try {
    live = await openTranscriptLive({ chatSessionId: sessionId }, runId);
    const sink = messageSink(input, live);
    if (picked.passedOver && lastModel(input.history) !== picked.model.id) {
      await sink.append(
        warningStep(
          "model_fallback",
          `${picked.passedOver} can no longer answer you: ${picked.model.label ?? picked.model.id} does.`,
        ),
      );
    }
    return await input.runLoop({
      model: model.served,
      modelBinding: model.binding,
      presetId: picked.model.id,
      modelLabel: picked.model.label ?? picked.model.modelId,
      ...(model.columns.modelConnectionLabel
        ? { connectionLabel: model.columns.modelConnectionLabel }
        : {}),
      orgId,
      userId: author.user.id,
      chatSessionId: sessionId,
      runId,
      ...(input.requestId ? { requestId: input.requestId } : {}),
      history: input.history,
      byRunningModel: writtenBy(model.served, input.turns),
      prompt: input.prompt,
      sink,
      readAttachment: input.readAttachment,
      system: input.system,
      shownSkills: new Set(input.skills.injected.map(({ packageId }) => packageId)),
      readsSkills: reach.capabilities.readsSkills,
      generation: model.generation,
      ...(tools.names.has(ASK_USER_TOOL_NAME) ? { question: ASK_USER_TOOL } : {}),
      tools: {
        ...access,
        host: run,
        specs: tools.specs,
        requiredIntegrationIds: tools.requiredIntegrationIds,
        servedWithoutConnection: tools.servedWithoutConnection,
        sandboxWorkspace: tools.sandboxWorkspace,
        onSandbox: hosted.holdUntil,
        launchesRuns: tools.names.has(START_RUN_TOOL),
        opening: input.opening,
        organization: input.turnSpaces,
        surfaceKey: platformMcpSurfaceKey(access.url, reach.permissions, reach.spaces),
        skillDrafts: input.skillDrafts,
        ...(input.inlineRunModel ? { inlineRunModel: input.inlineRunModel } : {}),
      },
      abortSignal: hosted.signal,
    });
  } catch (err) {
    // Its heartbeat stops with it: the watchdog closes a run left open here.
    logger.error("chat message teardown failed", { runId, err: getErrorMessage(err) });
    return undefined;
  } finally {
    await live?.close();
    rights.close();
    slot.release();
    hosted.release();
  }
}

/** The preset the last answer of the conversation came from. */
function lastModel(history: readonly TranscriptEntry[]): unknown {
  const end = history.findLast(
    (entry) => entry.kind === "step" && entry.type === "turn_end" && "model_id" in entry.data,
  );
  return end?.kind === "step" ? end.data.model_id : undefined;
}

const STATUS_OF: Record<MessageEnding["finishReason"], TerminalRunResult["status"]> = {
  stop: "success",
  // What was written when the time ran out is the answer.
  deadline: "success",
  cancelled: "cancelled",
  error: "failed",
};

/** Where the loop's entries go: the run's transcript, which the conversation reads. */
function messageSink(
  { hosted, conversation, run: { id: runId }, model, toldRunIds }: AnswerInput,
  live: TranscriptLiveHost,
): MessageSink {
  let opened: Promise<InProcessEventSink> | undefined;
  const events = () =>
    (opened ??= openInProcessEventSink(runId).catch((err: unknown) => {
      opened = undefined;
      throw err;
    }));
  // Ahead of its use, so that the end waits for no read; one that fails is tried again there.
  void events().catch(() => {});
  return {
    append: async (entry: TranscriptEntryBody, endedRunId?: string) => {
      try {
        return await storeMessageEntry(
          { ...conversation, runId },
          entry,
          endedRunId ? [endedRunId] : [],
        );
      } catch (err) {
        // Closed from outside: nothing the loop does is read any more.
        if (err instanceof RunClosedError) abortLocalRun(runId);
        throw err;
      }
    },
    // The proxy meters its own calls; a subscription's are the run's own row, kept up to date.
    ...(model.binding.metering.kind === "inline"
      ? {
          metric: (event) => {
            void events().then(
              (sink) => sink.emit(event),
              (err: unknown) => {
                logger.warn("chat message metric dropped", { runId, err: getErrorMessage(err) });
              },
            );
          },
        }
      : {}),
    async end({ finishReason, asked, step, error, usage, cost }) {
      // A failure of the database here must neither leave the message running, which the watchdog
      // would close as failed, nor its runs owed, which another message would tell.
      await withSinkRetry(() => tellEnds(conversation, toldRunIds)).catch((err: unknown) => {
        logger.error("runs told by a chat message are still owed", {
          runId,
          toldRunIds,
          error: getErrorMessage(err),
        });
      });
      await hosted.quiet();
      const result: TerminalRunResult = {
        ...emptyRunResult(),
        status: asked ? "input_required" : STATUS_OF[finishReason],
        ...(finishReason === "deadline" ? { cutAtDeadline: true } : {}),
        ...(error ? { error } : {}),
        ...(usage ? { usage } : {}),
        ...(cost !== undefined ? { cost } : {}),
      };
      try {
        await (await events()).finalize(result, step);
      } catch (err) {
        // Deleted with its conversation while it answered: no run is left to end.
        if (!(err instanceof ApiError && err.status === 404)) throw err;
      }
    },
    live,
  };
}
