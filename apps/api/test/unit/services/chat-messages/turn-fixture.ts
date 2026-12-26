// SPDX-License-Identifier: Apache-2.0

/** What the tests of a message's platform tools share: the message itself, and reading what goes through its `fetch` and its tools. */

import { createLargeResultStore } from "@appstrate/runner-pi/large-result";

/** The run of the message whose tools a test calls. */
export const MESSAGE = "run_1";

const MIB = 1024 * 1024;

/** A store of large results as large as its tests need. */
export const largeResultStore = () =>
  createLargeResultStore({ maxBytesPerOwner: 16 * MIB, maxTotalBytes: 64 * MIB });

/** The large results of a message in `store`, as its loop opens, reads and disposes of them. */
export function messageLargeResults(
  owner: { orgId?: string; userId?: string; id?: string } = {},
  store = largeResultStore(),
) {
  const of = {
    kind: "chat" as const,
    orgId: "org_test",
    userId: "user_test",
    id: MESSAGE,
    ...owner,
  };
  return {
    budget: store.open(of),
    read: async (uri: string) => store.read(of, uri),
    dispose: () => store.dispose(of),
  };
}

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
