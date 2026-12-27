// SPDX-License-Identifier: Apache-2.0

/**
 * A send refused for want of an integration the assistant requires, over the page's own runtime:
 * the name the thread gives it, what reading that name costs, and the retry once it is connected.
 */

import { describe, expect, it } from "bun:test";
import { ThreadPrimitive } from "@assistant-ui/react";
import { elementsOf, propsOf } from "../../ui/test/plain-document.ts";
import { MessageError } from "../src/ui/message-error.tsx";
import { conversationHarness } from "./conversation-fixture.tsx";
import { assistantEntry, turnEndEntry, userEntry } from "./thread-fixture.tsx";

const openConversation = conversationHarness();

const MISSING = "missing_integration_connection";

/** The refusal as the host throws it. */
const refusal = (code: string) =>
  Object.assign(new Error(code), {
    status: 409,
    code,
    ...(code === MISSING && {
      errors: [
        {
          field: "integrations.@acme/docs",
          code: "not_connected",
          connect_url: "https://app.example.com/connect/start?token=t",
        },
      ],
    }),
  });

/** A conversation whose first send is refused with `code`; `named: false` when the integration cannot be read. */
async function refusedFor(code: string, { named = true } = {}) {
  const reads: { path: string; space: string | null }[] = [];
  let sends = 0;
  const conversation = await openConversation({
    entries: [userEntry("1", "bonjour"), assistantEntry("2", "bonjour"), turnEndEntry("3")],
    answer: (path, init) => {
      if (path.startsWith("/api/integrations/")) {
        reads.push({ path, space: new Headers(init?.headers).get("X-Space-Id") });
        if (!named) throw Object.assign(new Error("not found"), { status: 404 });
        return Response.json({ display_name: "Acme Docs", icon: null });
      }
      if (!path.endsWith("/chat")) return Response.json({ object: "list", data: [] });
      sends += 1;
      if (sends === 1) throw refusal(code);
      return Response.json({ user_entry_id: "100", uploads: [] }, { status: 202 });
    },
    host: {
      attachTarget: { spaceId: "spc_me" },
      t: (key, params) => (params?.integration ? `${key}(${params.integration})` : key),
    },
    children: () => (
      <ThreadPrimitive.Messages
        components={{ UserMessage: () => null, AssistantMessage: MessageError }}
      />
    ),
  });
  await conversation.act(() =>
    conversation.page.aui.thread().append({ content: [{ type: "text", text: "lis-le" }] }),
  );
  await conversation.act(() => {});
  return {
    ...conversation,
    reads,
    sends: () => sends,
    shown: () => conversation.at.textContent ?? "",
  };
}

describe("a send refused for a required integration", () => {
  it("names it as its page does, read once in the personal space", async () => {
    const c = await refusedFor(MISSING);
    expect(c.shown()).toContain("turn.error.integrationRequired(Acme Docs)");
    expect(c.reads).toEqual([{ path: "/api/integrations/@acme/docs", space: "spc_me" }]);
  });

  it("names it by its id when it cannot be read", async () => {
    const c = await refusedFor(MISSING, { named: false });
    expect(c.shown()).toContain("turn.error.integrationRequired(@acme/docs)");
  });

  it("reads nothing for a refusal about something else", async () => {
    const c = await refusedFor("org_deleting");
    expect(c.shown()).toContain("turn.error.orgDeleting");
    expect(c.reads).toEqual([]);
  });

  it("goes with the retry the server accepts", async () => {
    const c = await refusedFor(MISSING);
    const retry = elementsOf(c.at).find(
      (node) => node.tagName === "BUTTON" && node.textContent === "common:btn.retry",
    );
    await c.act(() => propsOf(retry!).onClick());
    expect(c.sends()).toBe(2);
    expect(c.shown()).not.toContain("turn.error");
  });
});
