// SPDX-License-Identifier: Apache-2.0

/**
 * What is large in a conversation, by who reads it: its page and its live stream serve a tool
 * result cut and still a result, the next turn's model is given it whole.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { ToolPresentation } from "@appstrate/core/mcp-presentation";
import type { PublicTranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";
import { toolOutputOf, toolResultFailed } from "@appstrate/ui/transcript/tool-result";
import { getTestApp } from "../../../apps/api/test/helpers/app.ts";
import {
  createTestContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../../apps/api/test/helpers/auth.ts";
import { chatOf } from "../../../apps/api/test/helpers/chat.ts";
import { truncateAll } from "../../../apps/api/test/helpers/db.ts";
import { seedConversation, seedMessage } from "../../../apps/api/test/helpers/message-fixtures.ts";
import {
  scriptProvider,
  seedScriptedModel,
} from "../../../apps/api/test/helpers/scripted-model.ts";
import { collectSSEEvents } from "../../../apps/api/test/helpers/sse.ts";
import { initRealtime } from "../../../apps/api/src/services/realtime.ts";
import { readConnectOffers } from "@appstrate/core/connect-offer";

const app = getTestApp();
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

const userText = (content: string): TranscriptEntryBody => ({
  kind: "message",
  role: "user",
  parts: [{ type: "text", content }],
});

const assistantText = (content: string): TranscriptEntryBody => ({
  kind: "message",
  role: "assistant",
  parts: [{ type: "text", content }],
  finish_reason: "stop",
});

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
  let ctx: TestContext;
  let session: string;
  let restore = () => {};

  beforeAll(async () => {
    await initRealtime();
  });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
    session = await seedConversation(ctx);
  });

  afterEach(() => restore());

  /** The conversation's entries as each door serves them: its page, its live stream. */
  async function served(count: number): Promise<PublicTranscriptEntry[][]> {
    const paged = await app.request(`/api/orgs/${ctx.orgId}/chat/sessions/${session}/transcript`, {
      headers: orgOnlyHeaders(ctx),
    });
    expect(paged.status).toBe(200);
    const streamed = await app.request(
      `/api/realtime/transcript?chat_session_id=${session}&orgId=${ctx.orgId}&spaceId=${ctx.defaultSpaceId}`,
      { headers: { Cookie: ctx.cookie, Accept: "text/event-stream" } },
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
    await seedMessage(ctx, null, session, { entries: turn });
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

  it("leaves the texts around it whole, the model's and the person's", async () => {
    const asked = "q".repeat(200 * 1024);
    const answered = "a".repeat(200 * 1024);
    const entries = [userText(asked), assistantText(answered)];
    await seedMessage(ctx, null, session, { entries: entries });
    for (const [user, assistant] of await served(entries.length)) {
      expect(user).toMatchObject({ parts: [{ type: "text", content: asked }] });
      expect(assistant).toMatchObject({ parts: [{ type: "text", content: answered }] });
    }
  });

  it("is given back whole to the model on the next message", async () => {
    await seedScriptedModel(ctx.orgId);
    await seedMessage(ctx, null, session, { entries: turn });
    const requests: string[] = [];
    restore = scriptProvider(async (body) => {
      requests.push(body);
      return "Oui.";
    });
    expect((await chatOf(ctx).say(session, "et alors ?")).status).toBe("success");
    const { messages } = JSON.parse(requests[0]!) as {
      messages: { role: string; content: unknown }[];
    };
    expect(JSON.stringify(messages.find(({ role }) => role === "tool")!.content)).toContain(
      JSON.stringify(text).slice(1, -1),
    );
  });
});
