// SPDX-License-Identifier: Apache-2.0

/** Which exchange its reader goes on with by a message, and which agent a message alone launches. */

import { describe, expect, it } from "bun:test";
import type { EnrichedRun } from "@appstrate/shared-types";
import { makeRun } from "../../test/run-fixture.ts";
import { isAtRest, isOwnExchange, takesMessage } from "../exchange-message.ts";

const own = (over: Partial<EnrichedRun> = {}) =>
  makeRun({
    userId: "usr_me",
    runOrigin: "platform",
    root_run_id: null,
    origin_chat_session_id: null,
    message_session_id: null,
    can_reply: false,
    ...over,
  });

describe("isOwnExchange", () => {
  it("is an exchange its reader holds with a saved agent", () => {
    expect(isOwnExchange(own(), "usr_me")).toBe(true);
    expect(isOwnExchange(own(), "usr_other")).toBe(false);
    expect(isOwnExchange(own({ userId: null }), undefined)).toBe(false);
  });

  it("is none that something else holds", () => {
    const held: Partial<EnrichedRun>[] = [
      { packageId: null },
      { package_ephemeral: true },
      { runOrigin: "remote" },
      { root_run_id: "run_0" },
      { origin_chat_session_id: "chs_1" },
      { message_session_id: "chs_1" },
      { client_tools: [] },
      { can_reply: true },
    ];
    for (const over of held) expect(isOwnExchange(own(over), "usr_me")).toBe(false);
  });
});

it("is at rest once ended, but on a question", () => {
  const rests = (status: EnrichedRun["status"]) => isAtRest({ status });
  expect(rests("success")).toBe(true);
  expect(rests("failed")).toBe(true);
  expect(rests("running")).toBe(false);
  expect(rests("input_required")).toBe(false);
});

describe("takesMessage", () => {
  const input = (
    properties: Record<string, object>,
    required: string[] = [],
    settings: Partial<Parameters<typeof takesMessage>[0]> = {},
  ) =>
    ({ schema: { type: "object", properties, required }, ...settings }) as Parameters<
      typeof takesMessage
    >[0];
  const message = { type: "string" };

  it("asks for a text `message`, required or not", () => {
    expect(takesMessage(input({ message }))).toBe(true);
    expect(takesMessage(input({ message }, ["message"]))).toBe(true);
    expect(takesMessage(input({ prompt: message }))).toBe(false);
    expect(takesMessage(input({ message: { type: "object" } }))).toBe(false);
  });

  it("is refused by another required field that nothing fills", () => {
    const month = { type: "string" };
    expect(takesMessage(input({ message, month }, ["month"]))).toBe(false);
    expect(takesMessage(input({ message, month }))).toBe(true);
    const filled = { ...month, default: "mai" };
    expect(takesMessage(input({ message, month: filled }, ["month"]))).toBe(true);
  });
});
