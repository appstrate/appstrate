// SPDX-License-Identifier: Apache-2.0

/**
 * Issue #1582, end to end: a failed turn renders ITS sentence through the real
 * assistant-ui runtime, not the generic failure.
 *
 * `turn-error-state.test.ts` feeds `turnErrorState` hand-built messages; here the failure goes in
 * as the chat holds it and everything after is real. A refused send is a pending turn carrying
 * the refusal `turnRefusalOf` read off the host's error (`index.tsx`); a failure past the start
 * is the reply's `turn_end` step. `createChatThread` groups them, `convertChatMessage` maps the
 * refusal to an assistant message with `status.reason: "error"`, and both run during render, so
 * SSR is enough.
 */

import { describe, expect, it } from "bun:test";
import { renderToString } from "react-dom/server";
import { ThreadPrimitive } from "@assistant-ui/react";
import { ApiError, conflict } from "@appstrate/core/api-errors";

import { ChatHostProvider, type ChatHost } from "../src/ui/runtime-context.ts";
import { testHost } from "./test-host.ts";
import { MessageError } from "../src/ui/message-error.tsx";
import { turnRefusalOf } from "@appstrate/shared-types/chat/turn-error";
import type { ChatThreadMessage } from "../src/ui/chat-thread.ts";
import { ThreadRuntime, threadOf, turnEndEntry, userEntry } from "./thread-fixture.tsx";

/** A member: no `billing:manage`, so billing refusals send them to an admin. */
const member = testHost({ can: () => false });

/** Holds `billing:manage`: billing refusals link to the billing page instead. */
const billingManager: ChatHost = { ...member, can: (p) => p === "billing:manage" };

function renderTurn(messages: readonly ChatThreadMessage[], host: ChatHost = member): string {
  return renderToString(
    <ChatHostProvider value={host}>
      <ThreadRuntime messages={messages}>
        <ThreadPrimitive.Messages
          components={{ UserMessage: () => null, AssistantMessage: MessageError }}
        />
      </ThreadRuntime>
    </ChatHostProvider>,
  );
}

/** A send refused before any turn started: the user's message, and the error it was refused with. */
function refusedSend(error: unknown): readonly ChatThreadMessage[] {
  return threadOf([], {
    pending: [
      {
        localId: "l1",
        parts: [{ type: "text", content: "Bonjour" }],
        userEntryId: null,
        refusal: turnRefusalOf(error) ?? { status: 0 },
      },
    ],
  });
}

/** A turn that started and failed: its `turn_end` step says why. */
function failedTurn(data: Record<string, unknown>): readonly ChatThreadMessage[] {
  return threadOf([
    userEntry("e1", "Bonjour"),
    turnEndEntry("e2", { finish_reason: "error", ...data }),
  ]);
}

/** The 402 of a send a module's usage check refuses, as the API's error handler serializes it. */
const usageRefusal = (code: string) =>
  new ApiError({
    status: 402,
    code,
    title: "Usage not allowed",
    detail: "English prose for API consumers.",
  }).toProblemDetail("req_1");

describe("a failed chat turn, through the real assistant-ui runtime", () => {
  it("names an exhausted credit quota, with no retry", () => {
    const html = renderTurn(refusedSend(usageRefusal("quota_exceeded")));
    expect(html).toContain("turn.error.quotaExceeded turn.error.contactAdmin");
    expect(html).not.toContain("turn.error.unknown");
    expect(html).not.toContain("English prose");
    expect(html).not.toContain("common:btn.retry");
  });

  it("links a billing manager to the billing page", () => {
    const html = renderTurn(refusedSend(usageRefusal("quota_exceeded")), billingManager);
    expect(html).toContain('href="/o/acme/settings/billing"');
    expect(html).toContain("turn.error.manageBilling");
    expect(html).not.toContain("turn.error.contactAdmin");
  });

  it("names a dead model credential, with no retry", () => {
    // The 409 of a send on a revoked subscription, serialized as the API's error handler does.
    const body = conflict("needs_reconnection", "Credential revoked.").toProblemDetail("req_1");
    const html = renderTurn(refusedSend(body));
    expect(html).toContain("turn.error.needsReconnection");
    expect(html).not.toContain("turn.error.unknown");
    expect(html).not.toContain("common:btn.retry");
  });

  it("says the chat is full, not the model rate-limited, and offers a retry", () => {
    // The seats' refusal (`chatCapacityError` of the API), serialized as its error handler does.
    const body = new ApiError({
      status: 429,
      code: "chat_capacity",
      title: "Too Many Requests",
      detail: "The chat service is temporarily at capacity. Retry shortly.",
      retryAfter: 5,
    }).toProblemDetail("req_1");
    const html = renderTurn(refusedSend(body));
    expect(html).toContain("common:apiError.chat_capacity");
    expect(html).toContain("common:btn.retry");
    expect(html).not.toContain("turn.error.rateLimited");
  });

  it("names an in-stream rate limit, and offers a retry", () => {
    // What the engine writes on the `turn_end` of a turn the provider rate-limited.
    const html = renderTurn(failedTurn({ error_category: "rate_limited", error_retryable: true }));
    expect(html).toContain("turn.error.rateLimited");
    expect(html).toContain("common:btn.retry");
    expect(html).not.toContain("turn.error.unknown");
  });

  it("still degrades an unrecognized failure to the generic sentence", () => {
    // Guards the assertions above: the harness does render the fallback, for a refusal and a
    // failed turn alike.
    expect(renderTurn(refusedSend(new Error("socket hang up")))).toContain("turn.error.unknown");
    expect(renderTurn(failedTurn({}))).toContain("turn.error.unknown");
  });
});
