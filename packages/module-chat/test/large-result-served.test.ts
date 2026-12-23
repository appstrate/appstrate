// SPDX-License-Identifier: Apache-2.0

/**
 * What is large in a conversation, by who reads it: its page and its live stream serve a tool
 * result cut and still a result, the next turn's model is given it whole.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import type { ToolPresentation } from "@appstrate/core/mcp-presentation";
import type { PublicTranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";
import { toolOutputOf, toolResultFailed } from "@appstrate/ui/transcript/tool-result";
import { getTestApp } from "../../../apps/api/test/helpers/app.ts";
import { orgOnlyHeaders } from "../../../apps/api/test/helpers/auth.ts";
import { collectSSEEvents } from "../../../apps/api/test/helpers/sse.ts";
import { initRealtime } from "../../../apps/api/src/services/realtime.ts";
import { readConnectOffers } from "../src/connect-offer.ts";
import { buildConversationHistory } from "../src/pi-chat/transcript-session.ts";
import { drainTurns } from "../src/inflight.ts";
import { assistantText, scriptedEngine, useChatHarness, userText } from "./chat-stream-harness.ts";

const app = getTestApp();
const SESSION = "chs_00000000000000000000000000000300";
const SERVED_LIMIT = 64 * 1024;

// JSON, as most results: its quotes take more room once stored in an entry.
const text = JSON.stringify(
  Array.from({ length: 6_000 }, (_, id) => ({ id, name: `Deal ${id}`, stage: "won" })),
).padEnd(300 * 1024);
const offer = {
  connect_url: "https://platform.example/connect/abc",
  state: "state-1",
  packageId: "@acme/crm",
};
const response = {
  content: [
    { type: "text", text: "[api_call status=200]" },
    { type: "text", text },
  ],
  connectOffers: [offer],
  relayed: true,
};
const presentation: ToolPresentation = {
  call: "proxied_request",
  method: "GET",
  subject: { kind: "integration", id: "@acme/crm", display_name: "CRM" },
};

const turn: TranscriptEntryBody[] = [
  userText("lis le rapport"),
  {
    kind: "message",
    role: "assistant",
    parts: [{ type: "tool_call", id: "call_1", name: "read_resource", arguments: { uri: "x" } }],
    finish_reason: "tool_call",
  },
  {
    kind: "message",
    role: "tool",
    parts: [{ type: "tool_call_response", id: "call_1", response, is_error: false, presentation }],
  },
  assistantText("Lu."),
];

type ToolEntry = Extract<PublicTranscriptEntry, { role: "tool" }>;

describe("a conversation holding a 300 KiB tool result", () => {
  const h = useChatHarness();

  beforeAll(async () => {
    await initRealtime();
  });

  /** The conversation's entries as each door serves them: its page, its live stream. */
  async function served(count: number): Promise<PublicTranscriptEntry[][]> {
    const paged = await app.request(
      `/api/orgs/${h.ctx.orgId}/chat/sessions/${SESSION}/transcript`,
      { headers: orgOnlyHeaders(h.ctx) },
    );
    expect(paged.status).toBe(200);
    const streamed = await app.request(
      `/api/realtime/transcript?chat_session_id=${SESSION}&orgId=${h.ctx.orgId}&spaceId=${h.ctx.defaultSpaceId}`,
      { headers: { Cookie: h.ctx.cookie, Accept: "text/event-stream" } },
    );
    expect(streamed.status).toBe(200);
    const frames = await collectSSEEvents(streamed.body!, count, { ignoreEvents: ["ping"] });
    const doors = [
      ((await paged.json()) as { data: PublicTranscriptEntry[] }).data,
      frames.map((frame) => JSON.parse(frame.data) as PublicTranscriptEntry),
    ];
    for (const entries of doors) expect(entries).toHaveLength(count);
    return doors;
  }

  it("is served within 64 KiB by the page and the stream, still a result the thread reads", async () => {
    await h.seedTurn(SESSION, [h.ctx.defaultSpaceId], turn);
    for (const entries of await served(turn.length)) {
      const [part] = entries.find((entry) => entry.kind === "message" && entry.role === "tool")!
        .parts as ToolEntry["parts"];
      expect(Buffer.byteLength(JSON.stringify(part!.response))).toBeLessThanOrEqual(SERVED_LIMIT);
      expect(part!.presentation).toEqual(presentation);
      const output = String(toolOutputOf(part!.response));
      expect(output).toStartWith(`[api_call status=200]\n${text.slice(0, 40 * 1024)}`);
      expect(output).toEndWith(`…(truncated, ${text.length} bytes)`);
      expect(toolResultFailed(part!.response)).toBe(false);
      expect(readConnectOffers(part!.response)).toEqual([offer]);
      expect(part!.response).toMatchObject({ relayed: true });
    }
  });

  it("leaves the texts around it as the thread shows them: the model's cut at 64 KiB, the person's whole", async () => {
    const asked = "q".repeat(200 * 1024);
    const answered = "a".repeat(200 * 1024);
    const entries = [userText(asked), assistantText(answered)];
    await h.seedTurn(SESSION, [h.ctx.defaultSpaceId], entries);
    for (const [user, assistant] of await served(entries.length)) {
      expect(user).toMatchObject({ parts: [{ type: "text", content: asked }] });
      expect(assistant).toMatchObject({
        parts: [{ content: `${"a".repeat(SERVED_LIMIT)}…(truncated, ${200 * 1024} bytes)` }],
      });
    }
  });

  it("is given back whole to the model on the next turn", async () => {
    await h.seedTurn(SESSION, [h.ctx.defaultSpaceId], turn);
    const { engine, calls } = scriptedEngine();
    expect((await h.postChat(SESSION, undefined, engine)).status).toBe(202);
    await drainTurns(5_000);

    const { history } = buildConversationHistory(
      calls[0]!.history,
      { api: "anthropic-messages", provider: "anthropic", model: "claude-test" },
      {
        estimateTokens: () => 1,
        baseTokens: 0,
        userText: { fileDelivery: { image: false, pdf: false }, sent: new Map() },
      },
    );
    const result = history.find((message) => message.role === "toolResult")!;
    expect(result.content).toEqual(response.content as never);
  });
});
