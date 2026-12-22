// SPDX-License-Identifier: Apache-2.0

/**
 * `POST /api/orgs/:orgId/chat` — a person's message, and the turn that answers it. The chat calls
 * it too, with a bearer no client can hold, to wake a conversation whose runs ended
 * (`run-wake.ts`): that turn passes the same gates and answers the ended runs, not a message.
 *
 * The route admits the turn (model, admission gate, capacity, the conversation's claim), stores the
 * message as the turn's `user` entry, and answers `202` with the turn's id and the entry's
 * position. The turn then runs on the server, independently of any connection: it records its
 * entries in the conversation's transcript as they settle, and streams the message in progress to
 * `GET /api/realtime/transcript?chat_session_id=`, which the client follows. `POST …/stop` cancels
 * it.
 *
 * Inference goes through the llm-proxy for API-key models and natively at the provider for OAuth
 * subscriptions (no key here); tool calls dispatch through `/api/mcp` (auth + RBAC re-applied
 * in-process).
 */

import type { Context } from "hono";
import { z } from "zod";
import { invalidRequest, conflict, forbidden } from "@appstrate/core/api-errors";
import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import { readJsonBody } from "@appstrate/core/request-body";
import { parseFileUri } from "@appstrate/core/file-uri";
import { ALL_SPACES, chatConversationPath } from "@appstrate/core/dashboard-addresses";
import { submittedChatMessageSchema } from "@appstrate/core/chat-message";
import {
  boundTranscriptEntry,
  TRANSCRIPT_PART_BYTE_LIMIT,
  type TranscriptEntry,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import type { ChatUsageRecord } from "@appstrate/core/chat-contract";
import type { ChatSkillStatusEntry, ChatTurnChoices } from "@appstrate/db/schema";
import type { UsageRejection } from "@appstrate/core/module";
import { scopedNameRegex } from "@appstrate/core/validation";
import {
  ModelGenerationError,
  modelGenerationSettingsSchema,
  resolveModelGenerationSettings,
} from "@appstrate/core/model-generation";
import { mintLoopbackToken, mintMcpLoopbackToken } from "@appstrate/runner-pi/loopback-token";
import { resolvePiChatModelBinding } from "@appstrate/runner-pi/model-binding";
import { logger } from "./logger.ts";
import { orderDetailSpaces } from "./space-details.ts";
import { resolveAgentLaunch } from "./agent-launch.ts";
import { notifySessionUpdate } from "./realtime.ts";
import { citedSkills, userEntryTitleText } from "./message-text.ts";
import { trackTurn } from "./inflight.ts";
import { listModels, pickModel } from "./llm.ts";
import { actingOrgRole, callerMcpOpener, dispatchFetch, platformMcpUrl } from "./platform-mcp.ts";
import { platformMcpSurfaceKey } from "./pi-chat/mcp-surface-cache.ts";
import { selfOrigin } from "./self.ts";
import {
  runPiChat,
  type ChatTurnOutcome,
  type PiChatInput,
  type TurnPrompt,
} from "./pi-chat/engine.ts";
import { acquirePiChatSlot, chatCapacityError } from "./pi-chat/concurrency.ts";
import { callerGrants, turnPermissions, turnUsesDrafts } from "./turn-permissions.ts";
import {
  buildSystemPrompt,
  readCallerContext,
  normalizeChatLocale,
  type ChatEnv,
} from "./prompt.ts";
import { normalizePins, type ChatSkillSelection } from "./skills.ts";
export type { ChatEnv } from "./prompt.ts";
import { titleFirstTurn } from "./session-title.ts";
import {
  ensureSession,
  fileSpaceId,
  openSession,
  recordAnswer,
  storeTurnEntry,
  storeUserEntry,
  titleFromText,
  touchSessionSpaces,
  type TurnConversation,
} from "./persistence.ts";
import { setActiveStream, clearActiveStream, type TurnScope } from "./turn-claim.ts";
import {
  actingSpaces,
  conversationOrigin,
  readableSpaceIds,
  type ChatPlatformDeps,
} from "./platform-services.ts";
import type { TurnSpaces } from "./pi-chat/mcp-tools.ts";
import { turnCapabilities } from "./capabilities.ts";
import { mintTurnId, SESSION_ID_PATTERN } from "./session-id.ts";
import { userEntryOf, type UserEntryBody } from "./user-entry.ts";
import type { ChatTurnAccepted } from "./attachments.ts";
import {
  noticeOwedRuns,
  openWokenTurn,
  USAGE_NOT_ALLOWED_TYPE,
  wakeConversation,
} from "./run-wake.ts";
import { wokenSessionOf } from "./wake-auth.ts";

function usageRejectionResponse(rejection: UsageRejection): Response {
  const status = rejection.status ?? 403;
  return new Response(
    JSON.stringify({
      type: USAGE_NOT_ALLOWED_TYPE,
      title: "Usage not allowed",
      status,
      detail: rejection.message,
      code: rejection.code,
    }),
    { status, headers: { "content-type": "application/problem+json" } },
  );
}

/**
 * TTL of the turn's platform-MCP bearer: the engine opens its MCP client once per turn with it, so
 * it outlives the turn (`CHAT_TURN_DEADLINE_MS`).
 */
const ENGINE_LOOPBACK_TTL_MS = 30 * 60_000;

/**
 * The engine that drives a turn. Injectable ONLY so tests can script a turn without a real Pi
 * session against a real provider — production always gets {@link runPiChat}.
 */
export type ChatEngine = (input: PiChatInput) => Promise<ChatTurnOutcome>;

export const pinnedSkillIdsSchema = z
  .array(z.string().regex(scopedNameRegex, { error: "Must be a package id in @scope/name form" }))
  .overwrite(normalizePins);

/**
 * The send body: the conversation (`id`, created on its first message) and the person's new
 * message, never the history before it — the server reads that from the conversation's transcript.
 */
export const chatStreamSchema = z
  .object({
    // The shape `mintSessionId` mints: the id is also a realtime notification payload, which a
    // free-form string could push past its limit once the row exists.
    id: z
      .string()
      .regex(SESSION_ID_PATTERN, { error: "Must be a chat session id (chs_ + 32 hex)" }),
    message: submittedChatMessageSchema,
    modelId: z.string().optional(),
    /** The origin space of a conversation this message creates; ignored on an existing one. */
    spaceId: z.string().min(1).optional(),
    /** Confine a conversation this message creates to its origin space. */
    restricted: z.boolean().optional(),
    generation: modelGenerationSettingsSchema.optional(),
    /** Launch this turn's inline runs on the chat's model (and its generation settings). */
    inline_runs_use_chat_model: z.boolean().optional(),
    /** Detail every space the turn may act in, not only the conversation's own. */
    context_all_spaces: z.boolean().optional(),
    pins: pinnedSkillIdsSchema.optional(),
    skill_discovery: z.boolean().optional(),
  })
  .strict();

/** Entries read per page when the turn rebuilds the conversation. */
const HISTORY_PAGE = 1_000;

/** The stored entries of a conversation, in order: all of them, or those after position `fromId`. */
async function conversationEntries(
  deps: ChatPlatformDeps,
  orgId: string,
  chatSessionId: string,
  fromId?: number,
): Promise<TranscriptEntry[]> {
  const entries: TranscriptEntry[] = [];
  let afterId: number | undefined = fromId;
  for (;;) {
    const page = await deps.transcript.list(orgId, chatSessionId, {
      ...(afterId !== undefined ? { afterId } : {}),
      limit: HISTORY_PAGE,
    });
    entries.push(...page);
    if (page.length < HISTORY_PAGE) return entries;
    afterId = Number(page.at(-1)!.id);
  }
}

/**
 * Claim the conversation for this turn: set its in-flight marker, before anything
 * of the turn is written — its attachments, its touched spaces, its user message.
 * A conversation runs one turn at a time (`setActiveStream`), so a refused claim
 * leaves nothing behind: 409 `chat_turn_scope_changed` when the scope the turn read
 * moved (a resend computes it afresh), 409 `chat_turn_in_flight` while another turn
 * holds the conversation.
 *
 * THE ORDER IS THE INVARIANT, not a preference. Chat persistence has a second
 * writer — `persistNotices`, telling a conversation its ended runs — and the
 * rule it obeys is "a turn owns its conversation from start to finalize",
 * evaluated as `noLiveTurn` (no marker, or a stale one) under the session row's
 * lock. Were the user message written before the claim, that predicate would be
 * TRUE while a turn was already under way: a run's end would take the lock,
 * legitimately see NULL, and commit a notice between this turn's user entry and
 * its answer.
 */
export async function claimTurn(
  sessionId: string,
  streamId: string,
  scope: TurnScope,
  skillStatus: Readonly<Record<string, ChatSkillStatusEntry>>,
  wokenChoices?: ChatTurnChoices | null,
): Promise<void> {
  const claim = await setActiveStream(sessionId, streamId, scope, skillStatus, wokenChoices);
  if (claim === "scope_changed") {
    throw conflict(
      "chat_turn_scope_changed",
      "The conversation's limit changed while this turn was starting. Send the message again.",
    );
  }
  if (claim === "in_flight") {
    throw conflict(
      "chat_turn_in_flight",
      "A turn is already running in this conversation. Send the message again once it ends.",
    );
  }
}

/** What a send chose for its turn, as the conversation keeps it for the turns it wakes. */
function sentChoices(c: Context<ChatEnv>, body: z.infer<typeof chatStreamSchema>): ChatTurnChoices {
  const locale = c.req.header("X-Chat-Locale");
  return {
    modelId: body.modelId,
    generation: body.generation,
    inlineRunsUseChatModel: body.inline_runs_use_chat_model,
    contextAllSpaces: body.context_all_spaces,
    ...(locale !== undefined && { locale: normalizeChatLocale(locale) }),
    viewAs: c.req.header(VIEW_AS_HEADER),
  };
}

/**
 * Write a turn's usage row without holding the turn, then signal its conversation: the detail
 * reads the ledger. Never throws.
 */
export function recordTurnUsage(
  record: ChatUsageRecord,
  write: (record: ChatUsageRecord) => Promise<void>,
  notify: typeof notifySessionUpdate = notifySessionUpdate,
): void {
  void Promise.resolve()
    .then(() => write(record))
    .then(
      () => {
        if (record.chatSessionId) notify(record.chatSessionId, record.orgId, record.userId);
      },
      (err: unknown) => {
        logger.warn("chat usage metering failed", { err: String(err) });
      },
    );
}

export async function handleChatStream(
  c: Context<ChatEnv>,
  deps: ChatPlatformDeps,
  runEngine: ChatEngine = runPiChat,
  generateTitle: typeof titleFirstTurn = titleFirstTurn,
): Promise<Response> {
  // The loopback bearers below are minted for a person; the router admits only users.
  if (c.get("principalKind") !== "user") {
    throw new Error(`chat loopback minted for a ${c.get("principalKind")} principal`);
  }
  const orgId = c.get("orgId");
  const user = c.get("user");
  const requestId = c.get("requestId");
  const reachable = c.get("reachable");
  const acting = actingSpaces(reachable);
  const personalSpaceId = reachable.find((space) => space.personal)?.id ?? null;
  const persona = c.get("viewAs");
  const orgRole = actingOrgRole(c);
  const readable = readableSpaceIds(reachable);
  // A woken turn has no body: no message, and the choices of the conversation's last send.
  const wokenId = wokenSessionOf(c.get("authExtra"));
  const woken =
    wokenId === undefined ? undefined : await openSession(wokenId, orgId, user.id, readable);
  const viewAs = c.req.header(VIEW_AS_HEADER);
  // The rights a woken turn runs with are those of the send whose choices it takes.
  if (woken && woken.turnChoices?.viewAs !== viewAs) {
    throw conflict("chat_turn_scope_changed", "The conversation's role preview changed.");
  }
  const sent = woken ? undefined : await readJsonBody(c, chatStreamSchema);
  const body: Partial<z.infer<typeof chatStreamSchema>> = sent ?? { id: wokenId };
  const choices = sent ? sentChoices(c, sent) : (woken?.turnChoices ?? {});
  const message = body.message;
  const asksOrigin = body.spaceId !== undefined || body.restricted === true;
  const originRequest = asksOrigin ? () => conversationOrigin(reachable, body) : undefined;
  const chatSessionId = body.id!;
  const turnStart = Date.now();

  const bodySkills: Partial<ChatSkillSelection> = {
    ...(body.pins !== undefined && { pinnedSkills: body.pins }),
    ...(body.skill_discovery !== undefined && { skillDiscovery: body.skill_discovery }),
  };
  const conversation: Promise<TurnConversation> = woken
    ? Promise.resolve(woken)
    : ensureSession(chatSessionId, orgId, user.id, readable, bodySkills, originRequest);
  // The conversation as stored before the claim: read for the skills its messages cite, which the
  // caller context needs before the turn can be claimed, and kept as the head of the history the
  // turn replays. The transcript is append-only, so only the entries stored since are read after
  // the claim.
  const storedBeforeClaim = conversation.then(() =>
    conversationEntries(deps, orgId, chatSessionId),
  );
  const cited = storedBeforeClaim.then((entries) =>
    // The skills the conversation's messages cite: injected like pins, without a verdict.
    citedSkills([
      ...entries.flatMap((entry) =>
        entry.kind === "message" && entry.role === "user"
          ? entry.parts.flatMap((part) => (part.type === "text" ? [part.content] : []))
          : [],
      ),
      // The typed text: a directive read as `/label` cites nothing.
      ...(message?.parts ?? []).flatMap((part) =>
        part.type === "text" && typeof part.text === "string" ? [part.text] : [],
      ),
    ]),
  );

  const origin = selfOrigin();
  const platformFetch = dispatchFetch(deps);
  const mintInferenceAuth = () =>
    mintLoopbackToken(
      { userId: user.id, email: user.email, name: user.name, orgId, orgRole },
      { chatSessionId },
    );
  const inferenceHeaders: Record<string, string> = {
    Authorization: `Bearer ${mintInferenceAuth()}`,
    "X-Org-Id": orgId,
  };
  const turn = conversation.then((conv) => {
    // The origin space, while the caller can still act there.
    const originSpace = acting.find((space) => space.id === conv.spaceId);
    // A limited conversation acts in its origin space alone, and is refused once it cannot.
    if (conv.restricted && !originSpace) {
      throw forbidden(
        "This conversation is limited to its origin space, where you can no longer act.",
      );
    }
    const spaces = conv.restricted && originSpace ? [originSpace] : acting;
    const callerPermissions = callerGrants(spaces, conv.restricted, c.get("reachableOrgHalf"));
    const permissions = turnPermissions(callerPermissions, {
      skillDiscovery: conv.selection.skillDiscovery,
    });
    const capabilities = turnCapabilities((permission) => permissions.includes(permission), spaces);
    // A conversation acts in the spaces of its turn alone and records each one it acts in
    // (see `touchSessionSpaces`; the origin space is touched by definition): a space a call names,
    // or the space of a file `read_resource` reads, before the call, refused outside the set;
    // search records the spaces that contributed an entry to its result (`searched_spaces`), and
    // a launch refusal records the spaces whose activation state it discloses, before any result
    // or card is shown.
    // Skills are procedures, not data: injecting one touches no space.
    const ceiling = new Set(permissions);
    const organization: TurnSpaces = {
      spaces: spaces.map((space) => ({
        ...space,
        permissions: space.permissions.filter((permission) => ceiling.has(permission)),
      })),
      originSpaceId: originSpace?.id,
      touch: async (touchedSpaceId) => {
        await touchSessionSpaces(
          { id: chatSessionId, orgId, userId: user.id, originSpaceId: conv.spaceId },
          [touchedSpaceId],
        );
      },
      fileSpace: async (uri) => {
        const fileId = parseFileUri(uri);
        return fileId ? fileSpaceId(orgId, fileId, { chatSessionId, personalSpaceId }) : undefined;
      },
    };
    // Detailed without recording: the origin and touched spaces are recorded already, and the
    // personal space holds the caller's own data, which they cannot lose access to. Every other
    // space is detailed only when the user asked for them all, and recorded before inference.
    const priority = [conv.spaceId, personalSpaceId, ...conv.touched];
    const engaged = new Set(priority.filter((id) => id !== null));
    // Priority order, which the read is capped on: origin, personal, touched, then the rest.
    const detailSpaces = orderDetailSpaces(
      choices.contextAllSpaces === true ? spaces : spaces.filter((space) => engaged.has(space.id)),
      priority,
    );
    return {
      skills: conv.selection,
      detailSpaces,
      engaged,
      // See `turnUsesDrafts`.
      skillDrafts: turnUsesDrafts(callerPermissions),
      // The caller's own connection over the turn's spaces (see `callerMcpOpener`): the turn's
      // skills and an agent launch's prompt are read through it.
      openCaller: callerMcpOpener(c, platformFetch, {
        permissions: callerPermissions,
        spaces,
        restricted: conv.restricted,
      }),
      // As read: the claim compares the row against it (`claimTurn`).
      scope: { spaceId: conv.spaceId, restricted: conv.restricted },
      originSpace,
      restricted: conv.restricted,
      // The page the dashboard opens it on: in its origin space while the caller acts there,
      // else under every space. The org id, not the slug: a rename keeps the address working.
      conversation: {
        id: chatSessionId,
        url: new URL(
          chatConversationPath({ org: orgId, space: originSpace?.id ?? ALL_SPACES }, chatSessionId),
          deps.publicOrigin,
        ).href,
      },
      spaces,
      organization,
      permissions,
      capabilities,
    };
  });
  const phaseAStart = Date.now();
  const phaseBStart = Date.now();
  let phaseBMs = 0;
  const contextRead: Promise<
    | { ok: true; render: Awaited<ReturnType<typeof readCallerContext>> }
    | { ok: false; error: unknown }
  > = Promise.all([turn, cited])
    .then(
      ([
        {
          skills,
          skillDrafts,
          permissions,
          capabilities,
          spaces,
          detailSpaces,
          originSpace,
          restricted,
          conversation,
          openCaller,
        },
        citedIds,
      ]) =>
        readCallerContext(c, {
          spaces,
          detailSpaces,
          origin: originSpace,
          restricted,
          conversation,
          user,
          // UI language forwarded by the client; defaulted in the builder.
          locale: choices.locale,
          capabilities,
          permissions,
          skills,
          cited: citedIds,
          drafts: skillDrafts,
          // Read before the turn's claim exists: over the caller's own connection, opened only
          // when the turn has skills or space details to read.
          openCaller,
        }).finally(() => {
          phaseBMs = Date.now() - phaseBStart;
        }),
    )
    .then(
      (render) => ({ ok: true as const, render }),
      (error: unknown) => ({ ok: false as const, error }),
    );

  const [
    models,
    { permissions, capabilities, spaces, organization, scope, openCaller, engaged, skillDrafts },
  ] = await Promise.all([listModels(origin, inferenceHeaders, platformFetch), turn]);
  let chosen;
  try {
    chosen = pickModel(models, choices.modelId);
  } catch (error) {
    logger.info("chat turn refused: no usable model", {
      orgId,
      requested: choices.modelId ?? null,
      reason: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  let generationSettings;
  try {
    generationSettings = resolveModelGenerationSettings({
      capabilities: chosen.generation,
      override: choices.generation,
    });
  } catch (error) {
    if (error instanceof ModelGenerationError) throw invalidRequest(error.message);
    throw error;
  }
  const phaseAMs = Date.now() - phaseAStart;

  const subscription = await deps.resolveChatModel(orgId, chosen.id, user.id);
  const rejection = await deps.checkUsageAllowed({
    orgId,
    presetId: chosen.id,
    sessionId: chatSessionId,
    userId: user.id,
  });
  if (rejection) {
    const refused = usageRejectionResponse(rejection);
    logger.info("chat turn refused by admission gate", {
      code: rejection.code,
      status: refused.status,
      orgId,
      model: chosen.id,
    });
    return refused;
  }

  const context = await contextRead;
  if (!context.ok) throw context.error;
  const credentialMode = subscription.subscription ? "oauth2" : "api-key";

  // Before the claim: a launch the server refuses leaves the conversation as it was.
  const launch = await resolveAgentLaunch(message?.parts ?? [], openCaller);

  const resolution = resolvePiChatModelBinding({
    model: chosen,
    subscription,
    origin,
    mintBearer: mintInferenceAuth,
    dispatch: platformFetch,
  });
  if (resolution.status === "needs-reconnection") {
    throw conflict(
      "needs_reconnection",
      "The selected model's subscription credential expired or was revoked.",
    );
  }
  if (resolution.status !== "ready") {
    throw invalidRequest(`Model family "${chosen.apiShape}" is not supported by the chat.`);
  }
  const modelBinding = resolution.binding;
  // Rendered on the window the engine runs on, its fallback included.
  const {
    text: contextBlock,
    injected: injectedSkills,
    skillStatus,
    detailedSpaceIds,
  } = context.render(modelBinding.model.contextWindow);
  const system = `${buildSystemPrompt(capabilities)}

${contextBlock}`;
  const slot = acquirePiChatSlot({ woken: woken !== undefined });
  if (!slot) throw chatCapacityError();
  const subscriptionCredentialId =
    subscription.subscription && "model" in subscription ? subscription.model.credentialId : null;
  const recordUsage = (record: Omit<ChatUsageRecord, "credentialId">) =>
    recordTurnUsage({ ...record, credentialId: subscriptionCredentialId }, deps.recordChatUsage);

  const attachmentSpaces = spaces.map((space) => ({
    id: space.id,
    permissions: new Set(space.permissions),
  }));
  const turnId = mintTurnId();
  const claimStart = Date.now();
  try {
    await claimTurn(chatSessionId, turnId, scope, skillStatus, woken?.turnChoices);
  } catch (err) {
    slot.release();
    throw err;
  }
  const claimTurnMs = Date.now() - claimStart;
  const abandonClaim = async () => {
    slot.release();
    await clearActiveStream(chatSessionId, turnId).catch(() => {});
  };

  let prompt: TurnPrompt;
  /** The runs whose end the prompt tells: told once the turn closed, on an error included. */
  let promptedRunIds: readonly string[] = [];
  let uploads: ChatTurnAccepted["uploads"] = [];
  let history: TranscriptEntry[];
  try {
    // The claim holds the conversation: the previous turn has stored its last entry, and the next
    // writer is this turn's own user entry. What a turn still ending stored after the first read is
    // the tail past that read's last entry.
    const head = await storedBeforeClaim;
    const lastRead = head.at(-1);
    history = [
      ...head,
      ...(await conversationEntries(
        deps,
        orgId,
        chatSessionId,
        lastRead ? Number(lastRead.id) : undefined,
      )),
    ];
    // Spaces the context block detailed are recorded with the turn they served.
    const recordedDetails = detailedSpaceIds.filter((id) => !engaged.has(id));
    if (recordedDetails.length > 0) {
      await touchSessionSpaces(
        {
          id: chatSessionId,
          orgId,
          userId: user.id,
          originSpaceId: organization.originSpaceId ?? null,
        },
        recordedDetails,
      );
    }
    if (message) {
      const userEntry = await userEntryOf(message, launch, (uri) =>
        deps.resolveChatAttachment({
          orgId,
          userId: user.id,
          chatSessionId,
          uri,
          spaces: attachmentSpaces,
          personalSpaceId,
          beforeResolve: organization.touch,
        }),
      );
      if (userEntry.entry.parts.length === 0) {
        throw invalidRequest("The message carries nothing to send.", "message");
      }
      // The model reads the entry as the store keeps it, now and on every later turn.
      const entry = boundTranscriptEntry(
        userEntry.entry,
        TRANSCRIPT_PART_BYTE_LIMIT,
      ) as UserEntryBody;
      const position = await storeUserEntry(deps.transcript, {
        orgId,
        sessionId: chatSessionId,
        turnId,
        entry,
        choices,
      });
      prompt = { ...entry, id: String(position), turn_id: turnId };
      uploads = userEntry.uploads;
    } else {
      ({ prompt, runIds: promptedRunIds } = await openWokenTurn({
        transcript: deps.transcript,
        conversation: { orgId, sessionId: chatSessionId },
        turnId,
        history,
        client: {
          origin,
          fetch: platformFetch,
          headers: {
            Authorization: c.req.header("Authorization")!,
            "X-Org-Id": orgId,
            ...(viewAs !== undefined && { [VIEW_AS_HEADER]: viewAs }),
          },
        },
      }));
    }
  } catch (err) {
    await abandonClaim();
    throw err;
  }

  logger.info("chat preamble", {
    credentialMode,
    providerId: chosen.providerId,
    phaseAMs,
    phaseBMs,
    claimTurnMs,
    preambleMs: Date.now() - turnStart,
  });

  const generation = new AbortController();
  // Only an explicit stop aborts it: a client that disconnects leaves the turn running.
  const unregisterStop = deps.turnStop.register(turnId, generation);

  const firstTurn =
    message !== undefined &&
    !history.some((entry) => entry.kind === "message" && entry.role === "user");
  const mcpToken = mintMcpLoopbackToken(
    {
      userId: user.id,
      email: user.email,
      name: user.name,
      orgId,
      orgRole,
      permissions,
      viewAs: persona,
      injectedSkills,
      spaceIds: spaces.map((space) => space.id),
      restricted: scope.restricted,
      originSpaceId: organization.originSpaceId,
      chatSessionId,
    },
    { ttlMs: ENGINE_LOOPBACK_TTL_MS },
  );
  const mcpUrl = platformMcpUrl(origin, orgId);

  const live = await deps.transcript.openLive(chatSessionId, turnId).catch((err: unknown) => {
    logger.warn("chat turn live channel unavailable", { chatSessionId, err: String(err) });
    return undefined;
  });
  const promptPosition = Number(prompt.id);
  let lastPosition = promptPosition;
  const sink = {
    async append(entry: TranscriptEntryBody, endedRunId?: string): Promise<number> {
      const closes = entry.kind === "step" && entry.type === "turn_end";
      const position = await storeTurnEntry(
        deps.transcript,
        { orgId, sessionId: chatSessionId, turnId },
        entry,
        closes ? promptedRunIds : endedRunId ? [endedRunId] : [],
      );
      lastPosition = Math.max(lastPosition, position);
      return position;
    },
    ...(live ? { live } : {}),
  };

  // The turn ends when its entries are stored: the conversation is free from then on, the title
  // (a model call of its own) follows off the turn's path.
  const turnEnded = Promise.resolve()
    .then(() =>
      runEngine({
        slot,
        modelBinding,
        presetId: chosen.id,
        modelLabel: chosen.label ?? chosen.modelId,
        ...("connectionLabel" in subscription && subscription.connectionLabel
          ? { connectionLabel: subscription.connectionLabel }
          : {}),
        orgId,
        userId: user.id,
        chatSessionId,
        turnId,
        // An alias is named by its own id: the listing carries its backing, which stays private.
        modelName: chosen.aliased ? chosen.id : chosen.modelId,
        ...(chosen.aliased ? { aliased: true } : {}),
        requestId,
        history,
        prompt,
        sink,
        readAttachment: (uri, options) =>
          deps.readChatAttachment({
            orgId,
            userId: user.id,
            uri,
            spaces: attachmentSpaces,
            personalSpaceId,
            chatSessionId,
            beforeResolve: organization.touch,
            ...options,
          }),
        system,
        systemSkills: new Set(Object.keys(injectedSkills.skills)),
        readsSkills: capabilities.readsSkills,
        generation: generationSettings,
        platformMcp: {
          url: mcpUrl,
          headers: { Authorization: `Bearer ${mcpToken}`, "x-org-id": orgId },
          organization,
          fetch: platformFetch,
          surfaceKey: platformMcpSurfaceKey(mcpUrl, permissions, spaces),
          skillDrafts,
          ...(choices.inlineRunsUseChatModel === true
            ? {
                inlineRunModel: {
                  modelId: chosen.id,
                  ...(choices.generation && { generation: choices.generation }),
                },
              }
            : {}),
        },
        abortSignal: generation.signal,
        recordUsage,
      }),
    )
    .then(async (outcome) => {
      if (lastPosition > promptPosition) await recordAnswer(chatSessionId, lastPosition);
      return outcome;
    })
    .catch((err: unknown) => {
      logger.error("chat turn teardown failed", { chatSessionId, turnId, err: String(err) });
      return undefined;
    })
    .finally(async () => {
      // Idempotent: the engine frees it itself, but a turn it never reached must not keep it.
      slot.release();
      unregisterStop();
      await clearActiveStream(chatSessionId, turnId).catch(() => {});
      // The runs that ended meanwhile. A person who stopped the turn gets no other at once.
      const tell = generation.signal.aborted ? noticeOwedRuns : wakeConversation;
      void tell(deps, { orgId, sessionId: chatSessionId });
    });
  const running = turnEnded
    .then(async (outcome) => {
      if (!firstTurn || !outcome || prompt.kind !== "message") return;
      const userText = userEntryTitleText(prompt.parts);
      await generateTitle({
        sessionId: chatSessionId,
        orgId,
        userId: user.id,
        derived: titleFromText(userText),
        userText,
        answerText: outcome.answerText,
        binding: modelBinding,
        presetId: chosen.id,
        mintBearer: mintInferenceAuth,
        recordUsage,
      });
    })
    .catch((err: unknown) => {
      logger.error("chat turn title failed", { chatSessionId, turnId, err: String(err) });
    });
  trackTurn(running);

  const accepted: ChatTurnAccepted = {
    turn_id: turnId,
    user_entry_id: prompt.id,
    uploads,
  };
  return c.json(accepted, 202);
}
