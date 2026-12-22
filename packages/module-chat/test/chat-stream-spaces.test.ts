// SPDX-License-Identifier: Apache-2.0

/**
 * A turn across its acting set through `handleChatStream`: the organization endpoint and the
 * ceiling over the spaces the turn acts in, what the context block details and records, the
 * origin space and the limit, the spaces a turn touches, and the skills across spaces.
 */

import { describe, it, expect, beforeEach, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions, chatSessionSpaces, files } from "@appstrate/db/schema";
import type { ChatAttachmentRequest } from "@appstrate/core/chat-contract";
import type { ReachableSpaceGrant } from "@appstrate/core/module";
import { spaceIdRefusal } from "@appstrate/core/mcp-spaces";
import { seedRun, seedSpace } from "../../../apps/api/test/helpers/seed.ts";
import type { TestContext } from "../../../apps/api/test/helpers/auth.ts";
import type { ChatEngine } from "../src/chat-stream.ts";
import { drainTurns } from "../src/inflight.ts";
import { mintSessionId } from "../src/session-id.ts";
import { chatLoopbackStrategy } from "../src/loopback-auth.ts";
import { platformMcpSurfaceKey } from "../src/pi-chat/mcp-surface-cache.ts";
import { ensureSession } from "../src/persistence.ts";
import { wakeConversation } from "../src/run-wake.ts";
import { fullAgent, meBody } from "./me-context-body.ts";
import { reachableSpace } from "./reachable-space.ts";
import { fakePlatformMcp } from "./fake-platform-mcp.ts";
import {
  scriptedDispatch,
  scriptedEngine,
  tokenInjectedSkills,
  tokenPermissions,
  tokenSpaceIds,
  useChatHarness,
} from "./chat-stream-harness.ts";

const h = useChatHarness();
const { postChat } = h;
let ctx: TestContext;
beforeEach(() => {
  ctx = h.ctx;
});

describe("a turn across the acting set", () => {
  let spaceB: string;
  /** Reached for reading the chat and the tools, but never chatted in: outside the acting set. */
  let spaceC: string;
  let reach: ReachableSpaceGrant[];

  beforeEach(async () => {
    spaceB = (await seedSpace({ orgId: ctx.orgId, name: "Beta" })).id;
    spaceC = (await seedSpace({ orgId: ctx.orgId, name: "Gamma" })).id;
    reach = [
      reachableSpace({
        id: ctx.defaultSpaceId,
        name: "Alpha",
        role: "operator",
        permissions: ["chat:read", "chat:write", "mcp:read", "mcp:invoke", "agents:run"],
      }),
      reachableSpace({
        id: spaceB,
        name: "Beta",
        role: "builder",
        permissions: [
          "chat:read",
          "chat:write",
          "mcp:read",
          "mcp:invoke",
          "agents:write",
          "skills:write",
        ],
      }),
      reachableSpace({
        id: spaceC,
        name: "Gamma",
        role: "viewer",
        permissions: ["chat:read", "mcp:read", "runs:read-all"],
      }),
    ];
  });

  /** The turn `postChat` runs over `reachable`. */
  async function turn(
    sessionId: string,
    overrides: Parameters<typeof postChat>[3] = {},
    reachable: ReachableSpaceGrant[] = reach,
  ) {
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, { ...overrides, reachable });
    return { res, calls };
  }

  it("hands the engine the organization endpoint and a ceiling over the acting set, not the whole reach", async () => {
    const sessionId = mintSessionId();
    const { res, calls } = await turn(sessionId);
    expect(res.status).toBe(202);
    await drainTurns();
    await drainTurns();

    const input = calls[0]!;
    const url = new URL(input.platformMcp.url);
    expect(url.pathname).toBe(`/api/mcp/o/${ctx.orgId}`);
    expect(url.searchParams.get("renders_cards")).toBe("true");
    // A permission held in Beta alone is in the ceiling: each call is decided in the space it
    // names, which recomputes `(org ∪ role) ∩ ceiling` there. Gamma is outside the acting set:
    // its `runs:read-all` is not lent to the others.
    expect(await tokenPermissions(input)).toEqual(
      [
        "agents:run",
        "agents:write",
        "chat:read",
        "chat:write",
        "mcp:invoke",
        "mcp:read",
        "skills:write",
      ].sort(),
    );
    // The bearer allowlists the turn's spaces (not the whole reach), keyed with the surface
    // they list, and the session is persisted.
    expect(await tokenSpaceIds(input)).toEqual([ctx.defaultSpaceId, spaceB]);
    expect(input.platformMcp.surfaceKey).toBe(
      platformMcpSurfaceKey(
        input.platformMcp.url,
        await tokenPermissions(input),
        reach.filter((grant) => [ctx.defaultSpaceId, spaceB].includes(grant.id)),
      ),
    );
    const row = await h.sessionRow(sessionId);
    // Started from the overview: no origin space, no limit.
    expect(row).toMatchObject({
      id: sessionId,
      orgId: ctx.orgId,
      userId: ctx.user.id,
      spaceId: null,
      restricted: false,
    });
  });

  describe("what the spaces hold", () => {
    /** The reach with `agents:run` in Beta too, so its agents are read there. */
    const runningInBoth = () =>
      reach.map((space) =>
        space.id === spaceB
          ? { ...space, permissions: [...space.permissions, "agents:run"] }
          : space,
      );
    /** get_me per space: one agent in each space `agentIn` names, nothing elsewhere. */
    const holding = (agentIn: Record<string, string>, asked: string[]) =>
      fakePlatformMcp(
        {
          getMe: (spaceId) => {
            asked.push(spaceId);
            const agent = agentIn[spaceId];
            return meBody({
              space: { id: spaceId },
              agents: {
                data: agent ? [fullAgent(agent, agent)] : [],
                truncated: false,
                total: agent ? 1 : 0,
              },
            });
          },
        },
        scriptedDispatch(),
      );

    it("details the origin space alone and records nothing", async () => {
      const sessionId = mintSessionId();
      const asked: string[] = [];
      const { res, calls } = await turn(
        sessionId,
        {
          dispatch: holding({ [ctx.defaultSpaceId]: "@acme/alpha", [spaceB]: "@acme/beta" }, asked),
          body: { spaceId: ctx.defaultSpaceId },
        },
        runningInBoth(),
      );
      expect(res.status).toBe(202);
      await drainTurns();
      await drainTurns();
      expect(asked).toEqual([ctx.defaultSpaceId]);
      expect(calls[0]!.system).toContain("- `@acme/alpha` — in Alpha");
      expect(calls[0]!.system).not.toContain("@acme/beta");
      expect(await h.touchedSpacesOf(sessionId)).toEqual([]);
    });

    it("details every space when the turn asks, recording each that showed an entry before the model reads it", async () => {
      const sessionId = mintSessionId();
      const asked: string[] = [];
      const { engine: scripted, calls } = scriptedEngine();
      // Queued when inference starts: a touch written later would land after this read.
      let touchedAtInference: Promise<string[]> | undefined;
      const engine: ChatEngine = (input) => {
        touchedAtInference = h.touchedSpacesOf(sessionId);
        return scripted(input);
      };
      const res = await postChat(sessionId, undefined, engine, {
        dispatch: holding({ [spaceB]: "@acme/beta" }, asked),
        body: { spaceId: ctx.defaultSpaceId, context_all_spaces: true },
        reachable: runningInBoth(),
      });
      expect(res.status).toBe(202);
      await drainTurns();
      await drainTurns();
      // Gamma is outside the acting set: never read.
      expect(asked.sort()).toEqual([ctx.defaultSpaceId, spaceB].sort());
      expect(calls[0]!.system).toContain("- `@acme/beta` — in Beta");
      // Beta put an agent into the conversation, recorded before inference; Alpha is its origin.
      expect(await touchedAtInference).toEqual([spaceB]);
    });

    it("details every space again in a turn an ended run wakes, as the last send asked", async () => {
      const sessionId = mintSessionId();
      const asked: string[] = [];
      const { engine, calls } = scriptedEngine();
      // Beta shows nothing, so no turn touches it: only the choice details it.
      const overrides = {
        dispatch: holding({ [ctx.defaultSpaceId]: "@acme/alpha" }, asked),
        reachable: runningInBoth(),
      };
      const sendThenWake = async (allSpaces: boolean) => {
        const res = await postChat(sessionId, undefined, engine, {
          ...overrides,
          body: { spaceId: ctx.defaultSpaceId, context_all_spaces: allSpaces },
        });
        expect(res.status).toBe(202);
        // The turn, then the look for ended runs its end takes.
        while ((await drainTurns()) > 0);
        await seedRun({
          packageId: null,
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          status: "success",
          completedAt: new Date(),
          originChatSessionId: sessionId,
          chatEndOwed: true,
        });
        asked.length = 0;
        await wakeConversation(h.platform(engine, overrides).deps, { orgId: ctx.orgId, sessionId });
        await drainTurns();
        return [...asked].sort();
      };
      expect(await sendThenWake(true)).toEqual([ctx.defaultSpaceId, spaceB].sort());
      expect(await sendThenWake(false)).toEqual([ctx.defaultSpaceId]);
      expect(calls).toHaveLength(4);
    });

    describe("with the caller's personal space in reach", () => {
      let personalId: string;
      let withPersonal: ReachableSpaceGrant[];
      beforeEach(async () => {
        personalId = (
          await seedSpace({
            orgId: ctx.orgId,
            name: "Mon espace",
            ownerUserId: ctx.user.id,
            visibility: "private",
          })
        ).id;
        withPersonal = [
          ...runningInBoth(),
          reachableSpace({
            id: personalId,
            name: "Mon espace",
            role: "admin",
            personal: true,
            permissions: ["chat:read", "chat:write", "mcp:read", "mcp:invoke", "agents:run"],
          }),
        ];
      });

      it("details it without being asked, and records nothing", async () => {
        const sessionId = mintSessionId();
        const asked: string[] = [];
        const { res, calls } = await turn(
          sessionId,
          {
            dispatch: holding({ [personalId]: "@acme/mine", [spaceB]: "@acme/beta" }, asked),
            body: { spaceId: ctx.defaultSpaceId },
          },
          withPersonal,
        );
        expect(res.status).toBe(202);
        await drainTurns();
        await drainTurns();
        expect(asked.sort()).toEqual([ctx.defaultSpaceId, personalId].sort());
        expect(calls[0]!.system).toContain("- `@acme/mine` — in Mon espace");
        expect(calls[0]!.system).not.toContain("@acme/beta");
        expect(await h.touchedSpacesOf(sessionId)).toEqual([]);
      });

      it("is read with every space but, unlike them, never recorded", async () => {
        const sessionId = mintSessionId();
        const asked: string[] = [];
        const res = await postChat(sessionId, undefined, scriptedEngine().engine, {
          dispatch: holding({ [personalId]: "@acme/mine", [spaceB]: "@acme/beta" }, asked),
          body: { spaceId: ctx.defaultSpaceId, context_all_spaces: true },
          reachable: withPersonal,
        });
        expect(res.status).toBe(202);
        await drainTurns();
        await drainTurns();
        expect(asked.sort()).toEqual([ctx.defaultSpaceId, spaceB, personalId].sort());
        expect(await h.touchedSpacesOf(sessionId)).toEqual([spaceB]);
      });
    });

    it("records nothing for every space when its claim refuses the turn", async () => {
      const sessionId = mintSessionId();
      await ensureSession(sessionId, ctx.orgId, ctx.user.id, [ctx.defaultSpaceId, spaceB]);
      const { engine, calls } = scriptedEngine();
      const res = await postChat(sessionId, undefined, engine, {
        dispatch: holding({ [spaceB]: "@acme/beta" }, []),
        body: { context_all_spaces: true },
        reachable: runningInBoth(),
        resolveChatModel: async () => {
          await db
            .update(chatSessions)
            .set({ activeStreamId: "strm_live" })
            .where(eq(chatSessions.id, sessionId));
          return { subscription: false };
        },
      });
      expect(res.status).toBe(409);
      expect(calls).toEqual([]);
      expect(await h.touchedSpacesOf(sessionId)).toEqual([]);
    });

    it("details a space the conversation touched earlier without being asked", async () => {
      const sessionId = mintSessionId();
      await ensureSession(sessionId, ctx.orgId, ctx.user.id, [ctx.defaultSpaceId, spaceB]);
      await db.insert(chatSessionSpaces).values({ sessionId, spaceId: spaceB, orgId: ctx.orgId });
      const asked: string[] = [];
      const { res, calls } = await turn(
        sessionId,
        { dispatch: holding({ [spaceB]: "@acme/beta" }, asked) },
        runningInBoth(),
      );
      expect(res.status).toBe(202);
      await drainTurns();
      await drainTurns();
      expect(asked).toEqual([spaceB]);
      expect(calls[0]!.system).toContain("- `@acme/beta` — in Beta");
    });

    it("records no space whose details showed no entry", async () => {
      const sessionId = mintSessionId();
      const { res } = await turn(
        sessionId,
        {
          dispatch: holding({}, []),
          body: { spaceId: ctx.defaultSpaceId, context_all_spaces: true },
        },
        runningInBoth(),
      );
      expect(res.status).toBe(202);
      await drainTurns();
      await drainTurns();
      expect(await h.touchedSpacesOf(sessionId)).toEqual([]);
    });
  });

  describe("the origin space (`spaceId`)", () => {
    it("is named in the prompt as a fact, and is stored as the origin of a new conversation", async () => {
      const sessionId = mintSessionId();
      const { engine, calls } = scriptedEngine();
      const res = await postChat(sessionId, undefined, engine, {
        reachable: reach,
        body: { spaceId: spaceB },
      });
      expect(res.status).toBe(202);
      await drainTurns();
      await drainTurns();

      expect(calls[0]!.system).toContain(`This conversation was opened in Beta (\`${spaceB}\`).`);
      // The default pins nothing: the turn acts on the organization endpoint.
      expect(new URL(calls[0]!.platformMcp.url).pathname).toBe(`/api/mcp/o/${ctx.orgId}`);
      expect(await h.sessionRow(sessionId)).toMatchObject({ spaceId: spaceB, restricted: false });
      // The origin space is touched by definition, recorded nowhere else.
      expect(await h.touchedSpacesOf(sessionId)).toEqual([]);
    });

    it("names no space in the overview, even with an organization default, storing no origin", async () => {
      const sessionId = mintSessionId();
      const { engine, calls } = scriptedEngine();
      const res = await postChat(sessionId, undefined, engine, {
        reachable: reach.map((space) =>
          space.id === spaceB ? { ...space, isDefault: true } : space,
        ),
      });
      expect(res.status).toBe(202);
      await drainTurns();
      await drainTurns();
      expect(calls[0]!.system).not.toContain("This conversation was opened in");
      expect(calls[0]!.system).not.toContain("default space");
      expect(await h.sessionRow(sessionId)).toMatchObject({ spaceId: null, restricted: false });
    });

    it("names no space from the overview: nothing stored", async () => {
      const sessionId = mintSessionId();
      const { engine, calls } = scriptedEngine();
      const res = await postChat(sessionId, undefined, engine, { reachable: reach });
      expect(res.status).toBe(202);
      await drainTurns();
      await drainTurns();
      expect(calls[0]!.system).not.toContain("This conversation was opened in");
      expect(await h.sessionRow(sessionId)).toMatchObject({ spaceId: null, restricted: false });
      expect(await h.touchedSpacesOf(sessionId)).toEqual([]);
    });

    it("is read from the turn body only when the turn creates the conversation", async () => {
      const sessionId = mintSessionId();
      await ensureSession(
        sessionId,
        ctx.orgId,
        ctx.user.id,
        [ctx.defaultSpaceId, spaceB],
        undefined,
        () => ({
          spaceId: ctx.defaultSpaceId,
          restricted: false,
        }),
      );
      const { engine, calls } = scriptedEngine();
      const res = await postChat(sessionId, undefined, engine, {
        reachable: reach,
        body: { spaceId: spaceB, restricted: true },
      });
      expect(res.status).toBe(202);
      await drainTurns();
      await drainTurns();
      // The stable origin is the default, and the body's space touched and limited nothing.
      expect(calls[0]!.system).toContain(
        `This conversation was opened in Alpha (\`${ctx.defaultSpaceId}\`)`,
      );
      expect([...(await tokenSpaceIds(calls[0]!))!].sort()).toEqual(
        [ctx.defaultSpaceId, spaceB].sort(),
      );
      expect(await h.sessionRow(sessionId)).toMatchObject({
        spaceId: ctx.defaultSpaceId,
        restricted: false,
      });
      expect(await h.touchedSpacesOf(sessionId)).toEqual([]);
    });

    it("does not validate them on a turn of an existing conversation", async () => {
      const sessionId = mintSessionId();
      await ensureSession(sessionId, ctx.orgId, ctx.user.id, [ctx.defaultSpaceId]);
      const { engine } = scriptedEngine();
      // Outside the acting set and a limit without a space: refused when creating, ignored here.
      const res = await postChat(sessionId, undefined, engine, {
        reachable: reach,
        body: { spaceId: spaceC, restricted: true },
      });
      expect(res.status).toBe(202);
      await drainTurns();
      await drainTurns();
      expect(await h.sessionRow(sessionId)).toMatchObject({ spaceId: null, restricted: false });
    });

    it("refuses an invalid origin with a 400 naming the field, before anything is written", async () => {
      // The rule is `conversationOrigin`'s (chat-sessions.test.ts); this is the turn's door to it.
      for (const [body, param] of [
        [{ spaceId: spaceC }, "spaceId"],
        [{ restricted: true }, "restricted"],
      ] as const) {
        const sessionId = mintSessionId();
        const { engine, calls } = scriptedEngine();
        const res = await postChat(sessionId, undefined, engine, { reachable: reach, body });
        expect(res.status).toBe(400);
        expect(((await res.json()) as { param?: string }).param).toBe(param);
        expect(calls).toEqual([]);
        expect(await h.sessionRow(sessionId)).toBeUndefined();
      }
    });
  });

  describe("a limited conversation (`restricted`)", () => {
    const limitedTurn = async (
      sessionId: string,
      overrides: Parameters<typeof postChat>[3] = {},
      reachable: ReachableSpaceGrant[] = reach,
    ) => {
      const { engine, calls } = scriptedEngine();
      const res = await postChat(sessionId, undefined, engine, {
        reachable,
        body: { spaceId: spaceB, restricted: true },
        ...overrides,
      });
      return { res, calls };
    };

    it("acts on the organization endpoint in its origin space alone, under that space's set", async () => {
      const sessionId = mintSessionId();
      const { res, calls } = await limitedTurn(sessionId);
      expect(res.status).toBe(202);
      await drainTurns();
      await drainTurns();

      const input = calls[0]!;
      expect(new URL(input.platformMcp.url).pathname).toBe(`/api/mcp/o/${ctx.orgId}`);
      // Beta's set, narrowed by the turn: nothing of Alpha (`agents:run`) is lent to it.
      expect(await tokenPermissions(input)).toEqual(
        [
          "agents:write",
          "chat:read",
          "chat:write",
          "mcp:invoke",
          "mcp:read",
          "skills:write",
        ].sort(),
      );
      expect(input.platformMcp.organization.spaces.map((space) => space.id)).toEqual([spaceB]);
      // The bearer allowlists the origin space alone, so the surface is keyed on it alone.
      expect(await tokenSpaceIds(input)).toEqual([spaceB]);
      expect(input.platformMcp.surfaceKey).toBe(
        platformMcpSurfaceKey(
          input.platformMcp.url,
          await tokenPermissions(input),
          reach.filter((grant) => grant.id === spaceB),
        ),
      );
      const row = await h.sessionRow(sessionId);
      expect(row).toMatchObject({ spaceId: spaceB, restricted: true });
    });

    it("keeps of the org-level half only the reads it needs; an unlimited turn keeps it all", async () => {
      const orgHalf = new Set(["org:read", "models:read", "models:write", "members:invite"]);
      const withOrg = reach.map((space) => ({
        ...space,
        permissions: [...space.permissions, ...orgHalf],
      }));
      const limited = await limitedTurn(mintSessionId(), { orgHalf }, withOrg);
      expect(limited.res.status).toBe(202);
      await drainTurns();
      const limitedSet = await tokenPermissions(limited.calls[0]!);
      expect(limitedSet).toEqual(
        [
          "agents:write",
          "chat:read",
          "chat:write",
          "mcp:invoke",
          "mcp:read",
          "models:read",
          "org:read",
          "skills:write",
        ].sort(),
      );
      // The prompt lists the turn's set: no org-level write is offered to the model either.
      expect(limited.calls[0]!.system).not.toContain("models:write");

      const { engine, calls } = scriptedEngine();
      const res = await postChat(mintSessionId(), undefined, engine, {
        reachable: withOrg,
        orgHalf,
      });
      expect(res.status).toBe(202);
      await drainTurns();
      expect(await tokenPermissions(calls[0]!)).toEqual(
        expect.arrayContaining(["models:write", "members:invite", "org:read"]),
      );
    });

    it("tells the model it is limited to that space", async () => {
      const { res, calls } = await limitedTurn(mintSessionId());
      expect(res.status).toBe(202);
      await drainTurns();
      expect(calls[0]!.system).toContain(
        `This conversation was opened in Beta (\`${spaceB}\`) and is limited to it`,
      );
    });

    it("touches its origin space with nothing recorded, the only space its tools may name", async () => {
      const sessionId = mintSessionId();
      const { res, calls } = await limitedTurn(sessionId);
      expect(res.status).toBe(202);
      await drainTurns();
      await drainTurns();
      const { organization } = calls[0]!.platformMcp;
      await organization.touch(spaceB);
      expect(organization.spaces.map((space) => space.id)).toEqual([spaceB]);
      expect(await db.select().from(chatSessionSpaces)).toEqual([]);
    });

    it("hands an attachment its origin space alone", async () => {
      const requests: ChatAttachmentRequest[] = [];
      const { res } = await limitedTurn(mintSessionId(), {
        parts: [
          { type: "text", text: "lis ceci" },
          { type: "file", url: "upload://upl_x", mediaType: "text/plain", filename: "b.txt" },
        ],
        resolveChatAttachment: async (request) => {
          requests.push(request);
          return {
            uri: "appfile://file_abcdefgh",
            name: "b.txt",
            mime: "text/plain",
            size: 3,
            spaceId: spaceB,
          };
        },
      });
      expect(res.status).toBe(202);
      await drainTurns();
      expect(requests[0]!.spaces.map((space) => space.id)).toEqual([spaceB]);
    });

    it("is refused with a 403, before anything runs, once the author can no longer act in the origin space", async () => {
      const sessionId = mintSessionId();
      await ensureSession(sessionId, ctx.orgId, ctx.user.id, [spaceB], undefined, () => ({
        spaceId: spaceB,
        restricted: true,
      }));
      // Still read in Beta (the conversation opens), but no longer chatted in.
      const readOnlyBeta = [
        { ...reach[0]! },
        { ...reach[1]!, permissions: ["chat:read", "mcp:read"] },
      ];
      const refused = await limitedTurn(sessionId, { body: {} }, readOnlyBeta);
      expect(refused.res.status).toBe(403);
      expect(refused.calls).toEqual([]);
      // Unlimited, the same conversation still answers over the acting set that remains.
      await db
        .update(chatSessions)
        .set({ restricted: false })
        .where(eq(chatSessions.id, sessionId));
      const open = await limitedTurn(sessionId, { body: {} }, readOnlyBeta);
      expect(open.res.status).toBe(202);
      await drainTurns();
    });
  });

  it("refuses a turn on a conversation that touched a space its author no longer reads", async () => {
    const sessionId = mintSessionId();
    await ensureSession(sessionId, ctx.orgId, ctx.user.id, []);
    await db.insert(chatSessionSpaces).values({ sessionId, spaceId: spaceB, orgId: ctx.orgId });

    const lostBeta = [{ ...reach[0]! }, { ...reach[1]!, permissions: ["mcp:read"] }];
    const refused = await turn(sessionId, {}, lostBeta);
    expect(refused.res.status).toBe(404);
    expect(refused.calls).toEqual([]);
    // Still reading Beta: the same session answers.
    const open = await turn(sessionId);
    expect(open.res.status).toBe(202);
    await drainTurns();
  });

  describe("recording the spaces it touches", () => {
    async function organizationOf(sessionId: string, reachable: ReachableSpaceGrant[] = reach) {
      const { res, calls } = await turn(sessionId, {}, reachable);
      expect(res.status).toBe(202);
      await drainTurns();
      await drainTurns();
      const input = calls[0]!;
      return input.platformMcp.organization;
    }

    it("signs the origin and records only the space the platform enters", async () => {
      const sessionId = mintSessionId();
      const { res, calls } = await turn(sessionId, {
        body: { spaceId: ctx.defaultSpaceId },
        parts: [{ type: "text", text: "Beta" }],
      });
      expect(res.status).toBe(202);
      await drainTurns();
      await drainTurns();
      const mcp = calls[0]!.platformMcp;
      expect(mcp.organization).toMatchObject({ originSpaceId: ctx.defaultSpaceId });
      const resolved = await chatLoopbackStrategy.authenticate({
        headers: new Headers(mcp.headers),
      } as never);
      expect(resolved?.extra).toMatchObject({ originSpaceId: ctx.defaultSpaceId });
      const record = resolved?.extra?.beforeMcpSpaceAct;
      expect(typeof record).toBe("function");
      if (typeof record !== "function") throw new Error("missing recorder");
      await expect(record(spaceC)).rejects.toThrow("outside the turn");
      await record(ctx.defaultSpaceId);
      expect(await h.touchedSpacesOf(sessionId)).toEqual([]);
      await record(spaceB);
      expect(await h.touchedSpacesOf(sessionId)).toEqual([spaceB]);
    });

    it("records a named space once, notifies on growth only, and reads the space of a URI", async () => {
      const sessionId = mintSessionId();
      const organization = await organizationOf(sessionId);
      expect(organization.spaces.map((space) => space.id)).toEqual([ctx.defaultSpaceId, spaceB]);

      const notified = spyOn(db, "execute");
      try {
        await organization.touch(spaceB);
        await organization.touch(spaceB);
        const signals = notified.mock.calls.filter((call) =>
          JSON.stringify(call[0]).includes("chat_session_update"),
        );
        expect(signals).toHaveLength(1);
      } finally {
        notified.mockRestore();
      }
      expect(await h.touchedSpacesOf(sessionId)).toEqual([spaceB]);

      // Only files are looked up: a missing one, or no file at all, has no space.
      expect(await organization.fileSpace("appfile://file_missing00")).toBeUndefined();
      expect(await organization.fileSpace("https://example.com")).toBeUndefined();
    });

    it("places an existing file in its space, even one outside the turn's, which no call records", async () => {
      const fileId = "file_gammareport0";
      await db.insert(files).values({
        id: fileId,
        orgId: ctx.orgId,
        spaceId: spaceC,
        purpose: "user_upload",
        userId: ctx.user.id,
        storageKey: `files/${spaceC}/${fileId}/report.txt`,
        name: "report.txt",
        mime: "text/plain",
        size: 1,
        sha256: "deadbeef",
      });
      const organization = await organizationOf(mintSessionId());
      // Gamma is reached but outside the acting set.
      expect(await organization.fileSpace(`appfile://${fileId}`)).toBe(spaceC);
      expect(spaceIdRefusal(organization.spaces, spaceC)).toMatchObject({
        code: "unknown_space",
      });
    });

    it("leaves a space outside the acting set out of the turn's spaces and of its bearer: unknown, reached without the grants, or unreadable", async () => {
      const turned = async (reachable: ReachableSpaceGrant[]) => {
        const { res, calls } = await turn(mintSessionId(), {}, reachable);
        expect(res.status).toBe(202);
        await drainTurns();
        return calls[0]!;
      };
      // Gamma is reached with `chat:read` and `mcp:read` but cannot chat in it.
      const input = await turned(reach);
      expect(input.platformMcp.organization.spaces.map((space) => space.id)).toEqual([
        ctx.defaultSpaceId,
        spaceB,
      ]);
      expect(await tokenSpaceIds(input)).toEqual([ctx.defaultSpaceId, spaceB]);
      expect(await tokenSpaceIds(input)).not.toContain(spaceC);

      // Reached with `mcp:read` and `chat:write` alone: acting there would hide the session
      // from its author, so it is no place the turn acts.
      const unreadable = await turned([
        reach[0]!,
        { ...reach[1]!, permissions: ["mcp:read", "chat:write"] },
      ]);
      expect(await tokenSpaceIds(unreadable)).toEqual([ctx.defaultSpaceId]);
    });

    describe("skills across spaces", () => {
      const TONE = "@acme/tone";
      const ONLY_B = "@acme/only-b";
      const uriIn = (space: string, id: string) =>
        `skill://${space}/${id.slice(1)}/${id.split("/")[1]}/SKILL.md`;
      const bodyOf = (space: string, id: string) => `${id} as read in ${space}`;

      /** The skills the organization endpoint lists, in the order it lists them. */
      const skillsDispatch = (listed: Array<[space: string, id: string]>, read: string[] = []) =>
        fakePlatformMcp(
          {
            skills: listed.map(([space, id]) => ({
              space,
              id,
              text: bodyOf(space, id),
              description: `${id} in ${space}`,
            })),
            onMethod: (method, params) => {
              if (method === "resources/read") read.push(params?.uri as string);
            },
          },
          scriptedDispatch(),
        );

      /** The reach with `skills:read` on both spaces, and `chat:write` where `chatIn` names it. */
      const reachWith = (chatIn: string[]): ReachableSpaceGrant[] =>
        reach.map((space) => ({
          ...space,
          permissions: [
            ...new Set([
              ...space.permissions.filter((permission) => permission !== "chat:write"),
              "skills:read",
              ...(chatIn.includes(space.id) ? ["chat:write"] : []),
            ]),
          ],
        }));

      it("lists each entry the server serves at its own space's URI", async () => {
        // The server lists a package once, at the first space of its reach that serves it.
        const { res, calls } = await turn(
          mintSessionId(),
          {
            dispatch: skillsDispatch([
              [spaceB, ONLY_B],
              [ctx.defaultSpaceId, TONE],
            ]),
          },
          reachWith([ctx.defaultSpaceId, spaceB]),
        );
        expect(res.status).toBe(202);
        await drainTurns();
        const system = calls[0]!.system;
        expect(system).toContain(
          ` — \`skill://${spaceB}/\`\n- \`acme/only-b/only-b/SKILL.md\` (v1.0.0) — "${ONLY_B} in ${spaceB}"\n`,
        );
        expect(system).toContain(
          ` — \`skill://${ctx.defaultSpaceId}/\`\n- \`acme/tone/tone/SKILL.md\` (v1.0.0) — `,
        );
        expect(system).not.toContain("<skill id=");
      });

      it("injects a pinned skill and lists the others of the turn's spaces, never the pinned one twice", async () => {
        const read: string[] = [];
        const { res, calls } = await turn(
          mintSessionId(),
          {
            dispatch: skillsDispatch(
              [
                [ctx.defaultSpaceId, TONE],
                [spaceB, ONLY_B],
              ],
              read,
            ),
            body: { pins: [ONLY_B] },
          },
          reachWith([ctx.defaultSpaceId, spaceB]),
        );
        expect(res.status).toBe(202);
        await drainTurns();
        const system = calls[0]!.system;
        expect(read).toEqual([uriIn(spaceB, ONLY_B)]);
        expect(system).toContain(`<skill id="${ONLY_B}"`);
        expect(system).toContain("- `acme/tone/tone/SKILL.md`");
        expect(system).not.toContain("- `acme/only-b/only-b/SKILL.md`");
        expect(await tokenPermissions(calls[0]!)).toContain("skills:read");
      });

      it("reads no skill of a space outside the acting set, listed or pinned", async () => {
        const read: string[] = [];
        const { res, calls } = await turn(
          mintSessionId(),
          {
            dispatch: skillsDispatch(
              [
                [ctx.defaultSpaceId, TONE],
                [spaceB, ONLY_B],
              ],
              read,
            ),
          },
          // Beta is reached with `skills:read` but never chatted in.
          reachWith([ctx.defaultSpaceId]),
        );
        expect(res.status).toBe(202);
        await drainTurns();
        expect(calls[0]!.system).toContain("- `acme/tone/tone/SKILL.md`");
        expect(calls[0]!.system).not.toContain("acme/only-b");

        const pinned = await turn(
          mintSessionId(),
          {
            dispatch: skillsDispatch([[spaceB, ONLY_B]], read),
            body: { pins: [ONLY_B] },
          },
          reachWith([ctx.defaultSpaceId]),
        );
        await drainTurns();
        expect(read).toEqual([]);
        expect(pinned.calls[0]!.system).toContain("is not available here");
      });

      it("injects a pinned skill of another space and binds its claim to that space", async () => {
        const read: string[] = [];
        const { res, calls } = await turn(
          mintSessionId(),
          {
            dispatch: skillsDispatch(
              [
                [ctx.defaultSpaceId, TONE],
                [spaceB, ONLY_B],
              ],
              read,
            ),
            body: { pins: [ONLY_B] },
          },
          reachWith([ctx.defaultSpaceId, spaceB]),
        );
        expect(res.status).toBe(202);
        await drainTurns();
        expect(read).toEqual([uriIn(spaceB, ONLY_B)]);
        expect(calls[0]!.system).toContain(
          `<skill id="${ONLY_B}" uri="${uriIn(spaceB, ONLY_B)}" version="1.0.0">\n${bodyOf(spaceB, ONLY_B)}\n</skill>`,
        );
        expect(await tokenInjectedSkills(calls[0]!)).toEqual({
          skills: { [ONLY_B]: { definition: "published", version: "1.0.0", spaceId: spaceB } },
        });
      });

      it("lists a limited conversation's origin space's skills alone", async () => {
        const { res, calls } = await turn(
          mintSessionId(),
          {
            dispatch: skillsDispatch([
              [spaceB, ONLY_B],
              [ctx.defaultSpaceId, TONE],
            ]),
            body: { spaceId: spaceB, restricted: true },
          },
          reachWith([ctx.defaultSpaceId, spaceB]),
        );
        expect(res.status).toBe(202);
        await drainTurns();
        expect(calls[0]!.system).toContain("- `acme/only-b/only-b/SKILL.md`");
        expect(calls[0]!.system).not.toContain("acme/tone");
      });
    });

    it("hands an attachment the acting set, and records the space it resolves in before materializing", async () => {
      const sessionId = mintSessionId();
      const requests: ChatAttachmentRequest[] = [];
      const { res } = await turn(sessionId, {
        parts: [
          { type: "text", text: "lis ceci" },
          { type: "file", url: "upload://upl_x", mediaType: "text/plain", filename: "b.txt" },
        ],
        resolveChatAttachment: async (request) => {
          requests.push(request);
          await request.beforeResolve(spaceB);
          return {
            uri: "appfile://file_abcdefgh",
            name: "b.txt",
            mime: "text/plain",
            size: 3,
            spaceId: spaceB,
          };
        },
      });
      expect(res.status).toBe(202);
      await drainTurns();
      await drainTurns();

      expect(requests[0]!.spaces.map((space) => space.id)).toEqual([ctx.defaultSpaceId, spaceB]);
      expect([...requests[0]!.spaces[1]!.permissions]).toContain("agents:write");
      expect(await h.touchedSpacesOf(sessionId)).toEqual([spaceB]);
    });
  });
});
