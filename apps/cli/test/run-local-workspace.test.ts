// SPDX-License-Identifier: Apache-2.0

/**
 * A run executed locally serves an integration that gives the run its workspace
 * (`@appstrate/sandbox`) with Pi's own tools on its temp workspace: an agent that requires it
 * runs, the integration is in the catalog, and nothing reports it unavailable, whatever the
 * platform bound.
 */

import { describe, it, expect } from "bun:test";
import path from "node:path";
import { renderPlatformPrompt, type Bundle } from "@appstrate/afps-runtime/bundle";
import type { IntegrationApiCallResolver } from "@appstrate/afps-runtime/resolvers";
import { parseLaunchItems } from "../src/commands/run/launch-warnings.ts";
import { localRunIntegrations } from "../src/commands/run/report.ts";
import { unsupportedIntegrations } from "../src/commands/run/required-integrations.ts";
import {
  buildIntegrationTools,
  cliPromptInputs,
  renderLocalPrompt,
  unavailableIntegrationLines,
} from "../src/commands/run.ts";

const SANDBOX = "@appstrate/sandbox";
const GMAIL = "@appstrate/gmail";
const LOCAL_TOOL = "@acme/local-tool";

/** The shipped system package, so the test follows its manifest. */
const SANDBOX_MANIFEST = (await Bun.file(
  path.resolve(
    import.meta.dir,
    "../../../scripts/system-packages/integration-sandbox-1.0.2/manifest.json",
  ),
).json()) as Record<string, unknown>;

/** A local integration that gives the run no workspace. */
const LOCAL_TOOL_MANIFEST = {
  name: LOCAL_TOOL,
  version: "1.0.0",
  schema_version: "0.3",
  type: "integration",
  source: {
    kind: "local",
    server: {
      type: "node",
      entry_point: "server/index.ts",
      mcp_config: { command: "bun", args: ["server/index.ts"] },
      tools: [{ name: "lookup", description: "Look it up." }],
    },
  },
  default_tools: ["lookup"],
};

function makeBundle(): Bundle {
  const root = "@scope/agent@1.0.0";
  const agent = {
    name: "@scope/agent",
    version: "1.0.0",
    type: "agent",
    schema_version: "0.1",
    dependencies: {
      integrations: { [SANDBOX]: "^1.0.0", [GMAIL]: "^1.0.0", [LOCAL_TOOL]: "^1.0.0" },
    },
    integrations_configuration: {
      [SANDBOX]: { required: true },
      [GMAIL]: { tools: ["api_call"] },
      [LOCAL_TOOL]: { tools: ["lookup"] },
    },
  };
  const pkg = (identity: string, manifest: Record<string, unknown>, files = new Map()) => [
    identity,
    { identity, manifest, files, integrity: "" },
  ];
  return {
    version: "1.0",
    root,
    integrity: "sha256-test",
    packages: new Map([
      pkg(root, agent, new Map([["prompt.md", new TextEncoder().encode("Do it.")]])),
      pkg(`${SANDBOX}@1.0.0`, SANDBOX_MANIFEST),
      pkg(`${GMAIL}@1.0.0`, {
        name: GMAIL,
        version: "1.0.0",
        schema_version: "0.1",
        type: "integration",
        source: { kind: "none" },
      }),
      pkg(`${LOCAL_TOOL}@1.0.0`, LOCAL_TOOL_MANIFEST),
    ] as never),
  } as unknown as Bundle;
}

/** What the platform answers a reported run on an instance with no sandbox backend. */
const WARNINGS = parseLaunchItems([
  { field: `integrations.${SANDBOX}`, code: "integration_unbound", message: "unbound" },
  { field: `integrations.${GMAIL}`, code: "not_connected", message: "not connected" },
  { field: `integrations.${LOCAL_TOOL}`, code: "integration_unbound", message: "unbound" },
]);

const noApiCall: IntegrationApiCallResolver = { resolve: async () => [] };

describe("local run — an integration that gives the run its workspace", () => {
  it("is served locally and never unavailable, whatever the platform bound", () => {
    const { served, unavailable } = localRunIntegrations(makeBundle(), WARNINGS);
    expect([...served]).toEqual([SANDBOX]);
    expect(unavailable.map((entry) => entry.id)).toEqual([GMAIL, LOCAL_TOOL]);
  });

  it("serves no other local integration", () => {
    const { served } = localRunIntegrations(makeBundle(), []);
    expect(served.has(LOCAL_TOOL)).toBe(false);
  });

  it("runs an agent that requires it with no unavailable line, and lists it in the catalog", async () => {
    const bundle = makeBundle();
    const { served, unavailable } = localRunIntegrations(bundle, WARNINGS);
    const built = await buildIntegrationTools({
      bundle,
      integrationResolver: noApiCall,
      runId: "run_test",
      workspace: "/tmp",
    });
    await built.remoteMcp.close();

    const lines = unavailableIntegrationLines(
      [...unsupportedIntegrations(bundle), ...built.remoteMcp.unavailable],
      built.apiCall.integrationIds,
    );
    expect(lines).toContain(LOCAL_TOOL);
    expect(lines).not.toContain(SANDBOX);

    const prompt = renderPlatformPrompt(
      cliPromptInputs(
        bundle,
        { runId: "run_test", input: {}, memories: [] },
        [...unavailable, ...built.remoteMcp.unavailable],
        new Set([...built.apiCall.integrationIds, ...built.remoteMcp.integrationIds, ...served]),
      ),
    ).systemPrompt;
    expect(prompt).toContain("directly on the user's machine, with the user's rights");
    expect(prompt).toContain(`<name>${SANDBOX}</name>`);
    expect(prompt).not.toContain(`- **${SANDBOX}**`);
    expect(prompt).toContain(`- **${GMAIL}**`);
  });
});

describe("renderLocalPrompt", () => {
  const context = { runId: "run_x", input: {} };

  it("refuses an agent whose prompt is blank and whose run has neither message nor input", () => {
    expect(() => renderLocalPrompt({ template: " \n", context })).toThrow(/prompt\.md\) is empty/);
  });

  it("sends the prompt as the task, or the input's section before it", () => {
    expect(renderLocalPrompt({ template: "Do it.", context }).task).toBe("Do it.");
    expect(
      renderLocalPrompt({ template: "", context: { ...context, input: { a: 1 } } }).task,
    ).not.toBe("");
  });

  it("takes a message alone as the task", () => {
    expect(renderLocalPrompt({ template: "", context, message: "Sort my inbox." }).task).toContain(
      "Sort my inbox.",
    );
  });
});
