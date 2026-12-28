// SPDX-License-Identifier: Apache-2.0

/**
 * One message of a conversation, from what is known of its author to the run that answers it: a
 * person's (`send.ts`), or the platform's own (`wake.ts`). A person's goes on
 * from the conversation's head, or, as another version of one of its messages, from what that one
 * went on from: everything read of the conversation is then read up to there.
 *
 * 1. What it is made of is read, in parallel where it can be: the conversation and its entries, the
 *    assistant and its memory, the models, then the spaces' details and the skills.
 * 2. A seat is taken, then the conversation's turn ({@link claimMessage}): from there on the message
 *    has a run, and every other message is refused.
 * 3. Only then is anything of it written: its attachments, the spaces it touches, its first entry. A
 *    refusal there takes the run back, and the conversation is what it was. So does the refusal of the
 *    run that gives an agent the reply the message holds, launched last.
 * 4. It is answered in this process (`answer.ts`).
 */

import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { notifySessionUpdate } from "@appstrate/db/conversation-signal";
import { prefixedId } from "@appstrate/db/ids";
import { ensurePersonalSpace } from "@appstrate/db/provision-org";
import { runs, type RunMessageChoices, type RunPlatformCeiling } from "@appstrate/db/schema";
import { ALL_SPACES, chatConversationPath } from "@appstrate/core/dashboard-addresses";
import { parseManifestSkills } from "@appstrate/core/dependencies";
import { getErrorMessage } from "@appstrate/core/errors";
import type { ModelChoice } from "@appstrate/core/model-generation";
import type { UsageRejection } from "@appstrate/core/module";
import type { SubmittedChatMessage } from "@appstrate/core/chat-message";
import type { ChatQuestionReply } from "@appstrate/core/question";
import {
  fitTranscriptEntry,
  platformPartOf,
  REPROMPT_PLATFORM_KEY,
  type AgentAnswerPart,
  type PlatformPart,
  type TranscriptEntry,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import { getEnv } from "@appstrate/env";
import type { UploadResolution } from "@appstrate/shared-types/chat/attachments";
import { citedSkills, userEntryTitleText } from "@appstrate/shared-types/chat/message-text";
import { conflict, forbidden, invalidRequest } from "../../lib/errors.ts";
import { logger } from "../../lib/logger.ts";
import { extractRunAgentDenorm } from "../../lib/package-helpers.ts";
import type { ConnectOfferPolicy } from "../../lib/connect-offer-policy.ts";
import type { RunBearer } from "../../lib/run-bearer.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import { ensureAssistant, type Assistant } from "../assistant/assistant.ts";
import { describeProposalAnswers } from "../assistant/proposals.ts";
import { readAssistantState, type AssistantState } from "../assistant/settings.ts";
import { readChatAttachment, resolveChatAttachment } from "../files.ts";
import { listOrgModels } from "../org-models.ts";
import { exchangeWords, openingResponse, recordedOutcome, type Question } from "../run-question.ts";
import { finalizeCutRun } from "../run-loop/platform-stop.ts";
import { connectAppstrateMcp } from "../run-loop/tool-sources/appstrate-client.ts";
import { listPinnedSlots, scopeFromActor } from "../state/package-persistence.ts";
import { recordRunUnavailableTools, runAgentIdentity } from "../state/runs.ts";
import { appendTranscriptEntry, RunClosedError } from "../state/transcript.ts";
import { agentAnswerIn } from "./agent-answer.ts";
import { assertLaunches, resolveAgentLaunch } from "./agent-launch.ts";
import {
  answerMessage,
  hostMessage,
  openMessageRights,
  type AnswerInput,
  type MessageRights,
} from "./answer.ts";
import type { MessageAuthor } from "./author.ts";
import { claimMessage, releaseMessage, type ClaimOutcome } from "./claim.ts";
import {
  openedByPerson,
  readConversation,
  storeOpening,
  type Conversation,
  type ConversationRef,
} from "./conversation.ts";
import { endedRunsReport, runsClient } from "./ended-runs.ts";
import { runMessageLoop, type MessageOutcome, type TurnPrompt } from "./loop.ts";
import { resolveMessageTools } from "./message-tools.ts";
import { bindMessageModel, pickMessageModel, type MessageModel } from "./model.ts";
import { untoldEnds } from "./owed-runs.ts";
import {
  headMoved,
  onCurrentPath,
  readHead,
  readReplaced,
  turnInFlight,
  type ReplacedMessage,
} from "./path.ts";
import { platformMcpAccess, type OpenCaller } from "./platform-connection.ts";
import {
  normalizeChatLocale,
  platformPart,
  platformSections,
  sectionsTold,
  systemPrompt,
} from "./prompt.ts";
import { answeredStep, judgeAnswer, questionOfHead, type AnsweredQuestion } from "./question.ts";
import { openAuthorBearer, reachOf, turnSpacesOf } from "./reach.ts";
import { giveReply } from "./run-tools.ts";
import { acquirePiChatSlot, chatCapacityError } from "./seats.ts";
import { readSurroundings } from "./surroundings.ts";
import { userEntryOf, type UserEntryBody } from "./user-entry.ts";

/** The error of a message that failed once the agent had the reply it holds. */
const CUT_MESSAGE_ERROR = "The platform failed after the agent was given this reply.";

/** The entry a message opens on, without what the platform says before it. */
type OpeningEntry = UserEntryBody | Extract<TranscriptEntryBody, { kind: "step" }>;

interface Opening {
  entry: OpeningEntry;
  uploads: UploadResolution[];
  /** The runs whose end it tells. */
  toldRunIds: string[];
}

/** What a person sends: a message, or an answer, on the head or in place of an earlier message. */
export interface PersonOpening {
  message?: SubmittedChatMessage | undefined;
  answer?: ChatQuestionReply | undefined;
  /** The message it is another version of; it says the same again when nothing else is given. */
  replaces?: string | undefined;
  /** The last message on their screen. */
  headRunId?: string | undefined;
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
  /** The connect links of a refusal, for a sender that shows them. */
  connectOffers?: ConnectOfferPolicy | null;
  /**
   * What opens it: what the person sent, or the platform's own entry, written once the turn is held
   * with a credential of the author's, on what there was to tell at `now`.
   */
  opening:
    PersonOpening | ((authorization: string, now: Date) => Promise<Omit<Opening, "uploads">>);
  /** The loop that answers (`runMessageLoop`); tests script another. */
  runLoop?: AnswerInput["runLoop"];
}

export interface StartedMessage {
  runId: string;
  prompt: TurnPrompt;
  uploads: UploadResolution[];
  /** What the person opens a conversation that had no title on; absent, it takes none from this. */
  titleWords?: string;
  /** Aborted once somebody stopped it. */
  signal: AbortSignal;
  /** What the conversation's title is written with. */
  titleModel: Pick<MessageModel, "titleBinding"> & {
    presetId: string;
    credentialId: string | null;
  };
  /** Settles once it is answered and its seat released; never rejects. */
  ended: Promise<MessageOutcome | undefined>;
}

export type MessageLaunch =
  | { rejection: UsageRejection }
  | { started: StartedMessage }
  /** It answers a question that was answered already: no message was opened. */
  | { answered: AnsweredQuestion };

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
  const said = typeof opening === "function" ? undefined : opening;
  const { message, answer, replaces } = said ?? {};

  const reading = [
    request.conversation,
    replaces === undefined
      ? readShown(conversationRef)
      : readConversation(conversationRef, { to: previousOf(orgId, chatSessionId, replaces) }),
    replaces !== undefined && said?.headRunId !== undefined
      ? readReplaced(orgId, chatSessionId, replaces, said.headRunId)
      : Promise.resolve(undefined),
    loadAnswerer(author),
    listOrgModels(orgId, user.id),
  ] as const;
  // A first message creates the conversation and the assistant here: a refusal by one of these is
  // answered once the others have ended, so that no write goes on behind it.
  await Promise.allSettled(reading);
  const [conversation, read, replaced, answerer, models] = await Promise.all(reading);
  if (said) await refuseOffScreen(conversationRef, said, conversation, replaced);
  // Another version came on screen while the conversation's row was waited for: the message goes on
  // from that one, so that is what its model reads.
  const { entries: before } =
    "headRunId" in read && read.headRunId !== conversation.headRunId
      ? await readConversation(conversationRef, { to: sql`${conversation.headRunId}` })
      : read;
  const previousRunId = replaced ? replaced.previousRunId : conversation.headRunId;
  const question = await questionOfHead(orgId, previousRunId);
  const again = replaced && !message && !answer ? sameOpening(replaced) : undefined;
  if (again && !again.entry) {
    throw invalidRequest(
      "What the person wrote in this message was lost before it was stored: send it again.",
      "message",
    );
  }
  // A reply to an agent is judged again when it is said again.
  const replied = again?.entry && agentAnswerIn(again.entry);
  const onCard = answer ?? (replied && { runId: replied.runId, ...replied.reply });
  const judged =
    onCard &&
    (await judgeAnswer(conversationRef, user.id, onCard, {
      previousRunId,
      question,
      replaces: replaced !== undefined,
    }));
  if (judged && "answered" in judged) return judged;
  const response = question && (again?.response ?? openingResponse(question, judged?.outcome));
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
      connectAppstrateMcp(platformMcpAccess(orgId, authorizationOver(spaces)), signal);

  const holding = resolveMessageTools({
    scope,
    userId: user.id,
    chatSessionId,
    assistant: assistant && state && { packageId: assistant.packageId, state },
    permissions: new Set(
      author.reachable.find((space) => space.id === scope.spaceId)?.permissions ?? [],
    ),
    restricted: conversation.restricted,
    connectOffers: request.connectOffers,
  });
  // The run it goes on from may still be storing its first entries.
  const reads = readTurns(orgId, [
    ...before.map((entry) => entry.turn_id),
    ...(previousRunId ? [previousRunId] : []),
  ]);
  const preparing = [
    bindMessageModel(picked, { orgId, userId: user.id, chatSessionId, runId }),
    readSurroundings({
      conversation,
      reach,
      own: state ? ownSkills(state) : [],
      cited: citedSkills([
        ...typedTexts(before),
        ...sentTexts(message),
        ...(again?.entry ? typedTexts([again.entry]) : []),
      ]),
      allSpaces: choices.contextAllSpaces === true,
      openCaller,
    }),
    // Before the claim: a launch the server refuses leaves the conversation as it was.
    resolveAgentLaunch(message?.parts ?? [], openCaller(reach.spaces), holding),
    holding,
    reads,
    state
      ? reads.then((turns) =>
          describeProposalAnswers({ orgId, userId: user.id }, chatSessionId, previousRunId, {
            after: lastToldAt(before, turns),
            until: now,
          }),
        )
      : Promise.resolve(null),
  ] as const;
  // A refusal waits for the others too: they read with bearers that close behind it.
  await Promise.allSettled(preparing);
  const [bound, surroundings, launch, tools, turns, proposals] = await Promise.all(preparing);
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
  const toAgent = judged?.toAgent;
  if (toAgent) assertLaunches(tools);
  const preparedAt = Date.now();

  const slot = acquirePiChatSlot({ woken: said === undefined });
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
    state &&
    extractRunAgentDenorm({ id: assistant.packageId, manifest: state.manifest });
  const taken = await claimMessage({
    runId,
    startedAt: now,
    scope,
    userId: user.id,
    chatSessionId,
    read: conversation,
    previousRunId,
    entries: response ? [response] : [],
    packageId: assistant?.packageId ?? null,
    agentScope: agent?.scope ?? null,
    agentName: agent?.name ?? null,
    connections: {
      resolvedConnections: tools.resolved,
      resolvedIntegrationVersions: tools.integrationVersions,
      integrationsUnbound: tools.integrationsUnbound,
    },
    model: model.columns,
    ceiling,
    choices: { ...choices, pins: surroundings.skills.pins },
  })
    .then(async (outcome) => {
      if (outcome.claimed) return undefined;
      // Two answers at once: this one lost to the other, or to a message.
      if (answer && !replaced && outcome.reason !== "moved") {
        const head = await readHead(orgId, chatSessionId);
        const first = await judgeAnswer(conversationRef, user.id, answer, { previousRunId: head });
        if ("answered" in first) return first;
      }
      throw refusedClaim(outcome.reason, replaces !== undefined);
    })
    .catch((err: unknown) => {
      release();
      throw err;
    });
  if (taken) {
    release();
    return taken;
  }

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
  let rights: MessageRights | undefined;
  try {
    hosted.beat();
    const lastRead = before.at(-1);
    const [{ entries: tail }, late, opened] = await Promise.all([
      // What a message that was still ending stored since, and the response the claim stored. The
      // turn is held: the next writer is this message's own first entry.
      readConversation(conversationRef, lastRead ? { afterId: Number(lastRead.id) } : {}),
      // Asked by a message that was still ending when the conversation was read.
      question ? undefined : questionOfHead(orgId, previousRunId),
      typeof opening === "function"
        ? opening(authorizationOver(reach.spaces), now).then((entry) => ({ ...entry, uploads: [] }))
        : message
          ? messageOpening(message, launch, (uri) => resolveChatAttachment({ ...attachments, uri }))
          : { entry: again?.entry ?? answerOpening(toAgent?.part), uploads: [], toldRunIds: [] },
      recordRunUnavailableTools(orgId, runId, tools.unavailable),
    ]);
    const history = [...before, ...tail];
    if (late) {
      const body = openingResponse(late);
      const id = await appendTranscriptEntry({ orgId }, { runId, whileOpen: true }, body);
      history.push({ ...body, id: String(id), turn_id: runId });
    }
    // What a path is told is told on it alone; what ended under an open question waited for this.
    const untold =
      replaced || question || late ? await untoldEnds(conversationRef, previousRunId) : [];
    const sections = platformSections({
      author,
      conversation: { id: chatSessionId, url: pageOf(orgId, reach.origin?.id, chatSessionId) },
      ...(reach.origin ? { origin: reach.origin } : {}),
      restricted: conversation.restricted,
      spaces: reach.spaces,
      permissions: reach.permissions,
      locale: normalizeChatLocale(choices.locale),
      details: surroundings.details,
      contextWindow: model.binding.model.contextWindow,
      catalogue: surroundings.catalogue,
      skills: surroundings.skills,
      notes: answerer.notes,
      leftOut: tools.leftOut,
    });
    const events = new Map(proposals ? [["proposals", proposals]] : []);
    if (untold.length > 0) {
      const client = runsClient(orgId, authorizationOver(reach.spaces));
      events.set("ended_runs", await endedRunsReport(untold, client));
    }
    const entry = withPlatformPart(
      opened.entry,
      platformPart({ now, timeZone: choices.timeZone }, sections, events, sectionsTold(history)),
    );
    const words =
      entry.kind === "message" ? userEntryTitleText(entry.parts) : openedOnCard(question, response);
    const { generation } = picked;
    const acting = {
      author,
      conversation: conversationRef,
      run: {
        id: runId,
        ...scope,
        packageId: runAgentIdentity({
          packageId: assistant?.packageId ?? null,
          agentScope: null,
          agentName: null,
        }),
        versionRef: "draft",
        actor: { type: "user", id: user.id } as const,
        userId: user.id,
        endUserId: null,
        apiKeyId: null,
        ofAssistant: true,
        runOrigin: "platform" as const,
        resolvedConnections: tools.resolved,
        resolvedIntegrationVersions: tools.integrationVersions,
        platformCeiling: ceiling,
        messageSessionId: chatSessionId,
      },
      tools,
      reach,
      skills: surroundings.skills,
    };
    rights = openMessageRights(acting);
    const { access } = rights;
    const given =
      toAgent &&
      (await giveReply(
        access,
        turnSpaces,
        { runId, opening: entry },
        toAgent,
        !!request.connectOffers,
      ));
    const position = await storeOpening({ ...conversationRef, runId, userId: user.id }, entry, {
      words,
      model: picked.choose,
      stored: given !== undefined,
    });
    // What `scripts/bench/chat` reads the time before the model from.
    logger.info("chat preamble", {
      chatSessionId,
      runId,
      providerId: picked.model.providerId,
      credentialMode: model.binding.authMode === "oauth2" ? "oauth2" : "api-key",
      phaseAMs: readAt - now.getTime(),
      phaseBMs: preparedAt - readAt,
      claimTurnMs: claimedAt - preparedAt,
      preambleMs: Date.now() - now.getTime(),
    });
    const prompt: TurnPrompt = { ...entry, id: String(position), turn_id: runId };
    const ended = answerMessage({
      ...acting,
      runLoop: request.runLoop ?? runMessageLoop,
      hosted,
      slot,
      rights,
      opening: given,
      picked,
      model,
      ...(choices.inlineRunsUseChatModel === true
        ? { inlineRunModel: { modelId: picked.model.id, generation } }
        : {}),
      history,
      turns,
      prompt,
      toldRunIds: [...opened.toldRunIds, ...untold.map((run) => run.id)],
      system: systemPrompt({
        capabilities: reach.capabilities,
        tools: tools.names,
        memoryOff: state?.memoryEnabled === false,
        takesIntegrations: typeof tools.leftOut !== "string",
        instructions: state?.instructions ?? "",
        skills: surroundings.skills,
      }),
      skillDrafts: surroundings.drafts,
      turnSpaces,
      readAttachment: (uri, options) => readChatAttachment({ ...attachments, uri, ...options }),
      ...(request.requestId ? { requestId: request.requestId } : {}),
    });
    return {
      started: {
        runId,
        prompt,
        uploads: opened.uploads,
        ...(openedByPerson(entry) && !conversation.titled ? { titleWords: words } : {}),
        signal: hosted.signal,
        titleModel: {
          titleBinding: model.titleBinding,
          credentialId: model.columns.modelCredentialId ?? null,
          presetId: picked.model.id,
        },
        ended,
      },
    };
  } catch (err) {
    rights?.close();
    await releaseMessage({ runId, scope, chatSessionId }, conversation.headRunId)
      .then((kept) => (kept ? finalizeCutRun(runId, CUT_MESSAGE_ERROR) : undefined))
      .catch((error: unknown) => {
        // The watchdog closes it: nothing beats for it any more.
        logger.error("a refused message could not be taken back", {
          runId,
          chatSessionId,
          error: getErrorMessage(error),
        });
      });
    release();
    notifySessionUpdate(chatSessionId, orgId, user.id);
    // Its run was deleted with the conversation, or closed, before its first entry.
    throw err instanceof RunClosedError ? refusedClaim("moved", false) : err;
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

/** Why a turn could not be taken, as the conflict its sender reads. */
function refusedClaim(
  reason: Exclude<ClaimOutcome, { claimed: true }>["reason"],
  replaces: boolean,
) {
  if (reason === "moved") {
    return conflict(
      "chat_turn_scope_changed",
      "The conversation or its assistant changed while this turn was starting. Send the message again.",
    );
  }
  // A message sent on the head goes on from the next one: only its sender has to send it again.
  return reason === "head_moved" && replaces ? headMoved() : turnInFlight();
}

/** The history a message sent on the head starts from, and the head it was read up to. */
async function readShown(conversation: ConversationRef) {
  const { orgId, sessionId } = conversation;
  const headRunId = await readHead(orgId, sessionId);
  return { headRunId, ...(await readConversation(conversation, { to: sql`${headRunId}` })) };
}

/** The run the message `runId` of a conversation goes on from. */
const previousOf = (orgId: string, chatSessionId: string, runId: string): SQL =>
  sql`(SELECT replaced.previous_run_id FROM ${runs} replaced WHERE replaced.id = ${runId}
    AND replaced.org_id = ${orgId} AND replaced.message_session_id = ${chatSessionId})`;

/**
 * Refuse what was sent from a screen that no longer shows the conversation: another version only on
 * the exact head, so that two tabs never part by surprise; a plain message on the current path.
 */
async function refuseOffScreen(
  { orgId, sessionId }: ConversationRef,
  { replaces, headRunId }: PersonOpening,
  conversation: Conversation,
  replaced: ReplacedMessage | undefined,
): Promise<void> {
  if (headRunId !== undefined && headRunId !== conversation.headRunId) {
    if (replaces !== undefined || !(await onCurrentPath(orgId, sessionId, headRunId))) {
      throw headMoved();
    }
  }
  if (replaces !== undefined && !(replaced?.onPath && sameOpening(replaced))) {
    throw invalidRequest(
      "Only a message of the current path that the person wrote has other versions.",
      "replaces_turn_id",
    );
  }
}

/**
 * What a message was opened with, to say it again: without what the platform told it. The claim
 * stores the answer to a question, the message its first entry only later: of one whose process died
 * in between, the answer is all there is, and no `entry` when it was in words that were lost.
 */
function sameOpening({
  opening: [first, second],
}: ReplacedMessage): { response?: TranscriptEntryBody; entry?: OpeningEntry } | undefined {
  const outcome = recordedOutcome(first);
  const entry = outcome ? second : first;
  const response = outcome ? { response: first } : {};
  if (entry && openedByPerson(entry)) {
    return { ...response, entry: withoutPlatformPart(entry as OpeningEntry) };
  }
  const answeredAlone = !entry || (entry.kind === "step" && entry.type === "turn_end");
  if (!outcome || !answeredAlone) return undefined;
  return "in_message" in outcome ? response : { ...response, entry: answeredStep() };
}

/** What was asked and answered on the card a message opens on; "" for one that opens on none. */
function openedOnCard(
  question: Question | undefined,
  response: TranscriptEntryBody | undefined,
): string {
  const outcome = recordedOutcome(response);
  return question && outcome ? exchangeWords(question.questions, outcome) : "";
}

function withoutPlatformPart(entry: OpeningEntry): OpeningEntry {
  if (entry.kind === "message") {
    return { ...entry, parts: entry.parts.filter((part) => part.type !== "platform") };
  }
  const { [REPROMPT_PLATFORM_KEY]: _platform, ...data } = entry.data;
  return { ...entry, data };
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
    const space = await db.transaction((tx) => ensurePersonalSpace(tx, org.id, user.id));
    if (!space) throw left();
    const scope = { orgId: org.id, spaceId: space.id };
    return { scope, assistant: null, state: null, notes: [] };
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

/** The entry of an answer given on a card: the reply to an agent, or the step after the assistant's. */
const answerOpening = (part: AgentAnswerPart | undefined): OpeningEntry =>
  part ? { kind: "message", role: "user", parts: [part] } : answeredStep();

async function messageOpening(
  message: SubmittedChatMessage,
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

const typedTexts = (entries: readonly TranscriptEntryBody[]): string[] =>
  entries.flatMap((entry) =>
    entry.kind === "message" && entry.role === "user"
      ? entry.parts.flatMap((part) => (part.type === "text" ? [part.content] : []))
      : [],
  );

const sentTexts = (message: SubmittedChatMessage | undefined): string[] =>
  (message?.parts ?? []).flatMap((part) =>
    part.type === "text" && typeof part.text === "string" ? [part.text] : [],
  );

/** What served each run among `turnIds`, and whether it is a message sent under a role preview. */
async function readTurns(orgId: string, turnIds: readonly string[]) {
  return db
    .select({
      runId: runs.id,
      modelId: runs.modelId,
      modelCredentialId: runs.modelCredentialId,
      preview: sql<boolean>`${runs.platformCeiling} ->> 'viewAs' IS NOT NULL`,
    })
    .from(runs)
    .where(and(eq(runs.orgId, orgId), inArray(runs.id, [...new Set(turnIds)])));
}

/**
 * When the last message that is told what the person decided was written: a role preview's is not
 * (`turns`). The epoch before the first one.
 */
function lastToldAt(
  entries: readonly TranscriptEntry[],
  turns: Awaited<ReturnType<typeof readTurns>>,
): Date {
  const previews = new Set(turns.flatMap(({ runId, preview }) => (preview ? [runId] : [])));
  const last = entries.findLast(
    (entry) => platformPartOf(entry) !== undefined && !previews.has(entry.turn_id),
  );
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
