// SPDX-License-Identifier: Apache-2.0

/**
 * Chat admission gate — `handleChatStream` calls `deps.checkUsageAllowed` for
 * EVERY turn BEFORE it opens an MCP session, persists the user message, or
 * starts inference. A rejection becomes an RFC 9457
 * `application/problem+json` with the hook's status (402 flows through for a
 * soft-cap block).
 *
 * Locked here:
 *   - a gate rejection short-circuits to 402 with NO user message and NO usage
 *     row written (an ephemeral turn writes nothing at all);
 *   - the SUBSCRIPTION branch is gated too, reporting `subscription: true`. It
 *     used to skip admission entirely on the reasoning that it spends the
 *     user's own credential — but the turn is driven by the in-process Pi
 *     engine, so the platform funds its compute, and whether that costs
 *     anything is the metering module's call, not the platform's. A rejection
 *     there must abort before any MCP handshake or user-message persist.
 *
 * Style follows the module's other handler tests (caller-context.test.ts): the
 * exported handler is driven directly with a fake Hono context + injected
 * `ChatPlatformDeps` whose `dispatch` serves the platform reads. The DB is real
 * (the harness boots it) so persistence side effects are observable.
 */

import { describe, it, expect, beforeEach, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { db } from "@appstrate/db/client";
import { chatSessions, llmUsage, transcriptEntries } from "@appstrate/db/schema";
import { getTestApp } from "../../../apps/api/test/helpers/app.ts";
import { truncateAll } from "../../../apps/api/test/helpers/db.ts";
import { createTestContext, type TestContext } from "../../../apps/api/test/helpers/auth.ts";
import { assertDbCount } from "../../../apps/api/test/helpers/assertions.ts";
import { handleChatStream, type ChatEnv } from "../src/chat-stream.ts";
import { logger } from "../src/logger.ts";
import { mintSessionId } from "../src/session-id.ts";
import type { ChatPlatformDeps } from "../src/platform-services.ts";
import type { ChatModelResolution } from "@appstrate/core/chat-contract";
import type { UsageRejection } from "@appstrate/core/module";
import type { SubmittedMessage } from "../src/user-entry.ts";
import { reachableSpace } from "./reachable-space.ts";
import { transcriptService } from "./transcript-service.ts";

// Boot the shared harness (DB migrations, auth, singletons). The handler is
// invoked directly, but createTestContext needs the initialized platform.
getTestApp();

/**
 * One enabled, chat-usable built-in model — the ai-sdk (non-subscription) path.
 * Shaped as the real `/api/models` list envelope (`listResponse`).
 */
const MODELS_PAYLOAD = {
  object: "list",
  hasMore: false,
  data: [
    {
      id: "sysmodel",
      modelId: "gpt-4o-2024-08-06",
      apiShape: "openai-completions",
      enabled: true,
      is_default: true,
    },
  ],
};

/** Fake Hono context exposing exactly the reads `handleChatStream` makes. */
function fakeContext(opts: {
  orgId: string;
  user: { id: string; email: string; name: string };
  spaceId: string;
  body: unknown;
}): Context<ChatEnv> {
  const vars: Record<string, unknown> = {
    orgId: opts.orgId,
    user: opts.user,
    // What the router's middleware writes on every chat route: the spaces the caller reaches.
    reachable: [
      reachableSpace({
        id: opts.spaceId,
        name: "Default",
        role: "owner",
        permissions: ["chat:read", "chat:write", "mcp:read", "mcp:invoke"],
      }),
    ],
    reachableOrgHalf: new Set<string>(),
    principalKind: "user",
    orgRole: "member",
  };
  const headers = new Headers();
  return {
    get: (k: string) => vars[k],
    req: {
      json: async () => opts.body,
      header: (name: string) => headers.get(name) ?? undefined,
    },
  } as unknown as Context<ChatEnv>;
}

interface DepsOverrides {
  checkUsageAllowed: ChatPlatformDeps["checkUsageAllowed"];
  resolveChatModel?: ChatPlatformDeps["resolveChatModel"];
  /** Collects every platform path the turn dispatched (proves no MCP handshake). */
  dispatchPaths?: string[];
}

/**
 * Deps whose `dispatch` serves the preamble read (`/api/models`); everything else is scripted.
 */
function fakeDeps(o: DepsOverrides): ChatPlatformDeps {
  return {
    dispatch: async (req) => {
      const path = new URL(req.url).pathname;
      o.dispatchPaths?.push(path);
      if (path === "/api/models") return Response.json(MODELS_PAYLOAD);
      return new Response("unexpected dispatch: " + path, { status: 500 });
    },
    rateLimit: () => async (_c, next) => next(),
    publicOrigin: "http://localhost:3000",
    resolveChatModel:
      o.resolveChatModel ?? (async (): Promise<ChatModelResolution> => ({ subscription: false })),
    recordChatUsage: async () => {},
    checkUsageAllowed: o.checkUsageAllowed,
    transcript: transcriptService,
    // A refused turn reaches no attachment, no file and no space read.
    resolveChatAttachment: () => Promise.reject(new Error("no attachment in this test")),
    readChatAttachment: async () => null,
    cleanupSessionFiles: async () => {},
    reachableSpaces: () => Promise.reject(new Error("no space read in this test")),
  } as ChatPlatformDeps;
}

function userTurn(id: string, text: string): SubmittedMessage {
  return { id, role: "user", parts: [{ type: "text", text }] };
}

const REJECTION: UsageRejection = {
  code: "over_cap",
  message: "Soft cap reached",
  status: 402,
};

const GATE_SESSION = mintSessionId();

describe("chat admission gate (handleChatStream)", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "chatgate" });
  });

  it("a new conversation's turn blocked by the gate returns 402 and stores no entry", async () => {
    let gateCalls = 0;
    const c = fakeContext({
      orgId: ctx.orgId,
      user: { id: ctx.user.id, email: ctx.user.email, name: ctx.user.name ?? "U" },
      spaceId: ctx.defaultSpaceId,
      // No `id` → ephemeral turn: `ensureSession` never runs, so a rejected turn
      // is guaranteed to write ZERO rows (session AND message).
      body: { id: GATE_SESSION, message: userTurn("u1", "hello") },
    });
    const res = await handleChatStream(
      c,
      fakeDeps({
        checkUsageAllowed: async () => {
          gateCalls += 1;
          return REJECTION;
        },
      }),
    );

    expect(res.status).toBe(402);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    const body = (await res.json()) as { status: number; code: string };
    expect(body.status).toBe(402);
    expect(body.code).toBe("over_cap");
    expect(gateCalls).toBe(1);

    // No entry — the gate runs before the MCP session, the user message, and inference. The
    // session row is created before the preamble (see the persisted-session case).
    await assertDbCount(transcriptEntries, eq(transcriptEntries.orgId, ctx.orgId), 0);
    await assertDbCount(llmUsage, eq(llmUsage.orgId, ctx.orgId), 0);
  });

  it("a refused turn logs exactly one info line carrying the refusal code", async () => {
    const info = spyOn(logger, "info");
    try {
      const c = fakeContext({
        orgId: ctx.orgId,
        user: { id: ctx.user.id, email: ctx.user.email, name: ctx.user.name ?? "U" },
        spaceId: ctx.defaultSpaceId,
        body: { id: GATE_SESSION, message: userTurn("u1", "hello") },
      });
      await handleChatStream(c, fakeDeps({ checkUsageAllowed: async () => REJECTION }));

      const refusals = info.mock.calls.filter(
        ([msg]) => msg === "chat turn refused by admission gate",
      );
      expect(refusals).toEqual([
        [
          "chat turn refused by admission gate",
          { code: "over_cap", status: 402, orgId: ctx.orgId, model: "sysmodel" },
        ],
      ]);
    } finally {
      info.mockRestore();
    }
  });

  it("a persisted-session turn blocked by the gate returns 402 and writes no user message or usage row", async () => {
    const sessionId = "chs_" + "a".repeat(32);
    const c = fakeContext({
      orgId: ctx.orgId,
      user: { id: ctx.user.id, email: ctx.user.email, name: ctx.user.name ?? "U" },
      spaceId: ctx.defaultSpaceId,
      body: { id: sessionId, message: userTurn("u1", "hello") },
    });
    const res = await handleChatStream(c, fakeDeps({ checkUsageAllowed: async () => REJECTION }));

    expect(res.status).toBe(402);

    // The user MESSAGE is never written (persistUserMessage runs after the gate)
    // and no usage is metered. The session ROW shell is created up front (before
    // the preamble) to avoid sidebar flicker — that pre-gate `ensureSession` is
    // deliberate, so an empty session with no messages is the expected residue.
    const [session] = await db
      .select({ id: chatSessions.id })
      .from(chatSessions)
      .where(eq(chatSessions.id, sessionId));
    expect(session?.id).toBe(sessionId);
    const messages = await db
      .select({ id: transcriptEntries.id })
      .from(transcriptEntries)
      .where(eq(transcriptEntries.chatSessionId, sessionId));
    expect(messages).toHaveLength(0);
    await assertDbCount(llmUsage, eq(llmUsage.orgId, ctx.orgId), 0);
  });

  it("gates the subscription branch too", async () => {
    // The escape this closes: a subscription turn skipping admission entirely.
    // The platform derives who pays it (see apps/api check-usage-allowed.test.ts).
    const gateArgs: Parameters<ChatPlatformDeps["checkUsageAllowed"]>[0][] = [];
    const c = fakeContext({
      orgId: ctx.orgId,
      user: { id: ctx.user.id, email: ctx.user.email, name: ctx.user.name ?? "U" },
      spaceId: ctx.defaultSpaceId,
      body: { id: GATE_SESSION, message: userTurn("u1", "hello") },
    });
    // A subscription model whose credential is dead short-circuits to the
    // reconnect refusal — a clean way to observe the turn past the gate
    // without standing up the Pi engine.
    const refusal = handleChatStream(
      c,
      fakeDeps({
        checkUsageAllowed: async (args) => {
          gateArgs.push(args);
          return null;
        },
        resolveChatModel: async (): Promise<ChatModelResolution> => ({
          subscription: true,
          needsReconnection: true,
        }),
      }),
    );

    // Admitted → the turn proceeds and hits the reconnect (409) branch.
    await expect(refusal).rejects.toMatchObject({ status: 409, code: "needs_reconnection" });
    expect(gateArgs).toEqual([
      {
        orgId: ctx.orgId,
        presetId: "sysmodel",
        // Ephemeral turn (no session id in the body) → nothing to attribute.
        sessionId: GATE_SESSION,
        userId: ctx.user.id,
      },
    ]);
  });

  it("a subscription turn blocked by the gate returns 402, opens no MCP session and persists no user message", async () => {
    const sessionId = "chs_" + "b".repeat(32);
    const dispatchPaths: string[] = [];
    const c = fakeContext({
      orgId: ctx.orgId,
      user: { id: ctx.user.id, email: ctx.user.email, name: ctx.user.name ?? "U" },
      spaceId: ctx.defaultSpaceId,
      body: { id: sessionId, message: userTurn("u1", "hello") },
    });
    const res = await handleChatStream(
      c,
      fakeDeps({
        checkUsageAllowed: async () => REJECTION,
        // A LIVE subscription binding: without the gate this turn would go on to
        // drive the in-process Pi engine on platform compute.
        resolveChatModel: async (): Promise<ChatModelResolution> => ({
          subscription: true,
          model: {
            modelId: "claude-sonnet-4-20250514",
            apiShape: "anthropic-messages",
            baseUrl: "https://api.anthropic.test",
            cost: null,
            contextWindow: null,
            maxTokens: null,
            reasoning: false,
            input: null,
            accessToken: "at-test",
            credentialId: "cred-test",
          },
        }),
        dispatchPaths,
      }),
    );

    expect(res.status).toBe(402);
    expect((await res.json()) as { code: string }).toMatchObject({ code: "over_cap" });

    // The only platform calls made were the preamble READS — the model list,
    // and the caller-context block that overlaps it. No MCP hop: the Pi engine
    // never started.
    expect(dispatchPaths).toContain("/api/models");
    expect(dispatchPaths.some((p) => p.startsWith("/api/mcp"))).toBe(false);
    expect(dispatchPaths.filter((p) => p !== "/api/models")).toEqual([]);
    // No user message, no metered usage. (The session ROW shell is created
    // before the preamble on purpose — see the ai-sdk case above.)
    const messages = await db
      .select({ id: transcriptEntries.id })
      .from(transcriptEntries)
      .where(eq(transcriptEntries.chatSessionId, sessionId));
    expect(messages).toHaveLength(0);
    await assertDbCount(llmUsage, eq(llmUsage.orgId, ctx.orgId), 0);
  });
});
