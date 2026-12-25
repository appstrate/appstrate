// SPDX-License-Identifier: Apache-2.0

/**
 * Chat API — session CRUD + history READ.
 *
 * There is ONE kind of conversation: it belongs to the organization and its
 * author, under `/api/orgs/:orgId/chat/*`. Its nullable ORIGIN space
 * (`chat_sessions.space_id`) is not an owner; the TOUCHED set (the origin space
 * plus `chat_session_spaces`) is what spaces filter it by, and it is visible to its
 * author only while they reach, with `chat:read`, every space of that set. A
 * conversation may be limited (`restricted`) to its origin space; one without an
 * origin takes it only by being limited there (PATCH), and keeps it once set.
 * Sessions are personal: every query filters by (orgId, userId).
 *
 * Persistence is server-authoritative and has exactly TWO writers, both in
 * `persistence.ts`. `POST /api/orgs/:orgId/chat` is the only one on a request
 * path: it stores the user entry before inference and the turn's entries as they settle
 * (`chat-stream.ts`, `pi-chat/engine.ts`); a turn that ended runs wake goes through
 * it too (`run-wake.ts`). The second is `persistNotices`, which tells an idle session
 * the ended runs no turn told it (`run-reconcile.ts`). A conversation runs one turn at
 * a time: a turn claims it by setting `active_stream_id`, refused (409
 * `chat_turn_in_flight`) while another live turn holds it. The two writers never
 * overlap: `persistNotices` takes the session row's lock and refuses while a live turn
 * holds `active_stream_id`, so a turn owns its conversation from
 * start to end. The routes below therefore never accept a message —
 * `GET …/sessions/:id/transcript` pages the conversation's stored entries, and
 * `GET /api/realtime/transcript?chat_session_id=` streams them as they land.
 *
 * Rate limiting: `services.http.rateLimit` (platform capability), captured into
 * the router's `ChatPlatformDeps` at module init (see index.ts).
 */

import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { and, desc, eq, ilike, isNull, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import type { TokenUsage } from "@appstrate/core/token-usage";
import type { ConversationAccessParams } from "@appstrate/core/module";
import { db } from "@appstrate/db/client";
import { chatSessions, chatSessionSpaces, llmUsage } from "@appstrate/db/schema";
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
import { handleChatStream, pinnedSkillIdsSchema, type ChatEngine } from "./chat-stream.ts";
import { readChatCommands } from "./chat-commands.ts";
import { callerMcpOpener, dispatchFetch } from "./platform-mcp.ts";
import { callerGrants, turnUsesDrafts } from "./turn-permissions.ts";
import type { ChatEnv } from "./prompt.ts";
import { liveTurn, markerAfterTouch, noLiveTurn } from "./turn-claim.ts";
import { mintSessionId } from "./session-id.ts";
import { notifySessionUpdate } from "@appstrate/db/conversation-signal";
import { livingRunCounts } from "./run-reconcile.ts";
import { listSessionIntegrations } from "./session-integrations.ts";
import {
  createSession,
  pinnedSkillsOf,
  updateSessionSkills,
  sessionVisible,
  touchedSpaceIds,
  touchedUnder,
  writingOriginSpace,
} from "./persistence.ts";
import {
  readableSpaceIds,
  spacesHolding,
  canActIn,
  conversationOrigin,
  actingSpaces,
  type ChatPermission,
  type ChatPlatformDeps,
} from "./platform-services.ts";

const SESSIONS_PAGE_SIZE = 100;

const SESSIONS_SEARCH_MAX = 200;

/**
 * `%`, `_` and `\` taken as typed (Postgres' default LIKE escape is the
 * backslash). Mirrors `apps/api/src/lib/like-pattern.ts`, which a module
 * package cannot import.
 */
function likeContains(text: string): string {
  return `%${text.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

export const createSessionSchema = z.object({
  title: z.string().overwrite(toPgSafe).min(1).max(200).optional(),
  /** The conversation's origin space: the space selected when it is created. */
  spaceId: z.string().min(1).optional(),
  /** Limited to the origin space (`spaceId` required). */
  restricted: z.boolean().optional(),
});

export const updateSessionSchema = z
  .object({
    title: z.string().overwrite(toPgSafe).min(1).max(200).optional(),
    /** Limit (`true`, needs an origin space the caller can act in) or lift (`false`) it. */
    restricted: z.boolean().optional(),
    /** The origin space of a conversation without one, given only by limiting it there. */
    spaceId: z.string().min(1).optional(),
  })
  .strict()
  .refine((body) => body.title !== undefined || body.restricted !== undefined, {
    error: "title or restricted is required",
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

function toSessionDto(row: SessionRow, touchedSpaceIds: readonly string[], activeRuns: number) {
  return {
    object: "chat_session" as const,
    id: row.id,
    title: row.title,
    // True while a turn is generating — lets the UI badge an "unread" reply on a
    // conversation the user has left, and detect when it finishes. A marker past
    // the turn deadline belongs to a turn whose process died (`turn-claim.ts`).
    generating: liveTurn(row),
    active_runs: activeRuns,
    // Computed server-side from the two transcript-position watermarks so only a
    // boolean crosses the wire — no clock anywhere. Unread = an answer landed
    // past the owner's read marker.
    unread:
      row.lastAnswerEntryId != null &&
      (row.lastReadEntryId == null || row.lastReadEntryId < row.lastAnswerEntryId),
    skill_discovery: row.skillDiscovery,
    pins: pinnedSkillsOf(row),
    spaceId: row.spaceId,
    restricted: row.restricted,
    space_ids: touchedSpaceIds,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The DTOs of `rows`, sessions of `orgId`: one query for all touched sets, one for all run counts. */
async function toSessionDtos(orgId: string, rows: SessionRow[]) {
  const ids = rows.map((row) => row.id);
  const [touched, living] = await Promise.all([touchedSpaceIds(ids), livingRunCounts(orgId, ids)]);
  return rows.map((row) => toSessionDto(row, touched.get(row.id) ?? [], living.get(row.id) ?? 0));
}

/**
 * What a session query is scoped to: the author alone (ownership is part of the
 * query, not a display filter), and the spaces they read with `chat:read` — a
 * session is visible while every space of its touched set is among them.
 */
interface SessionScope {
  orgId: string;
  userId: string;
  readable: readonly string[];
}

/** The sessions the scope can OPEN, and list: its author's visible ones. */
const openableBy = (scope: SessionScope): SQL =>
  and(
    eq(chatSessions.orgId, scope.orgId),
    eq(chatSessions.userId, scope.userId),
    sessionVisible(scope.readable),
  )!;

async function findOwnedSession(id: string, scope: SessionScope): Promise<SessionRow | undefined> {
  const [session] = await db
    .select()
    .from(chatSessions)
    .where(and(eq(chatSessions.id, id), openableBy(scope)))
    .limit(1);
  return session;
}

/**
 * The `conversationAccess` hook: the platform's transcript stream opens a conversation exactly
 * when the session routes would. A credential confined to spaces holds no conversation.
 */
export async function conversationReadable(params: ConversationAccessParams): Promise<boolean> {
  if (params.reach.confined) return false;
  const session = await findOwnedSession(params.chatSessionId, {
    orgId: params.orgId,
    userId: params.userId,
    readable: readableSpaceIds(params.reach.spaces),
  });
  return session !== undefined;
}

async function getOwnedSession(id: string, scope: SessionScope): Promise<SessionRow> {
  const session = await findOwnedSession(id, scope);
  if (!session) throw notFound("Chat session not found");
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

// ---------------------------------------------------------------------------
// Router — built once at module init with the platform deps captured from
// `ctx.services` (rate limiter + in-process dispatch + subscription-model resolution).
// ---------------------------------------------------------------------------

/** The shape `requireModulePermission` returns — what a route's permission guard is. */
type PermissionGuard = ReturnType<typeof requireModulePermission>;

/** `engine`: a test's scripted one, see {@link ChatEngine}. */
export function createChatRouter(deps: ChatPlatformDeps, engine?: ChatEngine) {
  const router = new Hono<ChatEnv>();

  // Platform per-route limiter (the turn fans out into metered LLM
  // traffic). The platform always supplies it via deps — no unlimited fallback.
  const rateLimited = (limitPerMinute: number): MiddlewareHandler => deps.rateLimit(limitPerMinute);

  // The chat enters no space, so the space-level guard could never pass: a route is
  // admitted when SOME space the caller reaches grants its permission (the platform's
  // reach: persona and credential ceiling included; an end-user is refused there), and
  // each handler then narrows by the spaces the caller reads. The reach is read once,
  // here, and rides the context.
  router.use("/api/orgs/:orgId/chat/*", async (c, next) => {
    const orgId = c.req.param("orgId");
    // Set by the org-path context for a member (or pinned by the credential); absent otherwise.
    if (c.get("orgId") !== orgId) {
      throw forbidden("Not a member of this organization");
    }
    // Like every `/api/orgs/:orgId/*` route, this reads no `X-Space-Id`: a request that
    // carries one (the MCP router adds it to every dispatched hop) is served all the same.
    const { spaces, confined, orgPermissions } = await deps.reachableSpaces(c, orgId);
    // A credential confined to spaces (pinned to one, or the chat's own bearer with its space
    // allowlist) cannot hold a conversation: a conversation's spaces are the caller's, whichever
    // the credential would let a call name, and a turn never opens another turn.
    if (confined) {
      throw forbidden("A credential confined to spaces cannot use the organization chat endpoint.");
    }
    c.set("reachable", spaces);
    c.set("reachableOrgHalf", new Set(orgPermissions));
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
  // Starting a turn or a conversation needs a space the turn may act in (`actingSpaces`):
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

  // The composer's `/` menu: the skills and agents of the spaces a turn would act in.
  router.get("/api/orgs/:orgId/chat/commands", rateLimited(60), ...actingGuards, async (c) => {
    const reachable = c.get("reachable");
    const { spaceId } = parseStrictQuery(c, chatCommandsQuerySchema);
    if (spaceId !== undefined && !canActIn(reachable, spaceId)) {
      throw invalidRequest("spaceId must be a space this conversation can act in", "spaceId");
    }
    // A space asked for stands for a conversation limited to it, whose grants are narrowed alike.
    const spaces = actingSpaces(reachable).filter(
      (space) => spaceId === undefined || space.id === spaceId,
    );
    const permissions = callerGrants(spaces, spaceId !== undefined, c.get("reachableOrgHalf"));
    const commands = await readChatCommands(
      callerMcpOpener(c, dispatchFetch(deps), {
        permissions,
        spaces,
        restricted: spaceId !== undefined,
      }),
      {
        readsSkills: permissions.has("skills:read"),
        drafts: turnUsesDrafts(permissions),
      },
    );
    return c.json(commands);
  });

  // POST …/chat — a message, and the turn answering it (202; the entries stream on
  // the realtime transcript). 20/min: every call fans out into metered LLM traffic.
  router.post("/api/orgs/:orgId/chat", rateLimited(20), ...actingGuards, (c) =>
    handleChatStream(c, deps, engine),
  );

  return router;
}

/** The scope of a request: its author, and the spaces they read with `chat:read`. */
function sessionScope(c: Context<ChatEnv>): SessionScope {
  return {
    orgId: c.get("orgId"),
    userId: c.get("user").id,
    readable: readableSpaceIds(c.get("reachable")),
  };
}

/** The session handlers — CRUD, transcript page, read marker, stop. */
function createSessionHandlers(deps: ChatPlatformDeps) {
  return {
    // GET …/sessions — most recent activity first, keyset on `(updatedAt, id)`;
    // the bound is the cursor ROW, compared in SQL at full precision.
    list: async (c: Context<ChatEnv>) => {
      const scope = sessionScope(c);
      const { spaceId, q: search, startingAfter } = parseStrictQuery(c, listSessionsQuerySchema);
      const limit = parseListLimit(c, { defaultLimit: SESSIONS_PAGE_SIZE });
      // `?spaceId=` keeps the conversations whose touched set holds that space or is empty, in a space the caller
      // must read: a space outside their reach is refused, like any unknown filter value.
      if (spaceId !== undefined && !scope.readable.includes(spaceId)) {
        throw invalidRequest("spaceId must be a space you can read chats in", "spaceId");
      }
      const listed = and(
        openableBy(scope),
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
        publicOrigin: deps.publicOrigin,
        hasMore,
        lastId: page.at(-1)?.id,
      });
      return c.json(listResponse(await toSessionDtos(c.get("orgId"), page), { hasMore }));
    },

    // POST …/sessions — start a new conversation, with its origin space and limit
    create: async (c: Context<ChatEnv>) => {
      const data = await readJsonBody(c, createSessionSchema, { allowEmpty: true });
      const origin = conversationOrigin(c.get("reachable"), data);
      const row = await createSession({
        id: mintSessionId(),
        orgId: c.get("orgId"),
        userId: c.get("user").id,
        title: data.title ?? null,
        spaceId: origin?.spaceId ?? null,
        restricted: origin?.restricted ?? false,
      });
      notifySessionUpdate(row.id, row.orgId, row.userId);
      const [dto] = await toSessionDtos(row.orgId, [row]);
      return c.json(dto, 201);
    },

    // GET …/sessions/:id — the conversation and what its turns consumed
    get: async (c: Context<ChatEnv>) => {
      const session = await getOwnedSession(c.req.param("id")!, sessionScope(c));
      const [[dto], spend] = await Promise.all([
        toSessionDtos(session.orgId, [session]),
        loadSessionSpend(session.id, session.orgId),
      ]);
      return c.json({ ...dto, ...spend });
    },

    // GET …/sessions/:id/transcript — one page of the conversation's entries, as the API serves
    // them (large values cut, no provider state), like `GET /api/runs/{id}/transcript`. `after` is the last
    // entry id the caller holds.
    transcript: async (c: Context<ChatEnv>) => {
      parseStrictQuery(c, transcriptPageQuerySchema);
      const session = await getOwnedSession(c.req.param("id")!, sessionScope(c));
      return respondTranscriptPage(c, deps.publicOrigin, (page) =>
        deps.transcript.listServed(session.orgId, session.id, page),
      );
    },

    // GET …/sessions/:id/integrations — the integrations its calls and its run trees' calls reached
    integrations: async (c: Context<ChatEnv>) => {
      const session = await getOwnedSession(c.req.param("id")!, sessionScope(c));
      return c.json(listResponse(await listSessionIntegrations(session.id, session.orgId)));
    },

    // PATCH …/sessions/:id — rename, limit to the origin space (giving one to a conversation
    // without it), or lift the limit
    update: async (c: Context<ChatEnv>) => {
      const session = await getOwnedSession(c.req.param("id")!, sessionScope(c));
      const { title, restricted, spaceId } = await readJsonBody(c, updateSessionSchema);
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
      // The turn in flight keeps the reach it was minted with, so the limit changes between turns.
      const write = () =>
        db.transaction(async (tx) => {
          const rows = await tx
            .update(chatSessions)
            .set({
              ...(title === undefined ? {} : { title }),
              ...(restricted === undefined ? {} : { restricted }),
              ...(spaceId === undefined ? {} : { spaceId }),
              // Renaming reorders the sidebar; limiting or lifting the limit does not (as pins don't).
              ...(title === undefined
                ? {}
                : { updatedAt: new Date(), activeStreamId: markerAfterTouch() }),
            })
            .where(
              and(
                eq(chatSessions.id, session.id),
                restricted === undefined
                  ? undefined
                  : or(eq(chatSessions.restricted, restricted), noLiveTurn()),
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
        const latest = await getOwnedSession(session.id, sessionScope(c));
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
    // turn runs: that turn keeps what it read, the next one reads this.
    updateSkills: async (c: Context<ChatEnv>) => {
      const change = await readJsonBody(c, updateSessionSkillsSchema);
      const row = await updateSessionSkills(
        and(eq(chatSessions.id, c.req.param("id")!), openableBy(sessionScope(c)))!,
        change,
      );
      if (!row) throw notFound("Chat session not found");
      notifySessionUpdate(row.id, row.orgId, row.userId);
      const [dto] = await toSessionDtos(row.orgId, [row]);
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

    // DELETE …/sessions/:id — delete a session (entries cascade)
    remove: async (c: Context<ChatEnv>) => {
      const session = await getOwnedSession(c.req.param("id")!, sessionScope(c));
      // Detach-or-delete the session's files BEFORE the session row is removed:
      // a file a run still consumes is detached (kept); the rest are deleted
      // (row + counter + storage). Must precede the delete — the chat_session_id FK
      // cascade would otherwise wipe the files (and their links) first.
      //
      // Both run in ONE transaction: the teardown and the `chat_sessions` delete
      // commit atomically, so an attachment materializing between them can no
      // longer be cascade-deleted with no storage-deletion outbox job (orphaned
      // S3 object). The teardown locks the org row FOR UPDATE — the same
      // serialization point the materialize path takes — so the two serialize.
      await db.transaction(async (tx) => {
        await deps.cleanupSessionFiles(session.id, session.orgId, tx);
        await tx.delete(chatSessions).where(eq(chatSessions.id, session.id));
      });
      notifySessionUpdate(session.id, session.orgId, session.userId);
      return c.body(null, 204);
    },

    // POST …/sessions/:id/stop — explicit stop (≠ disconnect): abort the
    // session's in-flight generation. Keyed by session id (the conversation the
    // client knows); the turn in flight is resolved server-side.
    stop: async (c: Context<ChatEnv>) => {
      const session = await getOwnedSession(c.req.param("id")!, sessionScope(c));
      if (session.activeStreamId) deps.turnStop.request(session.activeStreamId);
      return c.body(null, 204);
    },
  };
}
