// SPDX-License-Identifier: Apache-2.0

/** Which runs are read as messages, and which a message may follow. */

import { expect, it } from "bun:test";
import type { EnrichedRun } from "@appstrate/shared-types";
import { makeRun } from "../../test/run-fixture.ts";
import { isAtRest, isTalkedTo } from "../exchange-message.ts";

it("is read as a message where the agent names its field, whatever it took, but an assistant's", () => {
  const talked = (over: Partial<EnrichedRun>) => isTalkedTo(makeRun(over));
  expect(talked({ message_field: "request", input: null })).toBe(true);
  expect(talked({ message_field: null, input: { message: "Hello" } })).toBe(false);
  expect(talked({ message_field: "message", of_assistant: true })).toBe(false);
});

it("is at rest once ended, but on a question", () => {
  const rests = (status: EnrichedRun["status"]) => isAtRest({ status });
  expect(rests("success")).toBe(true);
  expect(rests("failed")).toBe(true);
  expect(rests("running")).toBe(false);
  expect(rests("input_required")).toBe(false);
});
