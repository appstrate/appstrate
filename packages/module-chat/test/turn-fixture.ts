// SPDX-License-Identifier: Apache-2.0

/** What the tests of a turn's platform tools share: the turn itself, and reading what goes through its `fetch` and its tools. */

import type { ChatTurnRef } from "../src/launch-origin.ts";

export const TURN: ChatTurnRef = { chatSessionId: "chs_1", turnId: "trn_1" };

/** The `Request` a `fetch` call describes. */
export const requestOf = (input: Parameters<typeof fetch>[0], init?: RequestInit): Request =>
  input instanceof Request ? new Request(input, init) : new Request(String(input), init);

/** The text of a tool result's block; throws on any other kind of block. */
export function blockText(
  block: { type: "text"; text: string } | { type: "image"; data: string } | undefined,
): string {
  if (block?.type !== "text") throw new Error(`expected a text block, got ${block?.type}`);
  return block.text;
}
