// SPDX-License-Identifier: Apache-2.0

/**
 * The skills of a turn through `handleChatStream`: the conversation's pins and discovery, the
 * verdict the claim records for each pin, the skills its messages cite, and the permissions the
 * turn's bearer carries with them.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions, type ChatSkillStatusEntry } from "@appstrate/db/schema";
import type { TestContext } from "../../../apps/api/test/helpers/auth.ts";
import { INJECTED_SKILLS_AUTH_EXTRA } from "@appstrate/core/chat-contract";
import type { ChatEngine } from "../src/chat-stream.ts";
import { drainTurns } from "../src/inflight.ts";
import { mintSessionId } from "../src/session-id.ts";
import { acquirePiChatSlot } from "../src/pi-chat/concurrency.ts";
import { _resetChatEnvForTests } from "../src/env.ts";
import { chatLoopbackStrategy } from "../src/loopback-auth.ts";
import { CHAT_SKILLS_CONTENT_BUDGET_CHARS } from "../src/skills.ts";
import { buildPlatformMcpTools } from "../src/pi-chat/mcp-tools.ts";
import { openTurnLargeResults } from "../src/pi-chat/large-results.ts";
import { chatToolResponse } from "../src/pi-chat/tool-response.ts";
import { fakePlatformMcp, fakeSkillUri, type FakeSkill } from "./fake-platform-mcp.ts";
import {
  CONTEXT_ORG_MARKER,
  assistantText,
  modelsResponse,
  scriptedDispatch,
  scriptedEngine,
  tokenInjectedSkills,
  tokenPermissions,
  useChatHarness,
  userText,
} from "./chat-stream-harness.ts";
import { TURN } from "./turn-fixture.ts";

describe("the skills of a turn", () => {
  const h = useChatHarness();
  const { postChat } = h;
  let ctx: TestContext;
  beforeEach(() => {
    ctx = h.ctx;
  });

  it("without a selection in the body, keeps the stored one: discovery off injects the pinned skill and withholds `skills:*`", async () => {
    // Persona, context block and token must agree within one turn; all three
    // are wired from the one session-row read, which only this test can prove.
    const sessionId = mintSessionId();
    const PIN = "@acme/pinned-skill";
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      title: null,
      skillDiscovery: false,
      pinnedSkills: [PIN],
    });

    // The pinned skill is listed by the platform MCP server; record which
    // contents are read and with which bearer, so the rendered block is a
    // function of what the handler read.
    const pinned = { space: ctx.defaultSpaceId, id: PIN, text: "Always answer in haiku." };
    const uri = fakeSkillUri(pinned);
    const read: string[] = [];
    const skillBearers: string[] = [];
    const dispatch = fakePlatformMcp(
      {
        skills: [pinned],
        onMethod: (method, params, req) => {
          skillBearers.push(req.headers.get("authorization") ?? "");
          if (method === "resources/read") read.push(params?.uri as string);
        },
      },
      scriptedDispatch(),
    );

    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      dispatch,
      // Every `skills:*` is withheld, not only `skills:read`: a write echoes the SKILL.md.
      // `chat:write` is on every turn token: `resources/read` honours the claim only with it.
      permissions: new Set([
        "chat:write",
        "mcp:read",
        "mcp:invoke",
        "skills:read",
        "skills:write",
        "skills:delete",
      ]),
    });
    expect(res.status).toBe(202);
    await drainTurns();

    expect(read).toEqual([uri]);
    // The listing connection carries the caller's permissions, not the turn's
    // narrowed set, and no claim.
    const listing = await chatLoopbackStrategy.authenticate({
      headers: new Headers({ authorization: skillBearers[0]! }),
    } as never);
    expect([...(listing!.permissions ?? [])]).toContain("skills:read");
    expect(listing!.extra?.[INJECTED_SKILLS_AUTH_EXTRA]).toBeUndefined();
    const input = calls[0]!;
    expect(input.system).toContain(
      `<skill id="${PIN}" uri="${uri}" version="1.0.0">\nAlways answer in haiku.\n</skill>`,
    );
    // Shown already, so a summary does not give it back; and this turn gives back no other.
    expect(input.systemSkills).toEqual(new Set([PIN]));
    expect(input.readsSkills).toBe(false);
    // Its author's turn: `search` is to answer with drafts, as the listing would.
    expect(input.platformMcp.skillDrafts).toBe(true);
    // Discovery off lists no skill: the listed entry is injected, never a catalogue line.
    expect(input.system).not.toContain("Each skill is listed once");
    // No skill tool is taught, and the token cannot reach one.
    // The injected skill's files stay readable; no loading or listing is taught.
    expect(input.system).toContain("read a file it references with `read_resource`");
    expect(input.system).not.toContain("LOAD IT BEFORE acting");
    expect(input.system).not.toContain("listSkills");
    expect(input.system).toContain("Skill discovery is off for this conversation");
    expect(await tokenPermissions(input)).toEqual([
      "chat:read",
      "chat:write",
      "mcp:invoke",
      "mcp:read",
    ]);
    // The bearer names what was injected, so `resources/read` serves it without `skills:read`.
    expect(await tokenInjectedSkills(input)).toEqual({
      skills: { [PIN]: { definition: "published", version: "1.0.0", spaceId: ctx.defaultSpaceId } },
    });

    await drainTurns();
  });

  /** The skills the platform MCP server lists in the default space, each served as `text`. */
  function listedSkillsDispatch(
    skills: Array<{ id: string; text: string; listedText?: string }>,
    /** Runs on each `skills/list`: inside the turn's preamble, between its upsert and its claim. */
    onList?: () => Promise<void>,
  ): (req: Request) => Promise<Response> {
    return fakePlatformMcp(
      {
        skills: skills.map((skill) => ({ space: ctx.defaultSpaceId, ...skill })),
        onMethod: async (method) => {
          if (method === "skills/list") await onList?.();
        },
      },
      scriptedDispatch(),
    );
  }

  const SKILL_TURN_PERMISSIONS = new Set(["mcp:read", "mcp:invoke", "skills:read"]);

  async function sessionSkills(sessionId: string) {
    const [row] = await db
      .select({
        skillDiscovery: chatSessions.skillDiscovery,
        pinnedSkills: chatSessions.pinnedSkills,
        skillStatus: chatSessions.skillStatus,
      })
      .from(chatSessions)
      .where(eq(chatSessions.id, sessionId));
    return row;
  }

  async function seedSkillSession(
    sessionId: string,
    skills: { pinned: string[]; status?: Record<string, ChatSkillStatusEntry> },
  ) {
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      title: null,
      pinnedSkills: skills.pinned,
      skillStatus: skills.status ?? {},
    });
  }

  const UNAVAILABLE = { status: "unavailable", chars: null } as const;

  it("writes the body's pins and discovery on the row it creates, and runs the turn on them", async () => {
    const sessionId = mintSessionId();
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      permissions: SKILL_TURN_PERMISSIONS,
      dispatch: listedSkillsDispatch([]),
      body: { skill_discovery: false, pins: ["@acme/z", "@acme/a", "@acme/z"] },
    });
    expect(res.status).toBe(202);
    await drainTurns();

    expect(await sessionSkills(sessionId)).toEqual({
      skillDiscovery: false,
      pinnedSkills: ["@acme/a", "@acme/z"],
      // Listed nowhere (both listings answered): the claim records each pin's verdict.
      skillStatus: { "@acme/a": UNAVAILABLE, "@acme/z": UNAVAILABLE },
    });
    expect(await tokenPermissions(calls[0]!)).toEqual([
      "chat:read",
      "chat:write",
      "mcp:invoke",
      "mcp:read",
    ]);

    await drainTurns();
  });

  it("ignores `pins` and `skill_discovery` for an existing conversation: the turn runs on the stored ones", async () => {
    const sessionId = mintSessionId();
    await seedSkillSession(sessionId, {
      pinned: ["@acme/a"],
      status: { "@acme/a": { status: "injected", chars: 3 } },
    });
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      permissions: SKILL_TURN_PERMISSIONS,
      dispatch: listedSkillsDispatch([
        { id: "@acme/a", text: "Stored pin." },
        { id: "@acme/b", text: "Body pin." },
      ]),
      body: { pins: ["@acme/b"], skill_discovery: false },
    });
    expect(res.status).toBe(202);
    await drainTurns();
    expect(calls[0]!.system).toContain("Stored pin.");
    expect(calls[0]!.readsSkills).toBe(true);
    expect(calls[0]!.system).not.toContain("Body pin.");
    expect(await sessionSkills(sessionId)).toMatchObject({
      pinnedSkills: ["@acme/a"],
      skillDiscovery: true,
    });

    await drainTurns();
  });

  it("records each pin's verdict and size at the claim: injected, over budget, unavailable, unreadable", async () => {
    const sessionId = mintSessionId();
    await seedSkillSession(sessionId, {
      pinned: ["@acme/big", "@acme/gone", "@acme/odd", "@acme/over"],
      // Replaced whole by the claim: a stale verdict does not survive.
      status: { "@acme/gone": { status: "injected", chars: 1 } },
    });
    const res = await postChat(sessionId, undefined, scriptedEngine().engine, {
      permissions: SKILL_TURN_PERMISSIONS,
      dispatch: listedSkillsDispatch([
        { id: "@acme/big", text: "x".repeat(CHAT_SKILLS_CONTENT_BUDGET_CHARS - 10) },
        { id: "@acme/odd", text: "served", listedText: "listed" },
        { id: "@acme/over", text: "y".repeat(20) },
      ]),
    });
    expect(res.status).toBe(202);
    await drainTurns();
    expect((await sessionSkills(sessionId))?.skillStatus).toEqual({
      "@acme/big": { status: "injected", chars: CHAT_SKILLS_CONTENT_BUDGET_CHARS - 10 },
      "@acme/gone": UNAVAILABLE,
      "@acme/odd": { status: "unreadable", chars: null },
      "@acme/over": { status: "over_budget", chars: 20 },
    });

    await drainTurns();
  });

  it("injects the skills the history cites, discovery off, pins first and once, with no verdict", async () => {
    const sessionId = mintSessionId();
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      title: null,
      skillDiscovery: false,
      pinnedSkills: ["@acme/pin"],
    });
    const chip = (id: string) => `:skill[${id.split("/")[1]}]{name=${id}}`;
    const dispatch = listedSkillsDispatch([
      { id: "@acme/pin", text: "Pin." },
      { id: "@acme/earlier", text: "Earlier." },
      { id: "@acme/now", text: "Now." },
    ]);
    // The earlier message is in the conversation's transcript, not in the request.
    await h.seedTurn(
      sessionId,
      [ctx.defaultSpaceId],
      [userText(`${chip("@acme/earlier")} go`), assistantText("ok")],
    );
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      permissions: SKILL_TURN_PERMISSIONS,
      dispatch,
      parts: [
        { type: "text", text: `${chip("@acme/now")} ${chip("@acme/pin")} ${chip("@acme/gone")}` },
      ],
    });
    expect(res.status).toBe(202);
    await drainTurns();
    const system = calls[0]!.system;
    // Pins first, then the most recent message's citations, then the earlier ones.
    const at = (id: string) => system.indexOf(`<skill id="${id}"`);
    expect(at("@acme/pin")).toBeGreaterThan(-1);
    expect(at("@acme/pin")).toBeLessThan(at("@acme/now"));
    expect(at("@acme/now")).toBeLessThan(at("@acme/earlier"));
    expect(system.match(/<skill id="@acme\/pin"/g)).toHaveLength(1);
    expect(system).toContain("`@acme/gone` named in this conversation is not available here");
    const claim = (await tokenInjectedSkills(calls[0]!)) as { skills: Record<string, unknown> };
    expect(Object.keys(claim.skills).sort()).toEqual(["@acme/earlier", "@acme/now", "@acme/pin"]);
    // `@acme/gone` is not shown.
    expect(calls[0]!.systemSkills).toEqual(new Set(["@acme/pin", "@acme/now", "@acme/earlier"]));
    // `skill_status` holds the pins' verdicts alone.
    expect((await sessionSkills(sessionId))?.skillStatus).toEqual({
      "@acme/pin": { status: "injected", chars: 4 },
    });
  });

  it("runs on the pins it read when the skills PATCH lands while it starts; the next turn reads the PATCH", async () => {
    const sessionId = mintSessionId();
    await seedSkillSession(sessionId, { pinned: ["@acme/a"] });
    let done = false;
    const dispatch = listedSkillsDispatch(
      [
        { id: "@acme/a", text: "Pin A." },
        { id: "@acme/b", text: "Pin B." },
      ],
      async () => {
        if (done) return;
        done = true;
        // Another tab's PATCH, landing while this turn's prompt is built.
        await db
          .update(chatSessions)
          .set({ pinnedSkills: ["@acme/b"] })
          .where(eq(chatSessions.id, sessionId));
      },
    );
    const first = scriptedEngine();
    const res = await postChat(sessionId, undefined, first.engine, {
      permissions: SKILL_TURN_PERMISSIONS,
      dispatch,
    });
    expect(res.status).toBe(202);
    await drainTurns();
    await drainTurns();
    expect(first.calls[0]!.system).toContain("Pin A.");
    // The PATCH stands; the claim writes no verdict for the pin it dropped.
    expect(await sessionSkills(sessionId)).toEqual({
      skillDiscovery: true,
      pinnedSkills: ["@acme/b"],
      skillStatus: {},
    });

    const second = scriptedEngine();
    const next = await postChat(sessionId, undefined, second.engine, {
      permissions: SKILL_TURN_PERMISSIONS,
      messageId: "u2",
      dispatch,
    });
    expect(next.status).toBe(202);
    await drainTurns();
    expect(second.calls[0]!.system).toContain("Pin B.");
    expect(second.calls[0]!.system).not.toContain("Pin A.");

    await drainTurns();
  });

  describe("a turn refused at or before its claim writes no verdict", () => {
    const stored = {
      pinned: ["@acme/a", "@acme/b"],
      status: {
        "@acme/a": { status: "injected", chars: 1 },
        "@acme/b": { status: "injected", chars: 2 },
      } as Record<string, ChatSkillStatusEntry>,
    };

    async function expectUnchanged(sessionId: string, res: Response, status: number) {
      expect(res.status).toBe(status);
      expect(await sessionSkills(sessionId)).toEqual({
        skillDiscovery: true,
        pinnedSkills: stored.pinned,
        skillStatus: stored.status,
      });
    }

    type Arranged = { overrides: Parameters<typeof postChat>[3]; cleanup?: () => void };
    const cases: Array<
      [label: string, status: number, code: string | null, arrange: (sessionId: string) => Arranged]
    > = [
      [
        "refused before its claim, the concurrency slot held",
        429,
        null,
        () => {
          const previousCap = process.env.CHAT_PI_MAX_CONCURRENCY;
          process.env.CHAT_PI_MAX_CONCURRENCY = "1";
          _resetChatEnvForTests();
          const heldSlot = acquirePiChatSlot();
          return {
            overrides: {},
            cleanup: () => {
              heldSlot?.release();
              if (previousCap === undefined) delete process.env.CHAT_PI_MAX_CONCURRENCY;
              else process.env.CHAT_PI_MAX_CONCURRENCY = previousCap;
              _resetChatEnvForTests();
            },
          };
        },
      ],
      [
        "refused by the admission gate",
        402,
        null,
        () => ({
          overrides: {
            dispatch: listedSkillsDispatch([]),
            checkUsageAllowed: async () => ({
              code: "quota_exceeded",
              message: "Out of credits.",
              status: 402,
            }),
          },
        }),
      ],
      [
        "refused by its claim while another turn is live",
        409,
        "chat_turn_in_flight",
        (sessionId) => ({
          overrides: {
            dispatch: listedSkillsDispatch([], async () => {
              await db
                .update(chatSessions)
                .set({ activeStreamId: "strm_live" })
                .where(eq(chatSessions.id, sessionId));
            }),
          },
        }),
      ],
    ];

    for (const [label, status, code, arrange] of cases) {
      it(`${label} (${status})`, async () => {
        const sessionId = mintSessionId();
        await seedSkillSession(sessionId, stored);
        const { overrides, cleanup } = arrange(sessionId);
        try {
          const res = await postChat(sessionId, undefined, scriptedEngine().engine, {
            permissions: SKILL_TURN_PERMISSIONS,
            ...overrides,
          });
          if (code) expect(await res.clone().json()).toMatchObject({ code });
          await expectUnchanged(sessionId, res, status);
        } finally {
          cleanup?.();
        }
      });
    }
  });

  it("reads a skill's SKILL.md as a plain read: its text stays in the stored history, nothing is pinned", async () => {
    const sessionId = mintSessionId();
    const SKILL = "@acme/tone";
    const TEXT = "Always answer in haiku.";
    const URI = `skill://${ctx.defaultSpaceId}/acme/tone/tone/SKILL.md`;
    const dispatch = listedSkillsDispatch([{ id: SKILL, text: TEXT }]);

    // Turn 1: the model calls `read_resource` on the listed SKILL.md, through the real tool layer
    // the engine builds; the result is recorded as the chat records any tool result.
    const results: unknown[] = [];
    const loadingEngine: ChatEngine = async (input) => {
      try {
        const { surfaceKey: _cached, ...platformMcp } = input.platformMcp;
        const tools = await buildPlatformMcpTools({
          largeResults: openTurnLargeResults({ orgId: "org_test", userId: "user_test" }),
          ...platformMcp,
          signal: new AbortController().signal,
          turnBudget: { deadlineAt: Date.now() + 60_000, stepCount: () => 0, turn: TURN },
          fileDelivery: { image: true, pdf: true },
        });
        const registered: Array<{
          name: string;
          execute: (id: string, params: unknown) => Promise<unknown>;
        }> = [];
        for (const factory of tools.extensionFactories) {
          factory({ registerTool: (tool: never) => registered.push(tool) } as never);
        }
        const read = registered.find((tool) => tool.name === "read_resource")!;
        const result = await read.execute("call_skill", { uri: URI });
        results.push(result);
        await tools.close();
        await input.sink.append({
          kind: "message",
          role: "assistant",
          parts: [
            { type: "tool_call", id: "call_skill", name: "read_resource", arguments: { uri: URI } },
          ],
          finish_reason: "tool_call",
        });
        await input.sink.append({
          kind: "message",
          role: "tool",
          parts: [
            {
              type: "tool_call_response",
              id: "call_skill",
              is_error: false,
              response: chatToolResponse("read_resource", result, false).response,
            },
          ],
        });
        await input.sink.append({
          kind: "message",
          role: "assistant",
          parts: [{ type: "text", content: "ok" }],
          finish_reason: "stop",
        });
        return { finishReason: "stop", answerText: "ok" };
      } finally {
        input.slot.release();
      }
    };
    const first = await postChat(sessionId, undefined, loadingEngine, {
      permissions: SKILL_TURN_PERMISSIONS,
      dispatch,
    });
    expect(first.status).toBe(202);
    await drainTurns();
    expect(results[0]).not.toHaveProperty("persistedContent");
    expect(await sessionSkills(sessionId)).toEqual({
      skillDiscovery: true,
      pinnedSkills: [],
      skillStatus: {},
    });
    expect(JSON.stringify(await h.entriesOf(sessionId))).toContain(TEXT);

    // Turn 2 replays the stored thread: the text is in the history, not in the system prompt.
    const second = scriptedEngine();
    const next = await postChat(sessionId, undefined, second.engine, {
      permissions: SKILL_TURN_PERMISSIONS,
      messageId: "u2",
      dispatch,
    });
    expect(next.status).toBe(202);
    await drainTurns();
    expect(second.calls[0]!.system).not.toContain(`<skill id="${SKILL}"`);
    expect(JSON.stringify(second.calls[0]!.history)).toContain(TEXT);
  });

  it("keeps `skills:read` on the token with discovery on", async () => {
    const sessionId = mintSessionId();
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      title: null,
      skillDiscovery: true,
      pinnedSkills: [],
    });
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      permissions: new Set(["mcp:read", "mcp:invoke", "skills:read"]),
    });
    expect(res.status).toBe(202);
    await drainTurns();
    expect(await tokenPermissions(calls[0]!)).toEqual([
      "chat:read",
      "chat:write",
      "mcp:invoke",
      "mcp:read",
      "skills:read",
    ]);
    expect(calls[0]!.platformMcp.skillDrafts).toBe(false);
    expect(calls[0]!.system).toContain(
      "call `read_resource` with its URI, rebuilt as that section says",
    );

    await drainTurns();
  });

  it("sizes the skill descriptions on the window of the turn's model, 128k when it declares none", async () => {
    const skills = Array.from({ length: 63 }, (_, i) => ({
      space: ctx.defaultSpaceId,
      id: `@acme/skill-${i}`,
      description: "d".repeat(1_000),
    }));
    /** The length of the descriptions a turn on a model of `contextWindow` is shown. */
    const shown = async (contextWindow?: number) => {
      const { engine, calls } = scriptedEngine();
      const res = await postChat(mintSessionId(), undefined, engine, {
        permissions: new Set(["mcp:read", "mcp:invoke", "skills:read"]),
        dispatch: fakePlatformMcp({ skills }, async (req) =>
          new URL(req.url).pathname === "/api/models"
            ? modelsResponse(undefined, contextWindow)
            : scriptedDispatch()(req),
        ),
      });
      expect(res.status).toBe(202);
      await drainTurns();
      const cuts = calls[0]!.system.match(/d{20,}…/g) ?? [];
      expect(cuts).toHaveLength(63);
      return cuts[0]!.length;
    };
    const small = await shown(128_000);
    expect(await shown()).toBe(small);
    expect(await shown(1_000_000)).toBeGreaterThan(small);
  });

  it("teaches no skill on a turn without `skills:read`", async () => {
    // The platform MCP server below DOES list a skill, so every absence asserted
    // is the turn's own gate, not an empty fixture: neither the persona nor the
    // block names a skill.
    const sessionId = mintSessionId();
    await db.insert(chatSessions).values({
      id: sessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      title: null,
    });
    const skillReads: string[] = [];
    const catalogued: FakeSkill = {
      space: ctx.defaultSpaceId,
      id: "@acme/catalogued",
      description: "Catalogued",
      version: null,
    };
    const dispatch = async (req: Request): Promise<Response> => {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/api/mcp/")) skillReads.push(url.pathname);
      return scriptedDispatch(undefined, catalogued)(req);
    };

    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      dispatch,
      permissions: new Set(["mcp:read", "mcp:invoke", "agents:read", "agents:run"]),
    });
    expect(res.status).toBe(202);
    await drainTurns();

    expect(skillReads).toEqual([]);
    const system = calls[0]!.system;
    expect(system).toContain(CONTEXT_ORG_MARKER);
    for (const absent of ["## Skills", "@acme/catalogued", "read_resource", "listSkills"]) {
      expect(system).not.toContain(absent);
    }

    await drainTurns();
  });
});
