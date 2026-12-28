// SPDX-License-Identifier: Apache-2.0

/**
 * A turn's traffic, through the host's request: the send (`POST /chat`, answered `202` once the
 * message is stored) and the read of the conversation's transcript (its pages, then its stream).
 */

import { describe, expect, it } from "bun:test";
import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import { conversationTranscriptSource, sendTurn, turnBody } from "../src/ui/chat-route.ts";
import { requestAnswering, transportOver } from "./fake-request.ts";

const body = turnBody({
  id: "chs_1",
  content: {
    message: { id: "msg_1", role: "user", parts: [{ type: "text", text: "hi" }] },
  },
  headTurnId: null,
  model: { model_id: "mdl_opus" },
  inlineRunsUseChatModel: false,
  contextAllSpaces: false,
  skills: undefined,
  creation: undefined,
});

describe("sendTurn", () => {
  it("posts the body to the organization's chat and returns what the server accepted", async () => {
    const accepted = { turn_id: "turn_1", user_entry_id: "000042", uploads: [] };
    const request = requestAnswering(() => Response.json(accepted, { status: 202 }));

    expect(await sendTurn(transportOver(request, "spc_a"), body)).toEqual(accepted);

    expect(request.calls).toHaveLength(1);
    expect(request.calls[0]?.path).toBe("/api/orgs/org_1/chat");
    expect(request.calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(request.calls[0]?.init?.body))).toEqual(body);
  });

  it("throws the refusal as the host raised it", async () => {
    const request = requestAnswering(() => new Response(null, { status: 402 }));
    await expect(sendTurn(transportOver(request), body)).rejects.toMatchObject({ status: 402 });
  });
});

describe("a conversation's transcript source", () => {
  const page = { data: [{ id: "000001" }], hasMore: false };

  it("reads its pages from the conversation's transcript, resuming after a position", async () => {
    const request = requestAnswering(() => Response.json(page));
    const source = conversationTranscriptSource(transportOver(request, "spc_a"), "chs_1");

    expect(await source.loadPage(null)).toEqual(page);
    expect(await source.loadPage("000001")).toEqual(page);

    expect(request.calls.map((c) => c.path)).toEqual([
      "/api/orgs/org_1/chat/sessions/chs_1/transcript?limit=500",
      "/api/orgs/org_1/chat/sessions/chs_1/transcript?limit=500&after=000001",
    ]);
  });

  it("reads a conversation the caller does not have (404) as null, and rethrows other failures", async () => {
    const missing = requestAnswering(() => new Response(null, { status: 404 }));
    expect(
      await conversationTranscriptSource(transportOver(missing), "chs_gone").loadPage(null),
    ).toBeNull();

    const failing = requestAnswering(() => new Response(null, { status: 500 }));
    await expect(
      conversationTranscriptSource(transportOver(failing), "chs_1").loadPage(null),
    ).rejects.toMatchObject({ status: 500 });
  });

  it("follows the conversation's stream, resuming after a position", () => {
    const source = conversationTranscriptSource(transportOver(requestAnswering()), "chs_1");
    expect(source.streamUrl?.(null)).toBe(
      "/api/realtime/transcript?chat_session_id=chs_1&orgId=org_1",
    );
    expect(source.streamUrl?.("000007")).toBe(
      "/api/realtime/transcript?chat_session_id=chs_1&orgId=org_1&after=000007",
    );
  });

  it("is keyed by organization, conversation and role preview, which rides in the stream's query", () => {
    const plain = conversationTranscriptSource(transportOver(requestAnswering()), "chs_1");
    const preview = conversationTranscriptSource(
      transportOver(requestAnswering(), null, () => ({ [VIEW_AS_HEADER]: "member" })),
      "chs_1",
    );
    const other = conversationTranscriptSource(transportOver(requestAnswering()), "chs_2");
    expect(new Set([plain.key, preview.key, other.key]).size).toBe(3);
    expect(preview.streamUrl?.(null)).toContain("member");
    expect(plain.streamUrl?.(null)).not.toContain("member");
  });
});
