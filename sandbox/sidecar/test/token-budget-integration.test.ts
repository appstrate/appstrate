// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for token-aware context budgeting end-to-end
 * through the MCP `/mcp` endpoint.
 *
 * These tests exercise the full path:
 *
 *   platform → POST /mcp (JSON-RPC) → mountMcp → tools/call →
 *     McpHost (output budget) → the runner's tool →
 *       budgetMcpToolResult — where the token-budget tracker is consulted.
 *
 * Coverage focus:
 *   - dense JSON below the byte threshold but above the token cap
 *     spills correctly (issue #390 primary scenario).
 *   - 30 small-call cumulative pressure forces spill once the run
 *     budget is exhausted, without any single call hitting the
 *     per-call cap (issue #390 secondary scenario).
 *   - the budget tracker's own accounting (`consumedTokens`) reflects
 *     what was inlined and what was spilled.
 */

import { describe, it, expect } from "bun:test";
import { Hono } from "hono";
import { buildSidecarRuntimeDeps, type AppDeps } from "../app.ts";
import { createTestApp } from "./helpers/authed-app.ts";
import { mountMcp } from "../mcp.ts";
import { McpHost } from "../mcp-host.ts";
import { BlobStore, TokenBudget, estimateTokens } from "@appstrate/runner-pi/large-result";
import { ProtocolError, wrapClient, type AppstrateToolDefinition } from "@appstrate/mcp-transport";
import { createInProcessPair } from "@appstrate/mcp-transport/testing";
import { mcpRpc } from "./helpers/mcp-rpc.ts";

function makeDeps(overrides?: Partial<AppDeps>): AppDeps {
  return {
    config: { platformApiUrl: "http://mock:3000", runToken: "tok" },
    ...overrides,
  };
}

const rpc = mcpRpc;

interface ContentBlock {
  type: string;
  text?: string;
  uri?: string;
  name?: string;
  mimeType?: string;
}

interface CallToolResult {
  content: ContentBlock[];
  isError?: boolean;
}

/** A runner tool, `directory_tree`, answering the text `text()` returns at each call. */
const textTool = (text: () => string): AppstrateToolDefinition => ({
  descriptor: { name: "directory_tree", description: "tree", inputSchema: { type: "object" } },
  handler: async () => ({ content: [{ type: "text", text: text() }] }),
});

/** The runner's tools on an {@link McpHost} under the run's output budget, registered as `fs`. */
async function hostOf(
  tools: AppstrateToolDefinition[],
  budget: { tokenBudget: TokenBudget; blobStore: BlobStore },
): Promise<McpHost> {
  const host = new McpHost({ outputBudget: budget });
  const pair = await createInProcessPair(tools);
  await host.register({
    integrationId: "fs",
    namespace: "fs",
    client: wrapClient(pair.client, { close: () => pair.close() }),
  });
  return host;
}

/**
 * Build a Hono app wired with a custom `TokenBudget`. Bypasses
 * `createApp` so tests can drive the budget independently of env vars
 * (which `buildSidecarRuntimeDeps` reads at boot).
 */
async function buildTestApp(opts: {
  tokenBudget: TokenBudget;
  blobStore?: BlobStore;
  tools: AppstrateToolDefinition[];
}): Promise<Hono> {
  const app = new Hono();
  const blobStore =
    opts.blobStore ?? new BlobStore("run-test", { maxTotalBytes: 256 * 1024 * 1024 });
  const host = await hostOf(opts.tools, { tokenBudget: opts.tokenBudget, blobStore });
  mountMcp(app, {
    blobStore,
    toolsProvider: () => host.buildTools(),
  });
  return app;
}

const callTree = (app: Hono) =>
  rpc(app, { method: "tools/call", params: { name: "fs__directory_tree", arguments: {} } });

describe("token-aware spill — dense JSON (issue #390 primary)", () => {
  // 30 KB of dense JSON ≈ 8572 tokens: above a tight 4000-token inline
  // cap even though the raw byte size is modest. The token budget must
  // spill it instead of burning 8.5 K of context inline.

  it("spills 30 KB JSON when token cap is 4000 tokens", async () => {
    const denseJson = JSON.stringify({ items: "x".repeat(30_000) });
    const tokenBudget = new TokenBudget({ inlineCapTokens: 4_000, runBudgetTokens: 100_000 });
    const app = await buildTestApp({ tokenBudget, tools: [textTool(() => denseJson)] });

    const result = (await callTree(app)).json.result as CallToolResult;
    expect(result.content[0]!.type).toBe("resource_link");
    expect(result.content[0]!.uri).toMatch(/^appstrate:\/\/tool-output\//);

    // Spilled because this single body exceeds the per-call inline cap,
    // not because the run budget was under pressure.
    expect(estimateTokens(denseJson)).toBeGreaterThan(4_000);
    // The spill path records nothing: the agent never paid the context
    // cost, so the run budget is untouched.
    expect(tokenBudget.consumedTokens()).toBe(0);
  });

  it("inlines small JSON that comfortably fits the per-call cap", async () => {
    const smallJson = JSON.stringify({ ok: true, value: 42 });
    const tokenBudget = new TokenBudget({ inlineCapTokens: 4_000, runBudgetTokens: 100_000 });
    const app = await buildTestApp({ tokenBudget, tools: [textTool(() => smallJson)] });

    const result = (await callTree(app)).json.result as CallToolResult;
    expect(result.content[0]!.type).toBe("text");
    expect(result.content[0]!.text).toBe(smallJson);

    expect(estimateTokens(smallJson)).toBeLessThan(4_000);
    // Inlined output IS recorded against the run budget.
    expect(tokenBudget.consumedTokens()).toBe(estimateTokens(smallJson));
  });
});

describe("token-aware spill — cumulative pressure (issue #390 secondary)", () => {
  // Successive calls, each well under the per-call cap, eventually trip
  // the run-level budget — the scenario the byte cap cannot detect
  // because each call is judged in isolation.

  it("forces spill once cumulative budget is exhausted, never before", async () => {
    // Per-call payload: ~3 K tokens (10500 chars / 3.5).
    const perCallPayload = JSON.stringify({ rows: "x".repeat(10_500 - 13) });
    expect(estimateTokens(perCallPayload)).toBeGreaterThan(2_000);
    expect(estimateTokens(perCallPayload)).toBeLessThan(4_000);

    // Inline cap allows each call individually; run budget tight
    // enough to exhaust within 30 calls.
    const tokenBudget = new TokenBudget({ inlineCapTokens: 4_000, runBudgetTokens: 20_000 });
    const app = await buildTestApp({ tokenBudget, tools: [textTool(() => perCallPayload)] });

    let inlineCount = 0;
    let spillCount = 0;
    let consumedAtFirstSpill: number | undefined;

    for (let i = 0; i < 30; i++) {
      const result = (await callTree(app)).json.result as CallToolResult;
      if (result.content[0]!.type === "text") {
        inlineCount++;
      } else {
        spillCount++;
        // Spilling does not record, so this reads the total the earlier
        // inlined calls accumulated.
        consumedAtFirstSpill ??= tokenBudget.consumedTokens();
      }
    }

    // Some calls should inline (early), others spill (late).
    expect(inlineCount).toBeGreaterThan(0);
    expect(spillCount).toBeGreaterThan(0);
    // The first spill was due to the CUMULATIVE budget, not the per-call
    // cap: no single call exceeds the cap (asserted above), and at the
    // moment it spilled one more call would have pushed the run total
    // past the 20 K ceiling.
    expect(consumedAtFirstSpill).toBeDefined();
    expect(consumedAtFirstSpill! + estimateTokens(perCallPayload)).toBeGreaterThan(20_000);
  });
});

describe("token-aware spill — run-budget accounting", () => {
  it("records an inlined tool result against the run budget", async () => {
    const tokenBudget = new TokenBudget({ inlineCapTokens: 4_000, runBudgetTokens: 100_000 });
    const app = await buildTestApp({ tokenBudget, tools: [textTool(() => '{"hello":"world"}')] });

    const result = (await callTree(app)).json.result as CallToolResult;
    expect(result.content[0]!.type).toBe("text");
    // The inline path records, so the run total after one call is exactly that call's estimate.
    expect(tokenBudget.consumedTokens()).toBeGreaterThan(0);
    expect(tokenBudget.consumedTokens()).toBe(estimateTokens('{"hello":"world"}'));
  });

  it("accumulates consumedTokens across successive inline calls", async () => {
    const payload = '{"hello":"world","data":"' + "x".repeat(100) + '"}';
    const tokenBudget = new TokenBudget({ inlineCapTokens: 4_000, runBudgetTokens: 100_000 });
    const app = await buildTestApp({ tokenBudget, tools: [textTool(() => payload)] });

    const consumed: number[] = [];
    for (let i = 0; i < 3; i++) {
      const result = (await callTree(app)).json.result as CallToolResult;
      expect(result.content[0]!.type).toBe("text");
      consumed.push(tokenBudget.consumedTokens());
    }
    // The total read after call N includes call N's own contribution.
    expect(consumed[0]).toBeGreaterThan(0);
    expect(consumed[1]).toBeGreaterThan(consumed[0]!);
    expect(consumed[2]).toBeGreaterThan(consumed[1]!);
  });
});

describe("token-aware spill — env-var configuration via buildSidecarRuntimeDeps", () => {
  // `buildSidecarRuntimeDeps` reads the env vars at boot; verify the wiring runs.
  // The actual TokenBudget constructor invariants are tested in
  // token-budget.test.ts.

  it("respects SIDECAR_INLINE_TOOL_OUTPUT_TOKENS / SIDECAR_RUN_TOOL_OUTPUT_BUDGET_TOKENS", async () => {
    const original = {
      inline: process.env.SIDECAR_INLINE_TOOL_OUTPUT_TOKENS,
      run: process.env.SIDECAR_RUN_TOOL_OUTPUT_BUDGET_TOKENS,
    };
    try {
      process.env.SIDECAR_INLINE_TOOL_OUTPUT_TOKENS = "100";
      process.env.SIDECAR_RUN_TOOL_OUTPUT_BUDGET_TOKENS = "1000";

      // The env-var-driven budget bounds the runner's results, as in server.ts.
      const appDeps = makeDeps();
      const runtimeDeps = buildSidecarRuntimeDeps(appDeps);
      const host = await hostOf(
        [textTool(() => '{"big":"' + "x".repeat(2000) + '"}')],
        runtimeDeps,
      );
      const app = createTestApp({
        ...appDeps,
        blobStore: runtimeDeps.blobStore,
        mcpToolsProvider: () => host.buildTools(),
      });
      const result = (await callTree(app)).json.result as CallToolResult;
      // 2000 chars / 3.5 ≈ 572 tokens — above the 100-token cap.
      expect(result.content[0]!.type).toBe("resource_link");
      expect(runtimeDeps.tokenBudget.inlineCapTokens).toBe(100);
      expect(runtimeDeps.tokenBudget.runBudgetTokens).toBe(1000);
    } finally {
      // Restore env so we don't leak state into the next test file.
      if (original.inline === undefined) delete process.env.SIDECAR_INLINE_TOOL_OUTPUT_TOKENS;
      else process.env.SIDECAR_INLINE_TOOL_OUTPUT_TOKENS = original.inline;
      if (original.run === undefined) delete process.env.SIDECAR_RUN_TOOL_OUTPUT_BUDGET_TOKENS;
      else process.env.SIDECAR_RUN_TOOL_OUTPUT_BUDGET_TOKENS = original.run;
    }
  });

  it("throws at boot when env vars are malformed", () => {
    const original = process.env.SIDECAR_INLINE_TOOL_OUTPUT_TOKENS;
    process.env.SIDECAR_INLINE_TOOL_OUTPUT_TOKENS = "not-a-number";
    try {
      expect(() => buildSidecarRuntimeDeps(makeDeps())).toThrow(/positive integer/);
    } finally {
      if (original === undefined) delete process.env.SIDECAR_INLINE_TOOL_OUTPUT_TOKENS;
      else process.env.SIDECAR_INLINE_TOOL_OUTPUT_TOKENS = original;
    }
  });

  it("boots (does not throw) when modelMaxTokens == modelContextWindow — the run_b6e99890 regression", () => {
    // Exercises the EXACT crash site (`buildSidecarRuntimeDeps`), not just
    // the TokenBudget constructor: the launcher forwards a resolved model's
    // `(contextWindow, maxTokens)` verbatim, and Devstral 2512 carried the
    // impossible `256000 / 256000` in the catalog of the time. Pre-fix this
    // threw → sidecar exited code 1 → no heartbeat → run failed after 60s.
    const appDeps = makeDeps({
      config: {
        platformApiUrl: "http://mock:3000",
        runToken: "tok",
        modelContextWindow: 256_000,
        modelMaxTokens: 256_000,
      },
    });
    let runtimeDeps!: ReturnType<typeof buildSidecarRuntimeDeps>;
    expect(() => {
      runtimeDeps = buildSidecarRuntimeDeps(appDeps);
    }).not.toThrow();
    expect(runtimeDeps.tokenBudget.contextWindowTokens).toBe(256_000);
    // Impossible cap dropped → derived default max(16384, 256000 × 0.2).
    expect(runtimeDeps.tokenBudget.reserveTokens).toBe(51_200);
    expect(runtimeDeps.tokenBudget.reserveTokens).toBeLessThan(256_000);
  });

  it("keeps a valid modelMaxTokens (< window) as the reserve at the wiring layer", () => {
    const appDeps = makeDeps({
      config: {
        platformApiUrl: "http://mock:3000",
        runToken: "tok",
        modelContextWindow: 200_000,
        modelMaxTokens: 64_000, // Claude Sonnet thinking — must be preserved
      },
    });
    const runtimeDeps = buildSidecarRuntimeDeps(appDeps);
    expect(runtimeDeps.tokenBudget.reserveTokens).toBe(64_000);
  });

  it("caps the reserve at 64k on a 1M window with a 384k max output", () => {
    const appDeps = makeDeps({
      config: {
        platformApiUrl: "http://mock:3000",
        runToken: "tok",
        modelContextWindow: 1_000_000,
        modelMaxTokens: 384_000,
      },
    });
    const runtimeDeps = buildSidecarRuntimeDeps(appDeps);
    expect(runtimeDeps.tokenBudget.reserveTokens).toBe(64_000);
  });
});

describe("token-aware spill — fallback when blob store is full", () => {
  it("cuts the body to the inline cap and records what it delivers when the store is full", async () => {
    // Blob store with cumulative cap of 100 bytes; first put exhausts.
    const blobStore = new BlobStore("run-test", { maxTotalBytes: 100 });
    blobStore.put(new Uint8Array(95)); // leave only 5 bytes

    const payload = JSON.stringify({ data: "x".repeat(40_000) }); // ~11 K tokens
    const tokenBudget = new TokenBudget({ inlineCapTokens: 4_000, runBudgetTokens: 100_000 });
    const app = await buildTestApp({ tokenBudget, blobStore, tools: [textTool(() => payload)] });

    const result = (await callTree(app)).json.result as CallToolResult;
    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    const text = result.content[0]!.text!;
    expect(text).toContain("characters removed (spill unavailable: blob store full)");
    expect(payload.startsWith(text.slice(0, text.indexOf("\n\n[… output cut")))).toBe(true);
    expect(estimateTokens(text)).toBeLessThanOrEqual(4_000);
    // What reached the context is recorded, not the whole body.
    expect(tokenBudget.consumedTokens()).toBe(estimateTokens(text));
  });
});

describe("token-aware spill — once the run budget is spent", () => {
  it("keeps tiny outputs inline, and spills larger ones", async () => {
    let treeText = "Clicked";
    const tokenBudget = new TokenBudget({ inlineCapTokens: 4_000, runBudgetTokens: 4_000 });
    tokenBudget.record(4_000);
    const app = await buildTestApp({ tokenBudget, tools: [textTool(() => treeText)] });

    const tiny = (await callTree(app)).json.result as CallToolResult;
    expect(tiny.content).toEqual([{ type: "text", text: "Clicked" }]);

    treeText = "z".repeat(2_000); // 572 tokens: above the always-inline floor
    const larger = (await callTree(app)).json.result as CallToolResult;
    expect(larger.content[0]!.type).toBe("resource_link");
  });

  it("bounds a huge upstream JSON-RPC error on the /mcp wire, keeping its code", async () => {
    const tokenBudget = new TokenBudget({ inlineCapTokens: 4_000, runBudgetTokens: 100_000 });
    const app = await buildTestApp({
      tokenBudget,
      tools: [
        {
          descriptor: {
            name: "directory_tree",
            description: "tree",
            inputSchema: { type: "object" },
          },
          handler: async () => {
            throw new ProtocolError(-32001, "E".repeat(100_000));
          },
        },
      ],
    });
    const res = await callTree(app);
    const error = res.json.error as { code: number; message: string; data?: unknown };
    expect(error.code).toBe(-32001);
    expect(error.message).toContain("characters removed (upstream error over the inline cap)");
    expect(estimateTokens(error.message)).toBeLessThanOrEqual(4_000);
  });

  it("spills an oversized text result readable back through resources/read", async () => {
    const tree = "dir/sub/file.txt\n".repeat(5_000);
    const tokenBudget = new TokenBudget({ inlineCapTokens: 4_000, runBudgetTokens: 100_000 });
    const app = await buildTestApp({ tokenBudget, tools: [textTool(() => tree)] });

    const result = (await callTree(app)).json.result as CallToolResult;
    expect(result.content).toHaveLength(1);
    expect(result.content[0]!.type).toBe("resource_link");
    const read = await rpc(app, {
      method: "resources/read",
      params: { uri: result.content[0]!.uri },
    });
    const contents = (read.json.result as { contents: Array<{ text?: string; mimeType?: string }> })
      .contents;
    expect(contents[0]!.text).toBe(tree);
    expect(contents[0]!.mimeType).toBe("text/plain");
    expect(tokenBudget.consumedTokens()).toBe(0);
  });

  // The budget measures text: a lone `structuredContent` is mirrored into text before it.
  it("spills an oversized lone structuredContent", async () => {
    const tokenBudget = new TokenBudget({ inlineCapTokens: 4_000, runBudgetTokens: 100_000 });
    const app = await buildTestApp({
      tokenBudget,
      tools: [
        {
          ...textTool(() => ""),
          handler: async () => ({ content: [], structuredContent: { rows: "x".repeat(30_000) } }),
        },
      ],
    });
    const result = (await callTree(app)).json.result as CallToolResult;
    expect(result.content).toEqual([expect.objectContaining({ type: "resource_link" })]);
  });
});
