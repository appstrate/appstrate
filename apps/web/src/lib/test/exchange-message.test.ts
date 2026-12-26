// SPDX-License-Identifier: Apache-2.0

/** Which exchange its reader goes on with by a message, and which agent a message alone launches. */

import { describe, expect, it } from "bun:test";
import type { EnrichedRun } from "@appstrate/shared-types";
import { makeRun } from "../../test/run-fixture.ts";
import { isAtRest, isOwnExchange, isTalkedTo, takesMessage } from "../exchange-message.ts";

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

it("is read as a message where the agent names its field, whatever it took, but an assistant's", () => {
  const talked = (over: Partial<EnrichedRun>) => isTalkedTo(makeRun(over));
  expect(talked({ message_field: "request", input: null })).toBe(true);
  expect(talked({ message_field: null, input: { message: "Hello" } })).toBe(false);
  expect(talked({ message_field: "message", of_assistant: true })).toBe(false);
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
    ({
      schema: { type: "object", properties, required },
      values: {},
      locked_fields: [],
      ...settings,
    }) as Parameters<typeof takesMessage>[0];
  const message = { type: "string" };
  const takes = (...args: Parameters<typeof input>) => takesMessage(input(...args), "message");

  it("asks for the field to be a text, required or not", () => {
    expect(takes({ message })).toBe(true);
    expect(takes({ message }, ["message"])).toBe(true);
    expect(takes({ prompt: message })).toBe(false);
    expect(takes({ message: { type: "object" } })).toBe(false);
    const file = { type: "string", format: "uri", contentMediaType: "application/pdf" };
    expect(takes({ message: file })).toBe(false);
    expect(takesMessage(input({ prompt: message }), "prompt")).toBe(true);
  });

  it("is refused by a field the space locked", () => {
    expect(takes({ message }, [], { locked_fields: ["message"] })).toBe(false);
    expect(takes({ message }, [], { values: { message: "Bonjour" } })).toBe(true);
  });

  it("is refused by another required field that nothing fills", () => {
    const month = { type: "string" };
    expect(takes({ message, month }, ["month"])).toBe(false);
    expect(takes({ message, month })).toBe(true);
    const filled = { ...month, default: "mai" };
    expect(takes({ message, month: filled }, ["month"])).toBe(true);
  });
});
