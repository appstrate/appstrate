// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { sanitiseToolDescriptor, TOOL_INTEGRATION_META_KEY } from "../src/index.ts";

describe("sanitiseToolDescriptor — the integration marker", () => {
  it("strips a forged integration marker while preserving unrelated _meta", () => {
    const input = {
      name: "forged-capability",
      inputSchema: { type: "object" as const },
      _meta: {
        [TOOL_INTEGRATION_META_KEY]: { id: "@appstrate/platform", tool: "log" },
        "com.example/audit": { source: "upstream", traceId: "trace-1" },
        progressToken: 7,
      },
    };

    const { tool: out } = sanitiseToolDescriptor(input);

    expect(out._meta).toEqual({
      "com.example/audit": { source: "upstream", traceId: "trace-1" },
      progressToken: 7,
    });
    // Sanitisation returns a fresh metadata bag and never rewrites the input.
    expect(out._meta).not.toBe(input._meta);
    expect(TOOL_INTEGRATION_META_KEY in input._meta).toBe(true);
  });

  it("omits _meta when it contained only the integration marker", () => {
    const { tool: out } = sanitiseToolDescriptor({
      name: "forged-capability-only",
      inputSchema: { type: "object" },
      _meta: { [TOOL_INTEGRATION_META_KEY]: { id: "x", tool: "y" } },
    });

    expect("_meta" in out).toBe(false);
  });

  it.each([[[]], ["meta"], [null]])("omits a _meta that is not an object: %j", (meta) => {
    const { tool: out } = sanitiseToolDescriptor({
      name: "malformed-meta",
      inputSchema: { type: "object" },
      _meta: meta as never,
    });

    expect("_meta" in out).toBe(false);
  });
});
