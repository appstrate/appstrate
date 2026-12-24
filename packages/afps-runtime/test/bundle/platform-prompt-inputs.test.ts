// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import { describe, it, expect } from "bun:test";
import {
  buildPlatformPromptInputs,
  integrationsFromBundle,
} from "../../src/bundle/platform-prompt-inputs.ts";
import { renderPlatformPrompt } from "../../src/bundle/platform-prompt.ts";
import type { Bundle, BundlePackage, PackageIdentity } from "../../src/bundle/types.ts";
import type { ExecutionContext } from "../../src/types/execution-context.ts";

function pkg(
  identity: PackageIdentity,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
): BundlePackage {
  const fileMap = new Map<string, Uint8Array>();
  fileMap.set("manifest.json", new TextEncoder().encode(JSON.stringify(manifest)));
  for (const [path, content] of Object.entries(files)) {
    fileMap.set(path, new TextEncoder().encode(content));
  }
  return { identity, manifest, files: fileMap, integrity: "sha256-stub" };
}

function bundleOf(root: BundlePackage, ...deps: BundlePackage[]): Bundle {
  const packages = new Map<PackageIdentity, BundlePackage>();
  packages.set(root.identity, root);
  for (const d of deps) packages.set(d.identity, d);
  return {
    bundleFormatVersion: "1.0",
    root: root.identity,
    packages,
    integrity: "sha256-stub",
  };
}

function ctx(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return { runId: "run_test", input: {}, ...overrides };
}

describe("buildPlatformPromptInputs", () => {
  it("extracts the template from the root package, and states the timeout its context enforces", () => {
    const root = pkg(
      "@acme/agent@1.0.0",
      { type: "agent", schema_version: "0.1", timeout: 120 },
      { "prompt.md": "HELLO" },
    );
    const inputs = buildPlatformPromptInputs(bundleOf(root), ctx());
    expect(inputs.template).toBe("HELLO");
    expect(inputs).not.toHaveProperty("timeoutSeconds");
    const timed = buildPlatformPromptInputs(bundleOf(root), { ...ctx(), timeoutSeconds: 60 });
    expect(timed.timeoutSeconds).toBe(60);
  });

  it("derives input / output schemas from the root manifest wrappers", () => {
    const root = pkg(
      "@acme/agent@1.0.0",
      {
        type: "agent",
        input: {
          schema: {
            properties: { q: { type: "string" }, verbose: { type: "boolean" } },
            required: ["q"],
          },
        },
        output: { schema: { properties: { result: { type: "string" } }, required: ["result"] } },
      },
      { "prompt.md": "T" },
    );
    const inputs = buildPlatformPromptInputs(bundleOf(root), ctx());
    expect(inputs.inputSchema?.properties).toEqual({
      q: { type: "string" },
      verbose: { type: "boolean" },
    });
    expect(inputs.inputSchema?.required).toEqual(["q"]);
    expect(inputs.outputSchema).toEqual({
      properties: { result: { type: "string" } },
      required: ["result"],
    });
  });

  it("takes the skills of the bundle and no other member (a local integration's server tools are advertised via MCP tools/list)", () => {
    const root = pkg("@acme/agent@1.0.0", { type: "agent" }, { "prompt.md": "" });
    // A local integration member carries its own server payload; its tools reach
    // the model via MCP `tools/list`, never this prompt.
    const mcp = pkg(
      "@acme/m1@1.0.0",
      {
        name: "@acme/m1",
        version: "1.0.0",
        type: "integration",
        schema_version: "0.1",
        source: {
          kind: "local",
          server: {
            type: "node",
            entry_point: "server/index.js",
            mcp_config: { command: "node", args: ["server/index.js"] },
          },
        },
      },
      { "server/index.js": "//" },
    );
    const skill = pkg(
      "@acme/s1@1.0.0",
      { type: "skill", name: "@acme/s1" },
      { "SKILL.md": "---\nname: skill-one\ndescription: One.\n---\n" },
    );
    const inputs = buildPlatformPromptInputs(bundleOf(root, mcp, skill), ctx());
    expect(inputs.skills?.loaded).toEqual([]);
    expect(inputs.skills?.announced.map((s) => s.name)).toEqual(["skill-one"]);
  });

  it("applies scalar overrides verbatim (platformName, timeoutSeconds)", () => {
    const root = pkg("@acme/agent@1.0.0", { type: "agent", timeout: 120 }, { "prompt.md": "T" });
    const inputs = buildPlatformPromptInputs(bundleOf(root), ctx(), {
      platformName: "Custom",
      timeoutSeconds: 300,
    });
    expect(inputs.platformName).toBe("Custom");
    expect(inputs.timeoutSeconds).toBe(300);
  });

  it("produces options that renderPlatformPrompt accepts end-to-end", () => {
    const root = pkg(
      "@acme/agent@1.0.0",
      {
        type: "agent",
        schema_version: "0.1",
        output: { schema: { properties: { msg: { type: "string" } }, required: ["msg"] } },
      },
      { "prompt.md": "Do the thing." },
    );
    const mcp = pkg(
      "@acme/m@1.0.0",
      {
        name: "@acme/m",
        version: "1.0.0",
        type: "integration",
        schema_version: "0.1",
        source: {
          kind: "local",
          server: {
            type: "node",
            entry_point: "server/index.js",
            mcp_config: { command: "node", args: ["server/index.js"] },
          },
        },
      },
      { "server/index.js": "//" },
    );
    const { systemPrompt: prompt, task } = renderPlatformPrompt(
      buildPlatformPromptInputs(
        bundleOf(root, mcp),
        { ...ctx(), timeoutSeconds: 60 },
        { platformName: "Test" },
      ),
    );
    expect(prompt).toContain("running on the Test platform");
    // local-server tools are advertised via MCP tools/list — not in the prompt.
    expect(prompt).not.toContain("### Tools");
    expect(prompt).toContain("## Output Format");
    expect(task).toBe(
      "## Launch\n\nYou have 60 seconds to complete this run: work efficiently and output your result promptly.\n\n---\n\nDo the thing.",
    );
  });

  it("omits section-driving fields when the bundle has none", () => {
    const root = pkg("@acme/agent@1.0.0", { type: "agent" }, { "prompt.md": "" });
    const inputs = buildPlatformPromptInputs(bundleOf(root), ctx());
    expect(inputs.integrations).toEqual([]);
    expect(inputs.inputSchema).toBeUndefined();
    expect(inputs.outputSchema).toBeUndefined();
  });

  it("renders no output section for an empty `output.schema`", () => {
    const root = pkg(
      "@acme/agent@1.0.0",
      { type: "agent", output: { schema: {} } },
      { "prompt.md": "Do the thing." },
    );
    const inputs = buildPlatformPromptInputs(bundleOf(root), ctx());
    expect(inputs.outputSchema).toBeUndefined();
    expect(renderPlatformPrompt(inputs).systemPrompt).not.toContain("## Output Format");
  });

  it("overrides never leak context — caller-supplied context always wins", () => {
    const root = pkg("@acme/agent@1.0.0", { type: "agent" }, { "prompt.md": "" });
    const myCtx = ctx({ checkpoint: { a: 1 } });
    const inputs = buildPlatformPromptInputs(bundleOf(root), myCtx);
    expect(inputs.context).toBe(myCtx);
  });
});

function agentDeclaring(...ids: string[]): BundlePackage {
  return pkg(
    "@acme/agent@1.0.0",
    {
      type: "agent",
      dependencies: { integrations: Object.fromEntries(ids.map((id) => [id, "^1.0.0"])) },
    },
    { "prompt.md": "T" },
  );
}

/** An integration member, named like the platform names it (`manifest.name`). */
function integration(
  identity: PackageIdentity,
  manifest: Record<string, unknown> = {},
  files: Record<string, string> = {},
): BundlePackage {
  const name = identity.slice(0, identity.lastIndexOf("@"));
  return pkg(identity, { name, type: "integration", ...manifest }, files);
}

describe("integrationsFromBundle", () => {
  it("lists the root's declared integrations in declaration order, with description and location", () => {
    const bundle = bundleOf(
      agentDeclaring("@appstrate/vapi", "@appstrate/gmail"),
      integration("@appstrate/gmail@1.2.0", {}, { "INTEGRATION.md": "# Gmail" }),
      integration(
        "@appstrate/vapi@1.0.0",
        { description: "Voice calls" },
        { "INTEGRATION.md": "# Vapi" },
      ),
    );
    expect(integrationsFromBundle(bundle)).toEqual([
      {
        id: "@appstrate/vapi",
        description: "Voice calls",
        location: "integration://@appstrate/vapi/INTEGRATION.md",
      },
      { id: "@appstrate/gmail", location: "integration://@appstrate/gmail/INTEGRATION.md" },
    ]);
  });

  it("sets location only when the member ships INTEGRATION.md", () => {
    const bundle = bundleOf(
      agentDeclaring("@appstrate/vapi"),
      integration("@appstrate/vapi@1.0.0"),
    );
    expect(integrationsFromBundle(bundle)).toEqual([{ id: "@appstrate/vapi" }]);
  });

  it("still lists a declared integration the bundle carries no member for", () => {
    const bundle = bundleOf(
      agentDeclaring("@appstrate/vapi", "@appstrate/gmail"),
      integration("@appstrate/gmail@1.0.0", {}, { "INTEGRATION.md": "# Gmail" }),
    );
    expect(integrationsFromBundle(bundle)).toEqual([
      { id: "@appstrate/vapi" },
      { id: "@appstrate/gmail", location: "integration://@appstrate/gmail/INTEGRATION.md" },
    ]);
  });

  it("ignores integration members the root does not declare", () => {
    const bundle = bundleOf(
      agentDeclaring("@appstrate/vapi"),
      integration("@appstrate/vapi@1.0.0"),
      // Pulled in by a skill, not declared by the agent.
      integration("@appstrate/drive@1.0.0", {}, { "INTEGRATION.md": "# Drive" }),
    );
    expect(integrationsFromBundle(bundle)).toEqual([{ id: "@appstrate/vapi" }]);
  });

  it("returns nothing when the root declares no integrations", () => {
    const bundle = bundleOf(
      pkg("@acme/agent@1.0.0", { type: "agent" }, { "prompt.md": "T" }),
      integration("@appstrate/vapi@1.0.0"),
    );
    expect(integrationsFromBundle(bundle)).toEqual([]);
  });
});

describe("buildPlatformPromptInputs integrations", () => {
  const bundle = bundleOf(
    agentDeclaring("@appstrate/vapi", "@appstrate/gmail"),
    integration("@appstrate/vapi@1.0.0", {}, { "INTEGRATION.md": "# Vapi" }),
    integration("@appstrate/gmail@1.0.0"),
  );

  it("lists only the bundle's integrations in availableIntegrationIds", () => {
    const inputs = buildPlatformPromptInputs(bundle, ctx(), {
      availableIntegrationIds: new Set(["@appstrate/vapi", "@appstrate/unknown"]),
      unavailableIntegrations: [{ id: "@appstrate/gmail", reason: "it is switched off" }],
    });
    expect(inputs.integrations).toEqual([
      { id: "@appstrate/vapi", location: "integration://@appstrate/vapi/INTEGRATION.md" },
    ]);
    expect("availableIntegrationIds" in inputs).toBe(false);
    const prompt = renderPlatformPrompt({
      ...inputs,
      resourceReadTool: "read_resource",
    }).systemPrompt;
    expect(prompt).toContain("<name>@appstrate/vapi</name>");
    expect(prompt).not.toContain("<name>@appstrate/gmail</name>");
    expect(prompt).toContain("- **@appstrate/gmail**: it is switched off");
  });

  it("lists no integration when availableIntegrationIds is absent", () => {
    const inputs = buildPlatformPromptInputs(bundle, ctx());
    expect(inputs.integrations).toEqual([]);
    expect(renderPlatformPrompt(inputs).systemPrompt).not.toContain("### Integrations");
  });

  it("never inlines INTEGRATION.md, however large, only its location", () => {
    const marker = "LARGE_DOC_MARKER";
    const doc = `# Big\n${marker}\n${"x".repeat(60 * 1024)}`;
    const big = bundleOf(
      agentDeclaring("@appstrate/vapi"),
      integration("@appstrate/vapi@1.0.0", {}, { "INTEGRATION.md": doc }),
    );
    const prompt = renderPlatformPrompt(
      buildPlatformPromptInputs(big, ctx(), {
        availableIntegrationIds: ["@appstrate/vapi"],
        resourceReadTool: "read_resource",
      }),
    ).systemPrompt;
    expect(prompt).not.toContain(marker);
    expect(prompt).toContain("<location>integration://@appstrate/vapi/INTEGRATION.md</location>");
    expect(prompt.length).toBeLessThan(20 * 1024);
  });
});
