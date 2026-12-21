// SPDX-License-Identifier: Apache-2.0

/**
 * The chat bench speaks the chat's own contract: the body it sends is one the turn route
 * accepts, and it times a turn on the transcript stream the SPA follows.
 */

import { afterEach, describe, it, expect } from "bun:test";
import { chatStreamSchema } from "../src/chat-stream.ts";
import { newSessionId, sendTurn, type BenchUser } from "../../../scripts/bench/chat/client.ts";

const USER: BenchUser = { cookie: "s=1", orgId: "org_1", orgSlug: "bench", spaceId: "spc_1" };
const MESSAGE = "msg_1";

let server: ReturnType<typeof Bun.serve> | null = null;
afterEach(async () => {
  await server?.stop(true);
  server = null;
});

/** A platform that accepts the turn, then streams `frames` and leaves the stream open. */
function platform(frames: [event: string, data: unknown][]) {
  const seen: { body?: unknown; stream?: URL } = {};
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST") {
        seen.body = await req.json();
        return Response.json({ turn_id: "trn_1", user_entry_id: "7" }, { status: 202 });
      }
      seen.stream = url;
      return new Response(
        new ReadableStream({
          start(controller) {
            for (const [event, data] of frames) {
              controller.enqueue(
                new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
              );
            }
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return { origin: server.url.origin, seen };
}

const live = { turn_id: "trn_1", message: MESSAGE };
const entry = (id: string, fields: object) => ({ id, turn_id: "trn_1", ...fields });
const turnEnd = (finish_reason: string) =>
  entry("9", { kind: "step", type: "turn_end", level: "info", data: { finish_reason } });

describe("sendTurn", () => {
  it("sends the new message and times the turn on the conversation's stream", async () => {
    const { origin, seen } = platform([
      ["delta", { ...live, seq: 1, type: "reasoning", index: 0, delta: "hm" }],
      ["delta", { ...live, seq: 2, type: "text", index: 1, delta: "lorem" }],
      [
        "entry",
        entry("8", {
          kind: "message",
          role: "assistant",
          message: MESSAGE,
          parts: [{ type: "text", content: "lorem" }],
        }),
      ],
      ["entry", turnEnd("stop")],
    ]);
    const sessionId = newSessionId();

    const t = await sendTurn(origin, USER, sessionId, "Hello", {});

    expect(t).toMatchObject({ status: 202, error: null, textChars: 5, toolCalls: 0 });
    expect(t.firstReasoningMs).not.toBeNull();
    expect(t.firstVisibleMs).toBe(t.firstReasoningMs);
    expect(t.endMs!).toBeGreaterThanOrEqual(t.firstTextMs!);
    expect(chatStreamSchema.safeParse(seen.body).error).toBeUndefined();
    expect(seen.stream?.searchParams.get("chat_session_id")).toBe(sessionId);
    expect(seen.stream?.searchParams.get("after")).toBe("7");
  });

  it("records a turn that ends in error as failed", async () => {
    const { origin } = platform([["entry", turnEnd("error")]]);
    const t = await sendTurn(origin, USER, newSessionId(), "Hello", {});
    expect(t.error).toBe("the turn ended in error");
  });
});
