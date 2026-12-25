// SPDX-License-Identifier: Apache-2.0

/**
 * `handleChatStream` end to end on a scripted platform (`chat-stream-harness.ts`): admission, the
 * `202` contract, the stored user entry, what the engine is handed, the in-flight marker's
 * lifecycle. The skills, the acting set and the agent launch have their own files
 * (`chat-stream-skills`, `chat-stream-spaces`, `chat-stream-launch`).
 */

import { describe, it, expect, beforeEach, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions, chatSessionSpaces, files, uploads } from "@appstrate/db/schema";
import { uploadStream } from "@appstrate/db/storage";
import type { ChatAttachmentRequest, ChatUsageRecord } from "@appstrate/core/chat-contract";
import { createUpload } from "../../../apps/api/src/services/uploads.ts";
import { seedPackage, seedRun, seedSpace } from "../../../apps/api/test/helpers/seed.ts";
import type { TestContext } from "../../../apps/api/test/helpers/auth.ts";
import {
  createFileFromStream,
  resolveChatAttachment,
} from "../../../apps/api/src/services/files.ts";
import { CHAT_MESSAGE_MAX_BYTES } from "@appstrate/core/chat-message";
import { drainTurns } from "../src/inflight.ts";
import { mintSessionId } from "../src/session-id.ts";
import { logger } from "../src/logger.ts";
import { acquirePiChatSlot, piChatConcurrencyStats } from "../src/pi-chat/concurrency.ts";
import { loadAttachmentImages } from "@appstrate/runner-pi/attachment-inputs";
import { buildSystemPrompt } from "../src/prompt.ts";
import { turnCapabilities } from "../src/capabilities.ts";
import { chatLoopbackStrategy } from "../src/loopback-auth.ts";
import { platformMcpSurfaceKey } from "../src/pi-chat/mcp-surface-cache.ts";
import { _resetChatEnvForTests } from "../src/env.ts";
import { ensureSession } from "../src/persistence.ts";
import type { ChatPlatformDeps } from "../src/platform-services.ts";
import { reachableSpace } from "./reachable-space.ts";
import { transcriptService } from "./transcript-service.ts";
import type { FakeSkill } from "./fake-platform-mcp.ts";
import {
  CONTEXT_ORG_MARKER,
  MODEL_PRESET_ID,
  TEST_REQUEST_ID,
  assistantText,
  modelText,
  scriptedDispatch,
  scriptedEngine,
  tokenPermissions,
  tokenSpaceIds,
  useChatHarness,
  userEntriesOf,
  userText,
} from "./chat-stream-harness.ts";
import { subscriptionRequests } from "./subscription-requests.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

describe("handleChatStream", () => {
  const h = useChatHarness();
  const { postChat, defaultReach } = h;
  let ctx: TestContext;
  beforeEach(() => {
    ctx = h.ctx;
  });

  const activeStreamOf = async (sessionId: string) =>
    (await h.sessionRow(sessionId))?.activeStreamId;

  describe("the 202 contract", () => {
    it("accepts a first message: the turn id, the stored user entry, then the entries the engine appends", async () => {
      const sessionId = mintSessionId();
      const { engine, calls } = scriptedEngine("Bonjour le monde");
      const res = await postChat(sessionId, undefined, engine);

      expect(res.status).toBe(202);
      const accepted = (await res.json()) as {
        turn_id: string;
        user_entry_id: string;
        uploads: unknown[];
      };
      expect(Object.keys(accepted).sort()).toEqual(["turn_id", "uploads", "user_entry_id"]);
      expect(accepted.turn_id).toMatch(/^trn_[0-9a-f]{32}$/);
      expect(accepted.uploads).toEqual([]);

      await drainTurns();
      const entries = await h.entriesOf(sessionId);
      expect(entries.map((entry) => entry.kind)).toEqual(["message", "message", "step"]);
      const [user, assistant, closing] = entries;
      expect(user).toMatchObject({
        id: accepted.user_entry_id,
        kind: "message",
        role: "user",
        parts: [{ type: "text", content: "dis bonjour" }],
      });
      expect(assistant).toMatchObject({
        role: "assistant",
        parts: [{ type: "text", content: "Bonjour le monde" }],
      });
      expect(closing).toMatchObject({ kind: "step", type: "turn_end" });
      // One turn: the user entry and everything the engine appended carry its id, in order.
      expect(await h.turnIdsOf(sessionId)).toEqual([
        accepted.turn_id,
        accepted.turn_id,
        accepted.turn_id,
      ]);
      expect(entries.map((entry) => Number(entry.id))).toEqual(
        [...entries.map((entry) => Number(entry.id))].sort((a, b) => a - b),
      );
      // The engine's prompt is the stored user entry, and the marker is gone with the turn.
      expect(calls[0]!.prompt).toEqual({
        id: accepted.user_entry_id,
        turn_id: accepted.turn_id,
        kind: "message",
        role: "user",
        parts: [{ type: "text", content: "dis bonjour" }],
      });
      expect(await activeStreamOf(sessionId)).toBeNull();
    }, 20_000);

    it("returns what each sent upload became, and stores the message with its appfile:// parts", async () => {
      const sessionId = mintSessionId();
      const { engine } = scriptedEngine();
      const res = await postChat(sessionId, undefined, engine, {
        parts: [
          { type: "text", text: "lis ceci" },
          { type: "file", url: "upload://upl_sent", mediaType: "text/plain", filename: "a.txt" },
          // Already stored (picked from the gallery): nothing to tell.
          {
            type: "file",
            url: "appfile://file_picked12",
            mediaType: "text/plain",
            filename: "b.txt",
          },
        ],
        resolveChatAttachment: async (request) => ({
          uri: request.uri === "upload://upl_sent" ? "appfile://file_sent12345" : request.uri,
          name: request.uri === "upload://upl_sent" ? "a.txt" : "b.txt",
          mime: "text/plain",
          size: 3,
          spaceId: ctx.defaultSpaceId,
        }),
      });

      expect(res.status).toBe(202);
      const accepted = (await res.json()) as { uploads: unknown[]; user_entry_id: string };
      expect(accepted.uploads).toEqual([
        { uri: "upload://upl_sent", file: { id: "file_sent12345", spaceId: ctx.defaultSpaceId } },
      ]);
      await drainTurns();
      const [user] = await h.entriesOf(sessionId);
      expect(user).toMatchObject({
        id: accepted.user_entry_id,
        role: "user",
        parts: [
          { type: "text", content: "lis ceci" },
          {
            type: "file",
            uri: "appfile://file_sent12345",
            mime_type: "text/plain",
            name: "a.txt",
            size: 3,
          },
          { type: "file", uri: "appfile://file_picked12", mime_type: "text/plain", name: "b.txt" },
        ],
      });
    });

    it("hands the engine the stored conversation as history and the new stored entry as prompt", async () => {
      const sessionId = mintSessionId();
      await h.seedTurn(
        sessionId,
        [ctx.defaultSpaceId],
        [userText("bonjour"), assistantText("salut")],
      );
      const { engine, calls } = scriptedEngine();
      const res = await postChat(sessionId, undefined, engine, {
        parts: [{ type: "text", text: "et ensuite ?" }],
      });
      expect(res.status).toBe(202);
      const accepted = (await res.json()) as { user_entry_id: string };
      await drainTurns();

      const stored = await h.entriesOf(sessionId);
      expect(calls[0]!.history).toEqual(stored.slice(0, 2));
      expect(calls[0]!.prompt.id).toBe(accepted.user_entry_id);
      expect(Number(accepted.user_entry_id)).toBeGreaterThan(Number(stored[1]!.id));
      expect(calls[0]!.prompt).toMatchObject({
        parts: [{ type: "text", content: "et ensuite ?" }],
      });
    });
  });

  it("refuses to mint a loopback for a principal that is not the user", async () => {
    // `chat:read`/`chat:write` are neither `apiKeyGrantable` nor `endUserGrantable` (`index.ts`),
    // so nothing but a `user` principal reaches this handler today. Widening those grants must
    // break here, loudly, rather than hand a key's loopback the creator's personal spaces.
    const { engine, calls } = scriptedEngine();
    const res = await postChat(mintSessionId(), undefined, engine, { principalKind: "delegate" });

    expect(res.status).toBe(500);
    expect(h.handlerError()?.message).toMatch(/loopback minted for a delegate principal/);
    expect(calls).toEqual([]);
  });

  it("hands the composer attachment the caller's own permission set", async () => {
    // The gallery the user picks an `appfile://` from is filtered by `runs:read-all`; the platform
    // resolves the attachment against the same set, so the route has to carry it.
    const { engine } = scriptedEngine();
    const requests: ChatAttachmentRequest[] = [];

    const res = await postChat(mintSessionId(), undefined, engine, {
      permissions: new Set(["runs:read-all"]),
      parts: [
        { type: "text", text: "résume ce fichier" },
        {
          type: "file",
          url: "appfile://file_abcdefgh",
          mediaType: "text/plain",
          filename: "r.txt",
        },
      ],
      resolveChatAttachment: async (request) => {
        requests.push(request);
        return {
          uri: request.uri,
          name: "r.txt",
          mime: "text/plain",
          size: 12,
          spaceId: request.spaces[0]!.id,
        };
      },
    });

    expect(res.status).toBe(202);
    await drainTurns();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.spaces.map((space) => space.id)).toEqual([ctx.defaultSpaceId]);
    expect([...requests[0]!.spaces[0]!.permissions].sort()).toEqual([
      "chat:read",
      "chat:write",
      "mcp:read",
      "runs:read-all",
    ]);
  });

  describe("a turn its claim refuses", () => {
    const attachment = {
      type: "file",
      url: "upload://upl_refused",
      mediaType: "text/plain",
      filename: "r.txt",
    };
    async function refusedTurn(sessionId: string, beforeClaim: () => Promise<void>) {
      const requests: ChatAttachmentRequest[] = [];
      const { engine, calls } = scriptedEngine();
      const res = await postChat(sessionId, undefined, engine, {
        parts: [{ type: "text", text: "lis ceci" }, attachment],
        // Runs after the turn read the conversation, before it claims it.
        resolveChatModel: async () => {
          await beforeClaim();
          return { subscription: false };
        },
        resolveChatAttachment: async (request) => {
          requests.push(request);
          await request.beforeResolve?.(ctx.defaultSpaceId);
          return {
            uri: "appfile://file_refused0",
            name: "r.txt",
            mime: "text/plain",
            size: 1,
            spaceId: ctx.defaultSpaceId,
          };
        },
      });
      return { res, requests, calls };
    }

    it("on a scope change materializes nothing, records no space and writes no entry", async () => {
      const sessionId = mintSessionId();
      await ensureSession(
        sessionId,
        ctx.orgId,
        ctx.user.id,
        [ctx.defaultSpaceId],
        undefined,
        () => ({
          spaceId: ctx.defaultSpaceId,
          restricted: false,
        }),
      );
      const { res, requests, calls } = await refusedTurn(sessionId, async () => {
        await db
          .update(chatSessions)
          .set({ restricted: true })
          .where(eq(chatSessions.id, sessionId));
      });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe("chat_turn_scope_changed");
      expect(requests).toEqual([]);
      expect(calls).toEqual([]);
      expect(await db.select().from(chatSessionSpaces)).toEqual([]);
      expect(await h.allEntries()).toEqual([]);
      expect(await activeStreamOf(sessionId)).toBeNull();
    });

    it("while another turn is live answers chat_turn_in_flight and leaves that turn's marker", async () => {
      const sessionId = mintSessionId();
      await ensureSession(sessionId, ctx.orgId, ctx.user.id, [ctx.defaultSpaceId]);
      const { res, requests, calls } = await refusedTurn(sessionId, async () => {
        await db
          .update(chatSessions)
          .set({ activeStreamId: "strm_live" })
          .where(eq(chatSessions.id, sessionId));
      });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe("chat_turn_in_flight");
      expect(requests).toEqual([]);
      expect(calls).toEqual([]);
      expect(await h.allEntries()).toEqual([]);
      expect(await activeStreamOf(sessionId)).toBe("strm_live");
    });
  });

  it("rejects generation settings unsupported by the selected model", async () => {
    const { engine, calls } = scriptedEngine();
    const res = await postChat(mintSessionId(), { temperature: 0.4 }, engine);

    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("answers 409 reconnect for a dead oauth credential, before any persistence", async () => {
    const sessionId = mintSessionId();
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      apiShape: "anthropic-messages",
      // The platform resolved the row to an oauth2 provider whose credential is revoked or no
      // longer decrypts.
      resolveChatModel: async () => ({ subscription: true, needsReconnection: true }),
    });

    // 409, never 401: the caller's own token is valid, so no auth challenge.
    expect(res.status).toBe(409);
    expect(res.headers.get("WWW-Authenticate")).toBeNull();
    expect(res.headers.get("content-type") ?? "").toContain("application/problem+json");
    // The problem `code` is the whole client contract (`refusalCode()` in `src/turn-error.ts`).
    expect(((await res.json()) as { code?: string }).code).toBe("needs_reconnection");
    expect(calls).toEqual([]);
    expect(await h.allEntries()).toEqual([]);
  });

  it("rejects a message that is malformed, before any persistence", async () => {
    const sessionId = mintSessionId();
    const { engine, calls } = scriptedEngine();
    // A text part with no `text`.
    const res = await postChat(sessionId, undefined, engine, { parts: [{ type: "text" }] });

    expect(res.status).toBe(400);
    expect(res.headers.get("content-type") ?? "").toContain("application/problem+json");
    expect(calls).toEqual([]);
    expect(await h.sessionRow(sessionId)).toBeUndefined();
    expect(await h.allEntries()).toEqual([]);
  });

  it("rejects a message that carries nothing to send, leaving the conversation free", async () => {
    const sessionId = mintSessionId();
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      parts: [{ type: "text", text: "" }],
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { param?: string }).param).toBe("message");
    expect(calls).toEqual([]);
    expect(await h.allEntries()).toEqual([]);
    expect(await activeStreamOf(sessionId)).toBeNull();
  });

  it("answers 400 to a body field the turn does not know, the browser's history included, or malformed pins", async () => {
    for (const body of [
      { not_a_field: true },
      { messages: [{ id: "u0", role: "user", parts: [{ type: "text", text: "hi" }] }] },
      { history: [] },
      { pinned_skills: ["@a/1"] },
      { pins: ["not-a-package-id"] },
    ]) {
      const { engine, calls } = scriptedEngine();
      const res = await postChat(mintSessionId(), undefined, engine, { body });
      expect(res.status).toBe(400);
      expect(calls).toEqual([]);
    }
  });

  it("takes an earlier turn's files from its stored entry", async () => {
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    const pkg = await seedPackage({ orgId: ctx.orgId });
    const run = await seedRun({ ...scope, packageId: pkg.id, userId: ctx.user.id });
    const { row } = await createFileFromStream(
      scope,
      run.id,
      { userId: ctx.user.id, endUserId: null },
      null,
      { name: "photo.png", mime: "image/png", body: new Blob([PNG]).stream() },
    );
    const uri = `appfile://${row.id}`;
    const sessionId = mintSessionId();
    await h.seedTurn(
      sessionId,
      [scope.spaceId],
      [
        {
          kind: "message",
          role: "user",
          parts: [
            { type: "text", content: "Que montre cette image ?" },
            { type: "file", uri, mime_type: "image/png", name: "photo.png", size: PNG.byteLength },
          ],
        },
        assistantText("Un point."),
      ],
    );

    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      permissions: new Set(["files:read"]),
    });
    expect(res.status).toBe(202);
    await drainTurns();
    const input = calls[0]!;
    const signal = new AbortController().signal;
    const images = await loadAttachmentImages(
      userEntriesOf([...input.history, input.prompt]),
      (url, maxBytes) => input.readAttachment!(url, { kind: "image", maxBytes, signal }),
      signal,
      logger,
    );
    // The earlier turn's image rides, keyed by its stored entry; the new message holds none.
    expect([...images.keys()]).toEqual([input.history[0]!.id]);
    expect(images.get(input.history[0]!.id)?.get(uri)?.data).toBe(PNG.toString("base64"));
  });

  it("a limited conversation keeps its limit: uploads land in the personal space, read later, given to runs", async () => {
    const personal = await seedSpace({
      orgId: ctx.orgId,
      name: "Mon espace",
      ownerUserId: ctx.user.id,
      visibility: "private",
    });
    const personalScope = { orgId: ctx.orgId, spaceId: personal.id };
    const reach = [
      defaultReach(new Set(["files:read"])),
      reachableSpace({
        id: personal.id,
        name: "Mon espace",
        role: "admin",
        personal: true,
        permissions: ["chat:read", "chat:write", "mcp:read", "files:read"],
      }),
    ];
    const stage = async () => {
      const up = await createUpload({
        ...personalScope,
        createdBy: ctx.user.id,
        name: "photo.png",
        size: PNG.byteLength,
        mime: "image/png",
      });
      const [row] = await db
        .select({ storageKey: uploads.storageKey })
        .from(uploads)
        .where(eq(uploads.id, up.id));
      const [bucket, ...rest] = row!.storageKey.split("/");
      await uploadStream(bucket!, rest.join("/"), new Blob([PNG]).stream(), { exclusive: true });
      return up.id;
    };

    // A conversation limited to the default space, which already holds an earlier upload.
    const sessionId = mintSessionId();
    await ensureSession(sessionId, ctx.orgId, ctx.user.id, [ctx.defaultSpaceId], undefined, () => ({
      spaceId: ctx.defaultSpaceId,
      restricted: true,
    }));
    const earlier = await resolveChatAttachment({
      orgId: ctx.orgId,
      userId: ctx.user.id,
      chatSessionId: sessionId,
      uri: `upload://${await stage()}`,
      spaces: [],
      personalSpaceId: personal.id,
      beforeResolve: async () => {},
    });
    await h.seedTurn(
      sessionId,
      [ctx.defaultSpaceId],
      [
        {
          kind: "message",
          role: "user",
          parts: [
            { type: "text", content: "Et ça ?" },
            { type: "file", uri: earlier.uri, mime_type: "image/png", name: "photo.png" },
          ],
        },
        assistantText("Un point."),
      ],
    );

    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      reachable: reach,
      parts: [
        { type: "text", text: "Et celle-ci ?" },
        {
          type: "file",
          url: `upload://${await stage()}`,
          mediaType: "image/png",
          filename: "photo.png",
        },
      ],
    });
    expect(res.status).toBe(202);
    await drainTurns();
    const input = calls[0]!;

    // Both uploads live in the personal space, held by the conversation, which stays limited.
    const held = await db
      .select({ id: files.id, spaceId: files.spaceId })
      .from(files)
      .where(eq(files.chatSessionId, sessionId));
    expect(held.map((file) => file.spaceId)).toEqual([personal.id, personal.id]);
    expect(await h.touchedSpacesOf(sessionId)).toEqual([]);
    expect(await h.sessionRow(sessionId)).toMatchObject({
      spaceId: ctx.defaultSpaceId,
      restricted: true,
    });
    expect(await tokenSpaceIds(input)).toEqual([ctx.defaultSpaceId]);

    // The turn reads both, the earlier turn's included, though the personal space is not its.
    const signal = new AbortController().signal;
    const images = await loadAttachmentImages(
      userEntriesOf([...input.history, input.prompt]),
      (url, maxBytes) => input.readAttachment!(url, { kind: "image", maxBytes, signal }),
      signal,
      logger,
    );
    expect([...images.keys()].sort()).toEqual([input.history[0]!.id, input.prompt.id].sort());

    // Its bearer names the conversation, so a run it launches may consume those files.
    const resolved = await chatLoopbackStrategy.authenticate({
      headers: new Headers({ authorization: input.platformMcp.headers.Authorization as string }),
    } as never);
    expect(resolved?.extra?.chatSessionId).toBe(sessionId);

    // A file the conversation holds names no space; another file of the same space names it.
    expect(await input.platformMcp.organization.fileSpace(earlier.uri)).toBeUndefined();
    const pkg = await seedPackage({ orgId: ctx.orgId });
    const run = await seedRun({ ...personalScope, packageId: pkg.id, userId: ctx.user.id });
    const { row: output } = await createFileFromStream(
      personalScope,
      run.id,
      { userId: ctx.user.id, endUserId: null },
      null,
      { name: "out.txt", mime: "text/plain", body: new Blob(["x"]).stream() },
    );
    expect(await input.platformMcp.organization.fileSpace(`appfile://${output.id}`)).toBe(
      personal.id,
    );
  });

  it("stores a long message whole and shows the model the same text", async () => {
    const sessionId = mintSessionId();
    const typed = "d".repeat(150_000);
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      parts: [{ type: "text", text: typed }],
    });
    expect(res.status).toBe(202);
    await drainTurns();

    const [user] = await h.entriesOf(sessionId);
    expect(user).toMatchObject({ role: "user", parts: [{ type: "text", content: typed }] });
    expect(modelText(calls[0]!.prompt)).toBe(typed);
  });

  it("rejects a message over the persisted-content cap, before any persistence", async () => {
    const sessionId = mintSessionId();
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      parts: [{ type: "text", text: "x".repeat(CHAT_MESSAGE_MAX_BYTES) }],
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { detail?: string }).detail).toContain(
      `max is ${CHAT_MESSAGE_MAX_BYTES}`,
    );
    expect(calls).toEqual([]);
    expect(await h.sessionRow(sessionId)).toBeUndefined();
    expect(await h.allEntries()).toEqual([]);
  });

  it("rejects a model family the engine cannot bind, before any persistence", async () => {
    const { engine, calls } = scriptedEngine();
    // Chat-usable (an oauth-subscription shape) but with no llm-proxy route: an API-key row
    // carrying it resolves to no binding at all.
    const res = await postChat(mintSessionId(), undefined, engine, {
      apiShape: "openai-codex-responses",
    });

    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
    expect(await h.allEntries()).toEqual([]);
  });

  it("names the reason of a turn refused for lack of a usable model, in one info line", async () => {
    const info = spyOn(logger, "info").mockImplementation(() => {});
    try {
      const { engine, calls } = scriptedEngine();
      const res = await postChat(mintSessionId(), undefined, engine, {
        dispatch: async (req) =>
          new URL(req.url).pathname === "/api/models"
            ? Response.json({ object: "list", hasMore: false, data: [] })
            : scriptedDispatch()(req),
      });

      expect(res.status).toBe(400);
      expect(calls).toEqual([]);
      expect(
        info.mock.calls.filter(([msg]) => msg === "chat turn refused: no usable model"),
      ).toEqual([
        [
          "chat turn refused: no usable model",
          {
            orgId: ctx.orgId,
            requested: null,
            reason: "No enabled model is configured (Settings › Organization settings › Models).",
          },
        ],
      ]);
    } finally {
      info.mockRestore();
    }
  });

  it("clears the in-flight marker and frees the slot when the engine fails, keeping the stored message", async () => {
    const error = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const sessionId = mintSessionId();
      const res = await postChat(sessionId, undefined, () => {
        throw new Error("forced engine failure");
      });

      // The turn is accepted: its failure surfaces in the turn, never as a retry on another loop
      // (which would bill twice and hide it).
      expect(res.status).toBe(202);
      await drainTurns();
      expect(error.mock.calls.map(([message]) => message)).toEqual(["chat turn teardown failed"]);
      // `clearActiveStream` ran: the session is not left stuck "generating".
      expect(await activeStreamOf(sessionId)).toBeNull();
      expect(piChatConcurrencyStats().active).toBe(0);
      expect((await h.entriesOf(sessionId)).map((entry) => entry.kind)).toEqual(["message"]);
    } finally {
      error.mockRestore();
    }
  });

  it("frees the conversation when the turn ends, not when its title is generated", async () => {
    const sessionId = mintSessionId();
    let releaseTitle!: () => void;
    const titleHeld = new Promise<void>((resolve) => (releaseTitle = resolve));
    const { engine } = scriptedEngine("Bonjour le monde");
    const first = await postChat(sessionId, undefined, engine, {
      generateTitle: () => titleHeld,
    });
    expect(first.status).toBe(202);

    // The turn's `turn_end` is stored: the client unlocks the composer on it.
    const deadline = Date.now() + 5_000;
    while ((await activeStreamOf(sessionId)) !== null && Date.now() < deadline) await Bun.sleep(10);
    expect(await activeStreamOf(sessionId)).toBeNull();
    expect(h.titleCalls).toHaveLength(1);
    expect(piChatConcurrencyStats().active).toBe(0);

    // A quick follow-up is a turn of its own, while the title is still being generated.
    const second = await postChat(sessionId, undefined, scriptedEngine("Encore").engine, {
      messageId: "u2",
    });
    expect(second.status).toBe(202);
    releaseTitle();
    await drainTurns();
  });

  it("reads the history the turn replays once the conversation is claimed", async () => {
    const sessionId = mintSessionId();
    await h.seedTurn(sessionId, [ctx.defaultSpaceId], [userText("avant"), assistantText("ok")]);
    const markers: Array<string | null | undefined> = [];
    let reads = 0;
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      transcript: {
        ...transcriptService,
        list: async (...args) => {
          markers.push(await activeStreamOf(sessionId));
          const page = await transcriptService.list(...args);
          reads += 1;
          // The previous turn's last entry lands after the first read, as its end races a send.
          if (reads === 1) {
            await transcriptService.append(
              ctx.orgId,
              { chatSessionId: sessionId, turnId: "trn_00000000000000000000000000000001" },
              [assistantText("arrivé en retard")],
            );
          }
          return page;
        },
      },
    });
    expect(res.status).toBe(202);
    await drainTurns();

    // The first read ran before the claim, the last after it.
    expect(markers[0]).toBeNull();
    expect(markers.at(-1)).toBeString();
    expect(JSON.stringify(calls[0]!.history)).toContain("arrivé en retard");
  });

  it("reads each stored entry once: the post-claim read starts after the first read's last entry", async () => {
    const sessionId = mintSessionId();
    await h.seedTurn(sessionId, [ctx.defaultSpaceId], [userText("avant"), assistantText("ok")]);
    const stored = await h.entriesOf(sessionId);
    const afterIds: Array<number | undefined> = [];
    let returned = 0;
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      transcript: {
        ...transcriptService,
        list: async (orgId, id, page) => {
          afterIds.push(page?.afterId);
          const read = await transcriptService.list(orgId, id, page);
          returned += read.length;
          // An entry stored between the two reads.
          if (afterIds.length === 1) {
            await transcriptService.append(
              orgId,
              { chatSessionId: sessionId, turnId: "trn_00000000000000000000000000000001" },
              [assistantText("entre deux lectures")],
            );
          }
          return read;
        },
      },
    });
    expect(res.status).toBe(202);
    await drainTurns();

    expect(afterIds).toEqual([undefined, Number(stored.at(-1)!.id)]);
    // The two stored entries once, plus the one appended between the reads once.
    expect(returned).toBe(stored.length + 1);
    expect(calls[0]!.history.map((entry) => entry.id)).toEqual([
      ...stored.map((entry) => entry.id),
      String(Number(stored.at(-1)!.id) + 1),
    ]);
    expect(JSON.stringify(calls[0]!.history)).toContain("entre deux lectures");
  });

  it("releases the claim and the slot when the user entry cannot be stored", async () => {
    const sessionId = mintSessionId();
    let ran = false;
    const res = await postChat(
      sessionId,
      undefined,
      async () => {
        ran = true;
        return { finishReason: "stop", answerText: "" };
      },
      {
        transcript: {
          ...transcriptService,
          append: () => Promise.reject(new Error("forced write failure")),
        },
      },
    );

    expect(res.status).toBe(500);
    expect(ran).toBe(false);
    expect(await activeStreamOf(sessionId)).toBeNull();
    expect(piChatConcurrencyStats().active).toBe(0);
    expect(await h.entriesOf(sessionId)).toEqual([]);
  });

  it("rejects a saturated turn before persisting its user message", async () => {
    const previousCap = process.env.CHAT_PI_MAX_CONCURRENCY;
    process.env.CHAT_PI_MAX_CONCURRENCY = "1";
    _resetChatEnvForTests();
    const heldSlot = acquirePiChatSlot();
    expect(heldSlot).not.toBeNull();

    const sessionId = mintSessionId();
    let engineCalls = 0;
    try {
      const res = await postChat(sessionId, undefined, () => {
        engineCalls += 1;
        throw new Error("the engine must not start while capacity is saturated");
      });

      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("5");
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ code: "chat_capacity", retry_after: 5 });
      expect(body).not.toHaveProperty("retryAfter");
      expect(body.instance).toStartWith("urn:appstrate:request:");
      expect(engineCalls).toBe(0);
      expect(await h.allEntries()).toEqual([]);
    } finally {
      heldSlot?.release();
      if (previousCap === undefined) delete process.env.CHAT_PI_MAX_CONCURRENCY;
      else process.env.CHAT_PI_MAX_CONCURRENCY = previousCap;
      _resetChatEnvForTests();
    }
  });

  it("hands the engine a proxy binding and the caller context, and records the turn", async () => {
    const sessionId = mintSessionId();
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine);
    expect(res.status).toBe(202);
    await drainTurns();

    // What the route handed the engine: the security-relevant half of the turn. The model row
    // resolved to a PROXY binding carrying the Appstrate preset id and an llm-proxy base URL,
    // never the upstream model id and never a provider secret. (The per-family URL table itself
    // is pinned by `pi-chat-model-binding.test.ts`.)
    expect(calls).toHaveLength(1);
    const input = calls[0]!;
    expect(input.presetId).toBe(MODEL_PRESET_ID);
    expect(input.orgId).toBe(ctx.orgId);
    expect(input.chatSessionId).toBe(sessionId);
    expect(input.turnId).toBe(((await res.json()) as { turn_id: string }).turn_id);
    // The entries name the model, though the request addresses the preset.
    expect(input.modelName).toBe("gpt-4o-mini");
    expect(input.requestId).toBe(TEST_REQUEST_ID);
    expect(input.modelBinding.authMode).toBe("proxy");
    expect(input.modelBinding.model.id).toBe(MODEL_PRESET_ID);
    expect(input.modelBinding.model.baseUrl).toContain("/api/llm-proxy/openai-completions/v1");
    expect(JSON.stringify(input.modelBinding.model)).not.toContain("gpt-4o-mini");
    // llm-proxy owns the metering of a proxy-bound turn: nothing is recorded inline, so the turn
    // cannot be billed twice.
    expect(input.modelBinding.metering).toEqual({ kind: "proxy" });

    // The system prompt was assembled from the caller context. There are no inline MCP
    // instructions on this path: the engine's own handshake delivers them, from the org-scoped URL.
    expect(input.system).toContain(
      buildSystemPrompt(turnCapabilities(() => false, [])).slice(0, 64),
    );
    expect(input.system).toContain(CONTEXT_ORG_MARKER);
    expect(input.platformMcp.url).toContain(`/api/mcp/o/${encodeURIComponent(ctx.orgId)}`);
    expect(input.platformMcp.headers.Authorization).toMatch(/^Bearer /);
    // The cached MCP surface is keyed on exactly what the bearer carries: a key cut from any other
    // list would hand this turn another caller's descriptors.
    expect(input.platformMcp.surfaceKey).toBe(
      platformMcpSurfaceKey(input.platformMcp.url, await tokenPermissions(input), [defaultReach()]),
    );
    // The MCP transport is the platform's in-process dispatch, not global `fetch`: proven by
    // calling it, since it answers from the scripted dispatch a socket could not reach.
    const probed = await input.platformMcp.fetch!(new Request("http://127.0.0.1:1/api/models"));
    expect(probed.status).toBe(200);
    expect(await probed.json()).toMatchObject({ object: "list" });

    // Every entry of the turn is stored, and the marker cleared with it.
    const entries = await h.entriesOf(sessionId);
    expect(
      entries.map((entry) => `${entry.kind}:${"role" in entry ? entry.role : entry.type}`),
    ).toEqual(["message:user", "message:assistant", "step:turn_end"]);
    expect(await activeStreamOf(sessionId)).toBeNull();
  }, 20_000);

  it("names the conversation after its first turn only, from that exchange and the turn's binding", async () => {
    const sessionId = mintSessionId();
    const first = scriptedEngine();
    expect((await postChat(sessionId, undefined, first.engine)).status).toBe(202);
    await drainTurns();

    expect(h.titleCalls).toHaveLength(1);
    const call = h.titleCalls[0]!;
    expect(call.sessionId).toBe(sessionId);
    expect(call.derived).toBe("Dis bonjour");
    expect(call.userText).toBe("dis bonjour");
    expect(call.answerText).toBe("Bonjour le monde");
    expect(call.binding).toBe(first.calls[0]!.modelBinding);
    expect(call.presetId).toBe(MODEL_PRESET_ID);

    // The second turn finds the first exchange in the transcript: no title call.
    const second = scriptedEngine("Encore");
    expect((await postChat(sessionId, undefined, second.engine, { messageId: "u2" })).status).toBe(
      202,
    );
    await drainTurns();
    expect(second.calls).toHaveLength(1);
    expect(h.titleCalls).toHaveLength(1);
  }, 20_000);

  describe("the usage the engine reports", () => {
    /** One turn whose engine reports usage once; what the platform's usage writer received. */
    async function reportedUsage(overrides: {
      apiShape?: string;
      resolveChatModel: ChatPlatformDeps["resolveChatModel"];
    }): Promise<ChatUsageRecord[]> {
      const records: ChatUsageRecord[] = [];
      const { engine } = scriptedEngine();
      const res = await postChat(
        mintSessionId(),
        undefined,
        (input) => {
          input.recordUsage({
            orgId: input.orgId,
            userId: input.userId,
            chatSessionId: input.chatSessionId,
            presetId: input.presetId,
            modelId: input.modelBinding.model.id,
            apiShape: "anthropic-messages",
            inputTokens: 3,
            outputTokens: 5,
            cost: null,
            durationMs: 0,
          });
          return engine(input);
        },
        {
          ...overrides,
          recordChatUsage: async (record) => {
            records.push(record);
          },
        },
      );
      expect(res.status).toBe(202);
      await drainTurns();
      return records;
    }

    // The platform derives the turn's payer from this credential.
    it("reaches the usage writer with the subscription credential the turn spends", async () => {
      const records = await reportedUsage({
        apiShape: "anthropic-messages",
        resolveChatModel: async () => ({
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
            credentialId: "cred_subscription_turn",
          },
          requests: subscriptionRequests("at-test"),
        }),
      });

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        orgId: ctx.orgId,
        userId: ctx.user.id,
        presetId: MODEL_PRESET_ID,
        credentialId: "cred_subscription_turn",
      });
    });

    it("reaches the usage writer with no credential on a proxy-bound turn", async () => {
      const records = await reportedUsage({
        resolveChatModel: async () => ({ subscription: false }),
      });

      expect(records).toHaveLength(1);
      expect(records[0]!.credentialId).toBeNull();
    });
  });

  describe("the composer's inline-run model switch", () => {
    it("hands the run launcher the turn's model when on", async () => {
      const { engine, calls } = scriptedEngine();
      const res = await postChat(mintSessionId(), undefined, engine, {
        body: { inline_runs_use_chat_model: true },
      });
      expect(res.status).toBe(202);
      await drainTurns();
      // No override in the body: the run gets the model alone, and its own defaults.
      expect(calls[0]!.platformMcp.inlineRunModel).toEqual({ modelId: MODEL_PRESET_ID });
    });

    it("leaves inline runs on the default model when absent or off", async () => {
      for (const body of [{}, { inline_runs_use_chat_model: false }]) {
        const { engine, calls } = scriptedEngine();
        const res = await postChat(mintSessionId(), undefined, engine, { body });
        expect(res.status).toBe(202);
        await drainTurns();
        expect(calls[0]!.platformMcp.inlineRunModel).toBeUndefined();
      }
    });
  });

  it("hands the engine a byte-identical system prompt across the turns of a conversation", async () => {
    const sessionId = mintSessionId();
    const first = scriptedEngine();
    expect((await postChat(sessionId, undefined, first.engine)).status).toBe(202);
    await drainTurns();
    const second = scriptedEngine();
    expect((await postChat(sessionId, undefined, second.engine, { messageId: "u2" })).status).toBe(
      202,
    );
    await drainTurns();

    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
    expect(second.calls[0]!.system).toBe(first.calls[0]!.system);
    expect(first.calls[0]!.system).toContain(CONTEXT_ORG_MARKER);
    // The conversation's own address, on the public origin, is part of that stable block.
    expect(first.calls[0]!.system).toMatch(
      new RegExp(
        `This conversation is \`${sessionId}\`; its page is https?://[^ ]+/o/[^/]+/s/[^/]+/chat/${sessionId},`,
      ),
    );
  }, 20_000);

  describe("package authoring follows the caller's grants", () => {
    /** The one argument a model needs to compose an inline agent, whatever the prose. */
    const INLINE_MARKER = 'kind:"inline"';
    const REDUCED_MARKER = "Do not create or modify an agent in this turn";
    /** The tool a turn is taught only when it may launch AND read the run back. */
    const RUN_MARKER = "start_run";
    /** The one authoring rule that needs no run — taught on `agents:write` ∧ invoke. */
    const SKILLS_MARKER = "Skills are not run on their own";
    /** A skill the context block lists only to a turn that reads skills (`readsSkills`). */
    const SKILL_ID = "@acme/research";
    const SKILL_LINE = "- `acme/research/research/SKILL.md` (v1.2.0)";

    // A builder as the platform grants it: running needs the MCP pair (`mcp:read`, the transport
    // floor, ∧ `mcp:invoke` — no tool call reaches a route without them) plus launch plus run-read.
    const BUILDER = new Set([
      "agents:read",
      "agents:run",
      "agents:write",
      "mcp:invoke",
      "mcp:read",
      "runs:read",
    ]);

    async function turn(permissions: Set<string>, listedSkill?: FakeSkill) {
      const { engine, calls } = scriptedEngine();
      const res = await postChat(mintSessionId(), undefined, engine, {
        permissions,
        ...(listedSkill === undefined ? {} : { listedSkill }),
      });
      expect(res.status).toBe(202);
      await drainTurns();
      const input = calls[0]!;
      return { token: await tokenPermissions(input), system: input.system };
    }

    it("keeps `agents:write` and teaches inline composition to a builder", async () => {
      const { token, system } = await turn(BUILDER);
      expect(token).toEqual([
        "agents:read",
        "agents:run",
        "agents:write",
        "chat:read",
        "chat:write",
        "mcp:invoke",
        "mcp:read",
        "runs:read",
      ]);
      expect(system).toContain(INLINE_MARKER);
      expect(system).not.toContain(REDUCED_MARKER);
    });

    it("never grants `agents:write` to a caller who lacks it", async () => {
      const { token, system } = await turn(new Set(["agents:run"]));
      expect(token).toEqual(["agents:run", "chat:read", "chat:write", "mcp:read"]);
      expect(system).not.toContain(INLINE_MARKER);
    });

    it("teaches inline composition only with `agents:run` as well", async () => {
      const { token, system } = await turn(new Set(["agents:write"]));
      expect(token).toEqual(["agents:write", "chat:read", "chat:write", "mcp:read"]);
      expect(system).not.toContain(INLINE_MARKER);
      // It may still create agents: nothing tells it otherwise.
      expect(system).not.toContain(REDUCED_MARKER);
    });

    it("teaches no run to a launcher that could not read the run back", async () => {
      // `agents:run` alone launches a container the turn can never poll — the same conjunction
      // `start_run` is declared on, so the tool is absent.
      const { system } = await turn(new Set(["mcp:read", "mcp:invoke", "agents:run"]));
      expect(system).not.toContain(RUN_MARKER);
      expect(system).not.toContain(INLINE_MARKER);
    });

    it("teaches the run once launch and run-read are both held", async () => {
      const { system } = await turn(
        new Set(["mcp:read", "mcp:invoke", "agents:run", "runs:read-all"]),
      );
      expect(system).toContain(RUN_MARKER);
      // `runs:read-all` is a superset of `runs:read`, never a literal test.
      expect(system).toContain('kind:"agent"');
      // A launcher without `agents:write` is told to stop rather than author one.
      expect(system).toContain(REDUCED_MARKER);
      expect(system).not.toContain(INLINE_MARKER);
    });

    it("teaches no run without `mcp:invoke` — no tool call reaches a route", async () => {
      // No `agents:write`, so the reduced branch's "do not create an agent" line WOULD render if
      // the run branch were still there: its absence discriminates.
      const { system } = await turn(new Set(["mcp:read", "agents:run", "runs:read"]));
      expect(system).not.toContain(RUN_MARKER);
      expect(system).not.toContain(INLINE_MARKER);
      expect(system).not.toContain(REDUCED_MARKER);
    });

    it("teaches no authoring without `mcp:invoke` — `createAgent` dispatches through it", async () => {
      // `agents:write` without `mcp:invoke` is a grant the turn cannot dispatch. Skills are the
      // counterpoint: `read_resource` needs no dispatch, so they stay.
      const withSkill = {
        space: ctx.defaultSpaceId,
        id: SKILL_ID,
        description: "Research",
        version: "1.2.0",
      };
      const { system } = await turn(
        new Set(["mcp:read", "agents:write", "skills:read"]),
        withSkill,
      );
      expect(system).not.toContain(SKILLS_MARKER);
      expect(system).toContain(SKILL_LINE);
      expect(system).toContain("call `read_resource` with its URI, rebuilt as that section says");
      // Control: the same set plus `mcp:invoke` IS taught authoring.
      const { system: invoking } = await turn(
        new Set(["mcp:read", "mcp:invoke", "agents:write", "skills:read"]),
        withSkill,
      );
      expect(invoking).toContain(SKILLS_MARKER);
      expect(invoking).toContain(SKILL_LINE);
    });

    it("keeps the run-history rule for a turn that reads runs but cannot launch", async () => {
      // Reading runs is its own conjunction (`mcp:invoke` ∧ run-read), independent of
      // `agents:run`: `listRuns` stays, `start_run` does not.
      const { system } = await turn(new Set(["mcp:read", "mcp:invoke", "runs:read"]));
      expect(system).toContain("listRuns");
      expect(system).toContain("Never quote run metrics");
      expect(system).not.toContain(RUN_MARKER);
      // A turn that cannot even read them is told neither.
      const { system: blind } = await turn(new Set(["agents:read"]));
      expect(blind).not.toContain("listRuns");
      expect(blind).not.toContain("Never quote run metrics");
    });
  });
});
