// SPDX-License-Identifier: Apache-2.0

/**
 * The scripted platform `handleChatStream` runs against in the `chat-stream-*.test.ts` files: no
 * network, no real provider, no real Pi session, a real database.
 *
 * `handleChatStream` builds `platformFetch` from `deps.dispatch` and threads it into every
 * platform read, so one in-memory `dispatch` drives the preamble deterministically
 * (`/api/models` → one openai-completions model, routed through the llm-proxy). The engine is
 * injected: production always gets `runPiChat`, which would open a real Pi session; here a scripted
 * engine appends what a turn records through `input.sink`, so the route's OWN responsibilities —
 * admission, the model binding it hands the engine, the stored user entry, the in-flight marker's
 * lifecycle — are asserted without an upstream call. What the engine does with the binding is
 * covered by `pi-chat-engine-live.test.ts` and `pi-chat-model-binding.test.ts`.
 *
 * There is no platform-MCP handshake here: the engine opens its own MCP connection from
 * `platformMcp.url`; the route only mints the bearer.
 */

import { beforeEach, afterEach, expect } from "bun:test";
import { Hono } from "hono";
import { asc, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions, chatSessionSpaces, transcriptEntries } from "@appstrate/db/schema";
import type { TranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";
import { INJECTED_SKILLS_AUTH_EXTRA } from "@appstrate/core/chat-contract";
import type { PrincipalKind, ReachableSpaceGrant } from "@appstrate/core/module";
import { truncateAll } from "../../../apps/api/test/helpers/db.ts";
import { createTestContext, type TestContext } from "../../../apps/api/test/helpers/auth.ts";
import { buildModuleInitContext } from "../../../apps/api/src/lib/modules/registry.ts";
import { errorHandler } from "../../../apps/api/src/middleware/error-handler.ts";
import { initSystemModelProviderKeys } from "../../../apps/api/src/services/model-registry.ts";
import { handleChatStream, type ChatEngine, type ChatEnv } from "../src/chat-stream.ts";
import { drainTurns } from "../src/inflight.ts";
import { chatLoopbackStrategy } from "../src/loopback-auth.ts";
import { chatWakeStrategy } from "../src/wake-auth.ts";
import type { PiChatInput } from "../src/pi-chat/engine.ts";
import { userModelText } from "../src/pi-chat/transcript-session.ts";
import { buildChatPlatformDeps, type ChatPlatformDeps } from "../src/platform-services.ts";
import type { FirstTurnTitleInput, titleFirstTurn } from "../src/session-title.ts";
import { ensureSession } from "../src/persistence.ts";
import { reachableSpace } from "./reachable-space.ts";
import { fakePlatformMcp, type FakeSkill } from "./fake-platform-mcp.ts";
import { transcriptService } from "./transcript-service.ts";

// The chat route reads the system model registry; the HTTP harness initializes it at boot.
initSystemModelProviderKeys();

/** A distinctive marker in the request context's organization name: proves the caller-context block rendered. */
export const CONTEXT_ORG_MARKER = "ChatHandlerTestOrg";
export const MODEL_PRESET_ID = "model_chat_handler_test";
export const TEST_REQUEST_ID = "req_chat_handler_test";

/** One scripted openai-completions model row, in the list envelope `/api/models` returns. */
export function modelsResponse(apiShape = "openai-completions", contextWindow?: number): Response {
  return Response.json({
    object: "list",
    hasMore: false,
    data: [
      {
        id: MODEL_PRESET_ID,
        modelId: "gpt-4o-mini",
        apiShape,
        ...(contextWindow ? { contextWindow } : {}),
        enabled: true,
        is_default: true,
        generation: {
          temperature: "unsupported",
          reasoning: { supported: "unsupported", adaptive: null, levels: {} },
        },
      },
    ],
  });
}

/** The scripted in-memory dispatch. Nothing leaves this process. */
export function scriptedDispatch(
  apiShape?: string,
  listedSkill?: FakeSkill,
): (req: Request) => Promise<Response> {
  const models = async (req: Request): Promise<Response> => {
    const path = new URL(req.url).pathname;
    if (path === "/api/models") return modelsResponse(apiShape);
    return new Response("unexpected dispatch: " + path, { status: 404 });
  };
  return listedSkill ? fakePlatformMcp({ skills: [listedSkill] }, models) : models;
}

/**
 * A scripted engine: records what the route handed it, then appends the entries `runPiChat`
 * records for a plain text answer (the assistant message, the closing `turn_end` step). The
 * concurrency slot is released as the real engine does, so one test cannot starve the next.
 */
export function scriptedEngine(text = "Bonjour le monde"): {
  engine: ChatEngine;
  calls: PiChatInput[];
} {
  const calls: PiChatInput[] = [];
  const engine: ChatEngine = async (input) => {
    calls.push(input);
    try {
      await input.sink.append({
        kind: "message",
        role: "assistant",
        parts: [{ type: "text", content: text }],
        finish_reason: "stop",
      });
      await input.sink.append({
        kind: "step",
        type: "turn_end",
        level: "info",
        data: {
          finish_reason: "stop",
          model_id: input.presetId,
          model_label: input.modelLabel,
          step_count: 1,
        },
      });
      return { finishReason: "stop", answerText: text };
    } finally {
      input.slot.release();
    }
  };
  return { engine, calls };
}

/** The injected-skills claim the turn's MCP bearer resolves to. */
export async function tokenInjectedSkills(input: PiChatInput): Promise<unknown> {
  const resolved = await chatLoopbackStrategy.authenticate({
    headers: new Headers({ authorization: input.platformMcp.headers.Authorization! }),
  } as never);
  return resolved!.extra?.[INJECTED_SKILLS_AUTH_EXTRA];
}

/** The permission set the turn's platform-MCP bearer actually carries. */
export async function tokenPermissions(input: PiChatInput): Promise<string[]> {
  const authorization = input.platformMcp.headers.Authorization;
  expect(typeof authorization).toBe("string");
  const resolved = await chatLoopbackStrategy.authenticate({
    headers: new Headers({ authorization: authorization as string }),
  } as never);
  expect(resolved).not.toBeNull();
  return [...(resolved!.permissions ?? [])].sort();
}

/** The spaces the turn's bearer allowlists, as the loopback strategy resolves them. */
export async function tokenSpaceIds(input: PiChatInput): Promise<readonly string[] | undefined> {
  const resolved = await chatLoopbackStrategy.authenticate({
    headers: new Headers({ authorization: input.platformMcp.headers.Authorization as string }),
  } as never);
  expect(resolved).not.toBeNull();
  return resolved!.spaceIds;
}

type UserBody = Extract<TranscriptEntryBody, { kind: "message"; role: "user" }>;
type UserEntry = Extract<TranscriptEntry, { kind: "message"; role: "user" }>;

/** A stored user entry of typed text, for seeding a conversation's earlier turns. */
export const userText = (content: string): UserBody => ({
  kind: "message",
  role: "user",
  parts: [{ type: "text", content }],
});

/** A stored assistant entry of one text part. */
export const assistantText = (content: string): TranscriptEntryBody => ({
  kind: "message",
  role: "assistant",
  parts: [{ type: "text", content }],
  finish_reason: "stop",
});

/** What the model reads of a stored or submitted user entry (files as pointer lines, directives as `/label`). */
export function modelText(entry: TranscriptEntry): string {
  if (entry.kind !== "message" || entry.role !== "user") throw new Error("not a user entry");
  return userModelText(entry, {
    fileDelivery: { image: false, pdf: false },
    sent: new Map(),
  }).join("\n\n");
}

/** The user entries among stored `entries`, as the attachment loader takes them. */
export const userEntriesOf = (entries: readonly TranscriptEntry[]): UserEntry[] =>
  entries.filter((entry): entry is UserEntry => entry.kind === "message" && entry.role === "user");

/** What `postChat` can override. */
export interface PostChatOverrides {
  /** apiShape of the single scripted `/api/models` row. */
  apiShape?: string;
  /** Stand in for the platform's credential resolution. */
  resolveChatModel?: ChatPlatformDeps["resolveChatModel"];
  /** Stand in for the platform's usage writer. */
  recordChatUsage?: ChatPlatformDeps["recordChatUsage"];
  /** The one skill the scripted platform MCP server lists. */
  listedSkill?: FakeSkill;
  /** Replace the whole scripted dispatch (to observe request timing). */
  dispatch?: (req: Request) => Promise<Response>;
  /** Stand in for the platform's composer-attachment resolution. */
  resolveChatAttachment?: ChatPlatformDeps["resolveChatAttachment"];
  /** The caller's grants in the test context's one space, besides the ones that make it an acting space. */
  permissions?: Set<string>;
  /** Replace the new message's parts (to carry a composer attachment). */
  parts?: unknown[];
  /** The new message's id. */
  messageId?: string;
  /** The kind the auth pipeline resolved; production reaches here as `user` only. */
  principalKind?: PrincipalKind;
  /** The spaces the caller reaches; omitted = the test context's default space, with `permissions`. */
  reachable?: ReachableSpaceGrant[];
  /** The org-level half of the caller's grants (`ReachedSpaces.orgPermissions`); omitted = none. */
  orgHalf?: ReadonlySet<string>;
  /** Extra body fields, e.g. a new conversation's `pins` / `skill_discovery`. */
  body?: Record<string, unknown>;
  /** Extra request headers, e.g. `X-Chat-Locale`. */
  headers?: Record<string, string>;
  /** The admission gate; omitted = the platform's. */
  checkUsageAllowed?: ChatPlatformDeps["checkUsageAllowed"];
  /** The transcript store; omitted = the platform's. */
  transcript?: ChatPlatformDeps["transcript"];
  /** The first turn's title generator; omitted = one that records the call and skips. */
  generateTitle?: (input: FirstTurnTitleInput) => Promise<unknown>;
}

/**
 * Registers the per-test setup (clean database, a test org, every turn drained at the end) in the
 * calling `describe` and returns what the tests drive. A turn runs detached and the registry of
 * those is a process-wide singleton: a test that returns while one settles hands it to whichever
 * file runs next.
 */
export function useChatHarness() {
  let ctx: TestContext;
  /** What `app.onError` saw, so a thrown invariant can be asserted on its message. */
  let handlerError: Error | null = null;
  /** What the route asked the title generator; no turn here reaches a model for a title. */
  const titleCalls: FirstTurnTitleInput[] = [];

  beforeEach(async () => {
    await truncateAll();
    handlerError = null;
    titleCalls.length = 0;
    ctx = await createTestContext({ orgSlug: "chat-handler-org" });
  });

  afterEach(async () => {
    await drainTurns(5_000);
  });

  /** The test context's one space, holding `permissions` on top of what makes it an acting space. */
  function defaultReach(permissions: ReadonlySet<string> = new Set()): ReachableSpaceGrant {
    return reachableSpace({
      id: ctx.defaultSpaceId,
      name: "Default",
      role: "owner",
      permissions: [...new Set(["chat:read", "chat:write", "mcp:read", ...permissions])],
    });
  }

  /** A `Hono<ChatEnv>` app mirroring what the platform auth pipeline sets. */
  function buildApp(
    deps: ChatPlatformDeps,
    engine: ChatEngine | undefined,
    reachable: ReachableSpaceGrant[],
    principalKind: PrincipalKind = "user",
    orgHalf: ReadonlySet<string> = new Set(),
    generateTitle?: PostChatOverrides["generateTitle"],
  ) {
    const app = new Hono<ChatEnv>();
    // Production's RFC 9457 error boundary renders a non-`ApiError` as a bare 500: keep the error.
    app.onError((error, context) => {
      handlerError = error;
      return errorHandler(error, context as never);
    });
    app.post("/api/orgs/:orgId/chat", async (c) => {
      // As the auth pipeline: what the wake's own strategy attaches, the person's session none.
      const waking = await chatWakeStrategy.authenticate({ headers: c.req.raw.headers } as never);
      if (waking) c.set("authExtra", waking.extra);
      c.set("requestId", TEST_REQUEST_ID);
      c.set("orgId", ctx.orgId);
      c.set("user", ctx.user);
      c.set("reachable", reachable);
      c.set("reachableOrgHalf", orgHalf);
      c.set("principalKind", principalKind);
      c.set("orgRole", "owner");
      c.set("orgName", CONTEXT_ORG_MARKER);
      c.set("orgSlug", ctx.org.slug);
      return handleChatStream(c, deps, engine, async (input) => {
        titleCalls.push(input);
        return ((await generateTitle?.(input)) ?? "skipped") as Awaited<
          ReturnType<typeof titleFirstTurn>
        >;
      });
    });
    return app;
  }

  /**
   * The route and the deps it runs on. Its dispatch re-enters it for a woken turn, as production's
   * re-enters the platform.
   */
  function platform(engine: ChatEngine | undefined, overrides?: PostChatOverrides) {
    const scripted =
      overrides?.dispatch ?? scriptedDispatch(overrides?.apiShape, overrides?.listedSkill);
    const deps: ChatPlatformDeps = {
      ...buildChatPlatformDeps(buildModuleInitContext()),
      transcript: overrides?.transcript ?? transcriptService,
      dispatch: async (request) =>
        new URL(request.url).pathname === `/api/orgs/${ctx.orgId}/chat`
          ? app.request(request)
          : scripted(request),
      ...(overrides?.resolveChatModel ? { resolveChatModel: overrides.resolveChatModel } : {}),
      ...(overrides?.recordChatUsage ? { recordChatUsage: overrides.recordChatUsage } : {}),
      ...(overrides?.checkUsageAllowed ? { checkUsageAllowed: overrides.checkUsageAllowed } : {}),
      ...(overrides?.resolveChatAttachment
        ? { resolveChatAttachment: overrides.resolveChatAttachment }
        : {}),
    };
    const app: Hono<ChatEnv> = buildApp(
      deps,
      engine,
      overrides?.reachable ?? [defaultReach(overrides?.permissions)],
      overrides?.principalKind,
      overrides?.orgHalf,
      overrides?.generateTitle,
    );
    return { app, deps };
  }

  /** Send one message to conversation `sessionId`; the response is the route's `202` (or its refusal). */
  async function postChat(
    sessionId: string,
    generation?: { temperature?: number; reasoning_level?: string },
    engine?: ChatEngine,
    overrides?: PostChatOverrides,
  ): Promise<Response> {
    const { app } = platform(engine, overrides);
    return app.request(`/api/orgs/${ctx.orgId}/chat`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-org-id": ctx.orgId,
        ...overrides?.headers,
      },
      body: JSON.stringify({
        id: sessionId,
        message: {
          id: overrides?.messageId ?? "u1",
          role: "user",
          parts: overrides?.parts ?? [{ type: "text", text: "dis bonjour" }],
        },
        ...(generation ? { generation } : {}),
        ...overrides?.body,
      }),
    });
  }

  /** A conversation's stored entries, in order. */
  const entriesOf = (sessionId: string): Promise<TranscriptEntry[]> =>
    transcriptService.list(ctx.orgId, sessionId, { limit: 1_000 });

  /** The turn id each stored entry of the conversation carries, in order. */
  async function turnIdsOf(sessionId: string): Promise<string[]> {
    const rows = await db
      .select({ turnId: transcriptEntries.turnId })
      .from(transcriptEntries)
      .where(eq(transcriptEntries.chatSessionId, sessionId))
      .orderBy(asc(transcriptEntries.id));
    return rows.map((row) => row.turnId);
  }

  /** The conversation's row; undefined when no turn created it. */
  const sessionRow = async (sessionId: string) =>
    (await db.select().from(chatSessions).where(eq(chatSessions.id, sessionId)))[0];

  /** The spaces recorded as touched by the conversation (its origin aside), sorted. */
  const touchedSpacesOf = async (sessionId: string): Promise<string[]> =>
    (
      await db
        .select({ spaceId: chatSessionSpaces.spaceId })
        .from(chatSessionSpaces)
        .where(eq(chatSessionSpaces.sessionId, sessionId))
    )
      .map((row) => row.spaceId)
      .sort();

  /** Every transcript row of the test database: a refused turn leaves none. */
  const allEntries = () => db.select().from(transcriptEntries);

  /** An earlier turn of an existing conversation: its user entry and its answer. */
  async function seedTurn(
    sessionId: string,
    spaceIds: string[],
    entries: TranscriptEntryBody[],
    origin?: () => { spaceId: string; restricted: boolean },
  ): Promise<void> {
    await ensureSession(sessionId, ctx.orgId, ctx.user.id, spaceIds, undefined, origin);
    await transcriptService.append(
      ctx.orgId,
      { chatSessionId: sessionId, turnId: "trn_00000000000000000000000000000001" },
      entries,
    );
  }

  return {
    get ctx() {
      return ctx;
    },
    handlerError: () => handlerError,
    titleCalls,
    defaultReach,
    platform,
    postChat,
    entriesOf,
    turnIdsOf,
    allEntries,
    sessionRow,
    touchedSpacesOf,
    seedTurn,
  };
}
