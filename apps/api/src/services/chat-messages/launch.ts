// SPDX-License-Identifier: Apache-2.0

/**
 * One message of a conversation, from what is known of its author to the run that answers it: a
 * person's (`send.ts`), or the platform's own on the runs that ended (`wake.ts`).
 *
 * 1. What it is made of is read, in parallel where it can be: the conversation and its entries, the
 *    assistant and its memory, the models, then the spaces' details and the skills.
 * 2. A seat is taken, then the conversation's turn ({@link claimMessage}): from there on the message
 *    has a run, and every other message is refused.
 * 3. Only then is anything of it written: its attachments, the spaces it touches, its first entry. A
 *    refusal there takes the run back, and the conversation is what it was.
 * 4. It is answered in this process (`answer.ts`).
 */

import { db } from "@appstrate/db/client";
import { notifySessionUpdate } from "@appstrate/db/conversation-signal";
import { prefixedId } from "@appstrate/db/ids";
import { ensurePersonalSpace } from "@appstrate/db/provision-org";
import type { RunMessageChoices, RunPlatformCeiling } from "@appstrate/db/schema";
import { ALL_SPACES, chatConversationPath } from "@appstrate/core/dashboard-addresses";
import { parseManifestSkills } from "@appstrate/core/dependencies";
import { getErrorMessage } from "@appstrate/core/errors";
import type { UsageRejection } from "@appstrate/core/module";
import {
  fitTranscriptEntry,
  platformPartOf,
  REPROMPT_PLATFORM_KEY,
  type PlatformPart,
  type TranscriptEntry,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import { getEnv } from "@appstrate/env";
import type { UploadResolution } from "@appstrate/shared-types/chat/attachments";
import { citedSkills } from "@appstrate/shared-types/chat/message-text";
import { conflict, forbidden, invalidRequest } from "../../lib/errors.ts";
import { logger } from "../../lib/logger.ts";
import { extractRunAgentDenorm } from "../../lib/package-helpers.ts";
import type { RunBearer } from "../../lib/run-bearer.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import { ensureAssistant, findAssistant, type Assistant } from "../assistant/assistant.ts";
import { describeProposalAnswers } from "../assistant/proposals.ts";
import { readAssistantState, type AssistantState } from "../assistant/settings.ts";
import { readChatAttachment, resolveChatAttachment } from "../files.ts";
import { listOrgModels } from "../org-models.ts";
import { listPinnedSlots, scopeFromActor } from "../state/package-persistence.ts";
import { resolveAgentLaunch } from "./agent-launch.ts";
import { answerMessage, hostMessage, type AnswerInput } from "./answer.ts";
import type { MessageAuthor } from "./author.ts";
import { claimMessage, releaseMessage, type ClaimOutcome } from "./claim.ts";
import {
  readConversation,
  storeOpening,
  type Conversation,
  type ConversationRef,
} from "./conversation.ts";
import { runMessageLoop, type MessageOutcome, type TurnPrompt } from "./loop.ts";
import {
  bindMessageModel,
  pickMessageModel,
  type MessageModel,
  type ModelChoice,
} from "./model.ts";
import { connectPlatformMcp, platformMcpAccess, type OpenCaller } from "./platform-connection.ts";
import { platformPart, platformSections, sectionsTold, systemPrompt } from "./prompt.ts";
import { openAuthorBearer, reachOf, turnSpacesOf } from "./reach.ts";
import { acquirePiChatSlot, chatCapacityError } from "./seats.ts";
import { readSurroundings } from "./surroundings.ts";
import { userEntryOf, type SubmittedMessage, type UserEntryBody } from "./user-entry.ts";

/** The entry a message opens on, without what the platform says before it. */
type OpeningEntry = UserEntryBody | Extract<TranscriptEntryBody, { kind: "step" }>;

interface Opening {
  entry: OpeningEntry;
  uploads: UploadResolution[];
  /** The runs whose end it tells. */
  toldRunIds: string[];
}

export interface MessageRequest {
  author: MessageAuthor;
  chatSessionId: string;
  conversation: Promise<Conversation>;
  /** What it is sent with, kept for the messages the platform opens after it. */
  choices: Omit<RunMessageChoices, "pins">;
  /** The model the request names, if any. */
  model: ModelChoice;
  requestId?: string;
  /**
   * What opens it: the person's message, or the platform's own entry, written once the turn is held
   * with a credential of the author's.
   */
  opening: SubmittedMessage | ((authorization: string) => Promise<Omit<Opening, "uploads">>);
  /** The loop that answers (`runMessageLoop`); tests script another. */
  runLoop?: AnswerInput["runLoop"];
}

export interface StartedMessage {
  runId: string;
  prompt: TurnPrompt;
  uploads: UploadResolution[];
  /** The conversation had no title before it. */
  first: boolean;
  /** Aborted once somebody stopped it. */
  signal: AbortSignal;
  /** What the conversation's title is written with. */
  titleModel: Pick<MessageModel, "titleBinding" | "subscriptionCredentialId"> & {
    presetId: string;
  };
  /** Settles once it is answered and its seat released; never rejects. */
  ended: Promise<MessageOutcome | undefined>;
}

export type MessageLaunch = { rejection: UsageRejection } | { started: StartedMessage };

/** Start one message. A refusal throws, but the usage gate's, which is answered as it is. */
export async function launchMessage(request: MessageRequest): Promise<MessageLaunch> {
  // Opened as the author for what is read before the message acts, and closed with this call.
  const bearers: RunBearer[] = [];
  try {
    return await prepareAndStart(request, (bearer) => {
      bearers.push(bearer);
      return bearer.authorization;
    });
  } finally {
    for (const bearer of bearers) bearer.close();
  }
}

async function prepareAndStart(
  request: MessageRequest,
  held: (bearer: RunBearer) => string,
): Promise<MessageLaunch> {
  // Read first: an answer to a proposal given from here on is the next message's to tell.
  const now = new Date();
  const { author, chatSessionId, choices, opening } = request;
  const { user } = author;
  const orgId = author.org.id;
  const runId = prefixedId("run");
  const conversationRef: ConversationRef = { orgId, sessionId: chatSessionId };
  const message = typeof opening === "function" ? undefined : opening;

  const [conversation, { entries: before }, answerer, models] = await Promise.all([
    request.conversation,
    readConversation(conversationRef),
    loadAnswerer(author),
    listOrgModels(orgId, user.id),
  ]);
  const readAt = Date.now();
  const { assistant, state, scope } = answerer;
  const reach = reachOf(author, conversation);
  const picked = pickOrLog(orgId, models, {
    request: request.model,
    conversation,
    assistant: state ?? {},
  });
  const authorizationOver = (spaces: readonly { id: string }[]) =>
    held(openAuthorBearer(author, reach, spaces));
  const openCaller =
    (spaces: readonly { id: string }[]): OpenCaller =>
    (signal) =>
      connectPlatformMcp(platformMcpAccess(orgId, authorizationOver(spaces)), signal);

  const [bound, surroundings, launch, proposals] = await Promise.all([
    bindMessageModel(picked, { orgId, userId: user.id, chatSessionId, runId }),
    readSurroundings({
      conversation,
      reach,
      own: state ? ownSkills(state) : [],
      cited: citedSkills([...typedTexts(before), ...sentTexts(message)]),
      allSpaces: choices.contextAllSpaces === true,
      openCaller,
    }),
    // Before the claim: a launch the server refuses leaves the conversation as it was.
    resolveAgentLaunch(message?.parts ?? [], openCaller(reach.spaces)),
    state
      ? describeProposalAnswers({ orgId, userId: user.id }, chatSessionId, lastToldAt(before))
      : null,
  ]);
  if ("rejection" in bound) {
    logger.info("chat message refused by admission gate", {
      code: bound.rejection.code,
      status: bound.rejection.status ?? 403,
      orgId,
      model: picked.model.id,
    });
    return bound;
  }
  const { model } = bound;
  const preparedAt = Date.now();

  const slot = acquirePiChatSlot({ woken: message === undefined });
  if (!slot) throw chatCapacityError();
  // Before the claim makes it the conversation's: a stop finds it from its first instant.
  const hosted = hostMessage(runId);
  const release = () => {
    hosted.release();
    slot.release();
  };
  const ceiling: RunPlatformCeiling = {
    permissions: reach.permissions,
    spaceIds: conversation.restricted ? reach.spaces.map((space) => space.id) : null,
    chatSessionId,
    ...(author.viewAs !== undefined ? { viewAs: author.viewAs } : {}),
  };
  const agent =
    assistant &&
    extractRunAgentDenorm({ id: assistant.packageId, manifest: state?.manifest ?? {} });
  const claimed = await claimMessage({
    runId,
    scope,
    userId: user.id,
    chatSessionId,
    read: conversation,
    packageId: assistant?.packageId ?? null,
    agentScope: agent?.scope ?? null,
    agentName: agent?.name ?? null,
    model: model.columns,
    ceiling,
    choices: { ...choices, pins: surroundings.skills.pins },
  })
    .then(turnTaken)
    .catch((err: unknown) => {
      release();
      throw err;
    });

  const claimedAt = Date.now();
  const turnSpaces = turnSpacesOf(
    { ...conversationRef, userId: user.id, originSpaceId: conversation.spaceId },
    reach,
  );
  const attachments = {
    orgId,
    userId: user.id,
    chatSessionId,
    spaces: reach.spaces.map(({ id, permissions }) => ({ id, permissions: new Set(permissions) })),
    personalSpaceId: reach.personalSpaceId,
    beforeResolve: turnSpaces.touch,
  };
  try {
    hosted.beat();
    const lastRead = before.at(-1);
    const [{ entries: tail }, opened] = await Promise.all([
      // What a message that was still ending stored since. The turn is held: the next writer is
      // this message's own first entry.
      readConversation(conversationRef, lastRead && Number(lastRead.id)),
      typeof opening === "function"
        ? opening(authorizationOver(reach.spaces)).then((entry) => ({ ...entry, uploads: [] }))
        : personOpening(opening, launch, (uri) => resolveChatAttachment({ ...attachments, uri })),
    ]);
    const history = [...before, ...tail];
    const sections = platformSections({
      author,
      conversation: { id: chatSessionId, url: pageOf(orgId, reach.origin?.id, chatSessionId) },
      ...(reach.origin ? { origin: reach.origin } : {}),
      restricted: conversation.restricted,
      spaces: reach.spaces,
      permissions: reach.permissions,
      locale: choices.locale ?? "fr",
      details: surroundings.details,
      contextWindow: model.binding.model.contextWindow,
      catalogue: surroundings.catalogue,
      skills: surroundings.skills,
      notes: answerer.notes,
    });
    const events = new Map(proposals ? [["proposals", proposals]] : []);
    const entry = withPlatformPart(
      opened.entry,
      platformPart({ now, timeZone: choices.timeZone }, sections, events, sectionsTold(history)),
    );
    const position = await storeOpening({ ...conversationRef, runId }, entry, picked.choose);
    // What `scripts/bench/chat` reads the time before the model from.
    logger.info("chat preamble", {
      chatSessionId,
      runId,
      providerId: picked.model.providerId,
      credentialMode: model.subscriptionCredentialId ? "oauth2" : "api-key",
      phaseAMs: readAt - now.getTime(),
      phaseBMs: preparedAt - readAt,
      claimTurnMs: claimedAt - preparedAt,
      preambleMs: Date.now() - now.getTime(),
    });
    const prompt: TurnPrompt = { ...entry, id: String(position), turn_id: runId };
    const { generation } = picked;
    const ended = answerMessage({
      runLoop: request.runLoop ?? runMessageLoop,
      hosted,
      slot,
      author,
      conversation: conversationRef,
      runId,
      // A role preview brings nothing of the person's own.
      ...(assistant && state
        ? {
            assistant: {
              memory: state.memoryEnabled,
              run: {
                id: runId,
                ...scope,
                packageId: assistant.packageId,
                userId: user.id,
                endUserId: null,
                ofAssistant: true,
                messageSessionId: chatSessionId,
              },
            },
          }
        : {}),
      ceiling,
      picked,
      model,
      ...(choices.inlineRunsUseChatModel === true
        ? { inlineRunModel: { modelId: picked.model.id, generation } }
        : {}),
      history,
      prompt,
      toldRunIds: opened.toldRunIds,
      system: systemPrompt({
        capabilities: reach.capabilities,
        memory: state ? state.memoryEnabled : null,
        instructions: state?.instructions ?? "",
        skills: surroundings.skills,
      }),
      skills: surroundings.skills,
      skillDrafts: surroundings.drafts,
      reach,
      turnSpaces,
      readAttachment: (uri, options) => readChatAttachment({ ...attachments, uri, ...options }),
      ...(request.requestId ? { requestId: request.requestId } : {}),
    });
    return {
      started: {
        runId,
        prompt,
        uploads: opened.uploads,
        first: message !== undefined && !conversation.titled,
        signal: hosted.signal,
        titleModel: {
          titleBinding: model.titleBinding,
          subscriptionCredentialId: model.subscriptionCredentialId,
          presetId: picked.model.id,
        },
        ended,
      },
    };
  } catch (err) {
    await releaseMessage({ runId, scope, chatSessionId }, claimed).catch((error: unknown) => {
      // The watchdog closes it: nothing beats for it any more.
      logger.error("a refused message could not be taken back", {
        runId,
        chatSessionId,
        error: getErrorMessage(error),
      });
    });
    release();
    notifySessionUpdate(chatSessionId, orgId, user.id);
    throw err;
  }
}

/** `pickMessageModel`, a refusal said to whoever operates the instance: nothing else records it. */
function pickOrLog(
  orgId: string,
  ...choice: Parameters<typeof pickMessageModel>
): ReturnType<typeof pickMessageModel> {
  try {
    return pickMessageModel(...choice);
  } catch (error) {
    logger.info("chat message refused: no usable model", {
      orgId,
      requested: choice[1].request.modelId ?? null,
      reason: getErrorMessage(error),
    });
    throw error;
  }
}

/** The head the taken turn follows; a turn that could not be taken is a conflict. */
function turnTaken(outcome: ClaimOutcome): string | null {
  if (outcome.claimed) return outcome.previousRunId;
  throw outcome.reason === "moved"
    ? conflict(
        "chat_turn_scope_changed",
        "The conversation's limit changed while this turn was starting. Send the message again.",
      )
    : conflict(
        "chat_turn_in_flight",
        "A turn is already running in this conversation. Send the message again once it ends.",
      );
}

/** Whose assistant answers, and what it brings: under a role preview, nothing of the person's own. */
interface Answerer {
  /** The person's own space, where the message's run is kept. */
  scope: SpaceScope;
  assistant: Assistant | null;
  state: AssistantState | null;
  /** Its notes always in view; none while its memory is off. */
  notes: { key: string; content: unknown }[];
}

async function loadAnswerer({ user, org, viewAs }: MessageAuthor): Promise<Answerer> {
  const left = () => forbidden("You are no longer a member of this organization.");
  if (viewAs !== undefined) {
    const assistant = await findAssistant(org.id, user.id);
    if (assistant) return { scope: assistant.scope, assistant, state: null, notes: [] };
    const space = await db.transaction((tx) => ensurePersonalSpace(tx, org.id, user.id));
    if (!space) throw left();
    return { scope: { orgId: org.id, spaceId: space.id }, assistant, state: null, notes: [] };
  }
  const assistant = await ensureAssistant(org.id, user.id);
  if (!assistant) throw left();
  const { packageId, scope } = assistant;
  const [state, slots] = await Promise.all([
    readAssistantState(assistant),
    listPinnedSlots(packageId, scope.spaceId, scopeFromActor({ type: "user", id: user.id })),
  ]);
  const notes = state.memoryEnabled
    ? slots.flatMap(({ key, content }) => (key ? [{ key, content }] : []))
    : [];
  return { scope, assistant, state, notes };
}

/** The skills the assistant shows whole on every message; one marked on demand is chosen. */
const ownSkills = ({ manifest }: AssistantState): string[] =>
  parseManifestSkills(manifest).flatMap(({ id, on_demand }) => (on_demand ? [] : [id]));

async function personOpening(
  message: SubmittedMessage,
  launch: Parameters<typeof userEntryOf>[1],
  resolve: Parameters<typeof userEntryOf>[2],
): Promise<Opening> {
  const { entry, uploads } = await userEntryOf(message, launch, resolve);
  if (entry.parts.length === 0) {
    throw invalidRequest("The message carries nothing to send.", "message");
  }
  return { entry, uploads, toldRunIds: [] };
}

/** `entry` with what the platform says before it, as the store keeps it: what the model reads. */
function withPlatformPart(entry: OpeningEntry, platform: PlatformPart): OpeningEntry {
  const told: OpeningEntry =
    entry.kind === "message"
      ? { ...entry, parts: [platform, ...entry.parts] }
      : { ...entry, data: { ...entry.data, [REPROMPT_PLATFORM_KEY]: platform } };
  return fitTranscriptEntry(told).entry as OpeningEntry;
}

const typedTexts = (entries: readonly TranscriptEntry[]): string[] =>
  entries.flatMap((entry) =>
    entry.kind === "message" && entry.role === "user"
      ? entry.parts.flatMap((part) => (part.type === "text" ? [part.content] : []))
      : [],
  );

const sentTexts = (message: SubmittedMessage | undefined): string[] =>
  (message?.parts ?? []).flatMap((part) =>
    part.type === "text" && typeof part.text === "string" ? [part.text] : [],
  );

/** When the last message was written; the epoch before the first one. */
function lastToldAt(entries: readonly TranscriptEntry[]): Date {
  const last = entries.findLast((entry) => platformPartOf(entry) !== undefined);
  return new Date((last && platformPartOf(last)?.now) ?? 0);
}

/**
 * The page the dashboard opens the conversation on: in its origin space while its author acts there,
 * else under every space. The org id, not the slug: a rename keeps the address working.
 */
const pageOf = (orgId: string, originSpaceId: string | undefined, chatSessionId: string): string =>
  new URL(
    chatConversationPath({ org: orgId, space: originSpaceId ?? ALL_SPACES }, chatSessionId),
    getEnv().APP_URL,
  ).href;
