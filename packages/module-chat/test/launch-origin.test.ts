// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import type { InProcessDispatchOptions } from "@appstrate/core/module";
import { withChatToolCall } from "../src/launch-origin.ts";
import { dispatchFetch } from "../src/platform-mcp.ts";

/** A `dispatchFetch` whose platform records what each hop was handed beside its request. */
function recordingFetch() {
  const seen: Array<{ url: string; options: InProcessDispatchOptions | undefined }> = [];
  const fetch = dispatchFetch({
    dispatch: async (request, options) => {
      seen.push({ url: request.url, options });
      return new Response(null, { status: 204 });
    },
  });
  return { fetch, seen };
}

const TURN = { chatSessionId: "chs_1", turnId: "trn_1" };

describe("chat launch origin", () => {
  it("hands each hop made inside a tool call its origin, beside the request", async () => {
    const { fetch, seen } = recordingFetch();
    await withChatToolCall(TURN, "toolu_1", async () => {
      await fetch("http://localhost/api/runs/inline", { method: "POST" });
      // An awaited hop later in the same call keeps it.
      await Promise.resolve();
      await fetch("http://localhost/api/runs/run_1");
    });
    expect(seen).toEqual([
      {
        url: "http://localhost/api/runs/inline",
        options: { origin: { chatSessionId: "chs_1", turnId: "trn_1", toolCallId: "toolu_1" } },
      },
      {
        url: "http://localhost/api/runs/run_1",
        options: { origin: { chatSessionId: "chs_1", turnId: "trn_1", toolCallId: "toolu_1" } },
      },
    ]);
  });

  it("gives no origin to a hop outside a tool call, nor to one without a conversation", async () => {
    const { fetch, seen } = recordingFetch();
    await fetch("http://localhost/api/models");
    await withChatToolCall(undefined, "toolu_2", () => fetch("http://localhost/api/runs/inline"));
    expect(seen.map((hop) => hop.options)).toEqual([undefined, undefined]);
  });

  it("keeps concurrent tool calls apart", async () => {
    const { fetch, seen } = recordingFetch();
    await Promise.all(
      ["toolu_a", "toolu_b"].map((id) =>
        withChatToolCall(TURN, id, async () => {
          await new Promise((resolve) => setTimeout(resolve, id === "toolu_a" ? 5 : 0));
          await fetch(`http://localhost/${id}`);
        }),
      ),
    );
    expect(
      Object.fromEntries(
        seen.map((hop) => [
          hop.url,
          (hop.options?.origin as { toolCallId: string } | undefined)?.toolCallId,
        ]),
      ),
    ).toEqual({ "http://localhost/toolu_a": "toolu_a", "http://localhost/toolu_b": "toolu_b" });
  });

  it("records a missing call id as none", async () => {
    const { fetch, seen } = recordingFetch();
    await withChatToolCall(TURN, undefined, () => fetch("http://localhost/api/runs/inline"));
    expect(seen[0]!.options).toEqual({
      origin: { chatSessionId: "chs_1", turnId: "trn_1", toolCallId: null },
    });
  });
});
