// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for `toolTimeoutMsFromEnv` (#779 annex) — the operator override
 * for the per-call MCP tool timeout applied to integration clients.
 * Absent/invalid → undefined → the MCP SDK default is used. And of which
 * calls it bounds: an integration's, never the run's sandbox's.
 */

import { afterEach, beforeEach, describe, it, expect } from "bun:test";
import type { IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { bootIntegrations, toolTimeoutMsFromEnv, scrubStderrLine } from "../integrations-boot.ts";
import { noCallReporter } from "./helpers/call-journal.ts";
import {
  RUNNER_BUNDLE,
  registerInProcessRunnerAdapter,
  withAdapter,
} from "./helpers/in-process-runner-adapter.ts";

describe("toolTimeoutMsFromEnv", () => {
  it("returns undefined when the var is absent", () => {
    expect(toolTimeoutMsFromEnv({})).toBeUndefined();
  });

  it("parses a positive integer", () => {
    expect(toolTimeoutMsFromEnv({ APPSTRATE_MCP_TOOL_TIMEOUT_MS: "120000" })).toBe(120_000);
  });

  it("floors a fractional value", () => {
    expect(toolTimeoutMsFromEnv({ APPSTRATE_MCP_TOOL_TIMEOUT_MS: "1500.9" })).toBe(1_500);
  });

  it("returns undefined for zero, negative, or non-numeric values", () => {
    expect(toolTimeoutMsFromEnv({ APPSTRATE_MCP_TOOL_TIMEOUT_MS: "0" })).toBeUndefined();
    expect(toolTimeoutMsFromEnv({ APPSTRATE_MCP_TOOL_TIMEOUT_MS: "-5" })).toBeUndefined();
    expect(toolTimeoutMsFromEnv({ APPSTRATE_MCP_TOOL_TIMEOUT_MS: "soon" })).toBeUndefined();
    expect(toolTimeoutMsFromEnv({ APPSTRATE_MCP_TOOL_TIMEOUT_MS: "" })).toBeUndefined();
  });
});

describe("a tool call that outlasts the tool timeout", () => {
  const TIMEOUT_MS = 300;
  const ADAPTER_ID = registerInProcessRunnerAdapter([
    {
      descriptor: { name: "slow", inputSchema: { type: "object" } },
      handler: async () => {
        await Bun.sleep(3 * TIMEOUT_MS);
        return { content: [{ type: "text", text: "done" }] };
      },
    },
  ]);
  let previous: string | undefined;
  beforeEach(() => {
    previous = process.env.APPSTRATE_MCP_TOOL_TIMEOUT_MS;
    process.env.APPSTRATE_MCP_TOOL_TIMEOUT_MS = String(TIMEOUT_MS);
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.APPSTRATE_MCP_TOOL_TIMEOUT_MS;
    else process.env.APPSTRATE_MCP_TOOL_TIMEOUT_MS = previous;
  });

  /** The answer of `slow` on a local runner booted from `mark`ed spec. */
  const callSlow = (mark: Partial<IntegrationSpawnSpec>) =>
    withAdapter(ADAPTER_ID, async () => {
      const spec = {
        integrationId: "@vendor/slow",
        namespace: "slow",
        connection: { id: "conn-a", label: "work", accountId: null },
        sourceKind: "local",
        manifest: {
          name: "@vendor/slow",
          version: "1.0.0",
          server: { type: "bun", entry_point: "./server.ts" },
        },
        spawnEnv: {},
        ...mark,
      } as unknown as IntegrationSpawnSpec;
      const booted = await bootIntegrations([spec], {
        platformApiUrl: "http://platform.local",
        runToken: "run-token",
        callReporter: noCallReporter,
        fetchFn: (async () => new Response(RUNNER_BUNDLE)) as unknown as typeof fetch,
      });
      try {
        const [tool] = booted.tools;
        return await tool!.handler({}, { signal: AbortSignal.timeout(10_000) } as never);
      } finally {
        await booted.shutdown();
      }
    });

  const workspaceMount = { mount: "/workspace", access: "rw" } as const;

  it("answers when the runner is the run's sandbox", async () => {
    expect(await callSlow({ sized: true, workspaceMount })).toMatchObject({
      content: [{ type: "text", text: "done" }],
    });
  });

  it("is abandoned on any other runner, and the agent is told it may have taken effect", async () => {
    for (const mark of [{}, { workspaceMount }]) {
      const result = await callSlow(mark);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("It may still have taken effect");
    }
  });
});

describe("scrubStderrLine (#779)", () => {
  it("redacts Bearer / Basic auth tokens", () => {
    expect(scrubStderrLine("Authorization: Bearer sk-abc123XYZ.def")).not.toContain("sk-abc123XYZ");
    expect(scrubStderrLine("used Basic aWQ6c2VjcmV0")).toContain("[redacted]");
  });

  it("redacts JWTs and provider key prefixes", () => {
    expect(scrubStderrLine("token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9")).toContain("[redacted");
    expect(scrubStderrLine("key ghp_ABCdef123456789")).toContain("[redacted-key]");
  });

  it("redacts separator-less AWS access-key ids and dotted Google OAuth tokens", () => {
    // AKIA keys have NO separator after the prefix; ya29 tokens use a dot —
    // both would escape the `[-_]`-anchored family regex without their own
    // literal shapes.
    expect(scrubStderrLine("aws error for key AKIAIOSFODNN7EXAMPLE")).not.toContain(
      "AKIAIOSFODNN7EXAMPLE",
    );
    expect(scrubStderrLine("got ya29.a0AfH6SMBx-abc_123")).not.toContain("ya29.a0AfH6SMBx");
  });

  it("does not redact prose words starting with a key prefix", () => {
    expect(scrubStderrLine("found skeletons in pkgroots directory")).toBe(
      "found skeletons in pkgroots directory",
    );
  });

  it("redacts key=value credential shapes", () => {
    const out = scrubStderrLine("refresh_token=1//0abcDEF-xyz other stuff");
    expect(out).not.toContain("1//0abcDEF-xyz");
    expect(out).toContain("[redacted]");
  });

  it("leaves an ordinary diagnostic line intact", () => {
    const line = "[qbo-client] Token refresh failed (status code 405); falling back";
    // The word "Token" without a value shape survives — this is the exact
    // #779 QBO diagnostic operators need to see.
    expect(scrubStderrLine(line)).toContain("status code 405");
  });

  it("caps line length", () => {
    expect(scrubStderrLine("x".repeat(2000)).length).toBeLessThanOrEqual(500);
  });
});
