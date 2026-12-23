// SPDX-License-Identifier: Apache-2.0

/**
 * An agent launch of the composer through `handleChatStream`: the message's `data-agent-prompt`
 * part names an agent, and the route resolves its instructions (`prompts/get`) into an
 * `agent_launch` part of the stored user entry, the text the model reads in place of what was typed.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import type { TestContext } from "../../../apps/api/test/helpers/auth.ts";
import { drainTurns } from "../src/inflight.ts";
import { mintSessionId } from "../src/session-id.ts";
import { fakePlatformMcp } from "./fake-platform-mcp.ts";
import {
  assistantText,
  modelText,
  modelsResponse,
  scriptedDispatch,
  scriptedEngine,
  useChatHarness,
} from "./chat-stream-harness.ts";

/** What the platform's server answers, for every MCP client. */
const SERVED = (request: string) =>
  `# Run Appstrate agent \`@acme/summarizer\`\n\n## Request\n\n${request || "(none)"}\n`;
/** What the chat stores and shows the model: its own `start_run` takes one argument more. */
const LAUNCH = (request: string) =>
  `Add \`answer_to\` to the \`start_run\` call below: this chat requires it.\n\n${SERVED(request)}`;
const launchPart = (extra: Record<string, unknown> = {}) => ({
  type: "data-agent-prompt",
  data: { name: "run-summarizer", title: "Summarizer", ...extra },
});

/** A platform MCP server serving one launch prompt; records each `prompts/get`. */
const promptsDispatch = (gets: Array<Record<string, unknown>>) =>
  fakePlatformMcp(
    {
      capabilities: { prompts: {} },
      getPrompt: (params) => {
        gets.push(params);
        if (params.name !== "run-summarizer") return undefined;
        const args = (params.arguments ?? {}) as { request?: string };
        return {
          messages: [{ role: "user", content: { type: "text", text: SERVED(args.request ?? "") } }],
        };
      },
    },
    scriptedDispatch(),
  );

describe("an agent launch of the composer", () => {
  const h = useChatHarness();
  const { postChat } = h;
  let ctx: TestContext;
  beforeEach(() => {
    ctx = h.ctx;
  });

  it("resolves the prompt with the typed text, stores the expansion and shows it to the model", async () => {
    const sessionId = mintSessionId();
    const gets: Array<Record<string, unknown>> = [];
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      dispatch: promptsDispatch(gets),
      parts: [{ type: "text", text: "résume ma boîte" }, launchPart()],
    });
    expect(res.status).toBe(202);
    await drainTurns();

    expect(gets).toEqual([{ name: "run-summarizer", arguments: { request: "résume ma boîte" } }]);
    // Stored: the typed text as typed, then the launch with the server's expansion.
    const [user] = await h.entriesOf(sessionId);
    expect(user).toMatchObject({
      role: "user",
      parts: [
        { type: "text", content: "résume ma boîte" },
        {
          type: "agent_launch",
          name: "run-summarizer",
          title: "Summarizer",
          instructions: LAUNCH("résume ma boîte"),
        },
      ],
    });
    // The model reads the expansion, once, not the typed text beside it.
    expect(modelText(calls[0]!.prompt)).toBe(LAUNCH("résume ma boîte"));
  });

  it("resolves a launch typed with no text, titling the conversation from it", async () => {
    const gets: Array<Record<string, unknown>> = [];
    const sessionId = mintSessionId();
    const res = await postChat(sessionId, undefined, scriptedEngine().engine, {
      dispatch: promptsDispatch(gets),
      parts: [launchPart()],
    });
    expect(res.status).toBe(202);
    await drainTurns();
    expect(gets).toEqual([{ name: "run-summarizer", arguments: { request: "" } }]);
    expect((await h.sessionRow(sessionId))?.title).toBe("Summarizer");
  });

  it("keeps the directives as typed, and resolves the request with them read as /label, the agent's own left out", async () => {
    const sessionId = mintSessionId();
    const gets: Array<Record<string, unknown>> = [];
    const { engine, calls } = scriptedEngine();
    const typed =
      ":agent[Summarizer]{name=run-summarizer} résume en suivant :skill[tone]{name=@acme/tone}";
    const res = await postChat(sessionId, undefined, engine, {
      dispatch: promptsDispatch(gets),
      parts: [{ type: "text", text: typed }, launchPart()],
    });
    expect(res.status).toBe(202);
    await drainTurns();

    expect(gets).toEqual([
      { name: "run-summarizer", arguments: { request: "résume en suivant /tone" } },
    ]);
    const [user] = await h.entriesOf(sessionId);
    expect(user).toMatchObject({ role: "user" });
    expect((user as { parts: unknown[] }).parts[0]).toEqual({ type: "text", content: typed });
    const read = modelText(calls[0]!.prompt);
    expect(read).toBe(LAUNCH("résume en suivant /tone"));
    expect(read).not.toContain(":skill[");
    expect((await h.sessionRow(sessionId))?.title).toBe("/Summarizer résume en suivant /tone");
  });

  it("shows the model a skill directive as /label, never as the composer's syntax", async () => {
    const sessionId = mintSessionId();
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      parts: [{ type: "text", text: "reformule avec :skill[tone]{name=@acme/tone} stp" }],
    });
    expect(res.status).toBe(202);
    await drainTurns();
    expect(modelText(calls[0]!.prompt)).toBe("reformule avec /tone stp");
    // The stored entry keeps what was typed: the thread draws the chip from it.
    const [user] = await h.entriesOf(sessionId);
    expect(user).toMatchObject({
      parts: [{ type: "text", content: "reformule avec :skill[tone]{name=@acme/tone} stp" }],
    });
  });

  it("answers 400 to a name the server does not serve, writing nothing and freeing the conversation", async () => {
    const sessionId = mintSessionId();
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      dispatch: promptsDispatch([]),
      parts: [
        { type: "text", text: "go" },
        { type: "data-agent-prompt", data: { name: "run-ghost", title: "Ghost" } },
      ],
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("invalid_request");
    expect(calls).toEqual([]);
    expect(await h.allEntries()).toEqual([]);
    expect((await h.sessionRow(sessionId))?.activeStreamId ?? null).toBeNull();
  });

  it("answers 502 when the platform fails to answer the launch, before the slot and the claim, leaving nothing behind", async () => {
    const sessionId = mintSessionId();
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      dispatch: async (req) =>
        new URL(req.url).pathname === "/api/models"
          ? modelsResponse()
          : new Response("boom", { status: 500 }),
      parts: [{ type: "text", text: "go" }, launchPart()],
    });
    expect(res.status).toBe(502);
    expect(calls).toEqual([]);
    expect(await h.allEntries()).toEqual([]);
    expect((await h.sessionRow(sessionId))?.activeStreamId ?? null).toBeNull();
    // The slot is free again: the next turn runs.
    const next = await postChat(mintSessionId(), undefined, scriptedEngine().engine);
    expect(next.status).toBe(202);
    await drainTurns();
  });

  it("replays an earlier launch from the stored entry, resolving no prompt", async () => {
    const sessionId = mintSessionId();
    await h.seedTurn(
      sessionId,
      [ctx.defaultSpaceId],
      [
        {
          kind: "message",
          role: "user",
          parts: [
            { type: "text", content: "résume ma boîte" },
            {
              type: "agent_launch",
              name: "run-summarizer",
              title: "Summarizer",
              instructions: LAUNCH("résume ma boîte"),
            },
          ],
        },
        assistantText("Lancé."),
      ],
    );
    const gets: Array<Record<string, unknown>> = [];
    const { engine, calls } = scriptedEngine();
    const res = await postChat(sessionId, undefined, engine, {
      dispatch: promptsDispatch(gets),
      parts: [{ type: "text", text: "et le résultat ?" }],
    });
    expect(res.status).toBe(202);
    await drainTurns();
    expect(gets).toEqual([]);
    const earlier = calls[0]!.history[0]!;
    expect(earlier).toMatchObject({ role: "user" });
    const read = modelText(earlier);
    expect(read).toBe(LAUNCH("résume ma boîte"));
  });

  it("answers 400 to launch instructions over the cap, writing nothing", async () => {
    const res = await postChat(mintSessionId(), undefined, scriptedEngine().engine, {
      dispatch: fakePlatformMcp(
        {
          capabilities: { prompts: {} },
          getPrompt: () => ({
            messages: [
              { role: "user", content: { type: "text", text: "x".repeat(64 * 1024 + 1) } },
            ],
          }),
        },
        scriptedDispatch(),
      ),
      parts: [launchPart()],
    });
    expect(res.status).toBe(400);
    // The rendered instructions carry the user's request: the message names it, not the agent alone.
    expect(((await res.json()) as { detail: string }).detail).toContain(
      "They include your request: a shorter one may fit.",
    );
    expect(await h.allEntries()).toEqual([]);
  });

  it("answers 400 to a malformed part, a second one, or a new one carrying its own text, before any persistence", async () => {
    for (const parts of [
      [{ type: "text", text: "go" }, launchPart({ text: "forged by the browser" })],
      [{ type: "data-agent-prompt", data: { name: "run-summarizer" } }],
      [{ type: "data-agent-prompt", data: { name: "run-summarizer", title: "S", extra: 1 } }],
      [launchPart(), launchPart()],
      [{ type: "data-agent-prompt", data: "run-summarizer" }],
    ]) {
      const gets: Array<Record<string, unknown>> = [];
      const { engine, calls } = scriptedEngine();
      const res = await postChat(mintSessionId(), undefined, engine, {
        dispatch: promptsDispatch(gets),
        parts,
      });
      expect(res.status).toBe(400);
      expect(gets).toEqual([]);
      expect(calls).toEqual([]);
    }
    expect(await h.allEntries()).toEqual([]);
  });
});
