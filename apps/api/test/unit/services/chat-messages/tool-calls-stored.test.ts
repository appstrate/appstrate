// SPDX-License-Identifier: Apache-2.0

/**
 * One turn's tool calls, from Pi's events to what the transcript stores: the `tool_call` part the
 * model's message carries and the `tool_call_response` part its result settles into (presentation,
 * acted spaces, error flag, duration), as the chat's `createTranscriptDriver` records them.
 */

import { describe, expect, it } from "bun:test";
import { createTranscriptDriver, type ExtensionAPI } from "@appstrate/runner-pi";
import { TOOL_PRESENTATION_META_KEY } from "@appstrate/core/mcp-presentation";
import { TRANSCRIPT_ENTRY_BYTE_LIMIT, type TranscriptEntryBody } from "@appstrate/core/transcript";
import { turnBudgetNoteBlock } from "@appstrate/core/chat-turn-metadata";
import { buildConversationHistory } from "./conversation-history.ts";
import { buildPlatformMcpTools } from "../../../../src/services/chat-messages/platform-tools.ts";
import { openTurnLargeResults } from "../../../../src/services/chat-messages/large-results.ts";
import { chatToolResponse } from "../../../../src/services/chat-messages/tool-response.ts";
import { stubPlatformMcp } from "./pi-turn.ts";
import { inertTurnSpaces } from "./turn-spaces.ts";
import { MESSAGE } from "./turn-fixture.ts";

const GMAIL = { kind: "integration", id: "@appstrate/gmail", display_name: "Gmail" } as const;
const GITHUB = { kind: "integration", id: "@acme/github", display_name: "GitHub" } as const;
const GMAIL_CALL = { call: "proxied_request", subject: GMAIL } as const;
const GITHUB_TOOL = { call: "remote_tool", title: "Create issue", subject: GITHUB } as const;

interface PlannedCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
  isError?: boolean;
  durationMs?: number;
}

type ToolCallPart = Extract<
  Extract<TranscriptEntryBody, { kind: "message"; role: "assistant" }>["parts"][number],
  { type: "tool_call" }
>;
type ToolResponsePart = Extract<
  Extract<TranscriptEntryBody, { kind: "message"; role: "tool" }>["parts"][number],
  { type: "tool_call_response" }
>;

/**
 * The entries one assistant message calling `calls` and their outcomes become, through the driver
 * the chat runs with. A call's duration is the clock's distance between its start and its end.
 */
function recordTurn(calls: PlannedCall[]): {
  calls: ToolCallPart[];
  responses: ToolResponsePart[];
} {
  let listener: (event: unknown) => void = () => {};
  let clock = 0;
  const entries: TranscriptEntryBody[] = [];
  createTranscriptDriver(
    { subscribe: (fn) => (listener = fn) },
    {
      onEntry: (entry) => void entries.push(entry),
      toolResponse: chatToolResponse,
      now: () => clock,
    },
  );
  listener({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "toolUse",
      content: calls.map((c) => ({
        type: "toolCall",
        id: c.id,
        name: c.name,
        arguments: c.args,
      })),
    },
  });
  for (const c of calls) {
    clock = 1000;
    listener({ type: "tool_execution_start", toolCallId: c.id });
    clock += c.durationMs ?? 0;
    listener({
      type: "tool_execution_end",
      toolCallId: c.id,
      toolName: c.name,
      result: c.result,
      isError: c.isError ?? false,
    });
  }
  const parts = entries.flatMap(
    (entry): Array<ToolCallPart | ToolResponsePart | { type: string }> =>
      entry.kind === "message" ? entry.parts : [],
  );
  return {
    calls: parts.filter((part): part is ToolCallPart => part.type === "tool_call"),
    responses: parts.filter((part): part is ToolResponsePart => part.type === "tool_call_response"),
  };
}

const text = (value: unknown) => [{ type: "text", text: JSON.stringify(value) }];

describe("a turn's tool calls, as the transcript stores them", () => {
  const turn = recordTurn([
    {
      id: "s1",
      name: "search",
      args: { query: "issues" },
      result: {
        content: text({ results: [] }),
        // The lighter copy the tool kept is what the transcript stores.
        persistedContent: [{ type: "text", text: "réduit" }],
        details: { raw: "secret" },
        presentation: { call: "search", count: 1, items: [GITHUB] },
        actedSpaceIds: ["spc_alpha"],
      },
    },
    {
      id: "g1",
      name: "call_integration_tool",
      args: { tool: "acme_github__create_issue", arguments: { title: "Bug" } },
      result: {
        content: [{ type: "text", text: "403 Resource not accessible" }],
        details: {},
        relayed: true,
        presentation: GITHUB_TOOL,
      },
      isError: true,
      durationMs: 12,
    },
    {
      id: "m1",
      name: "call_integration_tool",
      args: { tool: "appstrate_gmail__api_call", arguments: { method: "GET", path: "/messages" } },
      result: {
        content: text({ results: [{ index: 0, status: 200 }] }),
        details: {},
        presentation: { call: "proxied_request", method: "GET", subject: GMAIL },
      },
    },
  ]);

  it("records each call's name and arguments, in the model's order", () => {
    expect(turn.calls.map((c) => [c.id, c.name, c.arguments])).toEqual([
      ["s1", "search", { query: "issues" }],
      [
        "g1",
        "call_integration_tool",
        { tool: "acme_github__create_issue", arguments: { title: "Bug" } },
      ],
      [
        "m1",
        "call_integration_tool",
        { tool: "appstrate_gmail__api_call", arguments: { method: "GET", path: "/messages" } },
      ],
    ]);
  });

  it("brings the presentation and the acted spaces of a success and of a failure to the response", () => {
    expect(turn.responses.map((r) => r.id)).toEqual(["s1", "g1", "m1"]);
    expect(turn.responses[0]).toMatchObject({
      is_error: false,
      response: { content: [{ type: "text", text: "réduit" }] },
      presentation: { call: "search", count: 1, items: [GITHUB] },
      acted_space_ids: ["spc_alpha"],
    });
    // The failed GitHub call keeps its integration on the card.
    expect(turn.responses[1]).toMatchObject({
      is_error: true,
      response: { content: [{ type: "text", text: "403 Resource not accessible" }] },
      presentation: GITHUB_TOOL,
      duration_ms: 12,
    });
    expect(turn.responses[2]).toMatchObject({
      is_error: false,
      presentation: { call: "proxied_request", method: "GET", subject: GMAIL },
      duration_ms: 0,
    });
    // The presentation rides beside the response, never inside what the model reads back.
    for (const r of turn.responses) {
      expect(JSON.stringify(r.response)).not.toContain("presentation");
      expect(JSON.stringify(r.response)).not.toContain("details");
      expect(JSON.stringify(r.response)).not.toContain("secret");
    }
    expect(turn.responses[1]).not.toHaveProperty("acted_space_ids");
  });
});

/** `jsonResult` (`tool-results.ts`): the payload as text and as `structuredContent`. */
function jsonResult(payload: Record<string, unknown>, isError: boolean) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError,
    structuredContent: isError
      ? { ...payload, kind: typeof payload.status === "number" ? "route_refusal" : "tool_refusal" }
      : payload,
  };
}

/** `withPresentation` (`presentation.ts`), and the relayed mark of a remote server's answer. */
function presented(
  result: Record<string, unknown>,
  presentation: Record<string, unknown>,
  relayed = false,
) {
  return {
    ...result,
    _meta: {
      [TOOL_PRESENTATION_META_KEY]: presentation,
      ...(relayed && { "dev.appstrate/relayed": true }),
    },
  };
}

const NOT_SENT = { code: "not_sent", detail: "Not sent: the batch reached its deadline first." };

/**
 * What the platform answers a `call_integration_tool` call (the shapes `apps/api/src/modules/mcp`
 * builds), the Pi result the chat's tool makes of it, and the call the transcript records.
 */
const OUTCOMES: Record<
  string,
  {
    answer: Record<string, unknown>;
    failed: boolean;
    result: Record<string, unknown>;
    /** The first text block the model reads, where it is not the server's own. */
    text?: string;
    shown: { isError: boolean; error?: string; presentation?: Record<string, unknown> };
  }
> = {
  // Every request refused before it was sent.
  refused_batch: {
    answer: presented(
      jsonResult(
        {
          session_id: "cps_1",
          results: [
            { index: 0, error: NOT_SENT },
            { index: 1, error: NOT_SENT },
          ],
        },
        true,
      ),
      GMAIL_CALL,
    ),
    failed: true,
    result: { presentation: GMAIL_CALL },
    shown: { isError: true, error: NOT_SENT.detail, presentation: GMAIL_CALL },
  },
  // One request answered, one refused: not an error.
  partial_batch: {
    answer: presented(
      jsonResult(
        {
          session_id: "cps_2",
          results: [
            { index: 0, status: 200, headers: {}, body: { messages: [] } },
            { index: 1, error: { code: "not_sent", detail: "Not sent." } },
          ],
        },
        false,
      ),
      GMAIL_CALL,
    ),
    failed: false,
    result: {},
    shown: { isError: false },
  },
  // A remote tool's 401, relayed as its server answered it.
  relayed_401: {
    answer: presented(
      { content: [{ type: "text", text: "401 Bad credentials" }], isError: true },
      GITHUB_TOOL,
      true,
    ),
    failed: true,
    result: { relayed: true, presentation: GITHUB_TOOL },
    shown: { isError: true, error: "401 Bad credentials", presentation: GITHUB_TOOL },
  },
  // A remote tool's answer whose only payload is its `structuredContent`: mirrored as text.
  relayed_structured: {
    answer: presented({ content: [], structuredContent: { id: 7 } }, GITHUB_TOOL, true),
    failed: false,
    result: { relayed: true },
    text: '{"id":7}',
    shown: { isError: false, presentation: GITHUB_TOOL },
  },
  // The integration has no usable connection here: refused before any exchange.
  missing_connection: {
    answer: presented(
      jsonResult(
        {
          integration_package_id: "@appstrate/gmail",
          refusal: {
            status: 409,
            title: "Conflict",
            detail: "Gmail is not connected in this space.",
          },
        },
        true,
      ),
      GMAIL_CALL,
    ),
    failed: true,
    result: {},
    shown: { isError: true, error: "Gmail is not connected in this space." },
  },
};

describe("a call_integration_tool call's outcome", () => {
  it("is failed exactly when the server says so, with its presentation, relayed or not", async () => {
    const mcp = stubPlatformMcp(
      [{ name: "call_integration_tool", inputSchema: { type: "object" } }],
      (params) => OUTCOMES[String(params.arguments?.tool)]!.answer,
    );
    const built = await buildPlatformMcpTools({
      largeResults: openTurnLargeResults({ orgId: "org_test", userId: "user_test" }),
      ...mcp,
      headers: {},
      organization: inertTurnSpaces(),
      fileDelivery: { image: false, pdf: false },
      signal: new AbortController().signal,
      turnBudget: { deadlineAt: Date.now() + 60_000, stepCount: () => 0, runId: MESSAGE },
    });
    type Executed = { name: string; execute: (id: string, params: unknown) => Promise<unknown> };
    const registered: Executed[] = [];
    const pi = {
      registerTool: (tool: Executed) => registered.push(tool),
    } as unknown as ExtensionAPI;
    for (const factory of built.extensionFactories) factory(pi);
    const tool = registered.find((candidate) => candidate.name === "call_integration_tool")!;

    // Each call executed by the chat's own tool, then reported as Pi reports it.
    const planned: PlannedCall[] = [];
    try {
      for (const [name, outcome] of Object.entries(OUTCOMES)) {
        const args = { tool: name, arguments: { requests: [{}, {}] } };
        const result = (await tool.execute(name, args)) as Record<string, unknown>;
        expect(result).toMatchObject(outcome.result);
        if (outcome.text) {
          expect((result.content as unknown[])[0]).toEqual({ type: "text", text: outcome.text });
        }
        expect(result.isError).toBe(outcome.failed || undefined);
        planned.push({
          id: name,
          name: "call_integration_tool",
          args,
          result,
          isError: outcome.failed,
        });
      }
    } finally {
      await built.close();
    }
    const { responses } = recordTurn(planned);
    for (const [name, outcome] of Object.entries(OUTCOMES)) {
      const response = responses.find((r) => r.id === name)!;
      const executed = planned.find((call) => call.id === name)!.result;
      expect(response.is_error).toBe(outcome.shown.isError);
      expect<unknown>(response.presentation).toEqual(executed.presentation);
      if (outcome.shown.presentation)
        expect<unknown>(response.presentation).toEqual(outcome.shown.presentation);
      if (outcome.shown.error)
        expect(JSON.stringify(response.response)).toContain(outcome.shown.error);
    }
  });
});

describe("a tool result over the transcript's entry limit", () => {
  it("keeps the head of its text, still a response, and the next turn replays it", () => {
    // CJK: three bytes a character, so a read_resource chunk of 100 000 characters is ~300 KB.
    const head = "漢字かな交じり文".repeat(1_000);
    const big = head + "末尾".repeat(100_000);
    expect(Buffer.byteLength(big)).toBeGreaterThan(TRANSCRIPT_ENTRY_BYTE_LIMIT);
    const note = turnBudgetNoteBlock("[turn budget] 9 min left");
    let listener: (event: unknown) => void = () => {};
    const entries: TranscriptEntryBody[] = [];
    // As the engine records it.
    createTranscriptDriver(
      { subscribe: (fn) => (listener = fn) },
      {
        onEntry: (entry) => void entries.push(entry),
        toolResponse: chatToolResponse,
        toolResultByteLimit: TRANSCRIPT_ENTRY_BYTE_LIMIT,
      },
    );
    listener({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "r1", name: "read_resource", arguments: {} }],
      },
    });
    listener({
      type: "tool_execution_end",
      toolCallId: "r1",
      toolName: "read_resource",
      result: { content: [{ type: "text", text: big }, note], details: {} },
      isError: false,
    });

    const [, tool] = entries as [TranscriptEntryBody, TranscriptEntryBody];
    const part = (tool as Extract<TranscriptEntryBody, { role: "tool" }>).parts[0]!;
    const response = part.response as { content: Array<{ type: string; text: string }> };
    expect(Buffer.byteLength(JSON.stringify(tool))).toBeLessThanOrEqual(
      TRANSCRIPT_ENTRY_BYTE_LIMIT,
    );
    // The text keeps nearly all it can: far more than the 512-byte preview of a cut object.
    expect(response.content[0]!.text.startsWith(head)).toBe(true);
    expect(Buffer.byteLength(response.content[0]!.text)).toBeGreaterThan(
      TRANSCRIPT_ENTRY_BYTE_LIMIT - 32 * 1_024,
    );
    expect(response.content[1]).toEqual(note);

    const stored = entries.map((entry, at) => ({ ...entry, id: String(at + 2), turn_id: "trn_1" }));
    const { history } = buildConversationHistory(
      [
        {
          id: "1",
          turn_id: "trn_1",
          kind: "message",
          role: "user",
          parts: [{ type: "text", content: "lis" }],
        },
        ...stored,
      ],
      { api: "anthropic-messages", provider: "anthropic", model: "claude-test" },
      {
        estimateTokens: () => 10,
        baseTokens: 0,
        userText: { fileDelivery: { image: false, pdf: false }, sent: new Map() },
      },
    );
    const replayed = (history[2] as { content: Array<{ text: string }> }).content[0]!.text;
    expect(replayed.startsWith(head)).toBe(true);
  });
});
