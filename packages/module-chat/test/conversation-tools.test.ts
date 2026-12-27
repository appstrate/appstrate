// SPDX-License-Identifier: Apache-2.0

/**
 * `src/ui/conversation-tools.ts` — a conversation's tool calls, read off its thread messages:
 * each call of a reply's assistant entries, and the response its tool entry holds.
 */

import { describe, expect, it } from "bun:test";
import type { ToolPresentation } from "@appstrate/core/mcp-presentation";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { createChatThread } from "../src/ui/chat-thread.ts";
import { conversationTools, isPanelLookup } from "../src/ui/conversation-tools.ts";
import { presentationSubject } from "@appstrate/ui/transcript/tool-presentation";
import {
  assistantEntry,
  inTurn,
  threadOf,
  toolCallPart,
  toolEntry,
  toolResponsePart,
  turnEndEntry,
  userEntry,
} from "./thread-fixture.tsx";

/** An MCP text result, as the chat stores it. */
const mcp = (payload: unknown, extra: Record<string, unknown> = {}) => ({
  content: [{ type: "text", text: JSON.stringify(payload) }],
  ...extra,
});

/** A failed call's response: its text, as the chat records it (`chatToolResponse`). */
const failure = (id: string, text: string, extra: Parameters<typeof toolResponsePart>[2] = {}) =>
  toolResponsePart(id, text, { is_error: true, ...extra });

const GMAIL = {
  kind: "integration",
  id: "@appstrate/gmail",
  display_name: "Gmail",
  icons: [{ src: "https://example.test/gmail.svg" }],
} as const satisfies Extract<ToolPresentation, { call: "proxied_request" }>["subject"];
const GITHUB = { kind: "integration", id: "@acme/github", display_name: "GitHub" } as const;

/** A closed turn: `user`, one assistant message of `parts`, the `responses`, its `turn_end`. */
function turn(
  n: number,
  parts: Parameters<typeof assistantEntry>[1],
  responses: Parameters<typeof toolEntry>[1] = [],
): PublicTranscriptEntry[] {
  return [
    userEntry(`u${n}`, "hi"),
    assistantEntry(`a${n}`, parts),
    ...(responses.length > 0 ? [toolEntry(`t${n}`, responses)] : []),
    turnEndEntry(`e${n}`),
  ];
}

describe("conversationTools", () => {
  it("lists every call in order, numbered by its assistant turn", () => {
    const { calls } = conversationTools(
      threadOf([
        ...turn(
          1,
          [{ type: "text", content: "ok" }, toolCallPart("c1", "get_me")],
          [toolResponsePart("c1", mcp({ ok: 1 }))],
        ),
        ...turn(
          2,
          [toolCallPart("c2", "invoke_operation", { operation_id: "createAgent" })],
          [toolResponsePart("c2", mcp({ status: 201, body: {} }))],
        ),
      ]),
    );
    expect(calls.map((c) => [c.item.callId, c.turn, c.item.name])).toEqual([
      ["c1", 1, "get_me"],
      ["c2", 2, "invoke_operation"],
    ]);
  });

  it("names the run that made each call", () => {
    const { calls } = conversationTools(
      threadOf([
        ...inTurn("trn_a", ...turn(1, [toolCallPart("c1", "get_me")])),
        ...inTurn("trn_b", ...turn(2, [toolCallPart("c2", "get_me")])),
      ]),
    );
    expect(calls.map((c) => c.runId)).toEqual(["trn_a", "trn_b"]);
  });

  it("groups the calls by turn under the start of what the user asked", () => {
    const { turns } = conversationTools(
      threadOf([
        userEntry("u1", `Vérifie\n:skill[Budget]{name=@acme/budget}  ${"x".repeat(300)}`),
        assistantEntry("a1", [toolCallPart("c1", "get_me")]),
        turnEndEntry("e1"),
        userEntry("u2", [
          { type: "file", uri: "appfile://f", mime_type: "text/csv", name: "ventes.csv" },
        ]),
        assistantEntry("a2", "ok"),
        turnEndEntry("e2"),
        // Ended runs started this one: no message of the user's.
        assistantEntry("a3", [toolCallPart("c3", "get_me")]),
        turnEndEntry("e3"),
      ]),
    );
    expect(turns.map(({ number, calls }) => [number, calls.map((c) => c.item.callId)])).toEqual([
      [1, ["c1"]],
      [2, []],
      [3, ["c3"]],
    ]);
    expect(turns[0]!.asked).toStartWith("Vérifie /Budget xxx");
    expect(turns[0]!.asked.length).toBeLessThanOrEqual(200);
    expect(turns.slice(1).map(({ asked }) => asked)).toEqual(["ventes.csv", ""]);
  });

  it("reads a call as failed on its error flag or its failure payload", () => {
    const { calls } = conversationTools(
      threadOf(
        turn(
          1,
          [
            toolCallPart("e1", "start_run"),
            toolCallPart("e2", "invoke_operation", { operation_id: "deleteAgent" }),
          ],
          [
            failure("e1", "boom"),
            toolResponsePart("e2", mcp({ status: 403, body: { detail: "Refusé" } })),
          ],
        ),
      ),
    );
    expect(calls.map((c) => c.status)).toEqual(["error", "error"]);
  });

  it("holds a call with no outcome as cut short once its turn ended", () => {
    const { calls } = conversationTools(
      threadOf(turn(1, [toolCallPart("p1", "invoke_operation")])),
    );
    expect(calls.map((c) => c.status)).toEqual(["error"]);
  });

  it("holds a call with no outcome as running while its turn runs", () => {
    const messages = threadOf(
      [
        assistantEntry("a1", [toolCallPart("old", "invoke_operation")]),
        userEntry("u2", "again"),
        assistantEntry("a2", [
          toolCallPart("p1", "invoke_operation"),
          toolCallPart("p2", "start_run"),
        ]),
      ],
      { running: true },
    );
    // Only the last turn is in flight: the earlier call was cut when its own turn ended.
    expect(conversationTools(messages, { running: true }).calls.map((c) => c.status)).toEqual([
      "error",
      "running",
      "running",
    ]);
    expect(conversationTools(messages).calls.map((c) => c.status)).toEqual([
      "error",
      "error",
      "error",
    ]);
  });

  it("keeps the presentation of a call, failed or not", () => {
    const { calls } = conversationTools(
      threadOf(
        turn(
          1,
          [
            toolCallPart("ok", "call_integration_tool", { tool: "appstrate_gmail__api_call" }),
            toolCallPart("ko", "call_integration_tool", { tool: "acme_github__create_issue" }),
          ],
          [
            toolResponsePart("ok", mcp({ results: [{ status: 200 }] }), {
              presentation: { call: "proxied_request", method: "GET", subject: GMAIL },
            }),
            failure("ko", "403 Resource not accessible", {
              presentation: { call: "remote_tool", title: "Create issue", subject: GITHUB },
            }),
          ],
        ),
      ),
    );
    expect(calls.map((c) => presentationSubject(c.item.presentation)?.id)).toEqual([
      "@appstrate/gmail",
      "@acme/github",
    ]);
  });

  it("takes the call's own presentation while its response says none", () => {
    const { calls } = conversationTools(
      threadOf(
        [
          userEntry("u1", "hi"),
          assistantEntry("a1", [
            toolCallPart(
              "c1",
              "call_integration_tool",
              {},
              {
                presentation: { call: "remote_tool", title: "Create issue", subject: GITHUB },
              },
            ),
          ]),
        ],
        { running: true },
      ),
      { running: true },
    );
    expect(presentationSubject(calls[0]?.item.presentation)?.id).toBe("@acme/github");
  });

  it("marks a lookup by the server's stamp", () => {
    const { calls } = conversationTools(
      threadOf(
        turn(
          1,
          [toolCallPart("l1", "search", { query: "x" }, { lookup: true })],
          [toolResponsePart("l1", mcp({ results: [] }))],
        ),
      ),
    );
    expect(calls[0]?.lookup).toBe(true);
  });

  it("reads the space a call acted in off its response, the last one being the target", () => {
    const { calls } = conversationTools(
      threadOf(
        turn(
          1,
          [
            toolCallPart("c1", "invoke_operation", { operation_id: "listRuns" }),
            toolCallPart("c2", "invoke_operation", { operation_id: "deleteAgent" }),
            toolCallPart("c3", "get_me"),
          ],
          [
            toolResponsePart("c1", mcp({ status: 200 }), { acted_space_ids: ["spc_team"] }),
            failure("c2", "forbidden", { acted_space_ids: ["spc_caller", "spc_target"] }),
            toolResponsePart("c3", mcp({ ok: 1 })),
          ],
        ),
      ),
    );
    expect(calls.map((c) => c.spaceId)).toEqual(["spc_team", "spc_target", undefined]);
    expect("spaceId" in calls[2]!).toBe(false);
  });

  it("derives a finished reply once, whatever array or reader asks", () => {
    const build = createChatThread();
    const entries = [
      ...turn(1, [toolCallPart("c1", "get_me")], [toolResponsePart("c1", mcp({ ok: 1 }))]),
      userEntry("u2", "again"),
      assistantEntry("a2", [toolCallPart("c2", "search")]),
    ];
    const streaming = (text: string) => ({
      entries,
      live: [
        {
          turn_id: "turn_2",
          message: "m2",
          seq: text.length,
          parts: [{ index: 0, type: "text" as const, content: text }],
        },
      ],
      pending: [],
      running: true,
    });
    const frame1 = build(streaming("a"));
    const first = conversationTools(frame1, { running: true });
    expect(conversationTools(frame1, { running: true })).toBe(first);
    const second = conversationTools(build(streaming("ab")), { running: true });
    expect(second).not.toBe(first);
    expect(second.calls[0]).toBe(first.calls[0]!);
    expect(second.calls[1]).not.toBe(first.calls[1]!);
    expect(second.calls[1]?.status).toBe("running");
  });
});

describe("isPanelLookup", () => {
  const GET: ToolPresentation = { call: "proxied_request", method: "get", subject: GMAIL };
  const POST: ToolPresentation = { call: "proxied_request", method: "POST", subject: GMAIL };

  it("counts a stamped call, or one presented as a read, unless it failed", () => {
    expect(isPanelLookup(true, undefined, "success")).toBe(true);
    expect(isPanelLookup(false, GET, "success")).toBe(true);
    expect(isPanelLookup(false, POST, "success")).toBe(false);
    expect(isPanelLookup(false, undefined, "running")).toBe(false);
    expect(isPanelLookup(true, GET, "error")).toBe(false);
  });
});
