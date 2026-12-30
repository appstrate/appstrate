// SPDX-License-Identifier: Apache-2.0

/**
 * Chat API: the conversations of a person, and the door of their messages.
 *
 * A conversation with the assistant belongs to the organization and its
 * author, under `/api/orgs/:orgId/chat/*`. Its nullable ORIGIN space
 * (`chat_sessions.space_id`) is not an owner; the TOUCHED set (the origin space
 * plus `chat_session_spaces`) is what spaces filter it by, and it is visible to its
 * author only while they reach, with `chat:read`, every space of that set. A
 * conversation may be limited (`restricted`) to its origin space; one without an
 * origin takes it only by being limited there (PATCH), and keeps it once set.
 * Sessions are personal: every query filters by (orgId, userId), and only the dashboard's own
 * session reaches them (`requireDashboardSession`).
 *
 * A second kind is listed, read, renamed and deleted here: the AGENT conversations, whose messages
 * are runs of an agent. The platform opens and moves them, and what they show is read from their
 * last run (`ctx.services.chatMessages.agentConversationStates`), so their person must read runs in
 * their space too; every other route answers one as an unknown id.
 *
 * These routes write the conversation's own row and nothing it says: `POST /api/orgs/:orgId/chat`
 * hands the message to the platform, which answers it with a run (`ctx.services.chatMessages`),
 * one at a time per conversation (409 `chat_turn_in_flight`). A message may be another version of an
 * earlier one: the conversation then has several paths, and `PUT …/sessions/:id/head` chooses the one
 * on screen. `GET …/sessions/:id/transcript` pages what that one stored, and
 * `GET /api/realtime/transcript?chat_session_id=` streams it as it lands.
 */

import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod";
import {
  and,
  desc,
  eq,
  ilike,
  inArray,
  isNull,
  or,
  sql,
  type AnyColumn,
  type SQL,
} from "drizzle-orm";
import type { TokenUsage } from "@appstrate/core/token-usage";
import type {
  ConversationAccessParams,
  PlatformServices,
  ReachableSpaceGrant,
} from "@appstrate/core/module";
import type { AgentConversationState, ChatConversationState } from "@appstrate/core/chat-contract";
import { submittedChatMessageSchema } from "@appstrate/core/chat-message";
import { chatQuestionReplySchema } from "@appstrate/core/question";
import {
  modelGenerationSettingsSchema,
  type ModelGenerationSettings,
} from "@appstrate/core/model-generation";
import { scopedNameRegex } from "@appstrate/core/validation";
import { db } from "@appstrate/db/client";
import { idleConversation } from "@appstrate/db/conversation-runs";
import { chatSessions, chatSessionSpaces, llmUsage } from "@appstrate/db/schema";
import { likeContains } from "@appstrate/db/like-pattern";
import type { PricingStatus } from "@appstrate/db/pricing-status";
import { worstPricingStatus } from "@appstrate/db/worst-pricing-status";
import { toPgSafe } from "@appstrate/db/pg-safe";
import {
  PERMISSION_REQUIREMENT_MARKER,
  reportPermissionDenial,
  type requireModulePermission,
} from "@appstrate/core/permissions";
import { conflict, forbidden, invalidRequest, notFound } from "@appstrate/core/api-errors";
import { listResponse, parseListLimit, parseStrictQuery } from "@appstrate/core/list-query";
import { readJsonBody } from "@appstrate/core/request-body";
import { setCursorLinkHeader } from "@appstrate/core/pagination-link";
import { respondTranscriptPage, transcriptPageQuerySchema } from "@appstrate/core/transcript-page";
import { mintSessionId, SESSION_ID_PATTERN } from "@appstrate/shared-types/chat/session-id";
import { notifySessionUpdate } from "@appstrate/db/conversation-signal";
import { sessionVisible, withAssistant } from "@appstrate/db/conversation-spaces";
import { listSessionIntegrations } from "./session-integrations.ts";
import {
  createSession,
  pinnedSkillsOf,
  updateSessionSkills,
  touchedSpaceIds,
  touchedUnder,
} from "./persistence.ts";
import { normalizePins } from "@appstrate/shared-types/chat/skills";
import {
  actingSpaces,
  canActIn,
  conversationOrigin,
  readableSpaceIds,
  runReadableSpaceIds,
  spacesHolding,
  writingOriginSpace,
} from "@appstrate/shared-types/chat/conversation-spaces";

/** What the router takes of the platform (`ctx`, at the module's init). */
export interface ChatDeps {
  publicOrigin: string;
  rateLimit: PlatformServices["http"]["rateLimit"];
  requireDashboardSession: PlatformServices["http"]["requireDashboardSession"];
  reachableSpaces: PlatformServices["reachableSpaces"];
  messages: PlatformServices["chatMessages"];
}

/** The context variables the platform sets before these routes, and the reach they read once. */
interface ChatEnv {
  Variables: {
    orgId: string;
    user: { id: string };
    reachable: readonly ReachableSpaceGrant[];
  };
}

type ChatPermission = "chat:read" | "chat:write";

const SESSIONS_PAGE_SIZE = 100;

const SESSIONS_SEARCH_MAX = 200;

const pinnedSkillIdsSchema = z
  .array(z.string().regex(scopedNameRegex, { error: "Must be a package id in @scope/name form" }))
  .overwrite(normalizePins);

/**
 * The send body: the conversation (`id`, created on its first message) and what the person says, a
 * new message or their answer to a question, in place of an earlier message or not (`ChatSendBody`).
 * Never the history before it: the server reads that from the conversation's transcript.
 */
export const chatSendSchema = z
  .object({
    // The shape `mintSessionId` mints: the id is also a realtime notification payload, which a
    // free-form string could push past its limit once the row exists.
    id: z
      .string()
      .regex(SESSION_ID_PATTERN, { error: "Must be a chat session id (chs_ + 32 hex)" }),
    message: submittedChatMessageSchema.overwrite(toPgSafe).optional(),
    answer: chatQuestionReplySchema.overwrite(toPgSafe).optional(),
    replaces_turn_id: z.string().min(1).optional(),
    head_turn_id: z.string().min(1).optional(),
    /** Kept by the conversation, with its settings, for the messages after it. */
    modelId: z.string().optional(),
    generation: modelGenerationSettingsSchema.optional(),
    /** The origin space of a conversation this message creates; ignored on an existing one. */
    spaceId: z.string().min(1).optional(),
    /** Confine a conversation this message creates to its origin space. */
    restricted: z.boolean().optional(),
    /** Launch this message's inline runs on the model that answers it, with its settings. */
    inline_runs_use_chat_model: z.boolean().optional(),
    /** Detail every space the message may act in, not only the conversation's own. */
    context_all_spaces: z.boolean().optional(),
    pins: pinnedSkillIdsSchema.optional(),
    skill_discovery: z.boolean().optional(),
  })
  .strict()
  .refine(({ message, answer }) => message === undefined || answer === undefined, {
    error: "message and answer cannot be combined",
    path: ["answer"],
  })
  .refine((body) => (body.message ?? body.answer ?? body.replaces_turn_id) !== undefined, {
    error: "message, answer or replaces_turn_id is required",
    path: ["message"],
  })
  .refine((body) => body.replaces_turn_id === undefined || body.head_turn_id !== undefined, {
    error: "replaces_turn_id needs head_turn_id",
    path: ["head_turn_id"],
  });

/** Which version of a message to show, from the head on screen. */
export const showVersionSchema = z.strictObject({
  turn_id: z.string().min(1),
  head_turn_id: z.string().min(1),
});

export const createSessionSchema = z.object({
  title: z.string().overwrite(toPgSafe).min(1).max(200).optional(),
  /** The conversation's origin space: the space selected when it is created. */
  spaceId: z.string().min(1).optional(),
  /** Limited to the origin space (`spaceId` required). */
  restricted: z.boolean().optional(),
  /** The run of the caller's assistant the conversation replies to, and goes on from. */
  reply_to_run_id: z.string().min(1).optional(),
});

export const updateSessionSchema = z
  .object({
    title: z.string().overwrite(toPgSafe).min(1).max(200).optional(),
    /** Limit (`true`, needs an origin space the caller can act in) or lift (`false`) it. */
    restricted: z.boolean().optional(),
    /** The origin space of a conversation without one, given only by limiting it there. */
    spaceId: z.string().min(1).optional(),
    /** The model that answers its messages; `null`: the assistant's, then the organization's. */
    model_id: z.string().min(1).nullable().optional(),
    /** That model's settings; a new `model_id` without them starts from the model's own. */
    generation: modelGenerationSettingsSchema.nullable().optional(),
  })
  .strict()
  .refine(({ spaceId: _spaceId, ...body }) => Object.values(body).some((v) => v !== undefined), {
    error: "title, restricted, model_id or generation is required",
  })
  .refine((body) => body.spaceId === undefined || body.restricted === true, {
    error: "spaceId needs restricted: true",
    path: ["spaceId"],
  });

/** The session list's query; `limit` is checked by `parseListLimit`. */
const listSessionsQuerySchema = z.strictObject({
  limit: z.string().optional(),
  spaceId: z.string().optional(),
  q: z.string().trim().max(SESSIONS_SEARCH_MAX).optional(),
  startingAfter: z.string().optional(),
});

/** The `/` menu's query: a space stands for a conversation limited to it. */
const chatCommandsQuerySchema = z
  .object({
    spaceId: z.string().min(1).optional(),
  })
  .strict();

/** Replace the set or update a single pin against the current row. */
export const updateSessionSkillsSchema = z
  .object({
    pins: pinnedSkillIdsSchema.optional(),
    pin: z.object({ id: pinnedSkillIdsSchema.element, pinned: z.boolean() }).strict().optional(),
    skill_discovery: z.boolean().optional(),
  })
  .strict()
  .refine((body) => body.pin === undefined || body.pins === undefined, {
    error: "pin and pins cannot be combined",
  })
  .refine((body) => Object.keys(body).length > 0, {
    error: "pin, pins or skill_discovery is required",
  });

type SessionRow = typeof chatSessions.$inferSelect;

/** A conversation with no message and no run going. */
const QUIET: ChatConversationState = { generating: false, activeRuns: 0, pins: {} };

function toSessionDto(
  row: SessionRow,
  touchedSpaceIds: readonly string[],
  state: ChatConversationState,
) {
  return {
    object: "chat_session" as const,
    id: row.id,
    title: row.title,
    // True while a message is being answered: lets the UI badge an "unread" reply on a
    // conversation the user has left, and detect when it finishes.
    generating: state.generating,
    active_runs: state.activeRuns,
    // Computed server-side from the two transcript-position watermarks so only a
    // boolean crosses the wire — no clock anywhere. Unread = an answer landed
    // past the owner's read marker.
    unread:
      row.lastAnswerEntryId != null &&
      (row.lastReadEntryId == null || row.lastReadEntryId < row.lastAnswerEntryId),
    model_id: row.modelId,
    generation: row.generation,
    skill_discovery: row.skillDiscovery,
    pins: pinnedSkillsOf(row.pinnedSkills, state.pins),
    spaceId: row.spaceId,
    restricted: row.restricted,
    space_ids: touchedSpaceIds,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toAgentDto(row: SessionRow, state: AgentConversationState) {
  return {
    object: "agent_conversation" as const,
    id: row.id,
    title: row.title,
    runId: row.headRunId,
    ...state,
    spaceId: row.spaceId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * What a session query is scoped to: the author alone (ownership is part of the
 * query, not a display filter), and what they hold in the spaces they reach — a
 * session is visible while they read every space of its touched set with `chat:read`.
 */
interface SessionScope {
  orgId: string;
  userId: string;
  reachable: readonly ReachableSpaceGrant[];
}

/**
 * The conversations of both kinds its author can see: what the list, the read of one, renaming and
 * deleting take. One with an agent shows its runs, so it goes with the right to read them.
 */
const visibleTo = (scope: SessionScope): SQL =>
  and(
    eq(chatSessions.orgId, scope.orgId),
    eq(chatSessions.userId, scope.userId),
    sessionVisible(readableSpaceIds(scope.reachable)),
    or(withAssistant, inArray(chatSessions.spaceId, runReadableSpaceIds(scope.reachable))),
  )!;

/** Those with the assistant, which every other route takes. */
const openableBy = (scope: SessionScope): SQL => and(visibleTo(scope), withAssistant)!;

async function findSession(id: string, among: SQL): Promise<SessionRow | undefined> {
  const [session] = await db
    .select()
    .from(chatSessions)
    .where(and(eq(chatSessions.id, id), among))
    .limit(1);
  return session;
}

/**
 * The `conversationAccess` hook: the platform's transcript stream opens a conversation exactly
 * when the session routes would.
 */
export async function conversationReadable(params: ConversationAccessParams): Promise<boolean> {
  const session = await findSession(
    params.chatSessionId,
    openableBy({
      orgId: params.orgId,
      userId: params.userId,
      reachable: params.reach.spaces,
    }),
  );
  return session !== undefined;
}

const SESSION_NOT_FOUND = "Chat session not found";

/** The conversation with the assistant `id`, unless `among` takes both kinds ({@link visibleTo}). */
async function getOwnedSession(
  id: string,
  scope: SessionScope,
  among = openableBy,
): Promise<SessionRow> {
  const session = await findSession(id, among(scope));
  if (!session) throw notFound(SESSION_NOT_FOUND);
  return session;
}

/** What the conversation's turns consumed, and what that cost. */
interface SessionSpend {
  usage: TokenUsage;
  /** In USD; null while nothing was metered. */
  cost: number | null;
  cost_pricing_status: PricingStatus | null;
}

/**
 * Every ledger row metered for the conversation, summed. A run launched from it is metered to the
 * run: the runs' own summary adds those up.
 */
async function loadSessionSpend(sessionId: string, orgId: string): Promise<SessionSpend> {
  const sum = (column: AnyColumn) =>
    sql<number>`coalesce(sum(${column}), 0)::bigint`.mapWith(Number);
  const [row] = await db
    .select({
      input_tokens: sum(llmUsage.inputTokens),
      output_tokens: sum(llmUsage.outputTokens),
      cache_read_input_tokens: sum(llmUsage.cacheReadTokens),
      cache_creation_input_tokens: sum(llmUsage.cacheWriteTokens),
      cost: sql<number | null>`sum(${llmUsage.costUsd})`,
      cost_pricing_status: worstPricingStatus(llmUsage.pricingStatus),
    })
    .from(llmUsage)
    .where(and(eq(llmUsage.chatSessionId, sessionId), eq(llmUsage.orgId, orgId)));
  const { cost, cost_pricing_status, ...usage } = row!;
  return { usage, cost, cost_pricing_status };
}

/** The shape `requireModulePermission` returns — what a route's permission guard is. */
type PermissionGuard = ReturnType<typeof requireModulePermission>;

export function createChatRouter(deps: ChatDeps) {
  const router = new Hono<ChatEnv>();

  // Platform per-route limiter (a message fans out into metered LLM
  // traffic). The platform always supplies it via deps — no unlimited fallback.
  const rateLimited = (limitPerMinute: number): MiddlewareHandler => deps.rateLimit(limitPerMinute);

  // The chat enters no space, so the space-level guard could never pass: a route is
  // admitted when SOME space the caller reaches grants its permission (the platform's
  // reach: persona and credential ceiling included; an end-user is refused there), and
  // each handler then narrows by the spaces the caller reads. The reach is read once,
  // here, and rides the context.
  router.use("/api/orgs/:orgId/chat/*", deps.requireDashboardSession, async (c, next) => {
    const orgId = c.req.param("orgId");
    // Set by the org-path context for a member (or pinned by the credential); absent otherwise.
    if (c.get("orgId") !== orgId) {
      throw forbidden("Not a member of this organization");
    }
    // Like every `/api/orgs/:orgId/*` route, this reads no `X-Space-Id`.
    c.set("reachable", (await deps.reachableSpaces(c, orgId)).spaces);
    return next();
  });

  // A route guard decided on the reach: `holds` picks the spaces that satisfy it, and none
  // refuses. It reports its denial through the platform's audit hook and carries the markers
  // `makePermissionGuard` stamps, so the route table reads back what it enforces.
  const reachGuard = (
    required: string,
    holds: (reachable: ChatEnv["Variables"]["reachable"]) => readonly unknown[],
    refusal: string,
  ): PermissionGuard => {
    const check: PermissionGuard = async (c, next) => {
      // The guard type sees the context through its `get` alone; it is the router's own.
      if (holds((c as Context<ChatEnv>).get("reachable")).length === 0) {
        reportPermissionDenial(c, required);
        throw forbidden(refusal);
      }
      return next();
    };
    Object.defineProperty(check, Symbol.for("appstrate.permissionGuard"), { value: true });
    Object.defineProperty(check, PERMISSION_REQUIREMENT_MARKER, { value: required });
    return check;
  };
  const guard = (permission: ChatPermission | "mcp:read"): PermissionGuard =>
    reachGuard(
      permission,
      (reachable) => spacesHolding(reachable, permission),
      `You hold ${permission} in no space of this organization.`,
    );
  // Sending a message or starting a conversation needs a space the message may act in (`actingSpaces`):
  // chat:write, chat:read and mcp:read held together in one space. One guard per grant, so
  // the route table reads each requirement; the last asks for them in the same space.
  // Managing an existing conversation needs its permission alone.
  const actingGuards = [
    guard("chat:read"),
    guard("mcp:read"),
    reachGuard(
      "chat:write",
      actingSpaces,
      "You hold chat:write, chat:read and mcp:read together in no space of this organization.",
    ),
  ] as const;

  // Registered with literal paths (what verify:openapi reads).
  const handlers = createSessionHandlers(deps);
  router.get("/api/orgs/:orgId/chat/sessions", guard("chat:read"), handlers.list);
  router.post("/api/orgs/:orgId/chat/sessions", rateLimited(30), ...actingGuards, handlers.create);
  router.get("/api/orgs/:orgId/chat/sessions/:id", guard("chat:read"), handlers.get);
  router.get(
    "/api/orgs/:orgId/chat/sessions/:id/integrations",
    rateLimited(120),
    guard("chat:read"),
    handlers.integrations,
  );
  router.patch("/api/orgs/:orgId/chat/sessions/:id", guard("chat:write"), handlers.update);
  router.patch(
    "/api/orgs/:orgId/chat/sessions/:id/skills",
    rateLimited(60),
    guard("chat:write"),
    handlers.updateSkills,
  );
  router.put(
    "/api/orgs/:orgId/chat/sessions/:id/read",
    rateLimited(120),
    guard("chat:write"),
    handlers.markRead,
  );
  router.put(
    "/api/orgs/:orgId/chat/sessions/:id/head",
    rateLimited(120),
    guard("chat:write"),
    handlers.showVersion,
  );
  router.delete("/api/orgs/:orgId/chat/sessions/:id", guard("chat:write"), handlers.remove);
  router.get(
    "/api/orgs/:orgId/chat/sessions/:id/transcript",
    rateLimited(120),
    guard("chat:read"),
    handlers.transcript,
  );
  router.post(
    "/api/orgs/:orgId/chat/sessions/:id/stop",
    rateLimited(60),
    guard("chat:write"),
    handlers.stop,
  );

  // The composer's `/` menu: the skills and agents of the spaces a message would act in.
  router.get("/api/orgs/:orgId/chat/commands", rateLimited(60), ...actingGuards, async (c) => {
    const reachable = c.get("reachable");
    const { spaceId } = parseStrictQuery(c, chatCommandsQuerySchema);
    if (spaceId !== undefined && !canActIn(reachable, spaceId)) {
      throw invalidRequest("spaceId must be a space this conversation can act in", "spaceId");
    }
    return deps.messages.commands(c, spaceId);
  });

  // POST …/chat — a message, answered by a run (202; the entries stream on
  // the realtime transcript). 20/min: every call fans out into metered LLM traffic.
  router.post("/api/orgs/:orgId/chat", rateLimited(20), ...actingGuards, async (c) =>
    deps.messages.send(c, await readJsonBody(c, chatSendSchema)),
  );

  return router;
}

/** The scope of a request: its author, and the spaces they reach. */
function sessionScope(c: Context<ChatEnv>): SessionScope {
  return {
    orgId: c.get("orgId"),
    userId: c.get("user").id,
    reachable: c.get("reachable"),
  };
}

/** What a PATCH changes of a conversation's model: settings go with the model they were chosen for. */
function modelChoice(
  session: SessionRow,
  {
    modelId,
    generation,
  }: {
    modelId?: string | null | undefined;
    generation?: ModelGenerationSettings | null | undefined;
  },
) {
  const moves = modelId !== undefined && modelId !== session.modelId;
  return {
    ...(modelId !== undefined ? { modelId } : {}),
    ...(generation !== undefined ? { generation } : moves ? { generation: null } : {}),
  };
}

/** The session handlers — CRUD, transcript page, read marker, stop. */
function createSessionHandlers({ publicOrigin, messages }: ChatDeps) {
  /**
   * The DTOs of `rows`, conversations of one person, in one round of queries. One with an agent that
   * was deleted since, with its runs, is left out.
   */
  const toDtos = async (
    { orgId, userId }: Pick<SessionRow, "orgId" | "userId">,
    rows: SessionRow[],
  ) => {
    const ids = rows.flatMap((row) => (row.exchangeId === null ? row.id : []));
    const headRunIds = rows.flatMap((row) => (row.exchangeId === null ? [] : row.headRunId!));
    const [touched, states, agentStates] = await Promise.all([
      touchedSpaceIds(ids),
      messages.states(orgId, ids),
      messages.agentConversationStates(orgId, userId, headRunIds),
    ]);
    return rows.flatMap((row) => {
      if (row.exchangeId === null) {
        return toSessionDto(row, touched.get(row.id) ?? [], states.get(row.id) ?? QUIET);
      }
      const state = agentStates.get(row.headRunId!);
      return state ? toAgentDto(row, state) : [];
    });
  };
  return {
    // GET …/sessions — both kinds, most recent activity first, keyset on `(updatedAt, id)`;
    // the bound is the cursor ROW, compared in SQL at full precision.
    list: async (c: Context<ChatEnv>) => {
      const scope = sessionScope(c);
      const { spaceId, q: search, startingAfter } = parseStrictQuery(c, listSessionsQuerySchema);
      const limit = parseListLimit(c, { defaultLimit: SESSIONS_PAGE_SIZE });
      // `?spaceId=` keeps the conversations whose touched set holds that space or is empty, in a space the caller
      // must read: a space outside their reach is refused, like any unknown filter value.
      if (spaceId !== undefined && !readableSpaceIds(scope.reachable).includes(spaceId)) {
        throw invalidRequest("spaceId must be a space you can read chats in", "spaceId");
      }
      const listed = and(
        visibleTo(scope),
        spaceId === undefined ? undefined : touchedUnder(spaceId),
      )!;
      const conditions: SQL[] = [listed];
      // `?q=` narrows by title; blank = no filter. Untitled rows never match
      // (`NULL ILIKE …` is not true). The cursor stays any row of the filtered list.
      if (search) conditions.push(ilike(chatSessions.title, likeContains(search)));
      if (startingAfter) {
        const [cursor] = await db
          .select({ id: chatSessions.id })
          .from(chatSessions)
          .where(and(eq(chatSessions.id, startingAfter), listed))
          .limit(1);
        if (!cursor) {
          throw invalidRequest(
            "startingAfter must be the id of one of your sessions in this list",
            "startingAfter",
          );
        }
        conditions.push(
          sql`(${chatSessions.updatedAt}, ${chatSessions.id}) < (select cur.updated_at, cur.id from ${chatSessions} cur where cur.id = ${startingAfter})`,
        );
      }
      const rows = await db
        .select()
        .from(chatSessions)
        .where(and(...conditions))
        .orderBy(desc(chatSessions.updatedAt), desc(chatSessions.id))
        .limit(limit + 1);
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      setCursorLinkHeader({
        c,
        publicOrigin,
        hasMore,
        lastId: page.at(-1)?.id,
      });
      return c.json(listResponse(await toDtos(scope, page), { hasMore }));
    },

    // POST …/sessions — start a new conversation, with its origin space and limit
    create: async (c: Context<ChatEnv>) => {
      const data = await readJsonBody(c, createSessionSchema, { allowEmpty: true });
      const orgId = c.get("orgId");
      const origin = conversationOrigin(c.get("reachable"), data);
      const replyTo =
        data.reply_to_run_id === undefined
          ? undefined
          : await messages.replyOrigin(c, orgId, data.reply_to_run_id);
      const row = await createSession(
        {
          id: mintSessionId(),
          orgId,
          userId: c.get("user").id,
          title: data.title ?? null,
          spaceId: origin?.spaceId ?? null,
          restricted: origin?.restricted ?? false,
        },
        replyTo,
      );
      notifySessionUpdate(row.id, row.orgId, row.userId);
      const [dto] = await toDtos(row, [row]);
      return c.json(dto, 201);
    },

    // GET …/sessions/:id — the conversation, its current path and what its turns consumed, those of
    // every path; one with an agent as the list serves it
    get: async (c: Context<ChatEnv>) => {
      const scope = sessionScope(c);
      const session = await getOwnedSession(c.req.param("id")!, scope, visibleTo);
      if (session.exchangeId !== null) {
        const [dto] = await toDtos(scope, [session]);
        if (!dto) throw notFound(SESSION_NOT_FOUND);
        return c.json(dto);
      }
      const [[dto], path, spend] = await Promise.all([
        toDtos(session, [session]),
        messages.path(session.orgId, session.id),
        loadSessionSpend(session.id, session.orgId),
      ]);
      return c.json({ ...dto, ...path, ...spend });
    },

    // PUT …/sessions/:id/head — go back to another version of a message, and what followed it
    showVersion: async (c: Context<ChatEnv>) => {
      const session = await getOwnedSession(c.req.param("id")!, sessionScope(c));
      const { turn_id: turnId, head_turn_id: headTurnId } = await readJsonBody(
        c,
        showVersionSchema,
      );
      return c.json(await messages.showVersion(session.orgId, session.id, { turnId, headTurnId }));
    },

    // GET …/sessions/:id/transcript — one page of the entries of the current path, as the API serves
    // them (large values cut, no provider state), like `GET /api/runs/{id}/transcript`. `after` is the last
    // entry id the caller holds: one of another path is refused.
    transcript: async (c: Context<ChatEnv>) => {
      parseStrictQuery(c, transcriptPageQuerySchema);
      const session = await getOwnedSession(c.req.param("id")!, sessionScope(c));
      return respondTranscriptPage(c, publicOrigin, (page) =>
        messages.transcript(session.orgId, session.id, page),
      );
    },

    // GET …/sessions/:id/integrations — the integrations its calls and its run trees' calls reached
    integrations: async (c: Context<ChatEnv>) => {
      const session = await getOwnedSession(c.req.param("id")!, sessionScope(c));
      return c.json(listResponse(await listSessionIntegrations(session.id, session.orgId)));
    },

    // PATCH …/sessions/:id — rename, choose the model that answers, limit to the origin space
    // (giving one to a conversation without it), or lift the limit. One with an agent has a name alone.
    update: async (c: Context<ChatEnv>) => {
      const session = await getOwnedSession(c.req.param("id")!, sessionScope(c), visibleTo);
      const { title, ...settings } = await readJsonBody(c, updateSessionSchema);
      if (session.exchangeId !== null && Object.keys(settings).length > 0) {
        throw notFound(SESSION_NOT_FOUND);
      }
      const { restricted, spaceId, model_id: modelId, generation } = settings;
      const reachable = c.get("reachable");
      // The origin is immutable once set: a conversation without one takes it by being limited.
      if (spaceId !== undefined) {
        if (session.spaceId !== null) {
          throw invalidRequest(
            "spaceId is set only on a conversation without an origin space",
            "spaceId",
          );
        }
        if (!canActIn(reachable, spaceId)) {
          throw invalidRequest("spaceId must be a space this conversation can act in", "spaceId");
        }
      } else if (restricted && !canActIn(reachable, session.spaceId)) {
        // Limiting needs an origin space the caller can still act in; lifting is always allowed.
        throw invalidRequest(
          "restricted needs an origin space this conversation can act in",
          "restricted",
        );
      }
      const choice = modelChoice(session, { modelId, generation });
      // What is kept is not judged again: a conversation whose model is gone still takes a rename.
      await messages.judgeModelChoice(session.orgId, session.userId, {
        modelId: modelId === undefined && generation ? session.modelId : modelId,
        generation,
      });
      // The message in progress keeps the reach it started with, so the limit changes between two.
      const write = () =>
        db.transaction(async (tx) => {
          // Held before the head is read: a message starting now is seen, or waits for this.
          await tx
            .select({ id: chatSessions.id })
            .from(chatSessions)
            .where(eq(chatSessions.id, session.id))
            .for("update");
          const rows = await tx
            .update(chatSessions)
            .set({
              ...(title === undefined ? {} : { title }),
              ...(restricted === undefined ? {} : { restricted }),
              ...(spaceId === undefined ? {} : { spaceId }),
              ...choice,
            })
            .where(
              and(
                eq(chatSessions.id, session.id),
                restricted === undefined
                  ? undefined
                  : or(eq(chatSessions.restricted, restricted), idleConversation),
                spaceId === undefined ? undefined : isNull(chatSessions.spaceId),
              ),
            )
            .returning({ id: chatSessions.id });
          // The origin is touched by definition: a space touched before becomes the origin, once.
          if (rows.length > 0 && spaceId !== undefined) {
            await tx
              .delete(chatSessionSpaces)
              .where(
                and(
                  eq(chatSessionSpaces.sessionId, session.id),
                  eq(chatSessionSpaces.spaceId, spaceId),
                ),
              );
          }
          return rows;
        });
      const updated = await (spaceId === undefined ? write() : writingOriginSpace(write));
      if (updated.length === 0) {
        const latest = await getOwnedSession(session.id, sessionScope(c), visibleTo);
        // Another request gave the conversation its origin first.
        if (spaceId !== undefined && latest.spaceId !== null) {
          throw invalidRequest(
            "spaceId is set only on a conversation without an origin space",
            "spaceId",
          );
        }
        throw conflict("chat_turn_in_flight", "The limit cannot change while a turn is running.");
      }
      notifySessionUpdate(session.id, session.orgId, session.userId);
      return c.body(null, 204);
    },

    // PATCH …/sessions/:id/skills — the pins (full set) and the discovery switch. Allowed while a
    // message runs: that one keeps what it read, the next one reads this.
    updateSkills: async (c: Context<ChatEnv>) => {
      const change = await readJsonBody(c, updateSessionSkillsSchema);
      const row = await updateSessionSkills(
        and(eq(chatSessions.id, c.req.param("id")!), openableBy(sessionScope(c)))!,
        change,
      );
      if (!row) throw notFound(SESSION_NOT_FOUND);
      notifySessionUpdate(row.id, row.orgId, row.userId);
      const [dto] = await toDtos(row, [row]);
      return c.json(dto);
    },

    // PUT …/sessions/:id/read — mark the session read (idempotent).
    // Advances the read marker up to the latest known watermark, monotonically
    // (GREATEST) so a late/replayed call can never regress it — and deliberately
    // NOT `updatedAt`, so opening a conversation never reorders the sidebar.
    // Mirrors PUT /notifications/:id/read. The SSE signal syncs the cleared
    // badge to the owner's other devices instantly.
    markRead: async (c: Context<ChatEnv>) => {
      const session = await getOwnedSession(c.req.param("id")!, sessionScope(c));
      await db
        .update(chatSessions)
        .set({
          lastReadEntryId: sql`GREATEST(coalesce(${chatSessions.lastReadEntryId}, 0), coalesce(${chatSessions.lastAnswerEntryId}, 0))`,
        })
        .where(eq(chatSessions.id, session.id));
      notifySessionUpdate(session.id, session.orgId, session.userId);
      return c.body(null, 204);
    },

    // DELETE …/sessions/:id — delete a session, its messages and its files; one with an agent leaves
    // its runs
    remove: async (c: Context<ChatEnv>) => {
      const session = await getOwnedSession(c.req.param("id")!, sessionScope(c), visibleTo);
      if (session.exchangeId === null) {
        await messages.remove(session.orgId, session.id);
      } else {
        await db.delete(chatSessions).where(eq(chatSessions.id, session.id));
        notifySessionUpdate(session.id, session.orgId, session.userId);
      }
      return c.body(null, 204);
    },

    // POST …/sessions/:id/stop — explicit stop (≠ disconnect) of the message being answered, by the
    // id of the conversation the client knows.
    stop: async (c: Context<ChatEnv>) => {
      const session = await getOwnedSession(c.req.param("id")!, sessionScope(c));
      await messages.stop(session.orgId, session.id);
      return c.body(null, 204);
    },
  };
}
