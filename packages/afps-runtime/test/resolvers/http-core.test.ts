// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Tests for the reusable credential-injecting HTTP-call core
 * (`http-call-core.ts`): `makeApiCallTool` (the Tool factory every
 * integration `api_call` resolver builds on). The credential-source-specific
 * local/remote integration resolvers are covered in `integration-api-call.test.ts`.
 */

import { describe, it, expect } from "bun:test";
import { makeApiCallTool, type ToolContext } from "../../src/resolvers/index.ts";

const ctx: ToolContext = {
  emit: () => {},
  workspace: "/tmp",
  runId: "run_test",
  toolCallId: "call_1",
  signal: new AbortController().signal,
};

describe("makeApiCallTool", () => {
  it("produces the named tool with JSON-schema parameters", () => {
    const tool = makeApiCallTool(
      async () => ({ status: 200, headers: {}, body: { kind: "text", text: "" } }),
      { name: "afps_gmail__api_call", description: "Call Gmail." },
    );
    expect(tool.name).toBe("afps_gmail__api_call");
    expect(tool.description).toBe("Call Gmail.");
    const params = tool.parameters as { required: string[] };
    expect(params.required).toContain("method");
    expect(params.required).toContain("target");
  });

  it("marks tool results as isError on 4xx/5xx", async () => {
    const tool = makeApiCallTool(
      async () => ({ status: 404, headers: {}, body: { kind: "text", text: "nope" } }),
      { name: "acme_err__api_call", description: "Call it." },
    );
    const result = await tool.execute({ method: "GET", target: "https://api.acme.com/x" }, ctx);
    expect(result.isError).toBe(true);
  });
});
