// SPDX-License-Identifier: Apache-2.0

/** Which runs a message goes on with, guessed before they are read, and which one may follow. */

import { expect, it } from "bun:test";
import type { EnrichedRun } from "@appstrate/shared-types";
import { makeRun } from "../../test/run-fixture.ts";
import { isAtRest, isTalkedTo } from "../exchange-message.ts";

const TALKS = { message: { required: false, attachments: false } };
const HELLO = { message: { text: "Hello", files: [] } };

it("is talked to where its agent takes a message, whatever it was given, but an assistant's", () => {
  const talked = (over: Partial<EnrichedRun>, agent: Parameters<typeof isTalkedTo>[1]) =>
    isTalkedTo(makeRun(over), agent);
  expect(talked({ message: null }, TALKS)).toBe(true);
  expect(talked({ input: { message: "Hello" } }, { message: null })).toBe(false);
  expect(talked(HELLO, { message: null })).toBe(false);
  expect(talked({ ...HELLO, of_assistant: true }, TALKS)).toBe(false);
});

it("is else talked to where it was given a message itself", () => {
  expect(isTalkedTo(makeRun(HELLO), undefined)).toBe(true);
  expect(isTalkedTo(makeRun({ input: { message: "Hello" } }), undefined)).toBe(false);
});

it("is at rest once ended, but on a question", () => {
  const rests = (status: EnrichedRun["status"]) => isAtRest({ status });
  expect(rests("success")).toBe(true);
  expect(rests("failed")).toBe(true);
  expect(rests("running")).toBe(false);
  expect(rests("input_required")).toBe(false);
});
