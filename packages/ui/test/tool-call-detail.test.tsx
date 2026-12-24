// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolCallDetail } from "../src/transcript/tool-response-detail.tsx";
import type { ToolCallItem } from "../src/transcript/transcript-rows.ts";

const ITEM: ToolCallItem = {
  kind: "tool",
  id: "tool:c1",
  entryId: "2",
  responseEntryId: null,
  callId: "c1",
  name: "search",
  arguments: { q: "asked" },
  lookup: false,
  state: "running",
};
const answer = (response: unknown, is_error = false) =>
  ({ type: "tool_call_response", id: "c1", response, is_error, duration_ms: 12 }) as const;
const draw = (over: Partial<ToolCallItem>) =>
  renderToStaticMarkup(<ToolCallDetail item={{ ...ITEM, ...over }} />);

describe("ToolCallDetail", () => {
  it("draws what the call was given and what it answered", () => {
    const html = draw({ state: "success", response: answer({ found: "yes" }) });
    expect(html).toContain("asked");
    expect(html).toContain("yes");
    expect(html).toContain("duration_ms");
    expect(html).not.toContain("tool.detail.error");
  });

  it("says a failure and an interruption, and neither of a call still running", () => {
    expect(draw({ state: "error", response: answer("boom", true) })).toContain("boom");
    expect(draw({ state: "interrupted" })).toContain("transcript.tool.interrupted");
    expect(draw({})).not.toContain("tool.detail.error");
  });

  it("says a call was handed to the application, which is no failure", () => {
    const html = draw({ state: "handed_over" });
    expect(html).toContain("transcript.tool.handedOver");
    expect(html).not.toContain("tool.detail.error");
  });
});
